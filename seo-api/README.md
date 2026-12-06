# MarketAPro SEO Analyzer

## Temporary maintenance release

Public auditing is paused. `wrangler.jsonc` sets `AUDIT_PAUSED=true`; the landing-page generator sets `AUDIT_MAINTENANCE=true` and emits non-indexable maintenance pages without the audit application. The three analyzer URLs are removed from the sitemap and promotional links. All implementation files remain in place. To relaunch, first validate secure public auditing, then remove the pause variable (including any dashboard override), set `AUDIT_MAINTENANCE=false`, regenerate the three pages, restore the sitemap entries and promotional links from revision `5775dbcd28cff19299de103b7f841be21de8a3dc`, and verify live health, scans and indexing directives. Do not remove the Durable Object migration.

The Arabic landing page is `https://marketapro.com/tools/seo-analyzer/`. English and German are at `en/` and `de/` under that route. GitHub Pages serves the three landing pages and Cloudflare Worker `marketapro-seo-api` provides the API.

## Verify the release

From `seo-api/`, run:

```sh
npm ci
npm test
node scripts/build-pages.mjs --check
cd egress
go test ./...
```

The JavaScript suite builds the deployment bundle and runs Node and Workerd with SQLite Durable Objects. The standard-library Go suite exercises the connection pin, IPv4 and IPv6 policy, TLS SNI and certificate matching, redirect isolation, DNS rejection and gateway authentication. Run `AUDIT_PUBLIC_SMOKE=1 go test -run TestPublicSmoke -v` on a host with ordinary direct Internet access for the bounded live smoke. Controlled fixtures remain separate from live verification.

## Scan coverage and reports

`GET /health` advertises availability, supported destinations, scan configuration, and request ceilings. `POST /v1/site` discovers robots policies and sitemaps. `POST /v1/page` measures one public page. Both accept a JSON `url` and up to five optional `keywords`. Query variants are limited to one positive `page` or `paged` value up to 100. Recognized tracking parameters are removed. Compare up to three eligible page URLs. In fallback mode, eligible origins are MarketAPro and Viva Media Creative and their `www` aliases.

The browser runs one request at a time with a 300 ms gap. Single-page and 10-page modes are active by default. Keep 25, 50 and 100 gated until their resource, latency and quota tests pass under the intended production policy. `VALIDATED_PAGE_LIMIT` is the release setting for a verified larger mode. Cancelled or throttled scans keep a resumable checkpoint in memory for the current tab. Voluntary history storage holds up to three reports on the current browser and device. Reports can compare a prior result with matching URL, keyword and crawl settings.

Discovery samples up to four sitemap files over a maximum nesting depth of three, with a combined 192 KiB decoded XML cap and a 160-URL result cap. Gzip files have independent input and expanded-byte limits. The crawler uses robots policies, removes equivalent URLs, deprioritizes pagination and deeper paths, and skips common calendar paths and file downloads. It checks broken links, redirected links, canonicals and reciprocal hreflang only when the relevant destination was measured. An orphan candidate requires complete available sitemap and linked-page coverage. Site confidence reflects sample and check coverage.

The report measures server responses, initial HTML, markup, and syntax. JavaScript shell, short-content, near-duplicate and soft-404 hints are labeled heuristics. Structured data checks syntax and a small set of recognized schema.org types. Microdata and RDFa are detected. Image dimensions come from markup and image file sizes remain unavailable. Arbitrary image retrieval and JavaScript rendering remain gated because every document and subresource would need equivalent outbound policy. Actual Google indexation requires separate verified data. PageSpeed Insights, Lighthouse, and CrUX are unavailable in this deployment. Google recommends an API key for automated use. A verified no-cost quota and credential are prerequisites for any future API integration. Browser Run has a small free daily browser-time allowance and requires a separate egress design for every browser resource.

The **MarketAPro audit score** divides severity-weighted points by possible measured points per category. Critical earns 0%, high 25%, medium 55%, low 80%, passed 100%. The overall score averages measured categories. Findings with the same category, rule and URL count once. Site-wide scoring averages weight across pages within each rule family so repeating one template does not crowd out other checks. Unavailable checks count toward eligible coverage but have no failure weight. Incomplete audits cap a would-be perfect overall score at 99. Google uses a separate ranking system. PDF reports group action items with evidence per affected page. JSON and CSV carry individual findings.

[PageSpeed Insights API guide](https://developers.google.com/speed/docs/insights/v5/get-started) · [Browser Run pricing](https://developers.cloudflare.com/browser-run/pricing/) · [Browser Run limits](https://developers.cloudflare.com/browser-run/limits/)

## Global coverage gate

The public release ships the fallback scope and a separate, authenticated egress gateway implementation. Worker TCP sockets block Cloudflare IP ranges. Worker `resolveOverride` has zone restrictions and ordinary `fetch()` resolves the destination independently of a DNS preflight. The strict public routing flag controls routing and cannot establish the exact IP used at connection time.

The gateway resolves A and AAAA as absolute names, rejects any nonpublic answer in either family, dials a vetted literal, and verifies the connected peer. TLS uses the original hostname for SNI and standard certificate and hostname verification. It uses no HTTP proxy, redirects, credentials, cookies, or caller-selected upstream headers. The Worker follows up to three verified same-site hops and never follows HTTPS downgrades. Gateway responses carry a finite allowlist of upstream headers and a bounded body. The gateway applies independent request, connection, concurrency and byte limits. The Worker connects only to a configured, fixed HTTPS gateway endpoint and rejects any gateway redirect.

The minimum missing infrastructure is one independently hosted, always-on Go gateway with direct public TCP egress on 80/443, DNS, a publicly trusted HTTPS listener on port 443, and an outbound firewall denying access to private, link-local, metadata and provider control-plane networks. Reuse an existing authorized host if available. Deploy `seo-api/egress` with `EGRESS_CERT`, `EGRESS_KEY`, and a strong `EGRESS_TOKEN` through the host's secret manager. Set Worker `EGRESS_URL` to that fixed HTTPS `/v1/fetch` endpoint and bind the matching token as a Worker secret. Keep `AUDIT_PUBLIC` unset for allowlisted canaries, then verify the gateway host's firewall, pinning and TLS on public and controlled fixture sites including Cloudflare-proxied targets. Enable `AUDIT_PUBLIC=true` only after that verification. The Codex Cloud preview is authenticated and task-scoped. It cannot provide this public production gateway. An opted-in local direct-network run returned upstream errors for all six smoke hosts, so the public-mode production gate remains closed.

[Cloudflare TCP socket restrictions](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/) · [Request options and resolveOverride](https://developers.cloudflare.com/workers/runtime-apis/request/) · [Strict public routing](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)

## Budgets, monitoring, and rollback

Each Worker request has a 9-second wall-time budget, 3.5-second fetch deadlines, and 18 outbound operations. The central SQLite Durable Object admits at most 100 scan API calls per minute and 8,000 per UTC day. The Worker also uses per-location limits of 24 calls per caller, 60 per site, and 120 overall per minute. Those bindings are approximate and location-scoped. The gateway has separate per-process caps of 30 hops per host, 100 hops per minute, 8,000 per day and 12 in flight. Its counters reset on restart. A short edge-local backoff caches upstream busy outcomes, and robots policies expire after two minutes. Set `AUDIT_PAUSED=true` to close the audit endpoint independently of health.

Response usage records Worker DNS lookups, target or gateway requests, inspected bytes and elapsed wall time. It excludes gateway-internal DNS and TLS operations. Logs contain counts and outcome codes. User URLs, queries, keywords and IPs are excluded from application log messages. Cloudflare CPU measurements come from account observability and cannot be inferred from elapsed time. With the 8,000-admission cap, two-call single scans have a ceiling of 4,000 per day and 14-call full configured scans have a ceiling of 571. These are configuration ceilings before rate limits, retries, and upstream constraints.

The existing Builds project deploys from `main` and `seo-api/`. Verify both Workers Builds and Pages, live `/health`, production audits, language pages and old routes. If the upgrade must be removed, pause audits or clear `AUDIT_PUBLIC` first as applicable. Roll the application back to the previous verified revision `5592ed2f100631931ca2c770a69abd9821d4fcbf` using a revert on `main`. Retain the deployed Durable Object migration tag and class if the Cloudflare migration history requires it. Confirm `/health`, both fallback origins and the three frontend routes after rollback.

[Workers Free limits](https://developers.cloudflare.com/workers/platform/limits/) · [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/) · [Rate limiter semantics](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
