# `@ukehoot-net/cdk`

AWS CDK app that owns the domain, DNS, certificate, CDN, S3 bucket, alarms,
and CI deploy role for [ukehoot.net](https://ukehoot.net/).

Built with [composureCDK](https://github.com/laazyj/composureCDK): the five
application stacks are wired declaratively as one composed system in
[`src/system.ts`](./src/system.ts) and deploy together with
`npm run cdk:deploy`. The docblock on `createSystem()` walks through the three
moving parts (the builder block, the dependency block, and the
`withStacks` / `afterBuild` wiring).

## File map

| File                                                                 | Role                                                                                                                                                              |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/app.ts`](./src/app.ts)                                         | Entry point. Builds the `App`, the five application stacks, and the standalone CI OIDC stack. `CONFIG` holds domain and region; installs the ASCII text policy.   |
| [`src/system.ts`](./src/system.ts)                                   | The composition root — the `compose(...)` call that wires every builder.                                                                                          |
| [`src/stacks/ci-oidc-stack.ts`](./src/stacks/ci-oidc-stack.ts)       | Standalone OIDC provider + the CI roles (`GitHubActionsDeployRole`, `GitHubActionsDiffRole`) assumed by `.github/workflows/`.                                     |
| [`src/viewer-request-function.ts`](./src/viewer-request-function.ts) | The CloudFront viewer-request function source: `www`→apex + KVS-backed Tumblr-URL 301s + `/consent` cookie. Only the backticked string ships to the edge.         |
| [`src/cache-control-function.ts`](./src/cache-control-function.ts)   | The CloudFront viewer-response function source: a one-day browser `Cache-Control` on images and other media.                                                      |
| [`src/redirects.ts`](./src/redirects.ts)                             | Synth-time loader and validator for `redirects.json`. Not deployed to CloudFront.                                                                                 |
| [`src/zone-records.ts`](./src/zone-records.ts)                       | DNS records for the zone (Livemail mail/DKIM, MX, SPF/DMARC). Apex and `www` ALIASes are added in `system.ts` because they depend on the CloudFront distribution. |
| [`redirects.json`](./redirects.json)                                 | Map of legacy Tumblr URL paths → new paths. Compiled into a CloudFront KeyValueStore at synth time after validation by `src/redirects.ts`.                        |
| [`scripts/`](./scripts/)                                             | Post-deploy operational scripts: smoke test, redirect verification, IndexNow ping.                                                                                |
| [`test/`](./test/)                                                   | Vitest snapshot tests + functional assertions. Snapshots are committed and reviewed in PRs.                                                                       |

## Stack architecture

```
Cross-region edges (auto-wired by `crossRegionReferences: true`):

  DnsStack    (eu-west-2) ── DNS validation ──▶ CertStack       (us-east-1)
  CertStack   (us-east-1) ── certificate ARN ─▶ SiteStack       (eu-west-2)
  SiteStack   (eu-west-2) ── distribution id ─▶ CdnAlarmsStack  (us-east-1)

Same-region edges (us-east-1):

  UsEast1AlertsStack ── alarm actions ──▶ CertStack, CdnAlarmsStack

Standalone (no edges to the application stacks):

  CiOidcStack
```

The CDK app is a single top-level `compose()` routed across five application
stacks plus a standalone CI stack:

- **`UkehootNetDnsStack`** (`eu-west-2`) — Route 53 hosted zone + all non-apex
  DNS records (mail A records, Livemail DKIM CNAMEs, MX, SPF/DMARC TXT). Route
  53 is a global service; the region choice is cosmetic.
- **`UkehootNetCertStack`** (`us-east-1`) — ACM certificate for apex + `www`,
  DNS-validated against the hosted zone. `us-east-1` is an AWS requirement for
  certificates attached to CloudFront.
- **`UkehootNetSiteStack`** (`eu-west-2`) — S3 bucket, CloudFront distribution,
  CloudFront Function (`www`→apex + Tumblr-URL 301s via a KeyValueStore, and
  the `/consent` cookie),
  bucket deployment of the Eleventy output, apex/`www` alias records, and
  the Route 53 health check.
- **`UkehootNetUsEast1AlertsStack`** (`us-east-1`) — the SNS topic every alarm
  notifies (cert, CloudFront, health check; all us-east-1 metrics), routed
  app-wide by one `alarmActionsPolicy` in `buildApp()`, plus the monthly Budget. No
  downstream deps so any us-east-1 stack can target it without creating a cycle.
- **`UkehootNetCdnAlarmsStack`** (`us-east-1`) — CloudFront and Route 53
  health-check CloudWatch alarms. Both metric streams emit only in `us-east-1`,
  so the alarms must live there too. Kept separate from the cert stack to avoid
  a `cdn ↔ cert` cycle.
- **`UkehootNetCiOidcStack`** (`eu-west-2`) — GitHub OIDC provider and the
  CI roles (`GitHubActionsDeployRole`, `GitHubActionsDiffRole`). Standalone;
  deployed only from a workstation, never by CI.

Every stack opts in to `crossRegionReferences: true`, which lets CDK
auto-generate the SSM-parameter + custom-resource plumbing for cross-region
edges. Deployment order is inferred from the references, so no `addDependency`
calls are needed.

## Browser caching

Only the self-hosted fonts carry a `Cache-Control` in S3 (immutable; see
"Fonts" in the [site README](../site/README.md)). The distribution's response
headers policy (`system.ts`) gives every other response, the 404 page included,
`public, max-age=0, must-revalidate`, so browsers revalidate on each visit (a
cheap 304) and a deploy shows straight away. That policy also carries the
security headers of the AWS-managed `SecurityHeadersPolicy` it replaces.

## CDK scripts

Run from the repo root (each `cdk:*` script runs the cdk build + site build
first via Nx's task graph):

- `npm run cdk:synth` — render CloudFormation for all stacks.
- `npm run cdk:diff` — preview changes for all stacks.
- `npm run cdk:deploy` — deploy the five application stacks (not
  `UkehootNetCiOidcStack`, which is deployed by hand; see
  [CI bootstrap](#ci-bootstrap-one-time)). Review the per-stack snapshot diffs
  under `test/__snapshots__/` first.
- `npm run cdk:deploy:stack -- <StackName>` — escape hatch for a single stack
  (e.g. `npm run cdk:deploy:stack -- UkehootNetSiteStack`).

## Post-deploy / one-off scripts

```sh
npm run site:smoke              # post-deploy smoke (homepage, feed, sitemap, sample, 404, www→apex, caching)
npm run site:check-redirects    # validate live 301s match redirects.json
npm run indexnow:ping           # notify search engines of fresh content
```

CI runs all three after every deploy. They're exposed as root scripts for
ad-hoc runs.

Environment variables (each script reads its own subset; missing values fall
back to sensible defaults except where noted):

| Variable            | Used by                          | Default               | Purpose                                                                                       |
| ------------------- | -------------------------------- | --------------------- | --------------------------------------------------------------------------------------------- |
| `BASE_URL`          | smoke, check-redirects, indexnow | `https://ukehoot.net` | Origin under test.                                                                            |
| `EXPECTED_SHA`      | smoke                            | _unset_               | If set, smoke asserts `<meta name="build-sha">` matches; CI sets this to `${{ github.sha }}`. |
| `SMOKE_RETRIES`     | smoke                            | `6`                   | Per-URL retry count for transient failures.                                                   |
| `SMOKE_RETRY_MS`    | smoke                            | `5000`                | Delay between retries in milliseconds.                                                        |
| `SMOKE_SAMPLE`      | smoke                            | `10`                  | Number of randomly-sampled sitemap URLs to probe (`0` disables).                              |
| `SMOKE_CONCURRENCY` | smoke                            | `5`                   | Parallel HTTP fetches for the sample.                                                         |
| `CHECK_TARGET`      | check-redirects                  | _unset_               | When `1`, also follows the redirect target and asserts it returns `200`.                      |
| `CONCURRENCY`       | check-redirects                  | `10`                  | Parallel HTTP fetches.                                                                        |
| `INDEXNOW_KEY`      | indexnow                         | **required**          | Domain-ownership key matching `packages/site/static/<key>.txt`.                               |

`redirects.json` is committed and derived from each post's `originalUrl`
frontmatter; the Tumblr importer in `packages/site/scripts/import-tumblr.mjs`
populated it during migration. Run `site:check-redirects` after a deploy
(or against any `BASE_URL`) to confirm CloudFront returns the expected 301s.

## Deploying

Pushes to `main` deploy automatically — see
[Continuous deployment](#continuous-deployment) below. The manual flow here is
the fallback for emergencies or first-time bootstrap.

The CDK app uses the standard `CDK_DEFAULT_ACCOUNT` / `CDK_DEFAULT_REGION`
environment variables, plus `ALERT_EMAIL` (the address subscribed to the
alarm topic — synth fails if it is unset). Authenticate with the target AWS
account first (e.g. `aws sso login --profile ukehoot.net`, then
`export AWS_PROFILE=ukehoot.net` for the rest of the shell), then:

```sh
export ALERT_EMAIL=alert@jasonduffett.org
export GA_MEASUREMENT_ID=G-XXXXXXXXXX
npm run site:build   # build site content
npm run cdk:synth    # render CloudFormation
npm run cdk:diff     # preview changes
npm run cdk:deploy   # apply (application stacks; not the CI OIDC stack)
```

After the first deploy, AWS sends a confirmation email for the alarm topic.
Click its confirm link, as alerts only flow once the subscription is
`Confirmed`.

### Reviewing infra changes

[`test/app.test.ts`](./test/app.test.ts) snapshots the synthesised
CloudFormation for every stack. Any change that affects the templates
(DNS records, alarm thresholds, distribution config) shows up in the snapshot
diff in the PR. If you intend the change, regenerate with
`npm run test:update`. If you don't, you have a regression.

### Template text is ASCII only

CloudFormation stores template text as ASCII and transliterates anything else
to `?` at deploy time, silently. The deployed template then stops matching the
synthesised one, so `cdk diff` reports a change on every run and each deploy
rewrites the same fields, on a stack nobody touched.

`buildApp()` installs composureCDK's `templateTextPolicy` to catch that at
synth. Put an em-dash or a curly quote in a stack description, an alarm
description, a CloudFront function comment (and so on) and `npm test` fails,
naming the construct and the field. Rewrite the text in ASCII rather than
suppressing it.

The policy checks only the fields in its built-in registry. A resource type or
field outside it goes unchecked.

So [`test/app.test.ts`](./test/app.test.ts) also asserts that every synthesised
template is ASCII-only. That needs no registry and covers every field, which
makes it the backstop. The policy earns its place by failing `cdk synth` with
the construct path and field named, rather than pointing at a template full of
JSON.

### First-time setup

A new AWS account needs `cdk bootstrap` run once per region the app deploys
into. This app spans two regions, so bootstrap both:

```sh
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
npx cdk bootstrap aws://$ACCOUNT/eu-west-2   # DNS + Site stacks
npx cdk bootstrap aws://$ACCOUNT/us-east-1   # Cert + alarm stacks (CloudFront requirement)
```

For the very first deploy, deploy the DNS stack alone first so you can read
its nameservers before delegating:

```sh
npm run cdk:deploy:stack -- UkehootNetDnsStack
```

Then proceed with [Domain delegation](#domain-delegation) below before
deploying the remaining stacks (the certificate's DNS validation succeeds
automatically once delegation lands).

## Continuous deployment

`main` auto-deploys via GitHub Actions:

- **`.github/workflows/pr.yml`** — runs on every PR: lint, format, build,
  test, plus `cdk diff` posted as a comment so infra changes are visible at
  review time. The diff builds the site with the base commit's SHA
  (`BUILD_SHA`), so a PR that doesn't touch the site shows no site change.
- **`.github/workflows/deploy.yml`** — runs on push to `main`, as two jobs. A
  failure on any step fails the workflow; GitHub emails the repo owner by default.
  - `build` runs the full verify, which includes a fresh site build (with
    `GITHUB_SHA` baked into a `<meta name="build-sha">` tag), and has no
    credentials. It passes on only the built site.
  - `deploy` runs in the `production` environment once `build` passes: `cdk deploy`
    of the application stacks, the post-deploy smoke test, the redirect
    compatibility check and the IndexNow ping. It can reach AWS, so it installs and
    runs only this package (the comments in the file say why).

Merging to `main` releases it, including the Dependabot updates DependaBuddy merges.
To hold a release, hold the merge. Deploys run one at a time, and GitHub keeps only
the newest of those queued, so after several merges one deploy can release them all.

Both workflows authenticate to AWS via OpenID Connect — there are no
long-lived AWS keys in GitHub. The OIDC provider and the deploy role are
managed as a CDK stack (`UkehootNetCiOidcStack`) so the trust policy lives in
source control. Third-party action versions are pinned to commit SHAs (with
`# vX.Y.Z` comments that Dependabot can read) so a tag rewrite upstream
cannot silently change what runs in CI.

### CI bootstrap (one-time)

After the standard `cdk bootstrap` in [First-time setup](#first-time-setup),
create the **`production` environment** in GitHub (Settings → Environments)
with deployment branches limited to `main` (this is what stops other branches
deploying, so never loosen it) and no required reviewers (merging is the approval).
Do this before deploying the OIDC stack: the deploy role trusts any job that names
this environment, and GitHub creates an unprotected one the first time a workflow
names it.

Then deploy the OIDC stack locally:

```sh
ALERT_EMAIL=alert@jasonduffett.org npm run cdk:deploy:stack -- UkehootNetCiOidcStack
```

The stack outputs `GitHubActionsDeployRoleArn` and `GitHubActionsDiffRoleArn`.
CI never deploys this stack (it holds CI's own trust policy), so rerun this
command by hand whenever `src/stacks/ci-oidc-stack.ts` changes. Configure
GitHub:

- **`production` environment secrets** (Settings → Environments → production), so
  only deploy jobs on `main` can read them:
  - `AWS_DEPLOY_ROLE_ARN` — the `GitHubActionsDeployRoleArn` stack output.
  - `INDEXNOW_KEY` — the IndexNow key (matches `packages/site/static/<key>.txt`).
- **Repository secrets** (Settings → Secrets and variables → Actions → Secrets),
  which `pr.yml` needs too:
  - `AWS_DIFF_ROLE_ARN` — the `GitHubActionsDiffRoleArn` stack output.
  - `ALERT_EMAIL` — same address used for the alarm topic.
- **Repository variables** (same page → Variables tab):
  - `GA_MEASUREMENT_ID` — `G-XXXXXXXXXX` (public; not a secret).
- **Branch protection on `main`** (Settings → Branches): require a pull
  request before merging and require the `verify` and `cdk diff` status
  checks to pass. Nothing else gates a release, so never loosen this either.

There are two roles, one per trust level, and each trusts one exact subject
claim:

- `GitHubActionsDeployRole` trusts only `repo:laazyj/ukehoot.net:environment:production`
  and may assume CDK's deploy, publishing and lookup roles. Only `deploy.yml`'s
  `deploy` job uses it, running in that environment. Trusting the environment rather
  than the `main` branch keeps out any other job that runs on `main`, whatever
  token it can mint.
- `GitHubActionsDiffRole` trusts only `repo:laazyj/ukehoot.net:pull_request` and
  may assume only CDK's read-only lookup role. `pr.yml` uses it, with a
  template-only diff (a change-set diff needs the deploy role).

PR jobs run unreviewed code: the PR's own copy of `pr.yml` (so the author gate
on `cdk diff` is not a boundary), its build, and its dependencies' install
scripts. So never give the PR subject anything that can write. Other repos mint
tokens under their own subject, and GitHub gives fork PRs no OIDC token.
`test/app.test.ts` pins both policies exactly.

## Domain delegation

To delegate the zone to Route 53, point the domain's NS records at the
hosted-zone name servers:

1. Read the new name servers from the stack output:

   ```sh
   aws cloudformation describe-stacks \
     --stack-name UkehootNetDnsStack \
     --query "Stacks[0].Outputs[?OutputKey=='NameServers'].OutputValue" \
     --output text
   ```

2. At the registrar, replace the existing NS records with the four AWS NS
   hostnames from step 1 (no trailing dot).

3. Wait for propagation (typically minutes; up to a couple of hours). Verify with:

   ```sh
   dig +trace @1.1.1.1 ukehoot.net NS    # bottom should show the AWS nameservers
   ```

4. Smoke-test the live site once delegation has propagated:

   ```sh
   curl -I https://ukehoot.net/
   curl -I https://www.ukehoot.net/             # 301 → apex
   dig MX ukehoot.net                           # mail still resolves to mailserver.livemail.co.uk
   dig TXT livemail1._domainkey.ukehoot.net     # DKIM points at the Livemail mailbox
   ```

## Tests

```sh
npx nx run @ukehoot-net/cdk:test
```

Four test files:

- [`test/app.test.ts`](./test/app.test.ts) — synthesises every stack, snapshots
  the CloudFormation, and adds functional assertions for invariants that must
  hold regardless of refactors (certificate SANs, budget limit, alarm coverage,
  exact CI role trust and permissions, and that CI's deploy leaves out the OIDC
  stack).
- [`test/redirects.test.ts`](./test/redirects.test.ts) — validates the shape of
  [`redirects.json`](./redirects.json) at build time, so bad data fails the
  test rather than reaching the deployed CloudFront Function (which has a
  sub-millisecond CPU budget per request).
- [`test/viewer-request-function.test.ts`](./test/viewer-request-function.test.ts) and
  [`test/cache-control-function.test.ts`](./test/cache-control-function.test.ts)
  run the exact source that ships to CloudFront.

After intentional infra changes, regenerate snapshots with
`npx nx run @ukehoot-net/cdk:test -- -u`.

## Linting and formatting

Inherits the root ESLint and Prettier configs. Run `npm run lint` /
`npm run format:check` from the repo root.

## See also

- [Top-level README](../../README.md) — repo overview.
- [`@ukehoot-net/site`](../site/README.md) — the Eleventy site this CDK app
  hosts.
- [composureCDK](https://github.com/laazyj/composureCDK) — the framework used
  here.
