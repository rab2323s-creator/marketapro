import {test} from 'node:test';
import {gzipSync} from 'node:zlib';
import assert from 'node:assert/strict';
import {createWorker} from '../src/index.js';
import {boundedBody, createTransport, destination, gatewayConfiguration, isPublicAddress, LIMITS} from '../src/transport.js';
import {inspectSite, isAllowed, parseRobots, parseSitemap} from '../src/discovery.js';
import {ApiError, cleanUrl, csvCell, scan, score} from '../../tools/seo-analyzer/engine.js';

const origin = 'https://marketapro.com';
const base = `${origin}/`;
const okLimit = {limit: async () => ({success: true})};
const env = {CLIENT_LIMIT: okLimit, SITE_LIMIT: okLimit, EDGE_LIMIT: okLimit, AUDIT_BUDGET: {getByName: () => ({fetch: async () => new Response(null, {status: 204})})}};
const post = (body, headers = {}) => new Request('https://audit.test/v1/page', {method: 'POST',
  headers: {'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1', ...headers}, body: JSON.stringify(body)});
const publicDns = (url, records) => {
  const type = url.searchParams.get('type') === 'A' ? 1 : 28;
  return Response.json({Status: 0, Answer: records || (type === 1 ? [{type, data: '185.199.108.153'}] : [])});
};

test('exact destination scope and public address classification', () => {
  assert.equal(destination('https://marketapro.com/a#part').href, `${origin}/a`);
  assert.equal(destination('/a', base).href, `${origin}/a`);
  assert.equal(destination('https://www.marketapro.com/a', base).hostname, 'www.marketapro.com');
  for (const input of ['localhost', 'https://example.com/', 'https://marketapro.com.example.com/', 'https://marketapro.com:445/',
    'https://marketapro.com/?tracking=x', 'file:///document', 'https://username@marketapro.com/']) {
    assert.throws(() => destination(input));
  }
  assert.throws(() => destination('https://vivamediacreative.com/', base), {code: 'destination_unsupported'});
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '192.0.2.1', '192.88.99.1', '224.1.1.1']) {
    assert.equal(isPublicAddress(address, 1), false, address);
  }
  for (const address of ['::1', '::ffff:7f00:1', 'fe80::a', 'fc00::1', '2001:db8::1', '2002::1']) {
    assert.equal(isPublicAddress(address, 28), false, address);
  }
  assert.equal(isPublicAddress('185.199.108.153', 1), true);
  assert.equal(isPublicAddress('2606:50c0:8000::153', 28), true);
});

test('transport stops an unverifiable destination before any target request', async () => {
  let requested = false;
  const transport = createTransport({fetcher: async uri => {
    const url = new URL(uri);
    if (url.hostname === 'cloudflare-dns.com') return publicDns(url,
      url.searchParams.get('type') === 'A' ? [{type: 1, data: '185.199.108.153'}, {type: 1, data: '10.5.0.10'}] : []);
    requested = true;
    throw new Error('unexpected target request');
  }});
  await assert.rejects(transport.get(base, {limit: 100}), {code: 'destination_unsupported'});
  assert.equal(requested, false);
});

test('redirects are validated in manual mode and never cross the approved site', async () => {
  const calls = [];
  const transport = createTransport({fetcher: async (uri, options) => {
    const url = new URL(uri);
    if (url.hostname === 'cloudflare-dns.com') return publicDns(url);
    assert.equal(options.redirect, 'manual');
    assert.equal(Object.keys(options.headers).some(header => /^authorization$|^cookie$/i.test(header)), false);
    calls.push(uri);
    return new Response(null, {status: 302, headers: {Location: 'https://example.com/'}});
  }});
  await assert.rejects(transport.get(base, {limit: 100}), {code: 'destination_unsupported'});
  assert.deepEqual(calls, [base]);
});

test('redirect count, timing, manual requests, and byte budget', async () => {
  const transport = createTransport({fetcher: async uri => {
    const url = new URL(uri);
    if (url.hostname === 'cloudflare-dns.com') return publicDns(url);
    if (url.pathname === '/') return new Response(null, {status: 301, headers: {Location: '/next'}});
    return new Response('123456');
  }});
  const result = await transport.get(base, {limit: 5});
  assert.equal(result.url, `${origin}/next`);
  assert.equal(result.chain[0].status, 301);
  assert.ok(result.elapsedMs >= 0);
  assert.equal(new TextDecoder().decode(result.data), '12345');
  assert.equal(result.truncated, true);
  assert.deepEqual({...transport.usage(), wallMs: 0}, {dnsRequests: 2, targetRequests: 2, inspectedBytes: 5, wallMs: 0});
});

test('bounded readers cancel cleanly on request deadline', async () => {
  let cancelled = false;
  const body = new ReadableStream({cancel() { cancelled = true; }});
  const controller = new AbortController();
  const read = boundedBody(new Response(body), 100, controller.signal);
  controller.abort();
  await assert.rejects(read, {code: 'timeout'});
  assert.equal(cancelled, true);
  assert.equal((await boundedBody(new Response('12345'), 5)).truncated, false);
});

test('robots selects explicit combined groups, longest path and allow-on-tie', () => {
  const policy = parseRobots('User-agent: *\nDisallow: /\nSitemap: https://marketapro.com/sitemap.xml\n' +
    'User-agent: MarketAProBot\nDisallow: /private\nAllow: /private/public$\n\n' +
    'User-agent: marketaprobot\nDisallow: /*.pdf$\nAllow: /files/guide.pdf$\nDisallow: /caf%C3%A9');
  const allows = path => isAllowed(new URL(path, base), policy.rules);
  assert.equal(allows('/'), true);
  assert.equal(allows('/private'), false);
  assert.equal(allows('/private/public'), true);
  assert.equal(allows('/private/public/'), false);
  assert.equal(allows('/other/report.pdf'), false);
  assert.equal(allows('/files/guide.pdf'), true);
  assert.equal(allows('/café'), false);
  assert.deepEqual(policy.sitemaps, [`${origin}/sitemap.xml`]);
});

test('sitemap parsing accepts canonical XML and excludes nested image locations', () => {
  const xml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
    <url><loc>${origin}/a</loc><image:image><image:loc>${origin}/a.png</image:loc></image:image></url></urlset>`;
  assert.deepEqual(parseSitemap(xml), {kind: 'urlset', locations: [`${origin}/a`], total: 1});
  const over = `<urlset>${'<url><loc>https://marketapro.com/</loc></url>'.repeat(LIMITS.sitemapUrls + 1)}</urlset>`;
  assert.equal(parseSitemap(over).locations.length, LIMITS.sitemapUrls);
  assert.throws(() => parseSitemap('<!DOCTYPE urlset><urlset/>'));
  assert.throws(() => parseSitemap('<urlset><url><loc>missing close</url>'));
});

test('API keeps health compatibility, rejects disallowed origins and fails closed on limits', async () => {
  const worker = createWorker({fetcher: () => { throw new Error('must not fetch'); }});
  assert.equal((await worker.fetch(new Request('https://audit.test/health', {method: 'HEAD'}), env)).status, 200);
  const cors = await worker.fetch(new Request('https://audit.test/v1/page', {method: 'OPTIONS', headers: {
    Origin: origin, 'Access-Control-Request-Method': 'POST'
  }}), env);
  assert.equal(cors.status, 204);
  assert.equal(cors.headers.get('access-control-allow-origin'), origin);
  const denied = await worker.fetch(post({url: base}, {Origin: 'https://example.com'}), env);
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  assert.equal((await worker.fetch(post({url: base}), {})).status, 503);
  assert.equal((await worker.fetch(post({url: base}, {'Content-Type': 'text/plain'}), env)).status, 415);
  assert.equal((await worker.fetch(post({url: base, padding: 'x'.repeat(4096)}), env)).status, 413);
  const limited = await worker.fetch(post({url: base}), {...env, CLIENT_LIMIT: {limit: async () => ({success: false})}});
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
});

test('score excludes untested checks, preserves tested zeros, and equally weights categories', () => {
  const result = score([{category: 'technical', code: 'http', url: base, severity: 'critical', weight: 99}, {category: 'technical', code: 'canonical', url: base, severity: 'not_tested', weight: 100},
    {category: 'onpage', severity: 'passed', weight: 1}, {category: 'content', severity: 'low', weight: 0}]);
  assert.equal(result.overall, 50);
  assert.equal(result.categories.technical.score, 0);
  assert.equal(result.categories.content.score, null);
  assert.equal(score([]).overall, null);
});

test('CSV exports quote data and guard spreadsheet formulas', () => {
  assert.equal(csvCell('="x"'), `"'=""x"""`);
  assert.equal(csvCell('  +value'), '"\'  +value"');
  assert.equal(csvCell('regular, value'), '"regular, value"');
  assert.equal(cleanUrl('marketapro.com/'), base);
  assert.throws(() => cleanUrl(''));
});

test('client crawl caps pages, deduplicates links, reports a measured broken link and preserves quota partials', async () => {
  const asPage = (url, options = {}) => ({url, requestedUrl: url, status: 200, redirectChain: [], findings: [],
    meta: {titles: ['Example'], descriptions: ['Example body']}, content: {fingerprint: '1'}, alternates: [], performance: {sampled: false},
    links: {internal: [], omitted: 0}, ...options});
  const broken = `${origin}/broken`;
  const calls = [];
  const progress = [];
  const result = await scan({url: base, keywords: [], pageLimit: 3, depthLimit: 1, competitors: ['https://vivamediacreative.com/'],
    onProgress: update => progress.push(update), request: async (type, {url}) => {
      calls.push([type, url]);
      if (type === 'site') return {sitemap: {state: 'available', urls: [broken], complete: true, total: 1}};
      if (url === base) return asPage(url, {links: {internal: [{url: broken}, {url: broken}], omitted: 0}});
      if (url === broken) return asPage(url, {status: 404, meta: null});
      throw new ApiError('rate_limited', true);
    }});
  assert.equal(calls.length, 4);
  assert.equal(result.pages.length, 2);
  assert.equal(progress.at(-1).type, 'quota_exceeded');
  assert.equal(result.status, 'quota_exceeded');
  assert.equal(result.usage.apiRequests, 4);
  assert.ok(result.findings.some(item => item.code === 'broken_links' && item.severity === 'high'));
  assert.equal(result.comparison.length, 0);
  assert.ok(result.checkpoint);
  assert.equal(result.coverage.resourceLimited, true);
});

test('arbitrary hostname is sent only to a configured gateway and default transport fails closed', async () => {
  const target = 'https://example.com/?page=2';
  assert.throws(() => destination(target), {code: 'destination_unsupported'});
  assert.equal(destination('https://example.com/?utm_source=email&page=2', undefined, true).href, target);
  assert.throws(() => destination('https://example.com/?page=2&page=3', undefined, true), {code: 'query_unsupported'});
  assert.throws(() => gatewayConfiguration({AUDIT_PUBLIC: 'true'}), {code: 'egress_unavailable'});
  const gateway = gatewayConfiguration({AUDIT_PUBLIC: 'true', EGRESS_URL: 'https://egress.example.net/v1/fetch',
    EGRESS_TOKEN: 'x'.repeat(40)});
  const calls = [];
  const transport = createTransport({gateway, fetcher: async (uri, options) => {
    calls.push(uri);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization, 'Bearer ' + 'x'.repeat(40));
    assert.deepEqual(JSON.parse(options.body), {url: target, kind: 'page'});
    return new Response('body', {headers: {'X-Audit-Status': '200', 'X-Audit-Content-Type': 'text/html'}});
  }});
  assert.equal((await transport.get(target, {limit: 100})).data.length, 4);
  assert.deepEqual(calls, ['https://egress.example.net/v1/fetch']);
  assert.equal(transport.usage().dnsRequests, 0);
});

test('nested and multiple sitemaps support gzip with an expanded-byte limit', async () => {
  const common = {rules: [], status: 200, state: 'available', url: base + 'robots.txt'};
  const sitemap = (kind, tag, urls) => `<${kind}>${urls.map(url => `<${tag}><loc>${url}</loc></${tag}>`).join('')}</${kind}>`;
  const robots = {read: async () => ({...common, sitemaps: [base + 'index.xml', base + 'extra.xml']}), enforce: async () => {}};
  const files = {
    '/index.xml': sitemap('sitemapindex', 'sitemap', [base + 'nested.xml']),
    '/nested.xml': sitemap('sitemapindex', 'sitemap', [base + 'leaf.xml.gz']),
    '/leaf.xml.gz': gzipSync(sitemap('urlset', 'url', [base + 'product/'])),
    '/extra.xml': sitemap('urlset', 'url', [base + 'article/'])
  };
  const transport = createTransport({fetcher: async input => {
    const url = new URL(input);
    if (url.hostname === 'cloudflare-dns.com') return publicDns(url);
    return new Response(files[url.pathname], {headers: {'Content-Type': 'application/xml'}});
  }});
  const result = await inspectSite(new URL(base), transport, robots);
  assert.equal(result.sitemap.complete, true);
  assert.equal(result.sitemap.files.length, 4);
  assert.deepEqual(new Set(result.sitemap.urls), new Set([base + 'article/', base + 'product/']));
  files['/extra.xml'] = gzipSync('<urlset>' + ' '.repeat(LIMITS.sitemapBytes + 1) + '</urlset>');
  const expanded = await inspectSite(new URL(base), transport, robots);
  assert.equal(expanded.sitemap.complete, false);
  assert.equal(expanded.sitemap.files.find(file => file.url.endsWith('extra.xml')).state, 'sitemap_too_large');
});

test('failed and cancelled audits avoid completion and resume keeps prior results', async () => {
  const phases = [];
  const options = {url: base, competitors: [], keywords: [], pageLimit: 2, depthLimit: 1, onProgress: update => phases.push(update.type)};
  const failure = await scan({...options, request: async () => { throw new ApiError('destination_unsupported', true); }});
  assert.equal(failure.status, 'failed');
  assert.equal(phases.includes('complete'), false);
  const child = base + 'child/';
  const controller = new AbortController();
  const page = url => ({url, status: 200, requestedUrl: url, redirectChain: [], findings: [],
    links: {internal: url === base ? [{url: child}] : [], omitted: 0}, performance: {sampled: false}});
  const interrupted = await scan({...options, signal: controller.signal, request: async (kind, {url}) => {
    if (kind === 'site') return {};
    if (url === base) return page(url);
    controller.abort();
    throw new ApiError('cancelled', true);
  }});
  assert.equal(interrupted.status, 'cancelled');
  assert.equal(interrupted.pages.length, 1);
  const resumed = await scan({...options, initial: interrupted.checkpoint, request: async (kind, {url}) => {
    assert.equal(kind, 'page');
    assert.equal(url, child);
    return page(url);
  }});
  assert.equal(resumed.status, 'complete');
  assert.equal(resumed.pages.length, 2);
});

test('score deduplicates a finding and withholds perfect overall scores from incomplete coverage', () => {
  const finding = {url: base, category: 'technical', code: 'http', weight: 4, severity: 'passed'};
  const result = score([finding, finding, {...finding, code: 'canonical', severity: 'not_tested'}]);
  assert.equal(result.categories.technical.tested, 1);
  assert.equal(result.coverage, 50);
  assert.equal(result.overall, 99);
  assert.equal(result.confidence, 'limited');
});
