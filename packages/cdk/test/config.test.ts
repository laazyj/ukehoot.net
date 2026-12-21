import { describe, expect, it } from "vitest";

import { readDeployConfig } from "../src/config.js";

const ENV = {
  AWS_ACCOUNT_ID: "111111111111",
  CDK_DEFAULT_ACCOUNT: "111111111111",
  ALERT_EMAIL: "alerts@example.invalid",
};

describe("readDeployConfig", () => {
  it("reads the settings when the credentials are for the expected account", () => {
    expect(readDeployConfig(ENV)).toEqual({
      account: ENV.AWS_ACCOUNT_ID,
      alertEmail: ENV.ALERT_EMAIL,
    });
  });

  it("fails when the credentials are for another account", () => {
    expect(() => readDeployConfig({ ...ENV, CDK_DEFAULT_ACCOUNT: "222222222222" })).toThrow(
      "The credentials are for account 222222222222, but AWS_ACCOUNT_ID is 111111111111.",
    );
  });

  it.each(["12345", "11111111111a"])("fails on an AWS_ACCOUNT_ID of %j", (value) => {
    expect(() => readDeployConfig({ ...ENV, AWS_ACCOUNT_ID: value })).toThrow(
      "AWS_ACCOUNT_ID must be a 12-digit AWS account ID.",
    );
  });

  it.each(Object.keys(ENV))("fails when %s is unset", (name) => {
    expect(() => readDeployConfig({ ...ENV, [name]: undefined })).toThrow(`${name} is required`);
  });
});
