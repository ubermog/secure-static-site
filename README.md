# secure-static-site

A demo website for **Fuge & Furnier**, a joinery that does not exist. It shows how I build small
business websites: fast, private and usable by everyone, without a framework or client-side
JavaScript. Every claim below is checked automatically in CI, not just asserted.

**Live demo: [fuge-und-furnier.pages.dev](https://fuge-und-furnier.pages.dev)** ·
MDN HTTP Observatory: **A+, 145 points, 12/12 tests**
([scan](https://developer.mozilla.org/en-US/observatory/analyze?host=fuge-und-furnier.pages.dev), 3 December 2026)

| | | Checked by |
|---|---|---|
| **Security** | Strict CSP without `unsafe-*`, inline JSON-LD allowed by SHA-256 hash, HSTS preload, COOP/CORP, Permissions-Policy, `security.txt`. Built for MDN HTTP Observatory **A+** | `scripts/site-check.ts` + E2E header test |
| **Accessibility** | **WCAG 2.2 AA** in light *and* dark mode: landmarks, skip link, visible focus, labelled form, reflow at 320 px | axe-core on every page, both schemes; contrast must be measured, not skipped |
| **Privacy** | No cookies, no tracking, no third-party requests. Fonts are self-hosted | E2E test fails on any request that leaves the origin |
| **Contact form** | Works without JavaScript. Origin check, size cap, honeypot, header-injection checks. Sends with its own SMTP client, no email API | 27 unit tests + E2E through the real handler |
| **No silent CSP breakage** | Change the JSON-LD and forget the hash → CI fails, and `--fix` writes the new hash | unit test runs the checker on the real `site/` folder |

## Layout

```
site/              the website: static HTML + one CSS file, served as-is
  _headers         security headers for Cloudflare Pages
contact/           contact form logic (handler + SMTP client) and its tests
functions/         Cloudflare Pages Function: POST /api/contact → contact/
scripts/           site-check: headers, CSP hashes, inline styles, third-party resources
tests/unit/        tests for the checker, plus one run against the real site/
tests/e2e/         Playwright + axe; a small local server mimics Cloudflare Pages
```

## Run it

```bash
npm ci
npm run dev          # http://localhost:4173 with the real headers and the form in demo mode
npm run check        # typecheck + site check + unit tests + E2E
```

E2E needs a Chromium: `npx playwright install chromium`, or use an installed browser with
`PW_CHANNEL=msedge npm run test:e2e`.

### Changed an inline script?

```bash
npm run check:site -- --fix   # recomputes script-src in site/_headers
```

## How the pieces work

**CSP hashes.** The only inline script is the JSON-LD block. Browsers hash its exact text, so
`site-check` extracts every inline `<script>`, computes SHA-256 and compares against `script-src`.
It also reports hashes that no page needs any more, so the policy never grows stale.

**Contact form without JavaScript.** The form posts to `/api/contact`; the function always answers
with a `303` redirect to a thank-you or an error page. The handler accepts the site's own origin
(plus any listed in `ALLOWED_ORIGINS`), caps the body at 20 kB, answers bots that fill the
honeypot exactly like humans, and rejects line breaks in anything that ends up in a mail header.
Failures are logged without the visitor's data.

**SMTP over Workers sockets.** `contact/src/smtp.ts` speaks SMTP (implicit TLS, AUTH PLAIN)
through `cloudflare:sockets`. The socket is injected, so the whole dialogue (including wrong
password, rejected recipient and a silent server) is tested against a fake server.

**Local stand-in for Cloudflare Pages.** `tests/e2e/server.ts` serves `site/` with the headers
from `_headers`, clean URLs, the 404 page and the real form handler. The E2E tests therefore see
exactly what the CSP blocks; a CSP violation shows up as a console error and fails the test.

## Deploy (Cloudflare Pages)

- `npx wrangler pages deploy` uses [`wrangler.toml`](wrangler.toml): output directory `site`,
  `functions/` is bundled automatically, `DEMO_MODE=1` is set there for the public demo.
- In a Git-connected project: no build command, output directory `site`.
- Environment: `DEMO_MODE=1` for a demo. For real mail set `SMTP_HOST`, `SMTP_PORT` (default 465),
  `SMTP_USER`, `SMTP_PASS` (as a secret) and `CONTACT_TO`. Optional: `ALLOWED_ORIGINS`.
- Add a rate limit on `/api/contact` in the Cloudflare dashboard (WAF → Rate limiting rules).
- In a proxied zone, turn off *Email Address Obfuscation*: its injected script is blocked by the
  CSP and `mailto:` links break.

## About the demo

The business, its address and its numbers are invented. The pages say so, send `noindex`, and
`robots.txt` disallows crawling, so the demo does not show up in search results as a real company.

## Licence

Code: MIT (see [LICENSE](LICENSE)). The Outfit font is under the SIL Open Font License
(`site/assets/fonts/OFL.txt`).
