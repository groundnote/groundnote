# groundnote.dev

The static website: a landing page in English and German, the legal pages and the rendered
documentation. A small Cloudflare Worker serves the files and sets the security headers.

The landing page and the legal pages have no JavaScript. The documentation pages load one file of
our own, `/docs.js`, and nothing else: it adds the copy button to code blocks, the search over all
documentation pages and the marker for the current section in the contents list. Every page works
without it; the search link then leads to the list of all pages. For this the content security
policy allows `script-src 'self'` and `connect-src 'self'` (the search loads
`/docs/search-index.json`, which the build writes); inline scripts stay blocked, and
`pnpm --dir site check` fails on any script that is not an empty `<script src="/…">`. This folder is independent of the repository root: it has its own
`pnpm-workspace.yaml` and lockfile.

## Layout

| Path | Purpose |
|---|---|
| `build.mjs` | Renders `src/` and `../docs/` into `dist/`, copies the marks, graphics and fonts, writes the search index and `/llms.txt` (from `../llms.txt`, with absolute links) |
| `src/content/en.mjs`, `de.mjs` | All text of the landing page, privacy, legal and 404 pages |
| `src/templates.mjs` | The HTML of every page |
| `src/site.css` | The only stylesheet, including light and dark colours |
| `src/legal.json` | Operator data for the legal notice and the privacy notice |
| `src/docs-nav.mjs` | Documentation menu with summaries, English and German; every file in `docs/` must be listed or excluded here |
| `src/markdown.mjs` | Markdown to HTML: GitHub-style heading ids, link rewriting, GitHub alerts (`> [!NOTE]` …), numbered steps and labelled code blocks |
| `src/markdown.test.mjs` | Tests of the Markdown rendering |
| `src/search-index.mjs` | Splits a rendered page into the sections of the search index |
| `src/page-rules.mjs` | The inline style and script rule that `check-links.mjs` applies |
| `src/docs.js` | The only browser script: copy buttons, search, current section |
| `src/content/svg-de.mjs` | German text of the diagrams; the build makes `/img/de/` from `assets/readme/` and stops on a missing text |
| `src/img/` | German recording, phone versions of the recording and the raw run behind them (`demo-search-de.source.md`) |
| `tools/demo-svg.mjs` | Writes the SVGs in `src/img/` from the lines of the runs; run it by hand after a new run |
| `check-links.mjs` | Checks links, anchors and repository paths in `dist/`, including `llms.txt` |
| `worker/` | The Worker and its tests |
| `wrangler.jsonc` | Worker, assets and custom domains |

## Commands

```sh
pnpm --dir site install
pnpm --dir site build     # stops if docs/ and the menu disagree or the quickstart left the README
pnpm --dir site test      # Worker and Markdown tests
pnpm --dir site check     # links, anchors, repository paths, no inline style or script
pnpm --dir site dev       # local Worker with the assets on http://localhost:8787, no login needed
```

`wrangler dev` replaces the host of every request with the first route, so
`curl -H 'Host: www.groundnote.dev'` does not reach the redirect locally. To see it, start
`pnpm exec wrangler dev --local --local-upstream www.groundnote.dev`.

## Deploy

Nothing here deploys on its own. A maintainer runs these steps from the repository root:

1. Add `groundnote.dev` to the Cloudflare account and point the registrar's nameservers at it. The
   zone must not hold an `A`, `AAAA` or `CNAME` record for `groundnote.dev` or `www`: a custom domain
   creates its own records and fails on an existing CNAME.
2. Build and check:

   ```sh
   pnpm --dir site install --frozen-lockfile
   pnpm --dir site test
   pnpm --dir site build
   pnpm --dir site check
   ```

3. Log in once and deploy. `wrangler.jsonc` has no account id, so wrangler asks for the account if
   you have several.

   ```sh
   pnpm --dir site exec wrangler login
   pnpm --dir site exec wrangler deploy
   ```

4. Check the live site:

   ```sh
   curl -sI https://groundnote.dev/ | grep -iE '^(HTTP|strict-transport|content-security|referrer|x-content)'
   curl -sI 'https://www.groundnote.dev/docs/cli/?a=1' | grep -iE '^(HTTP|location)'
   curl -s -o /dev/null -w '%{http_code}\n' https://groundnote.dev/does-not-exist
   ```

   Expect 200 with all four headers, 301 to `https://groundnote.dev/docs/cli/?a=1`, and 404.

5. In the zone, turn off Email Address Obfuscation (Security, Settings) and leave Bot Fight Mode
   off. The first rewrites the `mailto:` link on the legal page with a script the CSP blocks, the
   second sets a cookie, and the site says it sets none. Check it:

   ```sh
   curl -s https://groundnote.dev/legal/ | grep -cE 'email-protection|<script'   # expect 0
   curl -sI https://groundnote.dev/ | grep -ci '^set-cookie'                     # expect 0
   ```

To undo a deployment, run `pnpm --dir site exec wrangler rollback`.

The Worker lists `includeSubDomains` in HSTS for one year, so every subdomain of `groundnote.dev`
has to serve HTTPS from the first visit on.

## Mail addresses

`SECURITY.md` and `CODE_OF_CONDUCT.md` name `security@groundnote.dev` and
`conduct@groundnote.dev`. Both are Cloudflare Email Routing forwards. The target address stays in the Cloudflare account and is not written down in
this repository.

In the Cloudflare dashboard, open the zone and go to Email Routing (under Compute, Email Service):

1. Onboard the domain. Cloudflare adds the MX, SPF and DKIM records.
2. Add the maintainer's address as a destination and confirm it from the mail Cloudflare sends.
3. Create two routing rules, `security` and `conduct`, with the action "Send to an email" and that
   destination.
4. Send a test mail to each address from an outside account.

The same with the API, once the zone is active. The token needs Zone Settings Write, Email Routing
Addresses Write and Email Routing Rules Write:

```sh
curl -X POST "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/email/routing/enable" \
  -H "Authorization: Bearer $CF_TOKEN"
curl "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/email/routing/addresses" \
  -H "Authorization: Bearer $CF_TOKEN" --json "{\"email\":\"$TARGET\"}"
curl "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/email/routing/rules" \
  -H "Authorization: Bearer $CF_TOKEN" --json "{
    \"name\": \"security\", \"enabled\": true,
    \"matchers\": [{\"type\": \"literal\", \"field\": \"to\", \"value\": \"security@groundnote.dev\"}],
    \"actions\": [{\"type\": \"forward\", \"value\": [\"$TARGET\"]}]
  }"
```

Run the last call again with `conduct` in place of `security`.

## MCP Registry

The server name `dev.groundnote/groundnote` is proved with a TXT record on the apex of the zone,
`v=MCPv1; k=ed25519; p=<public key>`. The steps are in
[`docs/releasing.md`](../docs/releasing.md).

## Licences

| Package | Use | Licence |
|---|---|---|
| `marked` | Markdown rendering at build time | MIT |
| `wrangler` | Local server and deployment (dev) | MIT OR Apache-2.0 |
| `@fontsource-variable/literata` | Literata, text face; the woff2 files ship in `dist/fonts/` | OFL-1.1 |
| `@fontsource-variable/space-grotesk` | Space Grotesk, headings; the woff2 file ships in `dist/fonts/` | OFL-1.1 |

The font licences are copied next to the fonts as `dist/fonts/LICENSE-*.txt`.
