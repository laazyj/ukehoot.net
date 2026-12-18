# Project Instructions

## After making changes

Always run lint and format checks after each task, before presenting work for review:

```sh
npm run lint
npm run format:check
```

Fix any issues before moving on. Use npm run lint:fix and npm run format to auto-fix.

## Committing (gitleaks pre-commit hook)

The husky `pre-commit` hook runs a gitleaks secret scan (see the README's
"Pre-commit secret scan"). `npm install` wires the hook, but gitleaks is a
standalone binary that is deliberately not an npm dependency, so it is absent
on fresh clones, CI runners, and cloud agent containers.

Always start by presuming gitleaks is available on `PATH`: the pre-commit scan
should run and pass for secret-free changes. If it is absent the hook prints
"gitleaks not found in PATH" and exits non-zero; that is expected, not a failure
to investigate, so don't install gitleaks, debug husky, or retry. Bypass it instead:

```sh
git commit --no-verify -m "..."
```

GitHub's server-side secret scanning and push protection are the backstop once
the branch is pushed, so skipping the local scan is safe for secret-free
changes. If you are committing something that might be a secret, stop and flag
it rather than bypassing.

**IMPORTANT**: gitleaks and zizmor are the only analyser tools that may be
skipped, and only when they are not installed. No other analyser tool can be
bypassed.

## GitHub Actions audit (zizmor)

`npm run lint` runs zizmor over `.github/` when it is on `PATH` and prints a
skip note when it isn't (CI always runs it; see the README's "GitHub Actions
audit"). A skip is expected, so don't install zizmor to get past it. When it
does run, its findings are real failures: fix them, or add a
`# zizmor: ignore[<audit>]` comment with a stated reason only when the
flagged behaviour is deliberate.

## Build system

Use npx nx to run build/test scripts — this is an nx monorepo.

## ComposureCDK

Before writing infrastructure code, read docs/agent-rules.md in the
installed @composurecdk/core package, and follow it. If the installed
version doesn't ship it, read the online copy instead:
https://github.com/laazyj/composureCDK/blob/main/packages/core/docs/agent-rules.md
To review it, follow docs/review-rubric.md beside it; to audit or refactor
the app, docs/audit.md.

## Installing dependencies (Node 24 / npm 11)

The Node version lives in `.nvmrc` (CI reads it too), and `package.json`
`engines` plus `engine-strict` in `.npmrc` make `npm install` fail outright
on npm < 11. That guard matters: the lockfile records a `libc` field on
platform-specific optional binaries that npm 10 does not know, and npm 10
would otherwise silently strip them from `package-lock.json`. If install
refuses, run `nvm use` (or `npm install -g npm@11`) rather than loosening
`engines`.

## Voice & copy

Site copy is short, witty, and irreverent, Edinburgh-proud, and leans on
classic-song references (landing-page sections are headed with song titles).

- Avoid em-dashes in prose. Use full stops, commas, or parentheses.
  (Conventional title/aria-label separators are fine.)
- Lead with what makes UkeHoot different: a flat collective with no leader
  and no agenda; people turn up, contribute, and the joy follows.
- Reinforce the longevity (since 2012) and resilience (venue moves, a
  pandemic, festivals, constant churn), and the volunteer-driven spirit.
- Beginner training is informal, volunteer-run, and ad-hoc, not scheduled.
