export const CATEGORIES = ["technical", "onpage", "crawl", "content", "performance", "accessibility"];
export const SEVERITIES = ["critical", "high", "medium", "low", "passed", "not_tested"];
const values = {critical: 0, high: 0.25, medium: 0.55, low: 0.8, passed: 1};
export const MAX_PAGES = 12;
export const MAX_COMPETITORS = 3;
const REPORT_VERSION = "1.0";

export class ApiError extends Error {
  constructor(code, fatal = false, usage) { super(code); this.code = code; this.fatal = fatal; this.usage = usage; }
}

export function cleanUrl(input) {
  const value = input.trim();
  const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}`);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port || url.search || url.href.length > 1500) {
    throw new ApiError("invalid_url");
  }
  url.hash = "";
  return url.href;
}

export function score(findings) {
  const categories = Object.fromEntries(CATEGORIES.map(category => [category, {score: null, tested: 0, possible: 0, earned: 0}]));
  for (const {category, severity, weight} of findings) {
    if (!(severity in values) || !weight || !categories[category]) continue;
    const group = categories[category];
    group.tested++;
    group.possible += weight;
    group.earned += weight * values[severity];
  }
  for (const group of Object.values(categories)) {
    if (group.possible) group.score = Math.round(100 * group.earned / group.possible);
  }
  const tested = Object.values(categories).filter(group => group.score !== null);
  return {overall: tested.length ? Math.round(tested.reduce((sum, group) => sum + group.earned / group.possible, 0) * 100 / tested.length) : null, categories};
}

export function sortFindings(findings) {
  return [...findings].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || b.weight - a.weight || a.code.localeCompare(b.code));
}

const finding = (url, category, code, severity, evidence = [], weight = 1) => ({url, category, code, severity, evidence, weight});
const normalize = text => text?.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
const identity = input => { const url = new URL(input); return `${url.hostname.replace(/^www\./, '')}${url.pathname}`; };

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
  return output;
}

function auditSite(site, pages, failures, coverage, startingUrl) {
  const htmlPages = pages.filter(page => page.meta);
  const output = pages.flatMap(page => page.findings);
  for (const failure of failures) output.push(finding(failure.url, "crawl", failure.code === "robots_disallowed" ? "blocked_robots" : "fetch_failed",
    failure.code === "robots_disallowed" ? "medium" : "not_tested", [failure.code], 1));
  if (site?.robots) {
    const robots = site.robots;
    output.push(finding(startingUrl, "crawl", "robots", robots.state === "available" ? "passed" : "low",
      [robots.url, robots.status, robots.rules], 1));
  }
  if (site?.sitemap) {
    const sitemap = site.sitemap;
    const severity = {available: sitemap.rejected ? "low" : "passed", sitemap_missing: "low", sitemap_invalid: "medium"};
    output.push(finding(startingUrl, "crawl", "sitemap", severity[sitemap.state] || "not_tested",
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
  return sortFindings(output);
}

export async function scan({url, keywords, pageLimit, depthLimit, competitors, request, onProgress}) {
  const start = new Date().toISOString();
  const pages = [];
  const errors = [];
  const comparison = [];
  const seen = new Set([url]);
  const finalUrls = new Set();
  const queue = [{url, depth: 0, source: "entry"}];
  const maxSteps = 1 + pageLimit + competitors.length;
  const usage = {apiRequests: 0, dnsRequests: 0, targetRequests: 0, inspectedBytes: 0};
  let site;
  let siteError;
  let missingDepth = false;
  let exhausted = false;
  let attemptedPages = 0;
  const run = async (type, target, typeKeywords = []) => {
    onProgress({step: usage.apiRequests, max: maxSteps, type, url: target});
    usage.apiRequests++;
    let result;
    try { result = await request(type === "site" ? "site" : "page", {url: target, keywords: typeKeywords}); }
    catch (error) { result = error; }
    for (const key of ["dnsRequests", "targetRequests", "inspectedBytes"]) usage[key] += result?.usage?.[key] || 0;
    if (result instanceof Error) throw result;
    return result;
  };
  try { site = await run("site", url); }
  catch (error) { siteError = error.code || "scan_unavailable"; exhausted = error.fatal; }
  let sitemapIndex = 0;
  let linkRemainder = false;
  const sitemapUrls = site?.sitemap?.urls || [];
  while (attemptedPages < pageLimit && !exhausted) {
    let next = queue.shift();
    while (!next && sitemapIndex < sitemapUrls.length) {
      const candidate = sitemapUrls[sitemapIndex++];
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      next = {url: candidate, depth: null, source: "sitemap"};
    }
    if (!next) break;
    if (finalUrls.has(next.url)) continue;
    attemptedPages++;
    try {
      const page = await run("page", next.url, keywords);
      if (finalUrls.has(page.url)) {
        const existing = pages.find(entry => entry.url === page.url);
        existing.redirectChain.push(...page.redirectChain.filter(hop => !existing.redirectChain.some(previous => previous.url === hop.url)));
        continue;
      }
      finalUrls.add(page.url);
      for (const hop of page.redirectChain) seen.add(hop.url);
      seen.add(page.url);
      pages.push({...page, comparisonScores: next.depth === 0 ? score(page.findings) : undefined, depth: next.depth, source: next.source});
      if (!page.links || next.depth === null) continue;
      for (const link of page.links.internal) {
        if (link.nofollow || seen.has(link.url)) continue;
        if (next.depth >= depthLimit) { missingDepth = true; continue; }
        if (queue.length >= 200) { linkRemainder = true; break; }
        seen.add(link.url);
        queue.push({url: link.url, depth: next.depth + 1, source: "link"});
      }
    } catch (error) {
      errors.push({...next, code: error.code || "scan_unavailable"});
      exhausted = error.fatal;
    }
  }
  for (const competitor of competitors) {
    if (exhausted) { comparison.push({url: competitor, error: "budget"}); continue; }
    try {
      const entry = await run("compare", competitor, keywords);
      comparison.push({...entry, scores: score(entry.findings)});
    } catch (error) {
      comparison.push({url: competitor, error: error.code || "scan_unavailable"});
      exhausted = error.fatal;
    }
  }
  const linkedPages = pages.filter(page => page.depth !== null);
  const coverage = {pageLimit, depthLimit, attemptedPages, remainingLinkedUrls: queue.length, depthLimited: missingDepth,
    sitemapDiscovered: sitemapUrls.length, resourceLimited: Boolean(exhausted), completeLinkGraph: !queue.length && !missingDepth && !linkRemainder &&
      new URL(url).pathname === '/' && linkedPages[0]?.meta && !errors.some(error => error.depth !== null) &&
      linkedPages.every(page => page.meta && !page.performance.sampled && !page.links.omitted && page.links.internal.every(link => !link.nofollow))};
  coverage.completeLinkGraph = Boolean(coverage.completeLinkGraph);
  const findings = auditSite(site, pages, errors, coverage, url);
  onProgress({step: usage.apiRequests, max: usage.apiRequests, type: "complete", url});
  return {reportVersion: REPORT_VERSION, startedAt: start, measuredAt: new Date().toISOString(), url, keywords, site, siteError, pages, errors,
    comparison, coverage, usage, findings, scores: score(findings)};
}

export function csvCell(value) {
  let text = String(value ?? "").replace(/\u0000/g, "");
  if (/^(?:[\s\uFEFF]*[=+\-@＝＋－＠]|[\t\r\n])/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}
