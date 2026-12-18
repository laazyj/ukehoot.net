import { describe, expect, it } from "vitest";

import { ACCOUNT_CONTEXT_KEY, loadCdkContext, readDeployConfig } from "../src/config.js";

const ACCOUNT = "123456789012";
const context = { [ACCOUNT_CONTEXT_KEY]: ACCOUNT };
const alertEmail = "alerts@example.invalid";

describe("readDeployConfig", () => {
  it("returns the committed account when the credentials match", () => {
    expect(
      readDeployConfig({ CDK_DEFAULT_ACCOUNT: ACCOUNT, ALERT_EMAIL: alertEmail }, context),
    ).toEqual({
      account: ACCOUNT,
      alertEmail,
    });
  });

  it("uses the committed account when there are no credentials", () => {
    expect(readDeployConfig({ ALERT_EMAIL: alertEmail }, context).account).toEqual(ACCOUNT);
  });

  it("refuses credentials for another account", () => {
    expect(() =>
      readDeployConfig({ CDK_DEFAULT_ACCOUNT: "999999999999", ALERT_EMAIL: alertEmail }, context),
    ).toThrow(/credentials are for account 999999999999, but this app deploys to 123456789012/);
  });

  it.each([undefined, "", "12345", 123456789012])("refuses a committed account of %j", (value) => {
    expect(() =>
      readDeployConfig({ ALERT_EMAIL: alertEmail }, { [ACCOUNT_CONTEXT_KEY]: value }),
    ).toThrow(/must be the 12-digit AWS account ID/);
  });

  it.each([undefined, ""])("requires ALERT_EMAIL (got %j)", (value) => {
    expect(() =>
      readDeployConfig({ CDK_DEFAULT_ACCOUNT: ACCOUNT, ALERT_EMAIL: value }, context),
    ).toThrow(/ALERT_EMAIL is required/);
  });
});

it("cdk.json commits a valid account", () => {
  expect(() => readDeployConfig({ ALERT_EMAIL: alertEmail }, loadCdkContext())).not.toThrow();
});
