import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { setImmediate as settled } from "node:timers/promises";
import { URL } from "node:url";

import { JSDOM } from "jsdom";
import nunjucks from "nunjucks";

const KEY = "ukehoot-consent-v1";
const DAY_MS = 24 * 60 * 60 * 1000;
const partials = path.join(import.meta.dirname, "..", "_includes", "partials");
const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(partials));
env.addFilter("rel", (target) => target);
const html =
  env.render("consent-banner.njk", { analytics: { measurementId: "G-TEST" } }) +
  "<button data-consent-reopen></button>";

/**
 * Load a page with this storage. `respond` runs before /consent sets the
 * cookie: throw to fail the request, or return a promise to delay it.
 */
async function visit({ cookies = [], local, respond } = {}) {
  const requests = [];
  const { window } = new JSDOM(html, {
    url: "https://example.com/",
    runScripts: "dangerously",
    beforeParse(window) {
      for (const cookie of cookies) window.document.cookie = cookie;
      if (local) window.localStorage.setItem(KEY, local);
      window.fetch = async (url) => {
        const value = new URL(url, window.location.href).searchParams.get("v");
        requests.push(value);
        await respond?.(value);
        window.document.cookie = `${KEY}=${value}`;
        return { ok: true };
      };
    },
  });
  await settled();
  const { document, localStorage } = window;
  return {
    requests,
    document,
    click: async (selector) => {
      document.querySelector(selector).click();
      await settled();
    },
    local: () => localStorage.getItem(KEY),
    // The browser brings the page back from memory without rerunning its script.
    restore: () => {
      const event = new window.Event("pageshow");
      event.persisted = true;
      window.dispatchEvent(event);
    },
    banner: () => !document.getElementById("ukehoot-consent").hidden,
    tagLoaded: () => document.querySelector('script[src*="googletagmanager"]') !== null,
    tagDisabled: () => window["ga-disable-G-TEST"],
  };
}

const offline = () => {
  throw new TypeError("Failed to fetch");
};

test("a first visit shows the banner and loads no analytics", async () => {
  const page = await visit();
  assert.equal(page.banner(), true);
  assert.equal(page.tagLoaded(), false);
  assert.deepEqual(page.requests, []);
});

for (const [button, value] of [
  ["accept", "granted"],
  ["reject", "denied"],
]) {
  const granted = value === "granted";

  test(`${button} is saved to the cookie, not localStorage`, async () => {
    const page = await visit();
    await page.click(`[data-consent=${button}]`);
    assert.equal(page.banner(), false);
    assert.equal(page.document.cookie, `${KEY}=${value}`);
    assert.equal(page.local(), null);
    assert.equal(page.tagLoaded(), granted);
  });

  test(`a returning visitor's ${value} cookie is honoured and not renewed`, async () => {
    const page = await visit({ cookies: [`${KEY}=${value}`] });
    assert.equal(page.banner(), false);
    assert.equal(page.tagLoaded(), granted);
    assert.deepEqual(page.requests, []);
  });

  test(`${value} from before the cookie moves over without asking`, async () => {
    const page = await visit({ local: value });
    assert.equal(page.banner(), false);
    assert.equal(page.document.cookie, `${KEY}=${value}`);
    assert.equal(page.local(), null);
    assert.equal(page.tagLoaded(), granted);
  });
}

test("switching to reject turns the tag off and deletes only its cookies", async () => {
  const page = await visit({
    cookies: [
      `${KEY}=granted`,
      "_ga=1; Domain=example.com",
      "_ga_TEST=1; Domain=example.com",
      "other=1",
    ],
  });
  assert.equal(page.tagDisabled(), false);
  await page.click("[data-consent-reopen]");
  await page.click("[data-consent=reject]");
  assert.equal(page.tagDisabled(), true);
  assert.deepEqual(page.document.cookie.split("; ").sort(), ["other=1", `${KEY}=denied`]);
});

test("a choice that can't be saved is kept, with its date", async () => {
  const page = await visit({ respond: offline });
  await page.click("[data-consent=accept]");
  assert.equal(page.banner(), false);
  assert.match(page.local(), /^granted:\d+$/);
});

test("an unsaved refusal beats an older acceptance in the cookie", async () => {
  const page = await visit({ cookies: [`${KEY}=granted`], local: "denied", respond: offline });
  assert.equal(page.banner(), false);
  assert.equal(page.tagLoaded(), false);
});

// Safari may clear localStorage before the request ever succeeds.
test("a refusal that can't be saved leaves no older acceptance behind", async () => {
  const page = await visit({ cookies: [`${KEY}=granted`], respond: offline });
  await page.click("[data-consent=reject]");
  assert.equal(page.document.cookie, "");
  assert.match(page.local(), /^denied:\d+$/);
});

test("going back to a page follows a choice made since", async () => {
  const accepted = await visit({ cookies: [`${KEY}=granted`] });
  accepted.document.cookie = `${KEY}=denied`;
  accepted.restore();
  assert.equal(accepted.tagDisabled(), true);

  const unasked = await visit();
  unasked.document.cookie = `${KEY}=granted`;
  unasked.restore();
  assert.equal(unasked.banner(), false);
  assert.equal(unasked.tagLoaded(), true);
});

test("an unsaved choice expires after 180 days", async () => {
  const visitAfter = (days) =>
    visit({ local: `granted:${Date.now() - days * DAY_MS}`, respond: offline });
  assert.equal((await visitAfter(179)).banner(), false);
  const page = await visitAfter(181);
  assert.equal(page.banner(), true);
  assert.equal(page.tagLoaded(), false);
});

test("a quick change of mind wins, however slow the first response", async () => {
  const slow = Promise.withResolvers();
  const page = await visit({ respond: (v) => (v === "granted" ? slow.promise : undefined) });
  await page.click("[data-consent=accept]");
  await page.click("[data-consent=reject]");
  slow.resolve();
  await settled();
  assert.deepEqual(page.requests, ["granted", "denied"]);
  assert.equal(page.document.cookie, `${KEY}=denied`);
  assert.equal(page.local(), null);
});
