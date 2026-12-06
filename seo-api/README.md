# MarketAPro SEO Analyzer

The analyzer adds three static GitHub Pages routes. The existing Worker serves the JSON API. The browser coordinates scans one request at a time and creates reports locally.

| Language | Landing page |
| --- | --- |
| Arabic | `https://marketapro.com/tools/seo-analyzer/` |
| English | `https://marketapro.com/tools/seo-analyzer/en/` |
| German | `https://marketapro.com/tools/seo-analyzer/de/` |

## Run and validate

Use Node.js 22 or later. Run these commands from `seo-api/`.

```sh
npm ci
npm test
node scripts/build-pages.mjs --check
npm run dev
```

`npm test` builds the configured Worker, then runs the Node and native Workerd integration tests. Fixtures cover private or mixed DNS answers, rejected redirects, robots policy, sitemap XML, HTML parsing, evidence and scoring, request limits, CSV encoding and a concurrent rate-limit exercise. `node scripts/build-pages.mjs` regenerates the three static pages from the translations in `tools/seo-analyzer/copy.js`.

## API

The Worker is `https://marketapro-seo-api.rab2323s.workers.dev`. `GET` and `HEAD` on `/` and `/health` expose version, audit coverage, and budget information. Post JSON with `Content-Type: application/json` to `/v1/site` for robots and sitemap discovery or to `/v1/page` for a single-page audit.

```json
{"url":"https://marketapro.com/","keywords":["SEO"]}
```

The URL must be an absolute public HTTP or HTTPS URL on a supported hostname. The analysis rejects credentials, queries and nondefault ports. The page request accepts up to five phrases of at most 80 characters each. Reports list matched fields for each phrase. The first phrase contributes to the score.

Each successful response contains `measuredAt` and `usage` with DNS operations, target requests, inspected bytes and elapsed time. The API returns stable error codes and a `Retry-After` header when a local limiter or a temporary upstream condition rejects a request. Unavailable checks carry no scoring penalty.

## Coverage and limits

The public release allows the apex and `www` hostnames of MarketAPro and Viva Media Creative, the service partner already linked from MarketAPro. The connection is constrained to that site across all redirects and sitemap discoveries. A comparison accepts up to three page URLs within this coverage. Users can run a single-page scan or crawl 3, 6, 9 or 12 pages and set a depth from 1 to 3. Sitemap-only samples have unknown link depth. The Worker does not render JavaScript. External links are counted and listed by origin. Internal broken-link evidence requires an actual `404` or `410` from a crawled destination.

The analyzer inspects up to 192 KiB of HTML or XML per document and 256 KiB for robots. It discovers up to 160 sitemap URLs and inspects the first supported child file when given a sitemap index. It records up to 100 unique same-site links per page. A scan labels a potential orphan only when its sitemap and link graph both meet the completeness checks. Robots directives use product-token or wildcard groups, longest matching rule, and allow-on-tie behavior. Missing robots at `404` or `410` permits crawling. Unreadable or truncated policies stop it.

PDF reports include the severity summary and actionable findings. CSV and JSON include every finding.

Page timings measure the Worker’s requests, including any effects of Worker location and cache. `headersMs` measures the time to final response headers. `elapsedMs` includes redirect handling, checks during the fetch and download time. `htmlBytes` is the number of decoded HTML bytes inspected. `declaredLength` comes from the response header and may reflect a different encoding. Resource and accessibility flags come from markup. The score covers those checks only. The tool has no PageSpeed Insights integration, Lighthouse runner, field Core Web Vitals, search volumes, ranking data or backlink database.

### Score calculation

Each finding identifies a category, severity, evidence, URL, and weight. Localized reports add the explanation, action and expected benefit. Tested values are 0 for critical, 0.25 for high, 0.55 for medium, 0.8 for low and 1 for passed. For a category, divide weighted points earned by the sum of tested weights. Average measured categories equally for the overall 0–100 score, then round for display. Exclude not-tested results and weights of zero. Compare starting-page and competitor-page scores using the same single-page checks.

Weight comes from individual findings. HTTP, indexability and titles carry weight 4. HTTPS, viewport, primary headings, alt coverage and confirmed internal broken links carry weight 3. Canonical, descriptions, heading hierarchy, document language, payload and sitemap checks carry weight 2. Most other tested checks carry weight 1. Duplicate-title and duplicate-text findings carry weight 3 and duplicate descriptions carry weight 2. Orphan candidates and unavailable browser metrics carry weight 0. Editorial length, content and blocking-resource thresholds are prompts for human review.

## Security and operations

- Exact hostname scope, public A and AAAA preflight, manual per-hop validation, standard ports, strict public Cloudflare routing and a blocked HTTPS downgrade limit outbound requests. No user authentication, cookies or headers are forwarded. A DNS preflight does not pin the address used by the Worker at connection time. Expand site coverage only after validating a connector that enforces address policy at connection time. A suitable future design is an authenticated egress gateway that resolves and pins public addresses for each hop, retains normal hostname TLS verification and has network-level private-address denial.
- Each endpoint uses a nine-second wall budget, 3.5-second fetch deadlines, three redirect hops and up to 18 outbound requests. The client runs one endpoint at a time. Limiter bindings enforce approximate location-level budgets of 24 valid requests per caller, 60 per site and 120 per edge location per minute. Requests fail closed if a limiter is missing. Cached robots policies expire after two minutes.
- The browser renders observed metadata, URLs and evidence as text. It never renders inspected HTML. Landing pages include a content security policy, while the API restricts cross-origin calls to the two MarketAPro origins and uses JSON, `nosniff`, `no-store` and `noindex`. CSV cells neutralize spreadsheet formula prefixes.
- Reports stay in the current browser session. Logs contain route, outcome and resource counts. Request bodies, URLs, keywords and IP addresses are excluded from application log messages. Cloudflare’s own request metadata and retention are governed by its platform settings.
- A single scan uses two Worker calls. A 12-page scan with three comparisons uses up to 16. The Workers Free quota of 100,000 incoming requests per day implies idealized upper bounds of 50,000 single-page scans or 6,250 maximum-size scans per day from that quota alone. Preflights, errors, other account traffic, caller and target limits, cache behavior and the 10 ms CPU budget reduce usable capacity. These figures are ceilings, not a load-test result. Review Cloudflare request counts, CPU percentiles and exceeded-CPU events before raising limits.

[Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [Rate limiter semantics](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) · [Public fetch routing](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)

## Release and rollback

The existing Workers Builds configuration deploys `marketapro-seo-api` from `main`, with `seo-api` as the root directory and `npx wrangler deploy` as the deployment command. GitHub Pages publishes the frontend from the same branch. Run validation before changing `main`, then check the Worker’s `/health` version, production CORS, both supported sites and all three landing pages. GitHub Pages and the Worker update independently.

Revert the report refinement and analyzer release commits in reverse order on `main` to roll back both surfaces. The pre-release revision was `79580cfe743143f549ef0aad5e5c8b858763028d`. To stop outbound auditing immediately, an authorized Cloudflare operator can roll the Worker back to that bootstrap deployment before the revert propagates. Verify the health response has `analysisAvailable: false` and check that the existing website still responds.
