import {SaxesParser} from "saxes";
import {BOT, destination, domain, LIMITS, ScanError} from "./transport.js";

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
  let group = {agents: [], rules: []};
  let directives = false;
  for (const rawLine of source.split(/\r\n|\n|\r/)) {
    const line = rawLine.split("#", 1)[0].match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/);
    if (!line) continue;
    const key = line[1].toLowerCase();
    const value = line[2];
    if (key === "sitemap") {
      if (value && sitemaps.length < 8) sitemaps.push(value);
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
  return {rules, sitemaps};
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
    const key = cache && new Request(`${cacheOrigin}/_robots-policy/${encodeURIComponent(origin)}`);
    if (key) {
      try {
        const cached = await cache.match(key);
        if (cached) return await cached.json();
      } catch { /* Continue with the live policy when the edge cache is unavailable. */ }
    }
    const record = await transport.get(`${origin}/robots.txt`, {limit: status => status === 200 ? LIMITS.robotsBytes : 0,
      accept: "text/plain,*/*;q=0.1"});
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

function localLocations(locations, base) {
  const accepted = new Set();
  let rejected = 0;
  for (const location of locations) {
    try {
      const url = destination(location);
      if (domain(url) !== domain(base)) throw new Error("other_site");
      accepted.add(url.href);
    } catch { rejected++; }
  }
  return {urls: [...accepted], rejected};
}

async function inspectSitemap(url, transport, robots) {
  const result = await transport.get(url, {limit: status => status === 200 ? LIMITS.sitemapBytes : 0,
    accept: "application/xml,text/xml,*/*;q=0.1", beforeHop: robots.enforce});
  if (result.status !== 200 || result.truncated) {
    const code = result.truncated ? "sitemap_too_large" : [404, 410].includes(result.status) ? "sitemap_missing" : "sitemap_unavailable";
    throw new ScanError(code, 422);
  }
  try { return {url: result.url, ...parseSitemap(decoder.decode(result.data))}; }
  catch { throw new ScanError("sitemap_invalid", 422); }
}

export async function inspectSite(url, transport, robots) {
  const policy = await robots.read(url);
  const info = {robots: {url: policy.url, status: policy.status, state: policy.state, allowed: isAllowed(url, policy.rules),
    rules: policy.rules.length, declarations: policy.sitemaps.length}};
  const effective = new URL(policy.url);
  const distinct = localLocations(policy.sitemaps, effective);
  const chosen = distinct.urls[0] || `${effective.origin}/sitemap.xml`;
  const sitemap = {url: chosen, declared: distinct.urls.length, state: "not_tested", urls: [], total: 0, rejected: distinct.rejected,
    complete: false};
  info.sitemap = sitemap;
  try {
    const root = await inspectSitemap(chosen, transport, robots);
    sitemap.kind = root.kind;
    const rootLocs = localLocations(root.locations, effective);
    const child = root.kind === "sitemapindex" && rootLocs.urls[0];
    const inspected = child ? await inspectSitemap(child, transport, robots) : root;
    if (inspected.kind !== "urlset") throw new ScanError("sitemap_nested_unavailable", 422);
    const output = inspected === root ? rootLocs : localLocations(inspected.locations, effective);
    Object.assign(sitemap, {url: root.url, sampledFile: inspected.url, state: "available", urls: output.urls,
      total: inspected.total, rejected: sitemap.rejected + output.rejected + (child ? rootLocs.rejected : 0),
      complete: policy.sitemaps.length <= 1 && (!child || root.total === 1) && inspected.total <= LIMITS.sitemapUrls &&
        rootLocs.rejected === 0 && output.rejected === 0 && distinct.rejected === 0});
  } catch (error) {
    sitemap.state = error.code || "sitemap_unavailable";
  }
  return info;
}
