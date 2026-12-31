import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { buildViewerRequestFunctionCode, CONSENT } from "../src/viewer-request-function.js";

interface Value {
  value: string;
}
interface Result {
  uri?: string;
  statusCode?: number;
  headers: Partial<Record<string, Value>>;
  cookies?: Record<string, Value & { attributes: string }>;
}
type Handler = (event: {
  request: { uri: string; headers: Record<string, Value>; querystring: Record<string, Value> };
}) => Promise<Result>;

// Evaluate the exact source that ships to CloudFront, with its one import
// swapped for an empty KeyValueStore.
const source = buildViewerRequestFunctionCode("ukehoot.net").replace(
  'import cf from "cloudfront";',
  'var cf = { kvs: () => ({ get: () => Promise.reject(new Error("no such key")) }) };',
);
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const handler = (new Function(`${source}\nreturn handler;`) as () => Handler)();

const get = (
  uri: string,
  headers: Record<string, string> = {},
  query: Record<string, string> = {},
) => {
  const wrap = (o: Record<string, string>) =>
    Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));
  return handler({
    request: {
      uri,
      headers: wrap({ host: "ukehoot.net", ...headers }),
      querystring: wrap(query),
    },
  });
};

describe("consent endpoint", () => {
  const header = { [CONSENT.header]: "1" };

  it.each(["granted", "denied"])("stores %s for 180 days", async (v) => {
    expect(await get("/consent", header, { v })).toEqual({
      statusCode: 204,
      statusDescription: "No Content",
      headers: { "cache-control": { value: "no-store" } },
      cookies: {
        "ukehoot-consent-v1": {
          value: v,
          attributes: "Max-Age=15552000; Path=/; Secure; SameSite=Lax",
        },
      },
    });
  });

  it.each([
    ["no custom header", {}, { v: "granted" }],
    ["an unknown value", header, { v: "granted; Domain=example.com" }],
    ["no value", header, {}],
  ])("refuses %s, setting no cookie", async (_, headers, query) => {
    const res = await get("/consent", headers, query);
    expect(res.statusCode).toBe(400);
    expect(res.cookies).toBeUndefined();
  });

  // If the two drift apart the banner never confirms the cookie, and silently
  // falls back to the storage Safari deletes.
  it("matches what the consent banner sends and reads", () => {
    const partial = "../../site/_includes/partials/consent-banner.njk";
    const banner = readFileSync(resolve(import.meta.dirname, partial), "utf8");
    expect(banner).toContain(`fetch("${CONSENT.path}?v="`);
    expect(banner).toContain(`"${CONSENT.header}": "1"`);
    expect(banner).toContain(`${CONSENT.cookie}=(granted|denied)`);
    expect(banner).toContain(`MAX_AGE_MS = ${String(CONSENT.maxAge)} * 1000`);
  });
});

describe("page requests", () => {
  it.each([
    ["/", "/index.html"],
    ["/about", "/about/index.html"],
    ["/logo.svg", "/logo.svg"],
  ])("maps %s to %s", async (uri, expected) => {
    expect((await get(uri)).uri).toBe(expected);
  });

  it("sends www to the apex", async () => {
    const res = await get("/about/", { host: "www.ukehoot.net" });
    expect(res.statusCode).toBe(301);
    expect(res.headers.location?.value).toBe("https://ukehoot.net/about/");
  });
});
