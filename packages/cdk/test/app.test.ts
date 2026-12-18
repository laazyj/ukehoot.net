import { type App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { CfnAlarm } from "aws-cdk-lib/aws-cloudwatch";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../src/app.js";

const STACK_NAMES = [
  "UkehootNetDnsStack",
  "UkehootNetUsEast1AlertsStack",
  "UkehootNetCertStack",
  "UkehootNetSiteStack",
  "UkehootNetCdnAlarmsStack",
  "UkehootNetCiOidcStack",
] as const;

const stackOf = (app: App, name: string) => {
  const child = app.node.findChild(name);
  if (!Stack.isStack(child)) throw new Error(`${name} is not a Stack`);
  return child;
};

type StackName = (typeof STACK_NAMES)[number];

// The CLI reads cdk.json's context; the tests must synthesize with the same.
const CDK_CONTEXT = (
  JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "cdk.json"), "utf8")) as {
    context: Record<string, unknown>;
  }
).context;

interface Resource {
  Type: string;
  Properties: Record<string, unknown>;
  DeletionPolicy?: string;
  UpdateReplacePolicy?: string;
}

interface DistributionConfig {
  Origins: { DomainName: { "Fn::GetAtt": [string, string] }; [key: string]: unknown }[];
  ViewerCertificate: Record<string, unknown>;
  DefaultCacheBehavior: { ResponseHeadersPolicyId: unknown };
}

describe("app synthesis", () => {
  let app: App;
  let templates: Record<StackName, Template>;

  beforeAll(() => {
    app = buildApp({
      account: "111111111111",
      siteContentPath: resolve(import.meta.dirname, "fixtures", "site"),
      alertEmail: "alerts@example.invalid",
      context: CDK_CONTEXT,
    });
    templates = Object.fromEntries(
      STACK_NAMES.map((name) => [name, Template.fromStack(stackOf(app, name))]),
    ) as typeof templates;
  });

  const resourceById = (name: string, logicalId: string) =>
    (templates[name as StackName].toJSON() as { Resources: Record<string, Resource> }).Resources[
      logicalId
    ];

  // The resources of one type in a stack, with their logical IDs, asserting
  // how many there are, so a duplicate or a missing resource fails rather than
  // passing a loose match.
  const resourcesOf = (name: StackName, type: string, count: number) => {
    const found = Object.entries(templates[name].findResources(type)) as [string, Resource][];
    expect(found).toHaveLength(count);
    return found;
  };
  const onlyOne = (name: StackName, type: string) => resourcesOf(name, type, 1)[0];

  const distributionConfig = () =>
    onlyOne("UkehootNetSiteStack", "AWS::CloudFront::Distribution")[1].Properties
      .DistributionConfig as DistributionConfig;

  // One snapshot file per stack, so PR diffs stay scoped to the stacks that
  // actually changed. The template object is handed to the matcher directly so
  // vitest's snapshot serializer pipeline runs; CDK asset hashes are
  // normalised to a stable placeholder there (see vitest.setup.ts).
  it.each(STACK_NAMES)("%s matches snapshot", async (name) => {
    await expect(templates[name].toJSON()).toMatchFileSnapshot(`./__snapshots__/${name}.snap`);
  });

  // A snapshot diff shows that something changed, not whether the change is
  // safe. The assertions below pin, exactly, what must hold whatever the
  // refactor.

  // Read from the one cached synth: Annotations.fromStack() re-synthesizes
  // the whole app for every stack.
  it.each(STACK_NAMES)("%s synthesizes with no warnings or errors", (name) => {
    const artifact = app.synth().getStackArtifact(stackOf(app, name).artifactId);
    const problems = artifact.messages
      .filter(({ level }) => (level as string) !== "info")
      .map(({ level, id, entry }) => `${level} ${id}: ${JSON.stringify(entry.data)}`);
    expect(problems).toEqual([]);
  });

  // Replacing or deleting the zone releases its NS set, and the site and mail
  // go dark until the registrar is re-delegated.
  it("keeps the hosted zone under its pinned logical ID, and retains it", () => {
    const [logicalId, zone] = onlyOne("UkehootNetDnsStack", "AWS::Route53::HostedZone");
    expect(logicalId).toEqual("HostedZone");
    const { DeletionPolicy, UpdateReplacePolicy } = zone;
    expect({ DeletionPolicy, UpdateReplacePolicy }).toEqual({
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
    });
  });

  describe("ACM certificate", () => {
    it("covers apex and www, validated by DNS", () => {
      const [, cert] = onlyOne("UkehootNetCertStack", "AWS::CertificateManager::Certificate");
      const { DomainName, SubjectAlternativeNames, ValidationMethod } = cert.Properties;
      expect({ DomainName, SubjectAlternativeNames, ValidationMethod }).toEqual({
        DomainName: "ukehoot.net",
        SubjectAlternativeNames: ["www.ukehoot.net"],
        ValidationMethod: "DNS",
      });
    });
  });

  describe("budget", () => {
    const alertsTopic = { Ref: expect.stringMatching(/^ukehootnetusEast1Alerts/) as unknown };
    const notify = (type: "ACTUAL" | "FORECASTED", threshold: number) => ({
      Notification: {
        ComparisonOperator: "GREATER_THAN",
        NotificationType: type,
        Threshold: threshold,
        ThresholdType: "PERCENTAGE",
      },
      Subscribers: [{ Address: alertsTopic, SubscriptionType: "SNS" }],
    });

    it("limits monthly spend to 10 USD, alerting at 80% actual and 100% forecast", () => {
      const [, budget] = onlyOne("UkehootNetUsEast1AlertsStack", "AWS::Budgets::Budget");
      expect(budget.Properties).toEqual({
        Budget: {
          BudgetLimit: { Amount: 10, Unit: "USD" },
          BudgetName: "ukehoot.net-monthly",
          BudgetType: "COST",
          TimeUnit: "MONTHLY",
        },
        NotificationsWithSubscribers: [notify("ACTUAL", 80), notify("FORECASTED", 100)],
      });
    });

    it("lets AWS Budgets publish to the alerts topic, over SSL only for everyone else", () => {
      const [, policy] = onlyOne("UkehootNetUsEast1AlertsStack", "AWS::SNS::TopicPolicy");
      expect(policy.Properties).toEqual({
        PolicyDocument: {
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "AllowPublishThroughSSLOnly",
              Action: "sns:Publish",
              Condition: { Bool: { "aws:SecureTransport": "false" } },
              Effect: "Deny",
              Principal: "*",
              Resource: alertsTopic,
            },
            {
              Sid: "AllowBudgetsPublish",
              Action: "SNS:Publish",
              Effect: "Allow",
              Principal: { Service: "budgets.amazonaws.com" },
              Resource: alertsTopic,
            },
          ],
        },
        Topics: [alertsTopic],
      });
    });
  });

  describe("health check", () => {
    it("checks the apex over HTTPS from three regions, without paid latency measurement", () => {
      const [, check] = onlyOne("UkehootNetSiteStack", "AWS::Route53::HealthCheck");
      expect(check.Properties).toEqual({
        HealthCheckConfig: {
          EnableSNI: true,
          FailureThreshold: 3,
          FullyQualifiedDomainName: "ukehoot.net",
          Inverted: false,
          MeasureLatency: false,
          Port: 443,
          Regions: ["us-east-1", "us-west-2", "eu-west-1"],
          RequestInterval: 30,
          ResourcePath: "",
          Type: "HTTPS",
        },
      });
    });
  });

  describe("buckets", () => {
    // The site bucket is the one the distribution's origin reads.
    const siteBucket = () => {
      const [logicalId] = distributionConfig().Origins[0].DomainName["Fn::GetAtt"];
      return resourceById("UkehootNetSiteStack", logicalId);
    };

    it("are retained, and block all public access", () => {
      for (const [, bucket] of resourcesOf("UkehootNetSiteStack", "AWS::S3::Bucket", 3)) {
        const { DeletionPolicy, UpdateReplacePolicy } = bucket;
        expect({ DeletionPolicy, UpdateReplacePolicy }).toEqual({
          DeletionPolicy: "Retain",
          UpdateReplacePolicy: "Retain",
        });
        expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        });
      }
    });

    it("refuse requests that don't use SSL", () => {
      const policies = resourcesOf("UkehootNetSiteStack", "AWS::S3::BucketPolicy", 3);
      for (const [, policy] of policies) {
        const { Bucket, PolicyDocument } = policy.Properties as {
          Bucket: { Ref: string };
          PolicyDocument: { Statement: unknown[] };
        };
        const arn = { "Fn::GetAtt": [Bucket.Ref, "Arn"] };
        expect(PolicyDocument.Statement[0]).toEqual({
          Action: "s3:*",
          Condition: { Bool: { "aws:SecureTransport": "false" } },
          Effect: "Deny",
          Principal: { AWS: "*" },
          Resource: [arn, { "Fn::Join": ["", [arn, "/*"]] }],
        });
      }
    });

    it("version the site, logging access and expiring old versions after 30 days", () => {
      const { Properties } = siteBucket();
      expect(Properties.VersioningConfiguration).toEqual({ Status: "Enabled" });
      expect(Properties.LoggingConfiguration).toEqual({
        DestinationBucketName: {
          Ref: expect.stringMatching(/^ukehootnetbucketAccessLogs/) as unknown,
        },
        LogFilePrefix: "logs/",
      });
      expect(Properties.LifecycleConfiguration).toEqual({
        Rules: [
          {
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
            Id: "AbortIncompleteMultipartUploadAfter7Days",
            Status: "Enabled",
          },
          { NoncurrentVersionExpiration: { NoncurrentDays: 30 }, Status: "Enabled" },
        ],
      });
    });
  });

  describe("distribution", () => {
    it("serves only TLS 1.2+ over SNI", () => {
      const { MinimumProtocolVersion, SslSupportMethod } = distributionConfig().ViewerCertificate;
      expect({ MinimumProtocolVersion, SslSupportMethod }).toEqual({
        MinimumProtocolVersion: "TLSv1.2_2021",
        SslSupportMethod: "sni-only",
      });
    });

    it("reads the bucket through origin access control, not an identity", () => {
      const [origin] = distributionConfig().Origins;
      expect(origin.S3OriginConfig).toEqual({ OriginAccessIdentity: "" });
      expect(origin.OriginAccessControlId).toEqual({
        "Fn::GetAtt": [expect.stringMatching(/S3OriginAccessControl/), "Id"],
      });
    });

    // Cache-Control's override must stay false to keep the fonts' immutable
    // header from S3 (system.ts).
    it("adds the security headers, and a revalidate Cache-Control where the origin sets none", () => {
      const [policyId, policy] = onlyOne(
        "UkehootNetSiteStack",
        "AWS::CloudFront::ResponseHeadersPolicy",
      );
      const { CustomHeadersConfig, SecurityHeadersConfig } = policy.Properties
        .ResponseHeadersPolicyConfig as Record<string, unknown>;
      expect(CustomHeadersConfig).toEqual({
        Items: [
          { Header: "Cache-Control", Value: "public, max-age=0, must-revalidate", Override: false },
        ],
      });
      expect(SecurityHeadersConfig).toEqual({
        ContentTypeOptions: { Override: true },
        FrameOptions: { FrameOption: "SAMEORIGIN", Override: false },
        ReferrerPolicy: { ReferrerPolicy: "strict-origin-when-cross-origin", Override: false },
        StrictTransportSecurity: { AccessControlMaxAgeSec: 31536000, Override: false },
        XSSProtection: { ModeBlock: true, Protection: true, Override: false },
      });
      expect(distributionConfig().DefaultCacheBehavior.ResponseHeadersPolicyId).toEqual({
        Ref: policyId,
      });
    });
  });

  describe("alarms", () => {
    // Every alarm in the app, named by its construct id (the component key
    // followed by the library's alarm name), with the template resource it
    // synthesizes to.
    const alarms = () =>
      app.node
        .findAll()
        .filter((c): c is CfnAlarm => c instanceof CfnAlarm)
        .map((alarm) => {
          const stack = Stack.of(alarm);
          const name = alarm.node.path
            .replace(`${stack.node.id}/ukehoot.net--`, "")
            .replace(/\/Resource$/, "");
          const resource = resourceById(stack.node.id, stack.getLogicalId(alarm));
          return { name, stack: stack.node.id, properties: resource.Properties };
        });

    it("are the ones expected, with their thresholds", () => {
      const pinned = Object.fromEntries(
        alarms().map(({ name, stack, properties: p }) => [
          name,
          {
            stack,
            metric: `${String(p.Namespace)} ${String(p.MetricName)}`,
            statistic: p.Statistic ?? p.ExtendedStatistic,
            period: p.Period,
            threshold: `${String(p.ComparisonOperator)} ${String(p.Threshold)}`,
            evaluation: `${String(p.DatapointsToAlarm)} of ${String(p.EvaluationPeriods)}`,
            missing: p.TreatMissingData,
          },
        ]),
      );
      const cdnAlarm = (metric: string, statistic: string, threshold: string, of: string) => ({
        stack: "UkehootNetCdnAlarmsStack",
        metric: `AWS/CloudFront ${metric}`,
        statistic,
        period: 60,
        threshold,
        evaluation: of,
        missing: "notBreaching",
      });
      const functionAlarms = (prefix: string) =>
        Object.fromEntries(
          (["ExecutionErrors", "ValidationErrors", "Throttles"] as const).map((kind) => [
            `cdnAlarms${prefix}${kind}Alarm`,
            cdnAlarm(`Function${kind}`, "Sum", "GreaterThanThreshold 0", "1 of 1"),
          ]),
        );
      expect(pinned).toEqual({
        certDaysToExpiryAlarm: {
          stack: "UkehootNetCertStack",
          metric: "AWS/CertificateManager DaysToExpiry",
          statistic: "Minimum",
          period: 86400,
          threshold: "LessThanOrEqualToThreshold 45",
          evaluation: "1 of 1",
          missing: "notBreaching",
        },
        cdnAlarmsErrorRateAlarm: cdnAlarm(
          "5xxErrorRate",
          "Average",
          "GreaterThanThreshold 5",
          "5 of 5",
        ),
        cdnAlarmsOriginLatencyAlarm: cdnAlarm(
          "OriginLatency",
          "p90",
          "GreaterThanThreshold 5000",
          "5 of 5",
        ),
        ...functionAlarms("DefaultBehaviorViewerRequest"),
        ...functionAlarms("DefaultBehaviorViewerResponse"),
        healthCheckAlarmsHealthCheckStatusAlarm: {
          stack: "UkehootNetCdnAlarmsStack",
          metric: "AWS/Route53 HealthCheckStatus",
          statistic: "Minimum",
          period: 60,
          threshold: "LessThanThreshold 1",
          evaluation: "1 of 1",
          missing: "breaching",
        },
      });
    });

    // An alarm with no actions notifies no one, so check every alarm in every
    // stack, however it is routed.
    it("all notify someone", () => {
      const all = alarms();
      expect(all.length).toBeGreaterThan(0);
      const silent = all
        .filter(({ properties }) => !(properties.AlarmActions as unknown[] | undefined)?.length)
        .map(({ name }) => name);
      expect(silent).toEqual([]);
    });
  });

  // Backstop for the templateTextPolicy in buildApp(), which checks only the
  // fields in its registry. See "Template text is ASCII only" in the README.
  it.each(STACK_NAMES)("%s is ASCII-only", (name) => {
    const rendered = JSON.stringify(templates[name]);
    const offenders = [...new Set(rendered)].filter((char) => (char.codePointAt(0) ?? 0) > 0x7f);
    expect(offenders).toEqual([]);
  });

  describe("CI OIDC", () => {
    // Exact matches on purpose: any widening of who may assume a CI role, or of
    // what it may do, must fail here and be argued for in review, not just show
    // up as a snapshot diff.
    const GITHUB = "token.actions.githubusercontent.com";
    const lookupRole = "arn:aws:iam::111111111111:role/cdk-hnb659fds-lookup-role-*";

    let roles: Record<string, { Properties: Record<string, unknown> }>;
    let providerRef: { Ref: string };

    beforeAll(() => {
      const template = templates.UkehootNetCiOidcStack;
      const providers = Object.keys(template.findResources("Custom::AWSCDKOpenIdConnectProvider"));
      expect(providers).toHaveLength(1);
      providerRef = { Ref: providers[0] };
      roles = template.findResources("AWS::IAM::Role") as typeof roles;
    });

    const roleNamed = (name: string) => {
      const matches = Object.values(roles).filter((r) => r.Properties.RoleName === name);
      expect(matches).toHaveLength(1);
      return matches[0].Properties;
    };

    const trustFor = (subject: string) => ({
      Version: "2012-10-17",
      Statement: [
        {
          Action: "sts:AssumeRoleWithWebIdentity",
          Effect: "Allow",
          Principal: { Federated: providerRef },
          Condition: {
            StringEquals: { [`${GITHUB}:aud`]: "sts.amazonaws.com" },
            StringLike: { [`${GITHUB}:sub`]: [subject] },
          },
        },
      ],
    });

    const assumeOnly = (policyName: string, resource: string | string[]) => [
      {
        PolicyName: policyName,
        PolicyDocument: {
          Version: "2012-10-17",
          Statement: [{ Action: "sts:AssumeRole", Effect: "Allow", Resource: resource }],
        },
      },
    ];

    it("lets only the production environment assume the deploy role", () => {
      const role = roleNamed("GitHubActionsDeployRole");
      expect(role.AssumeRolePolicyDocument).toEqual(
        trustFor("repo:laazyj/ukehoot.net:environment:production"),
      );
      expect(role.Policies).toEqual(
        assumeOnly("AssumeCdkBootstrapRoles", [
          "arn:aws:iam::111111111111:role/cdk-hnb659fds-deploy-role-*",
          "arn:aws:iam::111111111111:role/cdk-hnb659fds-file-publishing-role-*",
          "arn:aws:iam::111111111111:role/cdk-hnb659fds-image-publishing-role-*",
          lookupRole,
        ]),
      );
      expect(role.ManagedPolicyArns).toBeUndefined();
    });

    it("gives pull requests only the read-only lookup role", () => {
      const role = roleNamed("GitHubActionsDiffRole");
      expect(role.AssumeRolePolicyDocument).toEqual(
        trustFor("repo:laazyj/ukehoot.net:pull_request"),
      );
      expect(role.Policies).toEqual(assumeOnly("AssumeCdkLookupRole", lookupRole));
      expect(role.ManagedPolicyArns).toBeUndefined();
    });

    it("has no other role that GitHub can assume", () => {
      const federated = Object.values(roles)
        .filter((r) => JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes("Federated"))
        .map((r) => r.Properties.RoleName);
      expect(federated.sort()).toEqual(["GitHubActionsDeployRole", "GitHubActionsDiffRole"]);
    });

    // The pipeline's role must not redeploy its own trust policy, so the cdk
    // `deploy` script (what deploy.yml runs) names every stack except this one.
    it("leaves the CI stack out of the pipeline deploy", () => {
      const pkg = JSON.parse(
        readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8"),
      ) as { scripts: Record<string, string> };
      const [cmd, verb, ...stacks] = pkg.scripts.deploy.split(/\s+/);
      expect([cmd, verb]).toEqual(["cdk", "deploy"]);
      expect(stacks.sort()).toEqual(
        STACK_NAMES.filter((name) => name !== "UkehootNetCiOidcStack").sort(),
      );
      // Every stack in the app is accounted for, so a new one can't be left out
      // of the deploy without this test noticing.
      expect(
        app.node.children
          .filter((c) => c instanceof Stack)
          .map((s) => s.node.id)
          .sort(),
      ).toEqual([...STACK_NAMES].sort());
    });
  });
});
