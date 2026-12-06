import {enforceBudget, GLOBAL_LIMITS} from "./budget.js";
export {AuditBudget} from "./budget.js";
import {inspectPage} from "./audit.js";
import {inspectSite, robotsLoader} from "./discovery.js";
import {boundedBody, createTransport, destination, domain, gatewayConfiguration, LIMITS, ScanError} from "./transport.js";

const origins = new Set(["https://marketapro.com", "https://www.marketapro.com"]);
const version = "2.0.0";
const service = "marketapro-seo-api";
const scopes = ["marketapro.com", "vivamediacreative.com"];
const defaultDependencies = {fetcher: (...args) => fetch(...args), cache: () => globalThis.caches?.default};

function responseHeaders(origin) {
  const headers = new Headers({"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'", "X-Robots-Tag": "noindex, nofollow",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()", Vary: "Origin"});
  if (origins.has(origin)) headers.set("Access-Control-Allow-Origin", origin);
  return headers;
}

async function jsonInput(request, publicMode) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || "")) throw new ScanError("content_type", 415);
  if (Number(request.headers.get("content-length")) > 4096) throw new ScanError("body_size", 413);
  const timer = AbortSignal.timeout(2500);
  const body = await boundedBody(request, 4096, timer);
  if (body.truncated) throw new ScanError("body_size", 413);
  let input;
  try { input = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(body.data)); }
  catch { throw new ScanError("invalid_json"); }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ScanError("invalid_json");
  const url = destination(typeof input.url === "string" ? input.url.trim() : input.url, undefined, publicMode);
  const keywords = input.keywords ?? [];
  if (!Array.isArray(keywords) || keywords.length > 5 || keywords.some(keyword => typeof keyword !== "string" ||
    !keyword.trim() || keyword.length > 80 || /[\u0000-\u001f\u007f]/u.test(keyword))) throw new ScanError("keywords_invalid");
  return {url, keywords: [...new Set(keywords.map(keyword => keyword.trim()))]};
}

async function checkRate(env, request, site) {
  const client = request.headers.get("CF-Connecting-IP");
  // Limiter bindings are mandatory. Fail closed if a deployment omits them.
  if (!client || !env.CLIENT_LIMIT || !env.SITE_LIMIT || !env.EDGE_LIMIT) throw new ScanError("limiter_unavailable", 503);
  const decisions = await Promise.all([env.CLIENT_LIMIT.limit({key: client}), env.SITE_LIMIT.limit({key: site}),
    env.EDGE_LIMIT.limit({key: "audit"})]);
  if (decisions.some(decision => !decision.success)) throw new ScanError("rate_limited", 429);
}

function circuit(cache, origin, site, ctx) {
  const key = cache && new Request(`${origin}/_audit-backoff/${encodeURIComponent(site)}`);
  return {
    async check() {
      if (key && await cache.match(key).catch(() => undefined)) throw new ScanError("upstream_busy", 503);
    },
    trip() {
      if (key && ctx) ctx.waitUntil(cache.put(key, new Response("1", {headers: {"Cache-Control": "public, max-age=60"}})).catch(() => {}));
    }
  };
}

export function createWorker(dependencies = defaultDependencies) {
  return {
    async fetch(request, env = {}, ctx) {
      const address = new URL(request.url);
      const origin = request.headers.get("origin");
      const headers = responseHeaders(origin);
      const respond = (value, status = 200) => new Response(request.method === "HEAD" ? null : JSON.stringify(value), {headers, status});
      if (["/", "/health"].includes(address.pathname)) {
        if (!["GET", "HEAD"].includes(request.method)) {
          headers.set("Allow", "GET, HEAD");
          return respond({error: "method_not_allowed"}, 405);
        }
        let gateway;
        let misconfigured = false;
        try { gateway = gatewayConfiguration(env); } catch { misconfigured = true; }
        return respond({service, version, status: "ok", stage: gateway?.publicMode ? "pinned-egress-configured" : "limited-release",
          analysisAvailable: Boolean(!misconfigured && env.AUDIT_PAUSED !== "true" && env.CLIENT_LIMIT && env.SITE_LIMIT && env.EDGE_LIMIT && env.AUDIT_BUDGET),
          supportedDomains: gateway?.publicMode ? null : scopes,
          pageLimit: [25, 50, 100].includes(Number(env.VALIDATED_PAGE_LIMIT)) ? Number(env.VALIDATED_PAGE_LIMIT) : 10, limits: LIMITS, globalLimits: GLOBAL_LIMITS});
      }
      if (!["/v1/page", "/v1/site"].includes(address.pathname)) return respond({error: "not_found"}, 404);
      if (origin && !origins.has(origin)) return respond({error: "origin_denied"}, 403);
      if (request.method === "OPTIONS") {
        if (!origin || request.headers.get("access-control-request-method") !== "POST") return respond({error: "method_not_allowed"}, 405);
        headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
        headers.set("Access-Control-Allow-Headers", "Content-Type");
        headers.set("Access-Control-Max-Age", "600");
        return new Response(null, {status: 204, headers});
      }
      if (request.method !== "POST") {
        headers.set("Allow", "POST, OPTIONS");
        return respond({error: "method_not_allowed"}, 405);
      }
      let transport;
      let backoff;
      try {
        if (env.AUDIT_PAUSED === "true") throw new ScanError("quota", 503);
        const gateway = gatewayConfiguration(env);
        const {url, keywords} = await jsonInput(request, gateway?.publicMode);
        const site = domain(url);
        const cache = dependencies.cache?.();
        await checkRate(env, request, site);
        backoff = circuit(cache, address.origin, site, ctx);
        await backoff.check();
        if (!env.AUDIT_BUDGET) throw new ScanError("limiter_unavailable", 503);
        if (!await enforceBudget(env.AUDIT_BUDGET)) throw new ScanError("quota", 429);
        transport = createTransport({fetcher: dependencies.fetcher, signal: request.signal, gateway});
        const robots = robotsLoader(transport, {cache, cacheOrigin: address.origin, ctx});
        const outcome = address.pathname.endsWith("site") ? await inspectSite(url, transport, robots) :
          await inspectPage(url, keywords, transport, robots, dependencies.HtmlRewriter);
        if (outcome.sitemap?.files.some(file => file.state === "upstream_busy")) backoff.trip();
        const usage = transport.usage();
        headers.set("Server-Timing", `audit;dur=${usage.wallMs}`);
        console.log(JSON.stringify({event: "audit", route: address.pathname, status: 200, ...usage}));
        return respond({version, measuredAt: new Date().toISOString(), usage, ...outcome});
      } catch (error) {
        const known = error instanceof ScanError;
        const status = known ? error.status : 502;
        const code = known ? error.code : "scan_unavailable";
        if (status === 429 || status === 503) headers.set("Retry-After", "60");
        if (code === "upstream_busy" && transport) backoff?.trip();
        const usage = transport?.usage();
        if (status >= 500 || usage) console.log(JSON.stringify({event: "audit_error", route: address.pathname, status, code, ...usage}));
        return respond({error: code, ...(usage ? {usage} : {})}, status);
      }
    }
  };
}

export default createWorker();
