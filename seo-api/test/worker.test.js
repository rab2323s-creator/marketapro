import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {convertV4MiniflareOptions, Miniflare, Response} from 'miniflare';
import {LIMITS} from '../src/transport.js';

const html = `<!doctype html><html lang="ar"><head>
<title>دليل SEO لموقع MarketAPro</title><meta name="description" content="a clear description for a sample page that explains its purpose">
<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="canonical" href="/">
<link rel="alternate" hreflang="ar" href="/"><link rel="alternate" hreflang="en" href="/en/">
<link rel="stylesheet" href="/main.css"><script src="/main.js"></script>
<script type="application/ld+json">{"@type":"WebPage"}</script><script type="application/ld+json">{incomplete}</script>
</head><body><header>excludedword</header><main><h1>دليل SEO</h1><h3>Section</h3>
<p>Test evidence supports the audit score.</p><img src="/missing-alt.jpg"><img src="/decorative.jpg" alt="">
<a href="/gone/">A</a><a href="/gone/#anchor">Repeated</a><a href="https://example.com/">Offsite</a>
<a href="/excluded/" rel="nofollow">Do not follow</a></main></body></html>`;

function bindingNamespace(namespace_id, limit) { return {namespace_id, simple: {limit, period: 60}}; }

test('native Worker integration and bounded concurrent usage', {timeout: 30_000}, async context => {
  const outboundCalls = [];
  const worker = new Miniflare(convertV4MiniflareOptions({modules: true, rootPath: fileURLToPath(new URL("../..", import.meta.url)),
    scriptPath: fileURLToPath(new URL('../../.worker-build/index.js', import.meta.url)),
    compatibilityDate: '2026-12-06', compatibilityFlags: ['global_fetch_strictly_public'], cf: false,
    durableObjects: {AUDIT_BUDGET: {className: "AuditBudget", useSQLite: true}},
    ratelimits: {CLIENT_LIMIT: bindingNamespace('9001', 24), SITE_LIMIT: bindingNamespace('9002', 60), EDGE_LIMIT: bindingNamespace('9003', 120)},
    outboundService: async request => {
      const url = new URL(request.url);
      outboundCalls.push(url.href);
      if (url.hostname === 'cloudflare-dns.com') return Response.json({Status: 0, Answer: url.searchParams.get('type') === 'A' ?
        [{type: 1, data: '185.199.108.153'}] : []});
      assert.equal(url.hostname, 'marketapro.com');
      if (url.pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /blocked/\nSitemap: https://marketapro.com/sitemap.xml',
        {headers: {'Content-Type': 'text/plain'}});
      if (url.pathname === '/sitemap.xml') return new Response('<urlset><url><loc>https://marketapro.com/</loc></url></urlset>',
        {headers: {'Content-Type': 'application/xml'}});
      if (url.pathname === '/gone/') return new Response(null, {status: 404});
      if (url.pathname === '/large/') return new Response(html + ' '.repeat(LIMITS.htmlBytes), {headers: {'Content-Type': 'text/html'}});
      if (url.pathname === '/canonical-redirect/') return new Response(null, {status: 308, headers: {Location: '/'}});
      if (url.pathname === '/blocked-redirect/') return new Response(null, {status: 302, headers: {Location: '/blocked/'}});
      return new Response(html, {headers: {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'max-age=600', 'X-Robots-Tag': 'googlebot: noindex'}});
    }}));
  context.after(() => worker.dispose());
  const audit = async (endpoint, path, extra = {}) => {
    const result = await worker.dispatchFetch(`https://scanner.test/v1/${endpoint}`, {method: 'POST', headers: {
      'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1', Origin: 'https://marketapro.com'},
    body: JSON.stringify({url: `https://marketapro.com${path}`, ...extra})});
    return {status: result.status, body: await result.json()};
  };
  const site = await audit('site', '/');
  assert.equal(site.status, 200);
  assert.deepEqual(site.body.sitemap.urls, ['https://marketapro.com/']);
  assert.equal(site.body.robots.rules, 1);
  const {body: page, status} = await audit('page', '/canonical-redirect/', {keywords: ['SEO', 'excludedword']});
  assert.equal(status, 200);
  assert.equal(page.redirectChain[0].status, 308);
  assert.equal(page.meta.titles[0], 'دليل SEO لموقع MarketAPro');
  assert.equal(page.content.headings[0].text, 'دليل SEO');
  assert.deepEqual(page.content.placements[0].fields, ['title', 'h1', 'body']);
  assert.deepEqual(page.content.placements[1].fields, []);
  assert.equal(page.indexability, 'noindex');
  assert.equal(page.findings.find(item => item.code === 'headings').severity, 'medium');
  assert.equal(page.structured.invalid, 1);
  assert.deepEqual(page.structured.typeNames, ['WebPage']);
  assert.equal(page.images.missingAlt, 1);
  assert.equal(page.images.decorative, 1);
  assert.deepEqual(page.links.internal, [{url: 'https://marketapro.com/gone/', nofollow: false},
    {url: 'https://marketapro.com/excluded/', nofollow: true}]);
  assert.equal(page.links.externalCount, 1);
  assert.equal(page.headers.cacheControl, 'max-age=600');
  const blocked = await audit('page', '/blocked-redirect/');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error, 'robots_disallowed');
  assert.equal(outboundCalls.includes('https://marketapro.com/blocked/'), false);
  const gone = await audit('page', '/gone/');
  assert.equal(gone.body.findings.find(item => item.code === 'http').severity, 'critical');
  const large = await audit('page', '/large/');
  assert.equal(large.body.performance.sampled, true);
  assert.equal(large.body.performance.htmlBytes, LIMITS.htmlBytes);
  assert.equal(large.body.content.fingerprint, null);
  assert.equal(large.body.findings.find(item => item.code === 'payload').severity, 'not_tested');
  const {AUDIT_BUDGET} = await worker.getBindings();
  const gate = AUDIT_BUDGET.getByName('quota-test');
  const budgetCalls = await Promise.all(Array.from({length: 101}, () => gate.fetch('https://audit-budget.internal/admit', {method: 'POST'})));
  assert.equal(budgetCalls.filter(response => response.status === 204).length, 100);
  assert.equal(budgetCalls.filter(response => response.status === 429).length, 1);
  const loaded = await Promise.all(Array.from({length: 24}, () => audit('page', '/')));
  assert.ok(loaded.some(response => response.status === 200));
  assert.ok(loaded.some(response => response.status === 429));
  for (const response of loaded) {
    assert.ok([200, 429].includes(response.status));
    if (response.status === 200) assert.ok(response.body.usage.dnsRequests + response.body.usage.targetRequests <= LIMITS.upstreamRequests);
    else assert.equal(response.body.error, 'rate_limited');
  }
});
