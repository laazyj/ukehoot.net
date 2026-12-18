import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** The `cdk.json` context key holding the AWS account this app deploys to. */
export const ACCOUNT_CONTEXT_KEY = "ukehoot:account";

/** What a deploy needs from outside the code: where, and who hears about it. */
interface DeployConfig {
  /** The AWS account committed to `cdk.json`, checked against the credentials. */
  readonly account: string;
  /** Email address subscribed to the alarm topic. */
  readonly alertEmail: string;
}

/**
 * The `context` block of `cdk.json`. Read from the file, not the CLI's merged
 * context, on purpose: the committed account is the one that counts, and a
 * `-c ukehoot:account=...` override must not get past the guard.
 */
export function loadCdkContext(): Record<string, unknown> {
  const path = resolve(import.meta.dirname, "..", "cdk.json");
  return (JSON.parse(readFileSync(path, "utf8")) as { context: Record<string, unknown> }).context;
}

/**
 * Reads the deploy settings, failing synth before anything is built when one
 * is missing or the credentials are for another account.
 *
 * `CDK_DEFAULT_ACCOUNT` is set by the CLI from the credentials. When there are
 * none it is unset, and synth uses the committed account; deploying still
 * needs credentials, which then must match.
 */
export function readDeployConfig(
  env: Readonly<Record<string, string | undefined>>,
  context: Readonly<Record<string, unknown>>,
): DeployConfig {
  const account = context[ACCOUNT_CONTEXT_KEY];
  if (typeof account !== "string" || !/^\d{12}$/.test(account)) {
    throw new Error(
      `cdk.json context "${ACCOUNT_CONTEXT_KEY}" must be the 12-digit AWS account ID this app deploys to.`,
    );
  }
  const credentialsAccount = env.CDK_DEFAULT_ACCOUNT;
  if (credentialsAccount !== undefined && credentialsAccount !== account) {
    throw new Error(
      `The AWS credentials are for account ${credentialsAccount}, but this app deploys to ` +
        `${account} (cdk.json "${ACCOUNT_CONTEXT_KEY}"). Check AWS_PROFILE.`,
    );
  }
  const alertEmail = env.ALERT_EMAIL;
  if (!alertEmail) {
    throw new Error("ALERT_EMAIL is required, e.g. `export ALERT_EMAIL=you@example.com`.");
  }
  return { account, alertEmail };
}
