/**
 * Builds the source for a CloudFront Function (viewer-response stage) that
 * lets browsers keep images and other media for a day, so the gallery's photos
 * aren't revalidated on every visit. Every other response keeps the header the
 * origin or the response headers policy gives it. A media file replaced in
 * place shows within a day.
 *
 * **Runtime:** requires `cloudfront-js-2.0`.
 *
 * **Deploy boundary:** only the string between the backticks below ships to
 * CloudFront. Everything else in this file runs at synth time.
 */
export const MEDIA_CACHE_CONTROL = "public, max-age=86400";

export function buildCacheControlFunctionCode(): string {
  // Covers the site's media passthrough glob in packages/site/eleventy.config.js
  // plus the static svg/ico files; a type missing here is revalidated instead.
  return `
var MEDIA = /\\.(jpe?g|png|gif|webp|avif|svg|ico|mp4|webm|mp3)$/i;

function handler(event) {
  var res = event.response;
  if (MEDIA.test(event.request.uri)) {
    res.headers["cache-control"] = { value: ${JSON.stringify(MEDIA_CACHE_CONTROL)} };
  }
  return res;
}
`.trim();
}
