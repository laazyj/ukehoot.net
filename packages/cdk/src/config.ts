/** What a deploy needs from outside the code: where, and who hears about it. */
interface DeployConfig {
  /** The AWS account every stack deploys to. */
  readonly account: string;
  /** Email address subscribed to the alarm topic. */
  readonly alertEmail: string;
}

/**
 * Reads the deploy settings from `env`, failing synth before anything is built
 * when one is missing or the credentials are for the wrong account.
 *
 * `CDK_DEFAULT_ACCOUNT` (set by the cdk CLI) says where the credentials point;
 * `AWS_ACCOUNT_ID` says where they should. The latter stays out of this public
 * repo. The guard matters most on a workstation with the wrong `AWS_PROFILE`.
 */
export function readDeployConfig(env: Readonly<Record<string, string | undefined>>): DeployConfig {
  const required = (name: string, hint: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required: ${hint}`);
    return value;
  };

  const expected = required("AWS_ACCOUNT_ID", "the 12-digit AWS account this app deploys to.");
  if (!/^\d{12}$/.test(expected)) {
    throw new Error("AWS_ACCOUNT_ID must be a 12-digit AWS account ID.");
  }
  const account = required("CDK_DEFAULT_ACCOUNT", "log in to the target account first.");
  if (account !== expected) {
    throw new Error(
      `The credentials are for account ${account}, but AWS_ACCOUNT_ID is ${expected}. ` +
        "Check AWS_PROFILE.",
    );
  }

  return {
    account,
    alertEmail: required("ALERT_EMAIL", "e.g. `export ALERT_EMAIL=you@example.com`."),
  };
}
