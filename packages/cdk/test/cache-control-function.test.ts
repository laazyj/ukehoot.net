import { describe, expect, it } from "vitest";

import {
  buildCacheControlFunctionCode,
  MEDIA_CACHE_CONTROL,
} from "../src/cache-control-function.js";

type Handler = (event: {
  request: { uri: string };
  response: { headers: Partial<Record<string, { value: string }>> };
}) => { headers: Partial<Record<string, { value: string }>> };

// Evaluate the exact source that ships to CloudFront and pull out its handler.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const load = new Function(`${buildCacheControlFunctionCode()}\nreturn handler;`) as () => Handler;
const handler = load();

const cacheControl = (uri: string, origin?: string) =>
  handler({
    request: { uri },
    response: { headers: origin ? { "cache-control": { value: origin } } : {} },
  }).headers["cache-control"]?.value;

describe("cache-control function", () => {
  it.each([
    "/logo.svg",
    "/favicon.ico",
    "/og-image.png",
    "/posts/2026/2026-04-03-the-strathmore-bar/photo-01.jpg",
    "/posts/2026/2026-04-03-the-strathmore-bar/PHOTO-02.JPEG",
  ])("keeps media %s for a day", (uri) => {
    expect(cacheControl(uri)).toBe(MEDIA_CACHE_CONTROL);
  });

  // Pages are left to the origin and the response headers policy.
  it.each(["/", "/about/", "/about/index.html", "/feed.xml", "/robots.txt", "/site.webmanifest"])(
    "leaves page %s alone",
    (uri) => {
      expect(cacheControl(uri)).toBeUndefined();
    },
  );

  it("leaves the fonts' immutable header from S3 alone", () => {
    const immutable = "public, max-age=31536000, immutable";
    expect(cacheControl("/fonts/inter-latin.7607354f.woff2", immutable)).toBe(immutable);
  });
});
