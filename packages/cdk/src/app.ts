import { App, RemovalPolicies, Stack } from "aws-cdk-lib";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { templateTextPolicy } from "@composurecdk/cloudformation";
import { alarmActionsPolicy } from "@composurecdk/cloudwatch";
import { ref } from "@composurecdk/core";
import { type TopicBuilderResult, topicPolicyConflictPolicy } from "@composurecdk/sns";

import { loadRedirects } from "./redirects.js";
import { addCiOidc } from "./stacks/ci-oidc-stack.js";
import { createSystem } from "./system.js";

/**
 * Edit-points for forking this app to a different domain. Everything domain-
 * specific lives here; the rest of the code reads from the values passed
 * through `createSystem()`.
 *
 * `edgeRegion` is fixed to `us-east-1` because that's where ACM certificates
 * attached to CloudFront must live and where CloudFront/Route 53 metrics
 * emit. `primaryRegion` is otherwise free.
 */
const CONFIG = {
  domain: "ukehoot.net",
  primaryRegion: "eu-west-2",
  edgeRegion: "us-east-1",
} as const;

// The system's build id prefixes every construct path, so changing it moves
// (and replaces) every component. It is a constant, not CONFIG.domain: a
// fork that changes the domain must not also rename every resource.
const SYSTEM_ID = "ukehoot.net";

export interface BuildAppOptions {
  /** AWS account ID. `undefined` produces an env-agnostic synth (cdk's default). */
  readonly account: string | undefined;
  /** Directory whose contents are uploaded to the site bucket. */
  readonly siteContentPath: string;
  /** Email address subscribed to the alarm topic. */
  readonly alertEmail: string;
  /** CDK context. The CLI supplies `cdk.json`'s itself; tests pass it here. */
  readonly context?: Record<string, unknown>;
}

/**
 * Constructs the App + stacks but does not call `synth()`. Tests import this
 * to snapshot the same wiring CDK actually deploys.
 */
export function buildApp({ account, siteContentPath, alertEmail, context }: BuildAppOptions): App {
  const app = new App({ context });

  // CloudFormation cannot store non-ASCII template text and rewrites it on
  // deploy, leaving `cdk diff` permanently dirty. `throw` rather than
  // `sanitize`: fixing the source beats papering over it, and the estate is
  // small. See "Template text is ASCII only" in the README for what the
  // policy's registry covers and the test that backs it up.
  templateTextPolicy(app);

  // An SNS topic holds one access policy and each TopicPolicy replaces it
  // outright, so two policy resources on one topic silently race. Fail synth on
  // that, rather than find out when an alert never arrives.
  topicPolicyConflictPolicy(app);

  // Every alarm in every stack notifies the usEast1Alerts topic. All of them
  // watch us-east-1 metrics (ACM, CloudFront, Route 53 health checks); an
  // alarm added in another region fails synth, as an alarm can only notify a
  // topic in its own region. Give that region a topic and route by region then.
  alarmActionsPolicy(app, {
    defaults: {
      alarmActions: ref("usEast1Alerts", (r: TopicBuilderResult) => [new SnsAction(r.topic)]),
    },
  });

  // Both ends of a cross-region ref must opt in, so every stack sets the flag.
  const stackProps = (region: string) => ({
    env: { account, region },
    crossRegionReferences: true,
  });

  const dnsStack = new Stack(app, "UkehootNetDnsStack", {
    ...stackProps(CONFIG.primaryRegion),
    description: `DNS for ${CONFIG.domain} (Route 53 hosted zone + records).`,
  });
  // Deleting the zone would release its NS set, and the site and mail would
  // go dark until the registrar is re-delegated. Records are cheap to recreate.
  RemovalPolicies.of(dnsStack).retain({ applyToResourceTypes: ["AWS::Route53::HostedZone"] });

  // Dedicated topic stack so it has no downstream deps and every us-east-1
  // stack (cert, cdnAlarms, future) can target the same topic without cycles.
  const usEast1AlertsStack = new Stack(app, "UkehootNetUsEast1AlertsStack", {
    ...stackProps(CONFIG.edgeRegion),
    description: "Notification topic for us-east-1 alarms (cert + CloudFront).",
  });

  const certStack = new Stack(app, "UkehootNetCertStack", {
    ...stackProps(CONFIG.edgeRegion),
    description: `ACM certificate for ${CONFIG.domain}.`,
  });

  const siteStack = new Stack(app, "UkehootNetSiteStack", {
    ...stackProps(CONFIG.primaryRegion),
    description: `Static site for ${CONFIG.domain} (CloudFront + S3).`,
  });

  // Kept separate from certStack to avoid a cdn↔cert cycle (this stack reads
  // distribution id from siteStack, which depends on certStack). Logical id
  // retains the "CdnAlarms" name so the deployed stack isn't replaced.
  const cdnAlarmsStack = new Stack(app, "UkehootNetCdnAlarmsStack", {
    ...stackProps(CONFIG.edgeRegion),
    description: "CloudWatch alarms for site metrics that AWS only emits in us-east-1.",
  });

  // Standalone, and deployed only from a workstation: it holds CI's own trust
  // policy, so the pipeline leaves it out (see the cdk `deploy` script and its
  // test). No wiring through createSystem.
  const ciOidcStack = new Stack(app, "UkehootNetCiOidcStack", {
    ...stackProps(CONFIG.primaryRegion),
    description: "GitHub Actions OIDC provider + deploy and diff roles for laazyj/ukehoot.net.",
  });
  addCiOidc(ciOidcStack, { githubOwner: "laazyj", githubRepo: "ukehoot.net" });

  createSystem(
    { dnsStack, usEast1AlertsStack, certStack, siteStack, cdnAlarmsStack },
    { domain: CONFIG.domain, siteContentPath, alertEmail, redirects: loadRedirects() },
  ).build(app, SYSTEM_ID);

  return app;
}

// Synth only when invoked as the cdk app entry. Importing from tests doesn't
// trigger synth — keeps the wiring in one file without side-effecting on import.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const alertEmail = process.env.ALERT_EMAIL;
  if (!alertEmail) {
    throw new Error("ALERT_EMAIL is required, e.g. `export ALERT_EMAIL=you@example.com`.");
  }
  buildApp({
    account: process.env.CDK_DEFAULT_ACCOUNT,
    siteContentPath: resolve(import.meta.dirname, "..", "..", "site", "dist"),
    alertEmail,
  }).synth();
}
