export const BOT = "MarketAProBot";
export const AGENT = `${BOT}/1.0 (+https://marketapro.com/tools/seo-analyzer/)`;
export const LIMITS = Object.freeze({
  htmlBytes: 196_608,
  robotsBytes: 262_144,
  sitemapBytes: 196_608,
  sitemapUrls: 160,
  links: 100,
  hops: 3,
  upstreamRequests: 18,
  milliseconds: 9_000,
  hopMilliseconds: 3_500
});

// Only these independently maintained, trusted destinations use native fetch.
// A DNS preflight does not pin the address used by a subsequent fetch.
const sites = new Map([
  ["marketapro.com", "marketapro.com"], ["www.marketapro.com", "marketapro.com"],
  ["vivamediacreative.com", "vivamediacreative.com"], ["www.vivamediacreative.com", "vivamediacreative.com"]
]);
const redirects = new Set([301, 302, 303, 307, 308]);

export class ScanError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const hostPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const reservedHost = /(?:\.local|\.localhost|\.internal|\.home\.arpa|\.test|\.invalid|\.onion|\.workers\.dev)$/;
const trackingParameter = /^(?:utm_[a-z0-9_]+|gclid|dclid|fbclid|msclkid)$/i;
const gatewayHeaders = ["Content-Type","Content-Encoding","Content-Length","Location","Link","Cache-Control",
  "X-Robots-Tag","Cf-Cache-Status","Strict-Transport-Security","Content-Security-Policy","X-Content-Type-Options",
  "X-Frame-Options","Referrer-Policy","Retry-After"];

export function destination(value, base, publicMode = false) {
  if (typeof value !== "string" || !value || value.length > 1500 || /[\u0000-\u0020\u007f\\]/u.test(value)) throw new ScanError("invalid_url");
  let parsed;
  try { parsed = new URL(value, base); } catch { throw new ScanError("invalid_url"); }
  const authority = value.match(/^(?:https?:)?\/\/([^/?#]*)/i)?.[1];
  const hostname = parsed.hostname;
  if ((!base && !authority) || authority?.includes('@') || !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username || parsed.password || parsed.port || !hostPattern.test(hostname) || hostname.length > 253 ||
      !/\.[a-z][^.]*$/.test(hostname) || reservedHost.test(hostname) || (!publicMode && !sites.has(hostname)) ||
      (base && domain(new URL(base)) !== domain(parsed))) throw new ScanError("destination_unsupported", 422);
  if (parsed.search) {
    const params = [...parsed.searchParams].filter(([key]) => !trackingParameter.test(key));
    if (params.length > 1 || params.some(([key, val]) => !["page", "paged"].includes(key) ||
      !/^[1-9]\d{0,2}$/.test(val) || Number(val) > 100)) throw new ScanError("query_unsupported", 422);
    parsed.search = new URLSearchParams(params).toString();
  }
  parsed.hash = "";
  return parsed;
}

export function domain(url) {
  return sites.get(url.hostname) || url.hostname.replace(/^www\./, "");
}

export function gatewayConfiguration(env) {
  if (!env.EGRESS_URL && !env.EGRESS_TOKEN && env.AUDIT_PUBLIC !== "true") return null;
  let url;
  try { url = new URL(env.EGRESS_URL); } catch { throw new ScanError("egress_unavailable", 503); }
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash ||
      url.pathname !== "/v1/fetch" || !hostPattern.test(url.hostname) || !/\.[a-z][^.]*$/.test(url.hostname) || reservedHost.test(url.hostname) ||
      typeof env.EGRESS_TOKEN !== "string" || !/^[A-Za-z0-9_-]{32,256}$/.test(env.EGRESS_TOKEN)) {
    throw new ScanError("egress_unavailable", 503);
  }
  return {url: url.href, token: env.EGRESS_TOKEN, publicMode: env.AUDIT_PUBLIC === "true"};
}

export function isPublicAddress(address, type) {
  if (type === 1) {
    const parts = typeof address === "string" && address.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)?.slice(1).map(Number);
    if (!parts || parts.some(part => part > 255)) return false;
    const [a, b, c, d] = parts;
    return a > 0 && a < 224 && a !== 10 && a !== 127 &&
      !(a === 100 && b >= 64 && b < 128) && !(a === 169 && b === 254) && !(a === 168 && b === 63 && c === 129 && d === 16) &&
      !(a === 172 && b >= 16 && b < 32) && !(a === 192 && [0, 168].includes(b)) &&
      !(a === 192 && b === 88 && c === 99) && !(a === 198 && [18, 19].includes(b)) && !(a === 198 && b === 51 && c === 100) &&
      !(a === 203 && b === 0 && c === 113);
  }
  if (type !== 28 || typeof address !== "string" || !/^[\da-f:]+$/i.test(address)) return false;
  let literal;
  try { literal = new URL(`https://[${address}]/`).hostname.slice(1, -1); } catch { return false; }
  // Only global-unicast space, excluding special-purpose and tunneling prefixes.
  return /^[23]/i.test(literal) && !/^(?:2001:(?:[\da-f]{1,2}|[01][\da-f]{2}|db8):|2002:|3fff:|2001::)/i.test(literal);
}

export async function boundedBody(response, limit, signal) {
  const reader = response.body?.getReader();
  if (!reader) return {data: new Uint8Array(), truncated: false};
  const data = new Uint8Array(limit);
  let length = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', abort, {once: true});
  if (signal?.aborted) abort();
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (signal?.aborted) throw new ScanError("timeout", 408);
      if (done) return {data: data.subarray(0, length), truncated: false};
      const remaining = limit - length;
      data.set(value.subarray(0, remaining), length);
      length += Math.min(remaining, value.byteLength);
      if (value.byteLength > remaining) {
        void reader.cancel().catch(() => {});
        return {data, truncated: true};
      }
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

export function createTransport({fetcher = fetch, signal, gateway} = {}) {
  const validate = (value, base) => destination(value, base, gateway?.publicMode);
  const started = Date.now();
  const verified = new Map();
  const counters = {dnsRequests: 0, targetRequests: 0, inspectedBytes: 0};
  function operation(kind) {
    const duration = LIMITS.milliseconds - (Date.now() - started);
    if (duration <= 0 || signal?.aborted) throw new ScanError("timeout", 504);
    if (counters.dnsRequests + counters.targetRequests >= LIMITS.upstreamRequests) throw new ScanError("budget", 503);
    counters[kind] += 1;
    const timeout = AbortSignal.timeout(Math.min(LIMITS.hopMilliseconds, duration));
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
  async function resolve(hostname, type) {
    const lookup = new URL("https://cloudflare-dns.com/dns-query");
    lookup.search = new URLSearchParams({name: hostname, type: type === 1 ? "A" : "AAAA"});
    const requestSignal = operation("dnsRequests");
    let answer;
    try {
      const response = await fetcher(lookup.href, {redirect: "manual", signal: requestSignal,
        headers: {Accept: "application/dns-json"}});
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error("dns_http");
      }
      const bounded = await boundedBody(response, 16_384);
      if (bounded.truncated) throw new Error("dns_size");
      answer = JSON.parse(new TextDecoder().decode(bounded.data));
    } catch {
      throw new ScanError(requestSignal.aborted ? "timeout" : "dns_unavailable", requestSignal.aborted ? 504 : 502);
    }
    if (!answer || answer.Status !== 0 || answer.TC === true || (answer.Answer && !Array.isArray(answer.Answer))) throw new ScanError("dns_unavailable", 502);
    const addresses = (answer.Answer || []).filter(record => record.type === 1 || record.type === 28);
    if (addresses.some(record => !isPublicAddress(record.data, record.type))) throw new ScanError("destination_unsupported", 422);
    return addresses.length;
  }
  function verify(url) {
    if (!verified.has(url.hostname)) {
      verified.set(url.hostname, Promise.all([resolve(url.hostname, 1), resolve(url.hostname, 28)]).then(counts => {
        if (!counts.some(Boolean)) throw new ScanError("dns_unavailable", 502);
      }));
    }
    return verified.get(url.hostname);
  }
  async function fetchTarget(url, kind, accept, signal) {
    if (!gateway) return fetcher(url.href, {method: "GET", redirect: "manual", signal,
      headers: {"User-Agent": AGENT, Accept: accept || "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1"}});
    const response = await fetcher(gateway.url, {method: "POST", redirect: "manual", signal,
      headers: {"Authorization": `Bearer ${gateway.token}`, "Content-Type": "application/json"},
      body: JSON.stringify({url: url.href, kind})});
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      const errors = {422: ["destination_unsupported", 422], 429: ["egress_quota", 429], 502: ["upstream_unavailable", 502], 504: ["timeout", 504]};
      throw new ScanError(...(errors[response.status] || ["egress_unavailable", 503]));
    }
    const status = Number(response.headers.get("X-Audit-Status"));
    if (!Number.isInteger(status) || status < 200 || status > 599) {
      void response.body?.cancel().catch(() => {});
      throw new ScanError("egress_unavailable", 503);
    }
    const headers = new Headers();
    for (const key of gatewayHeaders) {
      const value = response.headers.get(`X-Audit-${key}`);
      if (value) headers.set(key, value);
    }
    return {status, headers, body: response.body};
  }
  async function get(input, {limit, accept, beforeHop, kind = "page"} = {}) {
    let url = validate(input);
    const chain = [];
    const seen = new Set();
    const begin = Date.now();
    while (chain.length <= LIMITS.hops) {
      if (seen.has(url.href)) throw new ScanError("redirect_loop", 422);
      seen.add(url.href);
      if (!gateway) await verify(url);
      await beforeHop?.(url);
      const requestSignal = operation("targetRequests");
      const start = Date.now();
      let response;
      try {
        response = await fetchTarget(url, kind, accept, requestSignal);
      } catch (error) {
        if (error instanceof ScanError) throw error;
        throw new ScanError(requestSignal.aborted ? "timeout" : "upstream_unavailable", requestSignal.aborted ? 504 : 502);
      }
      const headersMs = Date.now() - start;
      if (redirects.has(response.status)) {
        void response.body?.cancel().catch(() => {});
        chain.push({url: url.href, status: response.status, headersMs});
        const location = response.headers.get("location");
        if (!location) throw new ScanError("redirect_invalid", 422);
        const next = validate(location, url.href);
        if (url.protocol === "https:" && next.protocol !== "https:") throw new ScanError("redirect_insecure", 422);
        url = next;
        continue;
      }
      if (response.status === 429 || response.status === 503) {
        void response.body?.cancel().catch(() => {});
        throw new ScanError("upstream_busy", 503);
      }
      let content = {data: new Uint8Array(), truncated: false};
      const contentType = response.headers.get("content-type") || "";
      try {
        const cap = typeof limit === "function" ? limit(response.status, contentType) : limit;
        if (cap) content = await boundedBody(response, cap);
        else void response.body?.cancel().catch(() => {});
      } catch {
        throw new ScanError(requestSignal.aborted ? "timeout" : "upstream_unavailable", requestSignal.aborted ? 504 : 502);
      }
      counters.inspectedBytes += content.data.byteLength;
      return {url: url.href, status: response.status, headers: response.headers, chain, headersMs,
        elapsedMs: Date.now() - begin, ...content};
    }
    throw new ScanError("redirect_limit", 422);
  }
  return {get, validate, usage: () => ({...counters, wallMs: Date.now() - started})};
}
