import {SaxesParser} from "saxes";
import {BOT, boundedBody, LIMITS, ScanError} from "./transport.js";

const decoder = new TextDecoder("utf-8", {fatal: true});
const xmlNamespace = "http://www.sitemaps.org/schemas/sitemap/0.9";

function robotPath(path) {
  return path.replace(/[^\x00-\x7f]+/gu, value => encodeURIComponent(value)).replace(/%[\da-f]{2}/gi, sequence => {
    const character = String.fromCharCode(parseInt(sequence.slice(1), 16));
    return /^[\w.~\-]$/.test(character) ? character : sequence.toUpperCase();
  });
}

export function parseRobots(source) {
  const groups = [];
  const sitemaps = [];
  let sitemapCount = 0;
  let group = {agents: [], rules: []};
  let directives = false;
  for (const rawLine of source.split(/\r\n|\n|\r/)) {
    const line = rawLine.split("#", 1)[0].match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/);
    if (!line) continue;
    const key = line[1].toLowerCase();
    const value = line[2];
    if (key === "sitemap") {
      if (value) {
        sitemapCount++;
        if (sitemaps.length < 8) sitemaps.push(value);
      }
      continue;
    }
    if (key === "user-agent") {
      if (directives) {
        groups.push(group);
        group = {agents: [], rules: []};
        directives = false;
      }
      if (/^(?:[a-z_-]+|\*)$/i.test(value)) group.agents.push(value.toLowerCase());
      continue;
    }
    if (!group.agents.length || !["allow", "disallow"].includes(key)) continue;
    directives = true;
    if (value && value.startsWith('/')) {
      if (value.length > 1024 || group.rules.length >= 750) throw new ScanError("robots_unavailable", 502);
      group.rules.push({allow: key === "allow", pattern: robotPath(value)});
    }
  }
  groups.push(group);
  const agent = BOT.toLowerCase();
  const specific = groups.filter(entry => entry.agents.includes(agent));
  const selected = specific.length ? specific : groups.filter(entry => entry.agents.includes("*"));
  const rules = selected.flatMap(entry => entry.rules);
  if (rules.length > 750) throw new ScanError("robots_unavailable", 502);
  return {rules, sitemaps, sitemapCount};
}

function matches(value, input) {
  const anchored = input.endsWith('$');
  const pattern = anchored ? input.slice(0, -1) : input;
  let i = 0;
  let j = 0;
  let star = -1;
  let checkpoint = 0;
  while (i < value.length) {
    if (!anchored && j === pattern.length) return true;
    if (pattern[j] === '*') {
      star = j++;
      checkpoint = i;
    } else if (pattern[j] === value[i]) {
      i++;
      j++;
    } else if (star >= 0) {
      j = star + 1;
      i = ++checkpoint;
    } else return false;
  }
  while (pattern[j] === '*') j++;
  return j === pattern.length;
}

export function isAllowed(url, rules) {
  let best = -1;
  let allow = true;
  const path = robotPath(url.pathname + url.search);
  for (const rule of rules) {
    const specificity = rule.pattern.replace(/\*|\$$/g, "").replace(/%[\dA-F]{2}/g, "_").length;
    if (specificity >= best && matches(path, rule.pattern)) {
      allow = specificity > best ? rule.allow : allow || rule.allow;
      best = specificity;
    }
  }
  return allow;
}

export function robotsLoader(transport, {cache, cacheOrigin, ctx} = {}) {
  const policies = new Map();
  async function load(origin) {
    const key = cache && new Request(`${cacheOrigin}/_robots-policy-v2/${encodeURIComponent(origin)}`);
    if (key) {
      try {
        const cached = await cache.match(key);
        if (cached) return await cached.json();
      } catch { /* Continue with the live policy when the edge cache is unavailable. */ }
    }
    const record = await transport.get(`${origin}/robots.txt`, {limit: status => status === 200 ? LIMITS.robotsBytes : 0,
      accept: "text/plain,*/*;q=0.1", kind: "robots"});
    let policy;
    if ([404, 410].includes(record.status)) {
      policy = {state: "missing", status: record.status, url: record.url, rules: [], sitemaps: []};
    } else if (record.status === 200 && !record.truncated && !/^text\/html\b/i.test(record.headers.get("content-type") || "")) {
      let rules;
      try { rules = parseRobots(decoder.decode(record.data)); }
      catch { throw new ScanError("robots_unavailable", 502); }
      policy = {state: "available", status: record.status, url: record.url, ...rules};
    } else throw new ScanError("robots_unavailable", 502);
    if (key && ctx) {
      const entry = new Response(JSON.stringify(policy), {headers: {"Content-Type": "application/json", "Cache-Control": "public, max-age=120"}});
      ctx.waitUntil(cache.put(key, entry).catch(() => {}));
    }
    return policy;
  }
  function read(url) {
    if (!policies.has(url.origin)) policies.set(url.origin, load(url.origin));
    return policies.get(url.origin);
  }
  async function enforce(url) {
    if (!isAllowed(url, (await read(url)).rules)) throw new ScanError("robots_disallowed", 403);
  }
  return {read, enforce};
}

export function parseSitemap(text) {
  const parser = new SaxesParser({xmlns: true});
  let depth = 0;
  let kind;
  let entry = false;
  let takingLocation = false;
  let value = "";
  let total = 0;
  const locations = [];
  parser.on("doctype", () => { throw new Error("doctype"); });
  parser.on("opentag", tag => {
    depth++;
    if (depth > 20) throw new Error("xml_depth");
    if (depth === 1) {
      if (!["urlset", "sitemapindex"].includes(tag.local) || (tag.uri && tag.uri !== xmlNamespace)) throw new Error("xml_root");
      kind = tag.local;
    }
    if (depth === 2) entry = tag.local === (kind === "urlset" ? "url" : "sitemap") && (!tag.uri || tag.uri === xmlNamespace);
    if (entry && depth === 3 && tag.local === "loc" && (!tag.uri || tag.uri === xmlNamespace)) {
      value = "";
      takingLocation = true;
    }
    if (takingLocation && depth > 3) throw new Error("xml_loc");
  });
  const collect = text => { if (takingLocation && value.length < 1501) value += text.slice(0, 1501 - value.length); };
  parser.on("text", collect);
  parser.on("cdata", collect);
  parser.on("closetag", () => {
    if (takingLocation && depth === 3) {
      takingLocation = false;
      total++;
      if (locations.length < LIMITS.sitemapUrls) locations.push(value.trim());
    }
    depth--;
  });
  if (/<!DOCTYPE/i.test(text)) throw new Error("doctype");
  parser.write(text).close();
  if (!kind || !total) throw new Error("xml_empty");
  return {kind, locations, total};
}

const MAX_SITEMAPS = 4;
const MAX_SITEMAP_DEPTH = 3;

async function inspectSitemap(url, transport, robots, remainingBytes) {
  const sizeLimit = Math.min(LIMITS.sitemapBytes, remainingBytes);
  const result = await transport.get(url, {limit: status => status === 200 ? sizeLimit : 0,
    accept: "application/xml,text/xml,*/*;q=0.1", beforeHop: robots.enforce, kind: "sitemap"});
  if (result.status !== 200 || result.truncated) {
    const code = result.truncated ? "sitemap_too_large" : [404, 410].includes(result.status) ? "sitemap_missing" : "sitemap_unavailable";
    throw new ScanError(code, 422);
  }
  let data = result.data;
  try {
    if (data[0] === 0x1f && data[1] === 0x8b) {
      const gzip = new Response(data).body.pipeThrough(new DecompressionStream("gzip"));
      const decoded = await boundedBody(new Response(gzip), sizeLimit, AbortSignal.timeout(1000));
      if (decoded.truncated) throw new ScanError("sitemap_too_large", 422);
      data = decoded.data;
    }
    return {url: result.url, bytes: data.byteLength, ...parseSitemap(decoder.decode(data))};
  } catch (error) {
    throw error instanceof ScanError ? error : new ScanError("sitemap_invalid", 422);
  }
}

export async function inspectSite(url, transport, robots) {
  const policy = await robots.read(url);
  const info = {robots: {url: policy.url, status: policy.status, state: policy.state, allowed: isAllowed(url, policy.rules),
    rules: policy.rules.length, declarations: policy.sitemaps.length}};
  const base = new URL(policy.url);
  const initial = policy.sitemaps.length ? policy.sitemaps : [new URL("/sitemap.xml", base).href];
  const sitemap = {url: null, declared: policy.sitemaps.length, state: "not_tested", urls: [], total: 0, rejected: 0,
    files: [], complete: (policy.sitemapCount ?? policy.sitemaps.length) <= policy.sitemaps.length, remainingFiles: 0, xmlBytes: 0};
  info.sitemap = sitemap;
  const visited = new Set();
  const links = new Set();
  const queue = [];
  function add(value, depth, ancestors = []) {
    try {
      if (!/^https?:\/\//i.test(value)) throw new Error("absolute_sitemap_url_required");
      const address = transport.validate(value, base.href).href;
      if (depth === null) {
        if (links.size < LIMITS.sitemapUrls) links.add(address);
        else if (!links.has(address)) sitemap.complete = false;
      } else if (ancestors.includes(address)) {
        sitemap.complete = false;
      } else if (!visited.has(address)) {
        if (depth > MAX_SITEMAP_DEPTH || queue.length >= 24) { sitemap.complete = false; return; }
        visited.add(address);
        queue.push({url: address, depth, ancestors});
      }
    } catch { sitemap.rejected++; sitemap.complete = false; }
  }
  for (const url of initial) add(url, 0);
  sitemap.url = queue[0]?.url || base.origin + "/sitemap.xml";
  while (queue.length && sitemap.files.length < MAX_SITEMAPS && sitemap.xmlBytes < LIMITS.sitemapBytes) {
    const next = queue.shift();
    try {
      const output = await inspectSitemap(next.url, transport, robots, LIMITS.sitemapBytes - sitemap.xmlBytes);
      sitemap.xmlBytes += output.bytes;
      sitemap.files.push({url: output.url, kind: output.kind, count: output.total, state: "available"});
      if (output.total > output.locations.length) sitemap.complete = false;
      if (output.kind === "urlset") sitemap.total += output.total;
      for (const location of output.locations) add(location, output.kind === "urlset" ? null : next.depth + 1, [...next.ancestors, next.url]);
    } catch (error) {
      sitemap.files.push({url: next.url, state: error.code || "sitemap_unavailable"});
      sitemap.complete = false;
      // Resource and upstream quotas apply to the rest of this operation too.
      if (error.status === 503 || error.status === 429 || error.status === 504) break;
    }
  }
  sitemap.urls = [...links];
  sitemap.remainingFiles = queue.length;
  sitemap.complete &&= queue.length === 0 && sitemap.total > 0;
  sitemap.state = sitemap.total > 0 ? "available" : sitemap.files.find(file => file.state !== "available")?.state || "sitemap_unavailable";
  return info;
}
