import { join } from "node:path";

import { type CfnResource, Duration, Fn, type Stack } from "aws-cdk-lib";
import {
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  HeadersFrameOption,
  HeadersReferrerPolicy,
  ImportSource,
  KeyValueStore,
  PriceClass,
  ResponseHeadersPolicy,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { HealthCheckType } from "aws-cdk-lib/aws-route53";
import { CacheControl, Source } from "aws-cdk-lib/aws-s3-deployment";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";

import { compose, dependsOn, ref } from "@composurecdk/core";
import { createCertificateBuilder, type CertificateBuilderResult } from "@composurecdk/acm";
import { createBudgetBuilder } from "@composurecdk/budgets";
import { alarmActionsPolicy } from "@composurecdk/cloudwatch";
import {
  cloudfrontAliasTarget,
  createHealthCheckAlarmBuilder,
  createHealthCheckBuilder,
  createHostedZoneBuilder,
  type HealthCheckBuilderResult,
  type HostedZoneBuilderResult,
} from "@composurecdk/route53";
import { ALIAS, type RecordSpec, zoneRecords } from "@composurecdk/route53/zone";
import {
  createBucketBuilder,
  createBucketDeploymentBuilder,
  type BucketBuilderResult,
  type BucketDeploymentBuilderResult,
} from "@composurecdk/s3";
import {
  createCloudFrontAlarmBuilder,
  createDistributionBuilder,
  type DistributionBuilderResult,
} from "@composurecdk/cloudfront";
import { createTopicBuilder, type TopicBuilderResult } from "@composurecdk/sns";
import { outputs } from "@composurecdk/cloudformation";

import { buildCacheControlFunctionCode } from "./cache-control-function.js";
import { buildKvsImportData, buildRedirectFunctionCode } from "./redirect-function.js";
import { loadRedirects } from "./redirects.js";
import { ZONE_RECORDS } from "./zone-records.js";

// Pinning the hosted zone's CFN logical ID decouples it from the construct
// path, so structural refactors (rename build id, regroup components, swap
// composurecdk versions) never force-replace the live zone. Replacing it
// would rotate the registrar-facing NS records — the one expensive thing in
// this stack. Records intentionally get path-derived IDs; recreating them is
// cheap.
const HOSTED_ZONE_LOGICAL_ID = "HostedZone";

// 90 days is shorter than the package default of 731 days, but ample audit
// runway for a personal blog and well below the threshold where stored log
// volume meaningfully shows up against the budget alarm.
const LOG_BUCKET_LIFECYCLE_RULES = [{ expiration: Duration.days(90) }];

// Self-hosted fonts: content-hashed by the site build, so served as immutable.
// The main deployment excludes exactly what fontsDeploy owns.
const FONTS_DIR = "fonts";
const FONT_GLOB = "*.woff2";
const FONT_FILES = `${FONTS_DIR}/${FONT_GLOB}`;

export interface SystemStacks {
  /** Route 53 hosted zone + records. Region is cosmetic — Route 53 is global. */
  readonly dnsStack: Stack;
  /** SNS topic shared by every us-east-1 alarm. No downstream deps to avoid cycles. */
  readonly usEast1AlertsStack: Stack;
  /** ACM certificate. Must be `us-east-1` for CloudFront-attached certificates. */
  readonly certStack: Stack;
  /** S3 bucket, CloudFront distribution, bucket deployment, Route 53 health check, site-region alarms. */
  readonly siteStack: Stack;
  /**
   * Alarms whose underlying CloudWatch metrics emit only in `us-east-1`:
   * CloudFront distribution metrics and AWS/Route53 health-check metrics.
   */
  readonly cdnAlarmsStack: Stack;
}

const topicArnOutput = (refName: "usEast1Alerts" | "siteAlerts", role: string) => ({
  value: ref<TopicBuilderResult>(refName)
    .get("topic")
    .map((t) => t.topicArn),
  description: `Subscribe here to receive ${role}.`,
  scope: refName,
});

export interface SystemOptions {
  /** Apex domain — e.g. `ukehoot.net`. `www.{domain}` is computed from it. */
  readonly domain: string;
  /** Directory whose contents are uploaded to the site bucket. */
  readonly siteContentPath: string;
  /** Email address subscribed to both alarm topics. */
  readonly alertEmail: string;
}

/**
 * Wires the multi-stack system using composureCDK's `compose()` builder.
 *
 * The pattern in three parts:
 *
 *  1. **Builders block** — first arg of `compose()`. Each key is a builder
 *     (e.g. `cert`, `cdn`). Use `ref<T>("name")` to refer to another builder's
 *     result lazily; the value is resolved at build time once that builder has
 *     run, so cross-references don't need to be ordered manually.
 *  2. **Dependency block** — second arg of `compose()`. Lists which other
 *     builders each one depends on. composureCDK uses this to topologically
 *     order builds and to attach cross-stack references when a dependency
 *     lives in a different stack.
 *  3. **`.withStacks()` + `.afterBuild()`** — `withStacks()` routes each
 *     builder to a specific Stack (used here to keep the cross-region graph
 *     acyclic). `afterBuild()` runs after every builder has produced its
 *     result and is the place to register stack outputs, override CFN logical
 *     IDs, and do cross-cutting wiring like alarm-action policies.
 *
 * Cross-region note: alarms can only target same-region SNS topics, and
 * CloudFront/Route53 metrics only emit in `us-east-1`. The `usEast1Alerts`
 * topic stack stands alone (no downstream deps) so every us-east-1 stack
 * can target it without creating a cycle.
 */
export function createSystem(stacks: SystemStacks, options: SystemOptions) {
  const { dnsStack, usEast1AlertsStack, certStack, siteStack, cdnAlarmsStack } = stacks;
  const { domain, siteContentPath, alertEmail } = options;
  const www = `www.${domain}`;
  // The topics' own delivery-failure alarms are off: alarmActionsPolicy would
  // route them back to the failing topic, and with a single email subscriber
  // there is nowhere else for them to go.
  const alertTopic = (displayName: string) =>
    createTopicBuilder()
      .displayName(displayName)
      .addSubscription("email", new EmailSubscription(alertEmail))
      .recommendedAlarms(false);
  const redirects = loadRedirects();

  const redirectKvs = new KeyValueStore(siteStack, "RedirectKvs", {
    keyValueStoreName: `${siteStack.stackName}-redirects`,
    comment: "Old Tumblr-URL to new path map for the redirect viewer-request function",
    source: ImportSource.fromInline(buildKvsImportData(redirects)),
  });

  // Replaces the managed SecurityHeadersPolicy, repeating its headers, to tell
  // browsers to revalidate anything S3 gives no Cache-Control (pages, images,
  // the 404 page) instead of guessing how long to keep it. Unlike S3 metadata
  // it reaches browsers only, so CloudFront's own edge TTL is unchanged, and
  // unlike a viewer-response function it also runs on the 404 page.
  // override: false keeps the fonts' immutable header from S3.
  const responseHeadersPolicy = new ResponseHeadersPolicy(siteStack, "ResponseHeaders", {
    comment: "Security headers + Cache-Control where the origin sets none",
    securityHeadersBehavior: {
      strictTransportSecurity: { accessControlMaxAge: Duration.days(365), override: false },
      contentTypeOptions: { override: false },
      frameOptions: { frameOption: HeadersFrameOption.SAMEORIGIN, override: false },
      referrerPolicy: {
        referrerPolicy: HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
        override: false,
      },
      xssProtection: { protection: true, modeBlock: true, override: false },
    },
    customHeadersBehavior: {
      customHeaders: [
        { header: "Cache-Control", value: "public, max-age=0, must-revalidate", override: false },
      ],
    },
  });

  const hostedZone = ref<HostedZoneBuilderResult>("zone").get("hostedZone");
  const bucket = ref<BucketBuilderResult>("bucket").get("bucket");
  const distribution = ref<DistributionBuilderResult>("cdn").get("distribution");
  const certificate = ref<CertificateBuilderResult>("cert").get("certificate");

  const cdnAliasTarget = cloudfrontAliasTarget(distribution);
  const aliasSpecs: readonly RecordSpec[] = [
    ALIAS("@", cdnAliasTarget),
    ALIAS("@", cdnAliasTarget, { ipv6: true }),
    ALIAS("www", cdnAliasTarget),
    ALIAS("www", cdnAliasTarget, { ipv6: true }),
  ];

  return compose(
    {
      // DNS. Query logging stays off (the builder default): its log group must
      // live in us-east-1 and this zone deploys in eu-west-2.
      zone: createHostedZoneBuilder().zoneName(domain),
      records: zoneRecords(ZONE_RECORDS).zone(hostedZone),
      // Routed to siteStack in withStacks() so the stack graph stays acyclic.
      aliasRecords: zoneRecords(aliasSpecs).zone(hostedZone),

      // Cert (depends on zone for DNS validation)
      cert: createCertificateBuilder()
        .domainName(domain)
        .subjectAlternativeNames([www])
        .validationZone(hostedZone),

      // CloudWatch alarms can only target same-region SNS topics, so one topic per region.
      usEast1Alerts: alertTopic(`${domain} us-east-1 alerts`),
      siteAlerts: alertTopic(`${domain} site alerts`),

      // Notifies usEast1Alerts at AWS-recommended thresholds (80% actual, 100%
      // forecasted). The builder adds the budgets.amazonaws.com:Publish grant
      // to the topic's own access policy (no separate TopicPolicy), distinct
      // from the alarmActionsPolicy wired in the afterBuild block below.
      // Budgets are account-wide. 10 USD covers the site's steady-state
      // CloudFront + Route 53 + S3 plus the ukehoot-mailer workload that shares
      // this account (SES receiving, its intake Lambda, DynamoDB, and Bedrock
      // usage); raise it if you add anything ongoing.
      budget: createBudgetBuilder()
        .budgetName(`${domain}-monthly`)
        .limit({ amount: 10, unit: "USD" })
        .withRecommendedThresholds({ sns: ref<TopicBuilderResult>("usEast1Alerts").get("topic") })
        .recommendedAlarms(false),

      // Site. The bucket defaults that rollback and security rely on (versioning,
      // RETAIN, block public access, SSL only, access logging, multipart abort)
      // are pinned in test/app.test.ts. Only retention is tightened here, to
      // suit a personal blog.
      bucket: createBucketBuilder()
        .serverAccessLogs({
          prefix: "logs/",
          configure: (sub) => sub.lifecycleRules(LOG_BUCKET_LIFECYCLE_RULES),
        })
        .lifecycleRules([{ noncurrentVersionExpiration: Duration.days(30) }]),
      cdn: createDistributionBuilder()
        .comment(domain)
        .domainNames([domain, www])
        .certificate(certificate)
        .defaultRootObject("index.html")
        .priceClass(PriceClass.PRICE_CLASS_100)
        .accessLogs({
          prefix: "logs/",
          configure: (sub) => sub.lifecycleRules(LOG_BUCKET_LIFECYCLE_RULES),
        })
        .origin(bucket.map((b) => S3BucketOrigin.withOriginAccessControl(b)))
        .defaultBehavior({
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          responseHeadersPolicy,
          functions: [
            {
              eventType: FunctionEventType.VIEWER_REQUEST,
              functionName: `${siteStack.stackName}-redirect`,
              runtime: FunctionRuntime.JS_2_0,
              keyValueStore: redirectKvs,
              code: FunctionCode.fromInline(buildRedirectFunctionCode(domain)),
              comment: "www to apex 301 + KVS-backed old-URL redirect map",
            },
            {
              eventType: FunctionEventType.VIEWER_RESPONSE,
              functionName: `${siteStack.stackName}-cache-control`,
              runtime: FunctionRuntime.JS_2_0,
              code: FunctionCode.fromInline(buildCacheControlFunctionCode()),
              comment: "One-day browser Cache-Control on images and other media",
            },
          ],
        })
        .errorResponses([
          {
            httpStatus: 403,
            responseHttpStatus: 404,
            responsePagePath: "/404.html",
            ttl: Duration.seconds(60),
          },
          {
            httpStatus: 404,
            responseHttpStatus: 404,
            responsePagePath: "/404.html",
            ttl: Duration.seconds(60),
          },
        ])
        // CloudFront metrics only emit in us-east-1; alarms must live there too.
        .recommendedAlarms(false),
      cdnAlarms: createCloudFrontAlarmBuilder().distribution(ref<DistributionBuilderResult>("cdn")),

      // Route 53 health check on the public apex. Health checks are global
      // resources so the construct can live in any region; we co-locate it
      // with the site for operational locality. AWS/Route53 metrics emit only
      // in us-east-1, so the recommended alarm is suppressed here and
      // re-created in cdnAlarmsStack via the standalone alarm builder.
      // Latency measurement is disabled: it is billed per health check and
      // nothing here consumes the per-region latency metrics. Checkers run in
      // three regions, the fewest Route 53 accepts, instead of all of them
      // (~1.4M requests a month, each a CloudFront Function run and a DNS query).
      healthCheck: createHealthCheckBuilder()
        .type(HealthCheckType.HTTPS)
        .fqdn(domain)
        .measureLatency(false)
        .regions(["us-east-1", "us-west-2", "eu-west-1"])
        .recommendedAlarms(false),
      healthCheckAlarms: createHealthCheckAlarmBuilder().healthCheck(
        ref<HealthCheckBuilderResult>("healthCheck"),
      ),

      // Excluding the fonts keeps this sync (and its prune) off them; they
      // belong to fontsDeploy below. Deploying after fontsDeploy means new HTML
      // never links to fonts that aren't uploaded yet. (fontsDeploy builds
      // first, so the deployments' shared handler uses its layer and log group.)
      deploy: dependsOn(
        createBucketDeploymentBuilder()
          .sources([Source.asset(siteContentPath, { exclude: [FONT_FILES] })])
          .destinationBucket(bucket)
          .distribution(distribution)
          .distributionPaths(["/*"])
          .exclude([FONT_FILES])
          .prune(true),
        {
          target: (r) => r.deployment,
          sources: [ref("fontsDeploy", (r: BucketDeploymentBuilderResult) => r.deployment)],
        },
      ),

      // Scoped to the fonts prefix so that, if it is ever removed, its delete
      // only clears that prefix. The woff2 filter leaves the licence texts to
      // the main deployment. No invalidation: a new font is a new URL.
      fontsDeploy: createBucketDeploymentBuilder()
        .sources([Source.asset(join(siteContentPath, FONTS_DIR))])
        .destinationBucket(bucket)
        .destinationKeyPrefix(`${FONTS_DIR}/`)
        .exclude(["*"])
        .include([FONT_GLOB])
        .contentType("font/woff2")
        .cacheControl([
          CacheControl.setPublic(),
          CacheControl.maxAge(Duration.days(365)),
          CacheControl.immutable(),
        ])
        .prune(true),
    },
    {
      zone: [],
      records: ["zone"],
      aliasRecords: ["zone", "cdn"],
      cert: ["zone"],
      usEast1Alerts: [],
      siteAlerts: [],
      budget: ["usEast1Alerts"],
      bucket: [],
      cdn: ["bucket", "cert"],
      cdnAlarms: ["cdn"],
      healthCheck: [],
      healthCheckAlarms: ["healthCheck"],
      deploy: ["bucket", "cdn", "fontsDeploy"],
      fontsDeploy: ["bucket"],
    },
  )
    .withStacks({
      zone: dnsStack,
      records: dnsStack,
      aliasRecords: siteStack,
      cert: certStack,
      usEast1Alerts: usEast1AlertsStack,
      siteAlerts: siteStack,
      budget: usEast1AlertsStack,
      bucket: siteStack,
      cdn: siteStack,
      cdnAlarms: cdnAlarmsStack,
      healthCheck: siteStack,
      healthCheckAlarms: cdnAlarmsStack,
      deploy: siteStack,
      fontsDeploy: siteStack,
    })
    .afterBuild(
      outputs({
        NameServers: {
          value: hostedZone.map((z) => Fn.join(",", z.hostedZoneNameServers ?? [])),
          description: "Set these as the NS records at the domain registrar to delegate the zone.",
          scope: "zone",
        },
        DistributionDomainName: {
          value: distribution.map((d) => d.distributionDomainName),
          description: "CloudFront distribution domain (for manual CNAME checks).",
          scope: "cdn",
        },
        SiteBucketName: {
          value: bucket.map((b) => b.bucketName),
          description: "S3 bucket backing the distribution.",
          scope: "bucket",
        },
        UsEast1AlertsTopicArn: topicArnOutput(
          "usEast1Alerts",
          "alarm notifications from every us-east-1 stack",
        ),
        SiteAlertsTopicArn: topicArnOutput("siteAlerts", "site-stack alarm notifications"),
      }),
    )
    .afterBuild((_scope, _id, { zone }) => {
      (zone.hostedZone.node.defaultChild as CfnResource).overrideLogicalId(HOSTED_ZONE_LOGICAL_ID);
    })
    .afterBuild((_scope, _id, results) => {
      const usEast1Action = new SnsAction(results.usEast1Alerts.topic);
      alarmActionsPolicy(usEast1AlertsStack, { defaults: { alarmActions: [usEast1Action] } });
      alarmActionsPolicy(certStack, { defaults: { alarmActions: [usEast1Action] } });
      alarmActionsPolicy(cdnAlarmsStack, { defaults: { alarmActions: [usEast1Action] } });
      alarmActionsPolicy(siteStack, {
        defaults: { alarmActions: [new SnsAction(results.siteAlerts.topic)] },
      });
    });
}
