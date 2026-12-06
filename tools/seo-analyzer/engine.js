export const CATEGORIES = ["technical", "onpage", "crawl", "content", "performance", "accessibility"];
export const SEVERITIES = ["critical", "high", "medium", "low", "passed", "not_tested"];
const values = {critical: 0, high: 0.25, medium: 0.55, low: 0.8, passed: 1};
export const MAX_PAGES = 10;
export const CRAWL_MODES = [10, 25, 50, 100];
export const MAX_COMPETITORS = 3;
const REPORT_VERSION = "2.0";

export class ApiError extends Error {
  constructor(code, fatal = false, usage) { super(code); this.code = code; this.fatal = fatal; this.usage = usage; }
}

export function cleanUrl(input) {
  const value = input.trim();
  const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}`);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port || url.href.length > 1500) {
    throw new ApiError("invalid_url");
  }
  const params = [...url.searchParams].filter(([key]) => !/^(?:utm_[a-z0-9_]+|gclid|dclid|fbclid|msclkid)$/i.test(key));
  if (params.length > 1 || params.some(([key, val]) => !["page", "paged"].includes(key) ||
    !/^[1-9]\d{0,2}$/.test(val) || Number(val) > 100)) throw new ApiError("query_unsupported");
  url.search = new URLSearchParams(params).toString();
  url.hash = "";
  return url.href;
}

export function score(findings, {siteWide = false, sampled = false} = {}) {
  const categories = Object.fromEntries(CATEGORIES.map(category => [category, {score: null, tested: 0, intended: 0, possible: 0, earned: 0}]));
  const unique = new Map();
  for (const item of sortFindings(findings)) {
    const key = JSON.stringify([item.category, item.code, item.url]);
    if (item.weight && categories[item.category] && !unique.has(key)) unique.set(key, item);
  }
  const weights = new Map();
  for (const {category, code, severity, weight} of unique.values()) {
    const group = categories[category];
    group.intended++;
    if (!(severity in values)) continue;
    group.tested++;
    const key = JSON.stringify([category, code]);
    const family = weights.get(key) || {group, possible: 0, earned: 0, count: 0};
    family.possible += weight;
    family.earned += weight * values[severity];
    family.count++;
    weights.set(key, family);
  }
  for (const {group, possible, earned, count} of weights.values()) {
    group.possible += possible / (siteWide ? count : 1);
    group.earned += earned / (siteWide ? count : 1);
  }
  for (const group of Object.values(categories)) {
    if (group.possible) group.score = Math.round(100 * group.earned / group.possible);
  }
  const measured = Object.values(categories).filter(group => group.score !== null);
  const tested = Object.values(categories).reduce((sum, group) => sum + group.tested, 0);
  const intended = Object.values(categories).reduce((sum, group) => sum + group.intended, 0);
  const coverage = intended ? Math.round(100 * tested / intended) : 0;
  let overall = measured.length ? Math.round(measured.reduce((sum, group) => sum + group.earned / group.possible, 0) * 100 / measured.length) : null;
  const incomplete = sampled || coverage < 100 || measured.length !== CATEGORIES.length;
  if (overall === 100 && incomplete) overall = 99;
  return {overall, categories, coverage, measuredCategories: measured.length, confidence: overall === null ? "not_tested" :
    sampled || measured.length < 4 || coverage < 75 ? "limited" : incomplete ? "moderate" : "high_confidence"};
}

export function sortFindings(findings) {
  return [...findings].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || b.weight - a.weight || a.code.localeCompare(b.code));
}

const finding = (url, category, code, severity, evidence = [], weight = 1) => ({url, category, code, severity, evidence, weight});
const normalize = text => text?.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
const identity = input => { const url = new URL(input); return `${url.hostname.replace(/^www\./, '')}${url.pathname}${url.search}`; };

function duplicateFindings(pages) {
  const output = [];
  const definitions = [
    ["duplicate_title", "onpage", page => normalize(page.meta?.titles[0]), 3],
    ["duplicate_description", "onpage", page => normalize(page.meta?.descriptions[0]), 2],
    ["duplicate_body", "content", page => page.content?.fingerprint, 3]
  ];
  for (const [code, category, keyFor, weight] of definitions) {
    const keys = new Map();
    for (const page of pages) {
      const key = keyFor(page);
      if (!key) continue;
      if (!keys.has(key)) keys.set(key, []);
      keys.get(key).push(page.url);
    }
    for (const urls of keys.values()) {
      if (urls.length < 2) continue;
      for (const url of urls) output.push(finding(url, category, code, "medium", urls.filter(other => other !== url), weight));
    }
  }
  for (let index = 0; index < pages.length; index++) {
    const first = pages[index];
    const sample = first.content?.similaritySample || [];
    if (sample.length < 20) continue;
    const matches = [];
    for (const second of pages.slice(index + 1)) {
      const other = second.content?.similaritySample || [];
      if (other.length < 20 || first.content.fingerprint === second.content?.fingerprint) continue;
      const boundary = Math.min(sample.at(-1), other.at(-1));
      const a = new Set(sample.filter(value => value <= boundary));
      const b = other.filter(value => value <= boundary);
      const common = b.filter(value => a.has(value)).length;
      const denominator = a.size + b.length - common;
      if (denominator >= 20 && common / denominator >= 0.8) matches.push(`${Math.round(100 * common / denominator)}% · ${second.url}`);
    }
    if (matches.length) output.push(finding(first.url, "content", "near_duplicate", "low", matches.slice(0, 8), 0));
  }
  return output;
}

function auditSite(site, pages, failures, coverage, startingUrl) {
  const htmlPages = pages.filter(page => page.meta);
  const output = pages.flatMap(page => page.findings);
  const siteFindings = [];
  for (const failure of failures) output.push(finding(failure.url, "crawl", failure.code === "robots_disallowed" ? "blocked_robots" : "fetch_failed",
    failure.code === "robots_disallowed" ? "medium" : "not_tested", [failure.code], 1));
  if (site?.robots) {
    const robots = site.robots;
    siteFindings.push(finding(startingUrl, "crawl", "robots", robots.state === "available" ? "passed" : "low",
      [robots.url, robots.status, robots.rules], 1));
  }
  if (site?.sitemap) {
    const sitemap = site.sitemap;
    const severity = {available: sitemap.rejected ? "low" : "passed", sitemap_missing: "low", sitemap_invalid: "medium"};
    siteFindings.push(finding(startingUrl, "crawl", "sitemap", severity[sitemap.state] || "not_tested",
      [sitemap.url, sitemap.state, sitemap.urls.length, sitemap.total, sitemap.rejected], 2));
  }
  if (htmlPages.length < 2) {
    for (const [code, category] of [["duplicate_title", "onpage"], ["duplicate_description", "onpage"], ["duplicate_body", "content"]]) {
      output.push(finding(startingUrl, category, code, "not_tested", [htmlPages.length]));
    }
  }
  output.push(...duplicateFindings(htmlPages));
  const byUrl = new Map();
  for (const page of pages) {
    byUrl.set(page.url, page);
    byUrl.set(page.requestedUrl, page);
    for (const hop of page.redirectChain) byUrl.set(hop.url, page);
  }
  for (const page of htmlPages) {
    const broken = page.links.internal.filter(link => [404, 410].includes(byUrl.get(link.url)?.status));
    if (broken.length) output.push(finding(page.url, "crawl", "broken_links", "high",
      broken.map(link => `${byUrl.get(link.url).status} ${link.url}`), 3));
    const redirected = page.links.internal.filter(link => byUrl.has(link.url) && byUrl.get(link.url).url !== link.url);
    if (redirected.length) output.push(finding(page.url, "crawl", "redirected_links", "low",
      redirected.slice(0, 10).map(link => `${link.url} → ${byUrl.get(link.url).url}`), 0));
    const canonicalTarget = page.canonical?.length === 1 ? byUrl.get(page.canonical[0]) : null;
    if (canonicalTarget && canonicalTarget !== page && (canonicalTarget.status >= 400 || canonicalTarget.indexability === "noindex" ||
      canonicalTarget.indexability === "canonical_elsewhere" || canonicalTarget.url !== page.canonical[0])) {
      output.push(finding(page.url, "crawl", "canonical_target", "high",
        [page.canonical[0], canonicalTarget.status, canonicalTarget.indexability, canonicalTarget.url], 2));
    }
    const tested = page.links.internal.filter(link => byUrl.has(link.url)).length;
    if (!broken.length) output.push(finding(page.url, "crawl", "broken_links", tested ? "passed" : "not_tested", [tested, page.links.internal.length], 1));
    const brokenAlternates = page.alternates.filter(tag => {
      const alternate = byUrl.get(tag.url);
      return alternate?.meta && !alternate.performance.sampled && !alternate.alternates.some(back => back.url === page.url);
    });
    if (brokenAlternates.length) output.push(finding(page.url, "technical", "hreflang_reciprocal", "medium",
      brokenAlternates.map(tag => `${tag.lang} · ${tag.url}`)));
  }
  if (coverage.completeLinkGraph && site?.sitemap?.complete) {
    const reachable = new Set(pages.filter(page => page.depth !== null).flatMap(page => [page.url, page.requestedUrl, ...page.redirectChain.map(hop => hop.url)].map(identity)));
    for (const url of site.sitemap.urls.filter(url => !reachable.has(identity(url))).slice(0, 25)) {
      output.push(finding(url, "crawl", "orphan_candidate", "low", [startingUrl], 0));
    }
  } else output.push(finding(startingUrl, "crawl", "orphan_candidate", "not_tested", [], 0));
  return {findings: sortFindings([...output, ...siteFindings]), siteFindings};
}

const quotaErrors = new Set(["rate_limited", "quota", "budget", "egress_quota", "limiter_unavailable"]);
const stopCodes = new Set(["upstream_busy", "rate_limited", "quota", "budget", "egress_quota", "egress_unavailable", "limiter_unavailable"]);
const addressPattern = candidate => /(?:^|\/)\d{4}\/(?:0?[1-9]|1[0-2])(?:\/|$)|(?:^|\/)(?:calendar|feed|wp-json)(?:\/|$)/i.test(new URL(candidate).pathname);
const likelyPage = candidate => !/\.(?:pdf|zip|gz|jpg|jpeg|png|gif|webp|svg|css|js|mp4)(?:$|\?)/i.test(candidate);
const rank = entry => (new URL(entry.url).search ? 10 : 0) + (new URL(entry.url).pathname.split('/').filter(Boolean).length);
const sleep = duration => new Promise(resolve => setTimeout(resolve, duration));

export async function scan({url, keywords, pageLimit, depthLimit, competitors, request, onProgress, initial, signal, throttle = 0}) {
  pageLimit = Math.max(1, Math.min(Number(pageLimit) || 1, CRAWL_MODES.at(-1)));
  const state = initial ?? {startedAt: new Date().toISOString(), pages: [], errors: [], comparison: [], queue: [{url, depth: 0, source: "entry"}],
    seen: [url], siteDone: false, site: null, siteError: null, missingDepth: false, linkRemainder: false, sitemapIndex: 0, attemptedPages: 0,
    usage: {apiRequests: 0, dnsRequests: 0, targetRequests: 0, inspectedBytes: 0}};
  const {pages, errors, comparison, queue, usage} = state;
  const seen = new Set(state.seen);
  const finalUrls = new Set(pages.map(page => page.url));
  const maxSteps = 1 + pageLimit + competitors.length;
  let reason;
  let cancelled = false;
  function notice(type, target = url) { onProgress({step: usage.apiRequests, max: Math.max(maxSteps, usage.apiRequests), type, url: target}); }
  async function run(type, target, typeKeywords = []) {
    if (signal?.aborted) throw new ApiError("cancelled", true);
    if (throttle && usage.apiRequests) await sleep(throttle);
    if (signal?.aborted) throw new ApiError("cancelled", true);
    notice(type, target);
    usage.apiRequests++;
    let result;
    try { result = await request(type === "discovering" ? "site" : "page", {url: target, keywords: typeKeywords}); }
    catch (error) { result = error; }
    for (const key of ["dnsRequests", "targetRequests", "inspectedBytes"]) usage[key] += result?.usage?.[key] || 0;
    if (result instanceof Error) throw result;
    return result;
  }
  function stop(error) {
    if (signal?.aborted || error.code === "cancelled") { cancelled = true; return true; }
    if (error.fatal || stopCodes.has(error.code)) { reason = error.code || "scan_unavailable"; return true; }
    return false;
  }
  notice("waiting");
  if (!state.siteDone) {
    try { state.site = await run("discovering", url); state.siteDone = true; state.siteError = null; }
    catch (error) {
      if (!signal?.aborted) state.siteError = error.code || "scan_unavailable";
      if (!stop(error)) state.siteDone = true;
    }
  }
  const sitemapUrls = state.site?.sitemap?.urls || [];
  while (state.attemptedPages < pageLimit && !cancelled && !reason) {
    let next = queue.shift();
    while (!next && state.sitemapIndex < sitemapUrls.length) {
      const candidate = sitemapUrls[state.sitemapIndex++];
      if (seen.has(candidate)) continue;
      if (addressPattern(candidate) || !likelyPage(candidate)) { state.linkRemainder = true; continue; }
      seen.add(candidate);
      next = {url: candidate, depth: null, source: "sitemap"};
    }
    if (!next) break;
    if (finalUrls.has(next.url)) continue;
    try {
      const page = await run(next.depth === 0 || pageLimit === 1 ? "analyzing" : "crawling", next.url, keywords);
      state.attemptedPages++;
      if (finalUrls.has(page.url)) {
        const existing = pages.find(entry => entry.url === page.url);
        existing.redirectChain.push(...page.redirectChain.filter(hop => !existing.redirectChain.some(previous => previous.url === hop.url)));
        continue;
      }
      finalUrls.add(page.url);
      for (const hop of page.redirectChain) seen.add(hop.url);
      seen.add(page.url);
      const pageScores = score(page.findings, {sampled: page.performance?.sampled});
      pages.push({...page, pageScores, comparisonScores: next.depth === 0 ? pageScores : undefined, depth: next.depth, source: next.source});
      if (!page.links || next.depth === null) continue;
      const candidates = page.links.internal.filter(link => !link.nofollow && !seen.has(link.url));
      candidates.sort((a, b) => rank(a) - rank(b));
      for (const link of candidates) {
        if (seen.has(link.url)) continue;
        if (addressPattern(link.url) || !likelyPage(link.url)) { state.linkRemainder = true; continue; }
        if (next.depth >= depthLimit) { state.missingDepth = true; continue; }
        if (queue.length >= 200) { state.linkRemainder = true; break; }
        seen.add(link.url);
        queue.push({url: link.url, depth: next.depth + 1, source: "link"});
      }
    } catch (error) {
      if (stop(error)) { queue.unshift(next); break; }
      state.attemptedPages++;
      errors.push({...next, code: error.code || "scan_unavailable"});
    }
  }
  while (comparison.length < competitors.length && !cancelled && !reason) {
    const competitor = competitors[comparison.length];
    try {
      const entry = await run("comparing", competitor, keywords);
      comparison.push({...entry, scores: score(entry.findings, {sampled: entry.performance?.sampled})});
    } catch (error) {
      // A competitor's own origin can fail independently of the rest of the comparison.
      if (signal?.aborted || quotaErrors.has(error.code) || error.code === "egress_unavailable") { stop(error); break; }
      comparison.push({url: competitor, error: error.code || "scan_unavailable"});
    }
  }
  state.seen = [...seen];
  const linkedPages = pages.filter(page => page.depth !== null);
  const coverage = {pageLimit, depthLimit, attemptedPages: state.attemptedPages, remainingLinkedUrls: queue.length,
    depthLimited: state.missingDepth, sitemapDiscovered: sitemapUrls.length, resourceLimited: Boolean(reason),
    completeLinkGraph: Boolean(!queue.length && !state.missingDepth && !state.linkRemainder && new URL(url).pathname === '/' && !new URL(url).search &&
      linkedPages[0]?.meta && !errors.some(error => error.depth !== null) && linkedPages.every(page =>
        page.meta && !page.performance.sampled && !page.links.omitted && page.links.internal.every(link => !link.nofollow)))};
  const {findings, siteFindings} = auditSite(state.site, pages, errors, coverage, url);
  const status = cancelled ? "cancelled" : quotaErrors.has(reason) ? "quota_exceeded" :
    !pages.length ? "failed" : reason || state.siteError || errors.length || comparison.some(entry => entry.error) ||
      sitemapUrls.length && !state.site?.sitemap?.complete ? "partial" : "complete";
  notice(status);
  const resumable = (cancelled || quotaErrors.has(reason) || reason === "upstream_busy") && (!state.siteDone || queue.length || comparison.length < competitors.length);
  return {reportVersion: REPORT_VERSION, status, reason, startedAt: state.startedAt, measuredAt: new Date().toISOString(), url, keywords,
    site: state.site, siteError: state.siteError, pages, errors, comparison, coverage, usage, findings, siteFindings,
    scores: score(pages.length ? findings : [], {siteWide: true, sampled: !coverage.completeLinkGraph || status !== "complete"}),
    checkpoint: resumable ? state : null};
}

export function csvCell(value) {
  let text = String(value ?? "").replace(/\u0000/g, "");
  if (/^(?:[\s\uFEFF]*[=+\-@＝＋－＠]|[\t\r\n])/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}
