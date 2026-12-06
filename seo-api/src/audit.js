import {inspectHtml} from "./html.js";
import {LIMITS} from "./transport.js";

const htmlType = /^(?:text\/html|application\/xhtml\+xml)\b/i;
const ok = "passed";
const unknown = "not_tested";
const count = value => String(value).trim().length;

function noindex(value) {
  let applies = true;
  for (const part of value.toLowerCase().split(',')) {
    const directive = part.trim();
    const qualifier = directive.match(/^([\w-]+):\s*(.*)/);
    if (qualifier && !["max-snippet", "max-image-preview", "max-video-preview", "unavailable_after"].includes(qualifier[1])) {
      applies = qualifier[1] === "googlebot";
    }
    if (applies && /^(?:noindex|none)$/.test(qualifier ? qualifier[2] : directive)) return true;
  }
  return false;
}

export const finding = (url, category, code, severity, evidence = [], weight = 1) => ({url, category, code, severity, evidence, weight});

export async function inspectPage(url, keywords, transport, robots, HtmlRewriter) {
  const initialPolicy = await robots.read(url);
  const record = await transport.get(url.href, {limit: (status, type) => status >= 200 && status < 300 && htmlType.test(type) ? LIMITS.htmlBytes : 0,
    beforeHop: robots.enforce});
  const mime = record.headers.get("content-type") || "";
  const headers = {contentType: mime.slice(0, 180), cacheControl: record.headers.get("cache-control")?.slice(0, 300) || "",
    encoding: record.headers.get("content-encoding")?.slice(0, 80) || "",
    robots: record.headers.get("x-robots-tag")?.slice(0, 500) || "",
    declaredLength: /^\d+$/.test(record.headers.get("content-length") || "") ? Number(record.headers.get("content-length")) : null,
    cacheStatus: record.headers.get("cf-cache-status")?.slice(0, 50) || "",
    security: Object.fromEntries(["strict-transport-security", "content-security-policy", "x-content-type-options", "x-frame-options", "referrer-policy"]
      .map(key => [key, record.headers.get(key)?.slice(0, 300) || ""]))};
  const html = record.status >= 200 && record.status < 300 && htmlType.test(mime);
  const result = {requestedUrl: url.href, url: record.url, status: record.status, redirectChain: record.chain,
    robots: {status: initialPolicy.status, url: initialPolicy.url}, headers,
    performance: {headersMs: record.headersMs, elapsedMs: record.elapsedMs, htmlBytes: html ? record.data.length : null, sampled: record.truncated},
    indexability: "unknown", findings: []};
  const mark = (category, code, severity, evidence, weight) => result.findings.push(finding(record.url, category, code, severity, evidence, weight));
  const httpStatus = record.status >= 200 && record.status < 300;
  mark("technical", "http", httpStatus ? ok : record.status >= 500 || [404, 410].includes(record.status) ? "critical" : "high", [record.status], 4);
  mark("technical", "https", record.url.startsWith("https:") ? ok : "high", [new URL(record.url).protocol], 3);
  mark("technical", "redirects", record.chain.length > 1 ? "medium" : ok, record.chain.map(hop => `${hop.status} ${hop.url}`), 1);
  const path = new URL(record.url).pathname;
  mark("technical", "url", path.length > 120 || /(?:_{2,}|\/{2,})/.test(path) ? "low" : ok, [path]);
  if (!html) {
    result.indexability = httpStatus ? "unknown" : "blocked_status";
    mark("onpage", "html", unknown, [mime || "—", record.status]);
    return result;
  }
  const facts = await inspectHtml(record.data, record.url, keywords, HtmlRewriter, transport.validate);
  Object.assign(result, facts);
  const {meta, canonical, alternates, content, images, resources, structured} = facts;
  if (record.truncated) {
    content.fingerprint = null;
    delete content.similaritySample;
  }
  const headerLinks = (record.headers.get("link") || "").slice(0, 4096).split(/,(?=\s*<)/);
  for (const entry of headerLinks) {
    const match = entry.match(/<([^>]+)>.*;\s*rel\s*=\s*["']?canonical(?:["'\s;]|$)/i);
    if (!match) continue;
    try {
      const target = new URL(match[1], record.url);
      if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) throw new Error("invalid_canonical");
      target.hash = "";
      if (!canonical.includes(target.href)) canonical.push(target.href);
    } catch { if (!canonical.includes(null)) canonical.push(null); }
  }
  const hidden = noindex(headers.robots) || meta.robots.some(tag => /(?:^|[\s,])(?:noindex|none)(?=$|[\s,])/i.test(tag.value));
  const targetCanonical = canonical.length === 1 && canonical[0];
  result.indexability = hidden ? "noindex" : targetCanonical && targetCanonical !== record.url ? "canonical_elsewhere" :
    record.truncated ? "sampled" : "eligible";
  mark("crawl", "indexability", hidden ? "high" : result.indexability === "canonical_elsewhere" ? "medium" : record.truncated ? unknown : ok,
    [result.indexability, headers.robots, ...meta.robots.map(tag => `${tag.name}=${tag.value}`)].filter(Boolean), 4);
  mark("technical", "canonical", canonical.includes(null) || canonical.length > 1 || meta.canonicals.length > 1 ? "high" : targetCanonical ? ok : record.truncated ? unknown : "medium",
    canonical.length ? canonical.map(value => value || "—") : [], 2);
  if (hidden && targetCanonical) mark("crawl", "indexability_conflict", "low", [targetCanonical, "noindex"], 0);
  const paginationIssues = meta.pagination.filter(entry => !entry.url || entry.url === record.url);
  if (paginationIssues.length) mark("technical", "pagination", "low", paginationIssues.map(entry => `${entry.rel} · ${entry.url || '—'}`), 0);
  const titleAndHeading = [meta.titles[0], content.headings.find(entry => entry.level === 1)?.text].filter(Boolean);
  if (titleAndHeading.some(text => /^(?:404\b|page not found\b|seite nicht gefunden\b|الصفحة غير موجودة|لم يتم العثور على الصفحة)/i.test(text))) {
    mark("crawl", "soft_404", "low", [record.status, ...titleAndHeading], 0);
  }
  if (resources.scripts >= 2 && content.words < 30 && !record.truncated && !content.textSampled) {
    mark("content", "javascript_shell", "not_tested", [resources.scripts, content.words], 0);
  }
  if (record.url.startsWith("https:") && !headers.security["strict-transport-security"]) {
    mark("technical", "security_headers", "low", ["Strict-Transport-Security"], 0);
  }
  const duplicateLang = new Set(alternates.map(tag => tag.lang)).size !== alternates.length;
  mark("technical", "hreflang", alternates.some(tag => !tag.valid || !tag.url) || duplicateLang ? "medium" :
    alternates.length && !alternates.some(tag => tag.url === record.url) && !record.truncated ? "medium" : alternates.length && !record.truncated ? ok : unknown,
    alternates.slice(0, 8).map(tag => `${tag.lang || "—"} · ${tag.url || "—"}`));
  const title = meta.titles[0];
  mark("onpage", "title", record.truncated && !title ? unknown : !title || meta.titles.length > 1 ? "high" : count(title) > 65 || count(title) < 15 ? "medium" : ok,
    title ? [title, count(title), meta.titles.length] : [], 4);
  const description = meta.descriptions[0];
  mark("onpage", "description", record.truncated && !description ? unknown : !description || meta.descriptions.length > 1 ? "medium" :
    count(description) > 165 || count(description) < 55 ? "low" : ok, description ? [description, count(description), meta.descriptions.length] : [], 2);
  const viewport = meta.viewport.some(value => /\bwidth\s*=\s*device-width\b/i.test(value));
  mark("technical", "viewport", viewport ? ok : record.truncated ? unknown : "high", meta.viewport, 3);
  const h1 = content.headings.filter(entry => entry.level === 1);
  mark("content", "h1", h1.length > 1 ? "medium" : record.truncated ? unknown : h1.length !== 1 || !h1[0].text ? "high" : ok,
    h1.map(entry => entry.text), 3);
  const jumps = content.headings.filter((entry, index, list) => index > 0 && entry.level > list[index - 1].level + 1);
  mark("content", "headings", jumps.length ? "medium" : content.headingCount > content.headings.length || record.truncated || !content.headingCount ? unknown : ok,
    jumps.slice(0, 6).map(entry => `H${entry.level} · ${entry.text}`), 2);
  mark("content", "body", record.truncated || content.textSampled ? unknown : content.words < 75 ? "low" : ok, [content.words, content.paragraphs], 0);
  const firstKeyword = content.placements[0];
  mark("content", "keywords", !firstKeyword || (record.truncated && firstKeyword.fields.length === 0) ? unknown :
    firstKeyword.fields.length ? ok : "low", content.placements.map(entry => `${entry.keyword} · ${entry.fields.join(', ') || '—'}`));
  const social = [meta.openGraph["og:title"], meta.openGraph["og:description"], meta.openGraph["og:image"], meta.twitter["twitter:card"]];
  mark("onpage", "social", social.every(Boolean) ? ok : record.truncated ? unknown : "low",
    ["og:title", "og:description", "og:image", "twitter:card"].filter((_, index) => !social[index]));
  mark("onpage", "structured", (structured.invalid || structured.invalidType) ? "medium" : record.truncated || structured.unchecked ? unknown : structured.jsonLd ? ok : unknown,
    [structured.jsonLd, structured.invalid, structured.unchecked, ...structured.typeNames], 1);
  mark("accessibility", "alt", images.missingAlt ? "high" : record.truncated || !images.count ? unknown : ok,
    [images.missingAlt, images.count, ...images.samples], 3);
  mark("accessibility", "lang", /^[a-z]{2,3}(?:-[a-z\d]{2,8})*$/i.test(meta.lang) ? ok : record.truncated ? unknown : "medium", [meta.lang], 2);
  mark("performance", "payload", record.truncated ? unknown : record.data.length > 150_000 ? "low" : ok, [record.data.length], 2);
  mark("performance", "blocking", resources.blocking > 4 ? "medium" : record.truncated ? unknown : ok, [resources.blocking], 1);
  mark("performance", "images", images.missingDimensions ? "low" : !images.count || record.truncated ? unknown : ok,
    [images.missingDimensions, images.count, images.sourceSets, images.lazy], 1);
  mark("performance", "lab", unknown, [], 0);
  return result;
}
