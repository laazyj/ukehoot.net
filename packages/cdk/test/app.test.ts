import { type App, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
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

const stackTemplate = (app: App, name: (typeof STACK_NAMES)[number]) => {
  const child = app.node.findChild(name);
  if (!Stack.isStack(child)) throw new Error(`${name} is not a Stack`);
  return Template.fromStack(child);
};

describe("app synthesis", () => {
  let app: App;
  let templates: Record<(typeof STACK_NAMES)[number], unknown>;

  beforeAll(() => {
    app = buildApp({
      account: "111111111111",
      siteContentPath: resolve(import.meta.dirname, "fixtures", "site"),
      alertEmail: "alerts@example.invalid",
    });
    templates = Object.fromEntries(
      STACK_NAMES.map((name) => [name, stackTemplate(app, name).toJSON()]),
    ) as typeof templates;
  });

  // One snapshot file per stack — keeps PR diffs scoped to the stacks that
  // actually changed instead of bundling all five into a single .snap file.
  // The template object is handed to the matcher directly so vitest's snapshot
  // serializer pipeline runs; CDK asset hashes are normalised to a stable
  // placeholder there (see vitest.setup.ts).
  it.each(STACK_NAMES)("%s matches snapshot", async (name) => {
    await expect(templates[name]).toMatchFileSnapshot(`./__snapshots__/${name}.snap`);
  });

  // Functional assertions sit alongside the snapshots for two reasons. (1) A
  // snapshot diff tells you "something changed" but not whether the change is
  // safe — the assertions below pin properties that *must* hold regardless of
  // refactors. (2) They also illustrate the kinds of checks worth writing
  // against composureCDK output beyond the synth snapshot.

  describe("ACM certificate", () => {
    it("covers apex and www", () => {
      stackTemplate(app, "UkehootNetCertStack").hasResourceProperties(
        "AWS::CertificateManager::Certificate",
        {
          DomainName: "ukehoot.net",
          SubjectAlternativeNames: ["www.ukehoot.net"],
        },
      );
    });
  });

  describe("budget", () => {
    it("limits monthly spend to 10 USD", () => {
      stackTemplate(app, "UkehootNetUsEast1AlertsStack").hasResourceProperties(
        "AWS::Budgets::Budget",
        {
          Budget: Match.objectLike({
            BudgetLimit: { Amount: 10, Unit: "USD" },
            BudgetType: "COST",
            TimeUnit: "MONTHLY",
          }),
        },
      );
    });

    it("lets AWS Budgets publish to the alerts topic", () => {
      const template = stackTemplate(app, "UkehootNetUsEast1AlertsStack");
      for (const Sid of ["AllowBudgetsPublish", "AllowPublishThroughSSLOnly"]) {
        template.hasResourceProperties("AWS::SNS::TopicPolicy", {
          PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Sid })]) },
        });
      }
    });
  });

  describe("health check", () => {
    it("limits checker regions to three, without paid latency measurement", () => {
      stackTemplate(app, "UkehootNetSiteStack").hasResourceProperties("AWS::Route53::HealthCheck", {
        HealthCheckConfig: Match.objectLike({
          MeasureLatency: false,
          Regions: ["us-east-1", "us-west-2", "eu-west-1"],
        }),
      });
    });
  });

  describe("browser caching", () => {
    // override must stay false to keep the fonts' immutable header (system.ts).
    it("adds a revalidate Cache-Control only where the origin sets none", () => {
      stackTemplate(app, "UkehootNetSiteStack").hasResourceProperties(
        "AWS::CloudFront::ResponseHeadersPolicy",
        {
          ResponseHeadersPolicyConfig: Match.objectLike({
            CustomHeadersConfig: {
              Items: [
                {
                  Header: "Cache-Control",
                  Value: "public, max-age=0, must-revalidate",
                  Override: false,
                },
              ],
            },
          }),
        },
      );
    });
  });

  describe("CDN alarms", () => {
    // Recommended-alarm coverage from composureCDK — if this drops to zero,
    // someone has flipped `recommendedAlarms(false)` on the cdn builder.
    it("creates multiple CloudWatch alarms in the edge region", () => {
      const template = stackTemplate(app, "UkehootNetCdnAlarmsStack");
      const alarmCount = Object.keys(template.findResources("AWS::CloudWatch::Alarm")).length;
      expect(alarmCount).toBeGreaterThanOrEqual(5);
    });
  });

  // The templateTextPolicy in buildApp() fails synth on the fields it can
  // reach, but it only knows registered resource types and cannot see nested
  // paths like `FunctionConfig.Comment`. Asserting over the whole template
  // needs no registry and covers every field, so it is the backstop that keeps
  // a deploy from silently rewriting text CloudFormation cannot store.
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
      const template = stackTemplate(app, "UkehootNetCiOidcStack");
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
