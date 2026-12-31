# `@ukehoot-net/site`

The Eleventy archive site that gets uploaded to S3 and served via CloudFront.
Posts are Markdown, layouts are Nunjucks.

## Layout

| Path                 | What's there                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `content/posts/`     | Posts grouped by year (`2012/`, `2013/`, …). Each post is `<YYYY>/<YYYY-MM-DD>-<slug>/index.md` with any photos sitting alongside as `photo-1.jpg` etc. |
| `content/`           | Standalone pages: `about.md`, `index.njk`, `404.md`, `feed.njk`, `sitemap.njk`, `archive.njk`, `year.njk`, `robots.njk`.                                |
| `_data/`             | Site-wide data (`site.json`).                                                                                                                           |
| `_includes/`         | Shared layouts and partials.                                                                                                                            |
| `assets/`            | The stylesheet, inlined into every page (not published on its own).                                                                                     |
| `static/`            | Files copied through unchanged (favicons, IndexNow verification file, self-hosted `fonts/`).                                                            |
| `scripts/`           | Build-time helpers — currently the one-shot Tumblr importer (`import-tumblr.mjs`) that produced the migrated archive and `packages/cdk/redirects.json`. |
| `eleventy.config.js` | Eleventy configuration.                                                                                                                                 |

Permalinks for posts come from
[`content/posts/posts.11tydata.js`](./content/posts/posts.11tydata.js) —
`/posts/<YYYY>/<slug>/` mirrors the on-disk layout so `<img src="photo-1.jpg">`
resolves without further plumbing.

## Local development

From the repo root:

```sh
npm run site:start    # hot-reload dev server at http://localhost:8080
npm run site:build    # one-shot build to packages/site/dist
```

Optional environment variables (see [`.env.example`](./.env.example)):

- `GA_MEASUREMENT_ID` — `G-XXXXXXXXXX`. When set at build time, opt-in Google
  Analytics 4 + the cookie consent banner are emitted. Leave unset for an
  analytics-free build. The choice is saved in a cookie by the `/consent`
  endpoint, which only exists in production (see
  [`viewer-request-function.ts`](../cdk/src/viewer-request-function.ts)); locally the banner
  falls back to `localStorage`.
- `GITHUB_SHA` — baked into a `<meta name="build-sha">` tag and asserted by
  the post-deploy smoke test. CI sets this automatically; locally it's optional.
  `BUILD_SHA`, if set, takes precedence (the PR cdk diff uses the base SHA).

## Styling

There is a single stylesheet, [`assets/styles.css`](./assets/styles.css). The
`inlineCss` shortcode inlines it into every page's `<style>` (one fewer request,
instant first paint), so it is not published as a file of its own. Production
builds minify it with [Lightning CSS](https://lightningcss.dev/) (comments and
whitespace only, no syntax rewriting); `site:start` inlines it as written.

CSS is linted with [stylelint](https://stylelint.org/)
(`stylelint-config-standard`); config lives in
[`.stylelintrc.json`](../../.stylelintrc.json) at the repo root. As with ESLint
and Prettier, it runs across the whole monorepo from the root and is part of
`npm run lint` / `npm run verify`:

```sh
npm run lint:css        # check only CSS
npm run lint:css:fix    # auto-fix
```

Prettier owns whitespace/formatting; stylelint focuses on CSS correctness and
modern syntax, so the two don't overlap. The standard kebab-case naming check is
widened to allow BEM `__element` / `--modifier` class names.

`<style>` blocks in `.html` files (e.g. the standalone
[`content/uke-o-ono/`](./content/uke-o-ono/index.html) page) are linted too, via
the `postcss-html` custom syntax.

## Fonts

Fraunces (display) and Inter (UI) are self-hosted from
[`static/fonts/`](./static/fonts/), so no page load touches Google. The
`@font-face` rules and the preloads live in
[`_includes/partials/fonts.njk`](./_includes/partials/fonts.njk), which every
page (including the standalone `uke-o-ono` page) includes.

The `.woff2` files are the exact Latin and Latin Extended files Google Fonts
serves for this request, with weights trimmed to what the stylesheet uses:

```text
https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,500;0,9..144,700;1,9..144,500&family=Inter:wght@400;500;600;700&display=swap
```

Each filename ends in the first 8 hex characters of the file's SHA-256 (e.g.
`inter-latin.7607354f.woff2`). CloudFront serves `/fonts/*.woff2` with
`Cache-Control: public, max-age=31536000, immutable`, so a changed font must
get a new name, and the build fails if a name and its bytes disagree, or if a
page links to a font that isn't there. To refresh or add a font: fetch the CSS
above with a modern browser User-Agent, download the `latin` and `latin-ext`
files, rename them with their hash, and update the partial.

Until a font arrives the browser shows a fallback: Georgia (or Noto Serif, as on
Android) for Fraunces, and Arial (or Roboto) for Inter, resized in the same partial with
`size-adjust` and the ascent and descent overrides so it takes up the same space
and text doesn't jump when the font swaps in. The values follow
[capsize](https://seek-oss.github.io/capsize/)'s formula, measured from the
shipped files at the weights the site uses (Fraunces at the optical size its
headings render at). Recompute them if a font file changes. Where none of
those fonts is installed the stacks fall through to the next family, unadjusted.

Both families are under the SIL Open Font License; the licence texts ship
alongside the fonts.

## Adding a post

1. Create `content/posts/<YYYY>/<YYYY-MM-DD>-<slug>/index.md`.
2. Frontmatter follows existing posts in the same year. To redirect a legacy
   Tumblr URL, set `originalUrl: https://ukehoot.tumblr.com/post/<id>/<slug>` —
   the importer-generated entries in
   [`packages/cdk/redirects.json`](../cdk/redirects.json) are the canonical
   list and the CloudFront Function 301s old paths to the new permalink.
3. Drop any photos next to `index.md` (`photo-1.jpg`, `photo-2.jpg`, …).
4. `npm run site:start` to preview.

## See also

- [Top-level README](../../README.md) — repo overview.
- [`@ukehoot-net/cdk`](../cdk/README.md) — infrastructure, deploy, redirects.
- [Content rights](../../LICENSE-content.md) — posts remain © their authors.
