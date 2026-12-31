/** The consent banner repeats these; a test checks that they match. */
export const CONSENT = {
  path: "/consent",
  header: "x-ukehoot-consent",
  // Not HttpOnly: the banner reads it.
  cookie: "ukehoot-consent-v1",
  // 180 days; the privacy notice says six months.
  maxAge: 15552000,
} as const;

/**
 * Builds the source for a CloudFront Function (viewer-request stage) that
 * canonicalises `www.{domain}` → apex, looks up old-URL 301 redirects from
 * the associated CloudFront KeyValueStore, and rewrites pretty URLs to their
 * `index.html` so S3 can serve them. It also answers `/consent`, which stores
 * the visitor's analytics choice in a cookie (the caller, and the reason, are in
 * packages/site/_includes/partials/consent-banner.njk).
 *
 * The redirect map is stored in the KVS (not inlined here) because the
 * historical Tumblr map exceeds the 10 KB CloudFront Function code limit.
 *
 * **Runtime:** requires `cloudfront-js-2.0` plus an associated KeyValueStore.
 *
 * **Deploy boundary:** only the string between the backticks below ships to
 * CloudFront. Everything else in this file (and any module it imports) runs
 * at synth time on the build host.
 */
export function buildViewerRequestFunctionCode(domain: string): string {
  const wwwHost = JSON.stringify(`www.${domain}`);
  const apexOrigin = JSON.stringify(`https://${domain}`);

  return `
import cf from "cloudfront";

var WWW_HOST = ${wwwHost};
var APEX_ORIGIN = ${apexOrigin};
var POST_RE = /^(\\/post\\/\\d+)(?:\\/|$)/;
var kvs = cf.kvs();

async function handler(event) {
  var req = event.request;
  var host = req.headers.host && req.headers.host.value;
  var uri = req.uri;

  if (host === WWW_HOST) {
    return {
      statusCode: 301,
      statusDescription: "Moved Permanently",
      headers: {
        location: { value: APEX_ORIGIN + uri }
      }
    };
  }

  if (uri === "${CONSENT.path}") {
    var choice = req.querystring.v && req.querystring.v.value;
    // Another site can't send the custom header without a CORS preflight, which
    // nothing here grants, so it can't forge a visitor's consent.
    if (!req.headers["${CONSENT.header}"] || (choice !== "granted" && choice !== "denied")) {
      // Not 403 or 404: the distribution maps those to the 404 page.
      return {
        statusCode: 400,
        statusDescription: "Bad Request",
        headers: { "cache-control": { value: "no-store" } }
      };
    }
    return {
      statusCode: 204,
      statusDescription: "No Content",
      headers: { "cache-control": { value: "no-store" } },
      cookies: {
        "${CONSENT.cookie}": {
          value: choice,
          attributes: "Max-Age=${String(CONSENT.maxAge)}; Path=/; Secure; SameSite=Lax"
        }
      }
    };
  }

  var lastSlash = uri.lastIndexOf("/");
  var lastDot = uri.lastIndexOf(".");
  var hasExtension = lastDot > lastSlash;

  // Skip the KVS lookup for static assets (anything with a file extension);
  // every redirect key is /post/<digits> with no extension, so an extensioned
  // URI cannot match, saving an async hop on the bulk of viewer requests.
  if (!hasExtension) {
    // Tumblr exposed posts at both /post/<id> and /post/<id>/<slug>; the KVS
    // stores one entry per <id> and we strip any trailing slug here.
    var m = uri.match(POST_RE);
    var key = m ? m[1] : uri;
    try {
      var target = await kvs.get(key);
      return {
        statusCode: 301,
        statusDescription: "Moved Permanently",
        headers: {
          location: { value: target }
        }
      };
    } catch (e) {
      // Key not present in the store. Fall through to S3 origin.
    }
  }

  // Eleventy emits pretty URLs as <path>/index.html. CloudFront's
  // defaultRootObject only rewrites "/" to "/index.html", so map directory-
  // style requests onto their index file before the S3 origin sees them.
  if (uri.endsWith("/")) {
    req.uri = uri + "index.html";
  } else if (!hasExtension) {
    req.uri = uri + "/index.html";
  }

  return req;
}
`.trim();
}

/**
 * Renders the redirect map in the JSON shape that CloudFront's KeyValueStore
 * `ImportSource` accepts: `{ "data": [{ "key": "...", "value": "..." }, …] }`.
 *
 * Synth-time only.
 */
export function buildKvsImportData(redirects: Record<string, string>): string {
  return JSON.stringify({
    data: Object.entries(redirects).map(([key, value]) => ({ key, value })),
  });
}
