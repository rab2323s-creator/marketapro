import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {languageNames, routes, strings} from '../../tools/seo-analyzer/copy.js';

const domain = 'https://marketapro.com';
const endpoint = 'https://marketapro-seo-api.rab2323s.workers.dev';
const assets = '/tools/seo-analyzer/';
const escape = input => input.replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
const absolute = route => `${domain}${route}`;
// Temporary maintenance release; set false only after public auditing passes verification.
const AUDIT_MAINTENANCE = true;
function maintenancePage(html, lang) {
  const copy = {
    ar: {title: 'أداة تحليل SEO متوقفة مؤقتًا', message: 'نعمل على تطوير الأداة وإتاحة فحص المواقع بأمان. خدمة الفحص غير متاحة حاليًا.', back: 'استكشف أدوات MarketAPro', service: 'خدمات SEO'},
    en: {title: 'SEO analyzer temporarily unavailable', message: 'We are upgrading the analyzer to support secure website audits. Scanning is temporarily paused.', back: 'Explore MarketAPro tools', service: 'SEO services'},
    de: {title: 'SEO-Analyse vorübergehend nicht verfügbar', message: 'Wir verbessern das Tool für sichere Website-Analysen. Die Analysefunktion ist derzeit pausiert.', back: 'MarketAPro-Tools entdecken', service: 'SEO-Dienstleistungen'}
  }[lang];
  return html
    .replace(/<title>[^<]*<\/title>/, '<title>' + copy.title + ' | MarketAPro</title>')
    .replace(/<meta name="description" content="[^"]*">/, '<meta name="description" content="' + copy.message + '">\n  <meta name="robots" content="noindex,follow">')
    .replace(/<meta (?:property="og:(?:title|description)"|name="twitter:(?:title|description)") content="[^"]*">/g, tag => tag.replace(/content="[^"]*"/, 'content="' + (tag.includes('description') ? copy.message : copy.title) + '"'))
    .replace(/^[ \t]*<script[^>]*>[\s\S]*?<\/script>\r?\n/gm, '')
    .replace('href="#audit-form"', 'href="#maintenance-title"')
    .replace(/<main>[\s\S]*?<\/main>/, '<main>\n    <section class="container workspace" aria-labelledby="maintenance-title">\n      <div class="placeholder"><h1 id="maintenance-title">' + copy.title + '</h1><p>' + copy.message + '</p><p><a href="/tools/">' + copy.back + '</a> · <a href="/seo/">' + copy.service + '</a></p></div>\n    </section>\n  </main>');
}

const alternates = Object.entries(routes).map(([lang, route]) => `<link rel="alternate" hreflang="${lang}" href="${absolute(route)}">`).join('\n  ');

for (const [lang, route] of Object.entries(routes)) {
  const {t} = strings(lang);
  const s = key => escape(t(key));
  const langNav = Object.entries(routes).map(([locale, path]) => `<a href="${path}" lang="${locale}" hreflang="${locale}"${locale === lang ? ' aria-current="page"' : ''}>${languageNames[locale]}</a>`).join('');
  const schema = JSON.stringify({"@context": "https://schema.org", "@graph": [{"@type": "WebApplication", name: t('title'), url: absolute(route),
    description: t('meta'), inLanguage: lang, applicationCategory: 'BusinessApplication', operatingSystem: 'Any',
    publisher: {"@type": "Organization", name: 'MarketAPro', url: `${domain}/`}, offers: {"@type": "Offer", price: 0, priceCurrency: 'EUR'}},
    {"@type": "BreadcrumbList", itemListElement: [
      {"@type": "ListItem", position: 1, name: "MarketAPro", item: `${domain}/`},
      {"@type": "ListItem", position: 2, name: t('tools'), item: `${domain}/tools/`},
      {"@type": "ListItem", position: 3, name: t('product'), item: absolute(route)}
    ]}]});
  const hash = createHash('sha256').update(schema).digest('base64');
  const csp = `default-src 'none'; script-src 'self' 'sha256-${hash}'; style-src 'self'; img-src 'self'; connect-src 'self' ${endpoint}; font-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'`;
  let output = `<!doctype html>
<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="referrer" content="no-referrer">
  <title>${s('title')} | MarketAPro</title>
  <meta name="description" content="${s('meta')}">
  <link rel="canonical" href="${absolute(route)}">
  ${alternates}
  <link rel="alternate" hreflang="x-default" href="${absolute(routes.en)}">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${s('title')} | MarketAPro">
  <meta property="og:description" content="${s('meta')}">
  <meta property="og:url" content="${absolute(route)}">
  <meta property="og:image" content="${domain}/assets/og-home.jpg">
  <meta property="og:locale" content="${{ar: 'ar_AR', en: 'en_US', de: 'de_DE'}[lang]}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${s('title')}">
  <meta name="twitter:description" content="${s('meta')}">
  <meta name="twitter:image" content="${domain}/assets/og-home.jpg">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="${assets}audit.css?v=2.0.0">
  <script type="application/ld+json">${schema}</script>
  <script type="module" src="${assets}app.js?v=2.0.0"></script>
</head>
<body>
  <a class="skip" href="#audit-form">${s('skip')}</a>
  <header class="top">
    <div class="container top-bar">
      <a class="brand" href="/" aria-label="MarketAPro"><img src="/assets/brand/marketapro-wordmark-dark.svg" width="155" height="23" alt="MarketAPro"></a>
      <nav class="site-links" aria-label="${s('mainNav')}"><a href="/tools/">${s('tools')}</a><a href="/seo/">${s('services')}</a></nav>
      <nav class="locales" aria-label="${s('language')}">${langNav}</nav>
    </div>
  </header>
  <main>
    <nav class="container breadcrumb" aria-label="${s('breadcrumbs')}"><a href="/">MarketAPro</a><span aria-hidden="true">/</span><a href="/tools/">${s('tools')}</a><span aria-hidden="true">/</span><span aria-current="page">${s('product')}</span></nav>
    <section class="hero" aria-labelledby="page-title">
      <div class="container hero-layout">
        <div class="introduction">
          <p class="product"><span class="signal" aria-hidden="true"></span>${s('product')}</p>
          <h1 id="page-title">${s('headline')} <em>${s('accent')}</em></h1>
          <p class="intro">${s('intro')}</p>
        </div>
        <form id="audit-form" class="audit-form" aria-labelledby="audit-title">
          <h2 id="audit-title">${s('audit')}</h2>
          <label for="address">${s('address')}</label>
          <div class="submit-row">
            <input id="address" name="address" type="text" inputmode="url" autocomplete="url" dir="ltr" maxlength="1500" required placeholder="https://marketapro.com/" aria-describedby="address-hint">
            <button type="submit" id="submit" disabled>${s('start')}</button>
          </div>
          <p id="address-hint" class="form-hint">${s('addressHint')}</p>
          <noscript><p class="request-error">${s('needsScript')}</p></noscript>
          <details class="settings">
            <summary>${s('options')}</summary>
            <div class="setting-fields">
              <fieldset><legend>${s('audit')}</legend><div class="mode-options">
                <label><input type="radio" name="mode" value="single" checked> ${s('quick')}</label>
                <label><input type="radio" name="mode" value="crawl"> ${s('siteScan')}</label>
              </div></fieldset>
              <div id="crawl-controls" class="setting-grid" hidden>
                <label>${s('pageLimit')} <select id="page-limit" name="pageLimit" aria-describedby="crawl-limit-hint"><option selected>10</option><option disabled>25</option><option disabled>50</option><option disabled>100</option></select></label>
                <label>${s('depth')} <select id="depth-limit" name="depth"><option selected>1</option><option>2</option><option>3</option></select></label>
                <small id="crawl-limit-hint">${s('largerModes')}</small>
              </div>
              <label>${s('keywords')} <input id="keywords" name="keywords" type="text" maxlength="409" placeholder="${s('keywordHint')}" aria-label="${s('keywords')}" aria-describedby="keyword-hint"><small id="keyword-hint">${s('keywordHint')}</small></label>
              <label>${s('competitors')} <textarea id="competitors" name="competitors" dir="ltr" rows="3" maxlength="4510" aria-describedby="compare-hint"></textarea><small id="compare-hint">${s('competitorHint')}</small></label>
            </div>
          </details>
          <div id="request-error" class="request-error" role="alert" hidden></div>
        </form>
      </div>
    </section>
    <section class="container workspace" aria-labelledby="report-title">
      <div class="report-heading"><h2 id="report-title" tabindex="-1">${s('dashboard')}</h2><div id="exports" class="exports" hidden>
        <button type="button" data-export="pdf">${s('pdf')}</button><button type="button" data-export="csv">CSV</button><button type="button" data-export="json">JSON</button><button type="button" id="save-history">${s('saveHistory')}</button>
      </div></div>
      <div class="placeholder" id="report-empty">
        <div class="empty-icon" aria-hidden="true"><i></i><i></i><i></i></div>
        <h3>${s('empty')}</h3>
        <p>${s('emptyText')}</p>
      </div>
      <div id="scan-progress" class="placeholder progress-box" hidden>
        <div class="progress-inner"><div class="progress-heading"><h3 id="progress-phase">${s('loading')}</h3><span id="progress-count" dir="ltr"></span></div>
        <progress id="progress-bar" aria-label="${s('loading')}" value="0" max="1"></progress>
        <p id="progress-url" dir="ltr"></p><button class="secondary" id="cancel" type="button">${s('cancel')}</button></div>
      </div>
      <p class="visually-hidden" id="announcement" role="status" aria-live="polite"></p>
      <button class="secondary" id="resume" type="button" hidden>${s('resume')}</button>
      <div id="results" hidden></div>
      <details class="panel history-panel"><summary>${s('history')}</summary>
        <div id="history-list"></div><button class="secondary" id="clear-history" type="button" hidden>${s('clearHistory')}</button>
      </details>
    </section>
    <section id="methodology" class="container explanation" aria-labelledby="how-title">
      <div class="explanation-intro"><h2 id="how-title">${s('how')}</h2><p>${s('howText')}</p></div>
      <div class="explainer-grid">
        <article><h3>${s('visibility')}</h3><p>${s('visibilityText')}</p></article>
        <article><h3>${s('measurement')}</h3><p>${s('measurementText')}</p></article>
        <article><h3>${s('methodology')}</h3><p>${s('methodText')}</p></article>
      </div>
      <section class="faq" aria-labelledby="faq-title"><h2 id="faq-title">${s('faq')}</h2>
        ${[['faqScope','faqScopeAnswer'], ['faqScore','faqScoreAnswer'], ['faqFix','faqFixAnswer']].map(([question, answer]) => `<details><summary>${s(question)}</summary><p>${s(answer)}</p></details>`).join('')}
        <a href="/seo/why-website-not-appearing-google/" hreflang="ar">${s('guide')}</a>
      </section>
      <aside class="service"><div><h2>${s('assistance')}</h2><p>${s('assistanceText')}</p></div><a href="/seo/">${s('services')}</a></aside>
    </section>
    <article id="print-report" hidden></article>
  </main>
  <footer class="container footer"><a href="/">MarketAPro</a><a href="/tools/">${s('tools')}</a><a href="/seo/">${s('services')}</a></footer>
</body>
</html>
`;
  if (AUDIT_MAINTENANCE) output = maintenancePage(output, lang);
  const filename = new URL(`../..${route}index.html`, import.meta.url);
  if (process.argv.includes('--check')) {
    if (await readFile(filename, 'utf8') !== output) throw new Error(`Generated landing page differs: ${route}`);
  } else await writeFile(filename, output);
}
