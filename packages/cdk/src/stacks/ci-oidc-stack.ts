import { CfnOutput, type Stack } from "aws-cdk-lib";

import { createRoleBuilder, createStatementBuilder, githubActions } from "@composurecdk/iam";

export interface CiOidcOptions {
  readonly githubOwner: string;
  readonly githubRepo: string;
  readonly cdkBootstrapQualifier?: string;
}

const DEFAULT_CDK_QUALIFIER = "hnb659fds";

/**
 * Two roles, one per trust level:
 *
 * - `GitHubActionsDeployRole` deploys. Only jobs in the `production` GitHub
 *   environment (limited to `main`: merged, reviewed code) may assume it.
 *   Trusting the branch would admit any workflow on `main` that can mint a token.
 * - `GitHubActionsDiffRole` previews. Pull-request workflows run unreviewed code
 *   (the PR's own workflow file, build and dependency install scripts), so this
 *   role can only reach CDK's read-only lookup role: enough for a template diff,
 *   nothing that can change the account.
 *
 * Keep the PR subject off the deploy role. The `cdk-diff` job's author gate lives
 * in a workflow file the PR itself can edit, so it is not a security boundary.
 */
export function addCiOidc(stack: Stack, options: CiOidcOptions): void {
  const qualifier = options.cdkBootstrapQualifier ?? DEFAULT_CDK_QUALIFIER;
  const { githubOwner: owner, githubRepo: repo } = options;
  // Pin the account. A `*` would reach the bootstrap roles of any account that
  // trusts this one (`cdk bootstrap --trust`), though the app deploys only here.
  const bootstrapRole = (kind: string) =>
    `arn:aws:iam::${stack.account}:role/cdk-${qualifier}-${kind}-role-*`;

  const { provider } = githubActions.provider().build(stack, "GithubOidcProvider");

  // The subject claims scope each role to this exact repo. Other repos mint
  // tokens under their own `repo:<owner>/<name>:*` namespace. Pull requests from
  // forks do run in this repo's namespace, but GitHub withholds `id-token: write`
  // from them, so they cannot mint a token at all.
  const { role: deployRole } = createRoleBuilder()
    .roleName("GitHubActionsDeployRole")
    .assumedBy(
      githubActions.principal({
        owner,
        repo,
        provider,
        subjects: [githubActions.Subject.environment("production")],
      }),
    )
    .description(`GitHub Actions deploy role for ${owner}/${repo}.`)
    // The role's only direct permission is to assume CDK's bootstrap roles in
    // any region of this account. Those roles are the actual permission
    // boundary for deploys; this matches CDK's intended OIDC pattern.
    .addInlinePolicyStatements("AssumeCdkBootstrapRoles", [
      createStatementBuilder()
        .allow()
        .actions(["sts:AssumeRole"])
        .resources([
          bootstrapRole("deploy"),
          bootstrapRole("file-publishing"),
          bootstrapRole("image-publishing"),
          bootstrapRole("lookup"),
        ]),
    ])
    .build(stack, "GitHubActionsDeployRole");

  const { role: diffRole } = createRoleBuilder()
    .roleName("GitHubActionsDiffRole")
    .assumedBy(
      githubActions.principal({
        owner,
        repo,
        provider,
        subjects: [githubActions.Subject.pullRequest()],
      }),
    )
    .description(`GitHub Actions read-only cdk diff role for ${owner}/${repo} pull requests.`)
    // Lookup role only: it is read-only (and denied kms:Decrypt), and it is what
    // a template-only `cdk diff` reads the deployed templates with. Never add the
    // deploy or publishing roles here.
    .addInlinePolicyStatements("AssumeCdkLookupRole", [
      createStatementBuilder()
        .allow()
        .actions(["sts:AssumeRole"])
        .resources([bootstrapRole("lookup")]),
    ])
    .build(stack, "GitHubActionsDiffRole");

  new CfnOutput(stack, "GitHubActionsDeployRoleArn", {
    value: deployRole.roleArn,
    description: "Set as the GitHub Actions secret `AWS_DEPLOY_ROLE_ARN`.",
  });
  new CfnOutput(stack, "GitHubActionsDiffRoleArn", {
    value: diffRole.roleArn,
    description: "Set as the GitHub Actions secret `AWS_DIFF_ROLE_ARN`.",
  });
}
