import {LIMITS} from "./transport.js";

const compact = value => String(value || "").replace(/\s+/gu, " ").trim();
const attribute = (element, name) => element.getAttribute(name)?.slice(0, 1500);
const stash = (list, value, limit = 20) => { if (list.length < limit) list.push(value); };
const tokens = value => compact(value).toLowerCase().split(/\s+/);
const wordPattern = /[\p{L}\p{M}\p{N}]+/gu;
const nonContent = "style, noscript, template, svg, header, nav, footer, aside";

function webUrl(value, base) {
  try {
    const url = new URL(value, base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.href.length > 1500) return null;
    url.hash = "";
    return url;
  } catch { return null; }
}

function normalizeText(value) {
  return compact(value.normalize("NFKC").toLowerCase());
}

function fingerprint(value) {
  let first = 2166136261;
  let second = 5381;
  for (let position = 0; position < value.length; position++) {
    const point = value.charCodeAt(position);
    first = Math.imul(first ^ point, 16777619);
    second = Math.imul(second, 33) ^ point;
  }
  return `${value.length}-${first >>> 0}-${second >>> 0}`;
}

export function languageTag(value) {
  if (value.toLowerCase() === "x-default") return true;
  try {
    new Intl.Locale(value);
    return /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?$/i.test(value);
  } catch { return false; }
}

export async function inspectHtml(data, pageUrl, keywords, HtmlRewriter = HTMLRewriter, validate) {
  const meta = {titles: [], descriptions: [], robots: [], canonicals: [], hreflang: [], viewport: [], openGraph: {}, twitter: {},
    lang: "", base: "", pagination: []};
  const content = {headings: [], headingCount: 0, words: 0, paragraphs: 0, fingerprint: null, placements: []};
  const images = {count: 0, missingAlt: 0, decorative: 0, missingDimensions: 0, lazy: 0, sourceSets: 0, samples: []};
  const resources = {stylesheets: 0, scripts: 0, blocking: 0, preloads: 0, iframes: 0, samples: []};
  const structured = {jsonLd: 0, invalid: 0, unchecked: 0, typeNames: [], recognized: [], invalidType: 0, microdata: 0, rdfa: 0};
  const links = {internal: [], external: [], internalCount: 0, externalCount: 0, omitted: 0};
  const anchorLinks = [];
  const visible = [];
  let visibleLength = 0;
  let hiddenDepth = 0;
  let visibleTruncated = false;
  let title = null;
  let heading = null;
  let anchor = null;
  let schema = null;
  const actualPage = new URL(pageUrl);
  const acceptResource = (element, attributeName) => {
    const value = attribute(element, attributeName);
    if (value) stash(resources.samples, value, 12);
  };
  const rewrite = new HtmlRewriter()
    .on("html", {element(element) { meta.lang = attribute(element, "lang") || ""; }})
    .on("head title", {
      element(element) {
        title = "";
        element.onEndTag(() => { stash(meta.titles, compact(title), 5); title = null; });
      },
      text(chunk) { if (title !== null && title.length < 500) title += chunk.text.slice(0, 500 - title.length); }
    })
    .on("head base[href]", {element(element) { if (!meta.base) meta.base = attribute(element, "href") || ""; }})
    .on("head meta", {element(element) {
      const name = (attribute(element, "name") || "").toLowerCase();
      const property = (attribute(element, "property") || "").toLowerCase();
      const value = compact(attribute(element, "content")).slice(0, 500);
      if (name === "description") stash(meta.descriptions, value, 5);
      if (["robots", "googlebot"].includes(name)) stash(meta.robots, {name, value}, 10);
      if (name === "viewport") stash(meta.viewport, value, 5);
      if (["og:title", "og:description", "og:image", "og:url", "og:type"].includes(property)) meta.openGraph[property] ||= value;
      const twitter = name || property;
      if (["twitter:card", "twitter:title", "twitter:description", "twitter:image"].includes(twitter)) meta.twitter[twitter] ||= value;
    }})
    .on("link[rel]", {element(element) {
      const rel = tokens(attribute(element, "rel"));
      const href = attribute(element, "href") || "";
      if (rel.includes("canonical")) stash(meta.canonicals, href, 12);
      for (const relName of ["prev", "next"]) {
        if (rel.includes(relName)) stash(meta.pagination, {rel: relName, href}, 12);
      }
      const lang = attribute(element, "hreflang");
      if (rel.includes("alternate") && lang !== undefined) stash(meta.hreflang, {lang: compact(lang).toLowerCase(), href}, 45);
      if (rel.includes("stylesheet") && href) {
        resources.stylesheets++;
        const media = (attribute(element, "media") || "all").toLowerCase();
        if (["all", "screen"].includes(media) && !rel.includes("alternate") && !element.hasAttribute("disabled")) resources.blocking++;
        acceptResource(element, "href");
      }
      if (rel.includes("preload") || rel.includes("modulepreload")) resources.preloads++;
    }})
    .on("script", {
      element(element) {
        hiddenDepth++;
        const type = (attribute(element, "type") || "").trim().toLowerCase();
        if (element.hasAttribute("src")) {
          resources.scripts++;
          if (["", "text/javascript", "application/javascript"].includes(type) &&
              !["async", "defer", "nomodule"].some(name => element.hasAttribute(name))) resources.blocking++;
          acceptResource(element, "src");
        }
        if (type === "application/ld+json") {
          structured.jsonLd++;
          if (structured.jsonLd > 12) structured.unchecked++;
          else schema = {value: "", truncated: false};
        }
        const current = schema;
        element.onEndTag(() => {
          hiddenDepth--;
          schema = null;
          if (!current) return;
          if (current.truncated) structured.unchecked++;
          else {
            try {
              const decoded = JSON.parse(current.value);
              if (!decoded || typeof decoded !== "object") throw new Error("object required");
              const items = Array.isArray(decoded) ? decoded : (Array.isArray(decoded["@graph"]) ? decoded["@graph"] : [decoded]);
              for (const item of items.slice(0, 20)) {
                for (const type of [item?.["@type"]].flat().slice(0, 6)) {
                  if (type === undefined) continue;
                  if (typeof type !== "string" || !/^(?:https?:\/\/[^\s]+|[a-z][\w:-]*)$/i.test(type)) structured.invalidType++;
                  else if (!structured.typeNames.includes(type)) stash(structured.typeNames, type.slice(0, 100));
                }
              }
            } catch { structured.invalid++; }
          }
        });
      },
      text(chunk) {
        if (!schema) return;
        const remaining = 20_000 - schema.value.length;
        schema.truncated ||= chunk.text.length > remaining;
        schema.value += chunk.text.slice(0, remaining);
      }
    })
    .on("[itemscope]", {element() { structured.microdata++; }})
    .on("[typeof]", {element() { structured.rdfa++; }})
    .on("iframe[src]", {element(element) { resources.iframes++; acceptResource(element, "src"); }})
    .on("img", {element(element) {
      images.count++;
      const alt = attribute(element, "alt");
      const source = attribute(element, "src");
      if (alt === undefined) { images.missingAlt++; if (source) stash(images.samples, source, 8); }
      else if (!alt.trim()) images.decorative++;
      if (!["width", "height"].every(name => /^\d+$/.test(attribute(element, name) || "") && Number(attribute(element, name)) > 0)) images.missingDimensions++;
      if ((attribute(element, "loading") || "").toLowerCase() === "lazy") images.lazy++;
      if (element.hasAttribute("srcset")) images.sourceSets++;
      if (source) {
        images.dimensions ||= [];
        const width = Number(attribute(element, "width"));
        const height = Number(attribute(element, "height"));
        if (Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0) stash(images.dimensions, {source, width, height}, 8);
      }
    }})
    .on("a[href], area[href]", {
      element(element) {
        const href = attribute(element, "href")?.trim();
        if (!href || href.startsWith('#')) return;
        if (anchorLinks.length >= 350) { links.omitted++; return; }
        const item = {href, text: "", nofollow: tokens(attribute(element, "rel")).some(token => ["nofollow", "ugc", "sponsored"].includes(token))};
        anchorLinks.push(item);
        if (element.tagName !== "a") return;
        anchor = item;
        element.onEndTag(() => { item.text = compact(item.text); anchor = null; });
      },
      text(chunk) { if (anchor && anchor.text.length < 110) anchor.text += chunk.text.slice(0, 110 - anchor.text.length); }
    })
    .on("h1, h2, h3, h4, h5, h6", {
      element(element) {
        content.headingCount++;
        const entry = {level: Number(element.tagName[1]), text: ""};
        heading = entry;
        stash(content.headings, entry, 65);
        element.onEndTag(() => { entry.text = compact(entry.text); heading = null; });
      },
      text(chunk) { if (heading && heading.text.length < 240) heading.text += chunk.text.slice(0, 240 - heading.text.length); }
    })
    .on("p", {element() { if (hiddenDepth === 0) content.paragraphs++; }})
    .on(nonContent, {element(element) {
      hiddenDepth++;
      element.onEndTag(() => { hiddenDepth--; });
    }})
    .on("body", {text(chunk) {
      if (hiddenDepth || (!chunk.text && !chunk.lastInTextNode)) return;
      const remaining = 68_000 - visibleLength;
      visibleTruncated ||= chunk.text.length > remaining;
      if (remaining > 0) {
        const text = chunk.text.slice(0, remaining);
        visible.push(text + (chunk.lastInTextNode ? " " : ""));
        visibleLength += text.length + 1;
      }
    }});
  const transformed = rewrite.transform(new Response(data, {headers: {"Content-Type": "text/html; charset=utf-8"}}));
  const reader = transformed.body.getReader();
  try { while (!(await reader.read()).done) { /* Discard rewritten bytes. */ } }
  finally { reader.releaseLock(); }
  const base = (meta.base && webUrl(meta.base, pageUrl)?.href) || pageUrl;
  const same = new Set([actualPage.hostname, actualPage.hostname.startsWith("www.") ? actualPage.hostname.slice(4) : `www.${actualPage.hostname}`]);
  const internal = new Map();
  const external = new Set();
  for (const link of anchorLinks) {
    const url = webUrl(link.href, base);
    if (!url) continue;
    if (same.has(url.hostname)) {
      links.internalCount++;
      try {
        const local = validate(url.href, pageUrl);
        if (local.href !== pageUrl && (internal.has(local.href) || internal.size < LIMITS.links)) {
          links.anchorExamples ||= [];
          if (link.text) stash(links.anchorExamples, {url: local.href, text: link.text}, 20);
          internal.set(local.href, (internal.get(local.href) ?? true) && link.nofollow);
        } else if (local.href !== pageUrl) links.omitted++;
      } catch { links.omitted++; }
    } else {
      links.externalCount++;
      if (external.size < 12) external.add(url.origin);
    }
  }
  links.internal = [...internal].map(([url, nofollow]) => ({url, nofollow}));
  links.external = [...external];
  const plain = normalizeText(visible.join(""));
  const words = plain.match(wordPattern) || [];
  content.words = words.length;
  if (words.length >= 70 && !visibleTruncated) {
    const shingles = new Set();
    for (let i = 0; i + 2 < Math.min(words.length, 450); i++) {
      let hash = 2166136261;
      const phrase = words.slice(i, i + 3).join(" ");
      for (let j = 0; j < phrase.length; j++) hash = Math.imul(hash ^ phrase.charCodeAt(j), 16777619);
      shingles.add(hash >>> 0);
    }
    content.similaritySample = [...shingles].sort((a, b) => a - b).slice(0, 64);
  }
  content.textSampled = visibleTruncated;
  content.fingerprint = content.words >= 20 && !visibleTruncated ? fingerprint(plain) : null;
  const keywordFields = {title: meta.titles[0] || "", description: meta.descriptions[0] || "",
    h1: content.headings.filter(entry => entry.level === 1).map(entry => entry.text).join(" "), body: plain};
  const keywordText = value => (normalizeText(value).match(wordPattern) || []).join(" ");
  const fields = Object.fromEntries(Object.entries(keywordFields).map(([field, value]) => [field, ` ${keywordText(value)} `]));
  for (const keyword of keywords) {
    const text = keywordText(keyword);
    if (text) content.placements.push({keyword, fields: Object.keys(fields).filter(field => fields[field].includes(` ${text} `))});
  }
  const canonical = [...new Set(meta.canonicals.map(value => value && webUrl(value, base)?.href || null))];
  const alternates = meta.hreflang.map(({lang, href}) => ({lang, url: href && webUrl(href, base)?.href || null, valid: languageTag(lang)}));
  meta.pagination = meta.pagination.map(({rel, href}) => ({rel, url: href && webUrl(href, base)?.href || null}));
  const knownTypes = new Set(["WebPage", "WebSite", "WebApplication", "Organization", "LocalBusiness", "Product",
    "Article", "BlogPosting", "NewsArticle", "BreadcrumbList", "FAQPage", "Offer", "Person", "Service", "Review"]);
  structured.recognized = structured.typeNames.filter(type => knownTypes.has(type.replace(/^https?:\/\/schema\.org\//i, "")));
  delete meta.base;
  return {meta, canonical, alternates, content, images, resources, structured, links};
}
