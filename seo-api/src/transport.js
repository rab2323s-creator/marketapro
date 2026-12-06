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

export function destination(value, base) {
  if (typeof value !== "string" || !value || value.length > 1500 || /[\u0000-\u0020\u007f\\]/u.test(value)) {
    throw new ScanError("invalid_url");
  }
  let parsed;
  try { parsed = new URL(value, base); } catch { throw new ScanError("invalid_url"); }
  const authority = value.match(/^(?:https?:)?\/\/([^/?#]*)/i)?.[1];
  if ((!base && !authority) || (authority?.includes('@')) || !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username || parsed.password || parsed.port || parsed.search || !sites.has(parsed.hostname) ||
      (base && sites.get(new URL(base).hostname) !== sites.get(parsed.hostname))) {
    throw new ScanError("destination_unsupported", 422);
  }
  parsed.hash = "";
  return parsed;
}

export function domain(url) {
  return sites.get(url.hostname);
}

export function isPublicAddress(address, type) {
  if (type === 1) {
    const parts = typeof address === "string" && address.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)?.slice(1).map(Number);
    if (!parts || parts.some(part => part > 255)) return false;
    const [a, b, c] = parts;
    return a > 0 && a < 224 && a !== 10 && a !== 127 &&
      !(a === 100 && b >= 64 && b < 128) && !(a === 169 && b === 254) &&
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

export function createTransport({fetcher = fetch, signal} = {}) {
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
  async function get(input, {limit, accept, beforeHop} = {}) {
    let url = destination(input);
    const chain = [];
    const seen = new Set();
    const begin = Date.now();
    while (chain.length <= LIMITS.hops) {
      if (seen.has(url.href)) throw new ScanError("redirect_loop", 422);
      seen.add(url.href);
      await verify(url);
      await beforeHop?.(url);
      const requestSignal = operation("targetRequests");
      const start = Date.now();
      let response;
      try {
        response = await fetcher(url.href, {method: "GET", redirect: "manual", signal: requestSignal,
          headers: {"User-Agent": AGENT, Accept: accept || "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1"}});
      } catch {
        throw new ScanError(requestSignal.aborted ? "timeout" : "upstream_unavailable", requestSignal.aborted ? 504 : 502);
      }
      const headersMs = Date.now() - start;
      if (redirects.has(response.status)) {
        void response.body?.cancel().catch(() => {});
        chain.push({url: url.href, status: response.status, headersMs});
        const location = response.headers.get("location");
        if (!location) throw new ScanError("redirect_invalid", 422);
        const next = destination(location, url.href);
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
  return {get, usage: () => ({...counters, wallMs: Date.now() - started})};
}
