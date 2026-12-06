import {strings} from './copy.js?v=2.0.0';
import {ApiError, CATEGORIES, CRAWL_MODES, SEVERITIES, MAX_COMPETITORS, MAX_PAGES, cleanUrl, csvCell, scan, sortFindings} from './engine.js?v=2.0.0';

const locale = document.documentElement.lang;
const {t, rule} = strings(locale);
const get = id => document.getElementById(id);
const form = get('audit-form');
const resultArea = get('results');
const preview = !['marketapro.com', 'www.marketapro.com'].includes(location.hostname);
const api = preview ? '/__seo-api/' : 'https://marketapro-seo-api.rab2323s.workers.dev/v1/';
const numberFormat = new Intl.NumberFormat(locale);
const dateFormat = new Intl.DateTimeFormat(locale, {dateStyle: 'medium', timeStyle: 'short'});
const number = value => value == null ? '—' : numberFormat.format(value);
const time = value => value == null ? '—' : `${number(value)} ms`;
let report = null;
let controller = null;
let resume = null;
let activePageLimit = MAX_PAGES;
const historyKey = 'marketapro-audit-v2';
const excludesCheckpoint = ({checkpoint, ...data}) => data;

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function block(tag, children, className) {
  const element = node(tag, undefined, className);
  element.append(...children);
  return element;
}

function button(label, handle, className) {
  const element = node('button', label, className);
  element.type = 'button';
  element.addEventListener('click', handle);
  return element;
}

function announcement(value) { get('announcement').textContent = value; }
function errorMessage(code) { return t(code) || t('scan_unavailable'); }
function errorDisplay(value) {
  get('request-error').hidden = !value;
  get('request-error').textContent = value || '';
}

async function request(kind, body, signal) {
  const timeout = AbortSignal.timeout(14_000);
  let response;
  try {
    response = await fetch(api + kind, {method: 'POST', credentials: 'omit', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body), signal: AbortSignal.any([signal, timeout])});
  } catch {
    throw new ApiError(signal.aborted ? 'cancelled' : timeout.aborted ? 'timeout' : 'scan_unavailable', signal.aborted || !timeout.aborted);
  }
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new ApiError([429, 503].includes(response.status) ? 'quota' : 'scan_unavailable', true);
  }
  let payload;
  try { payload = await response.json(); } catch { throw new ApiError('scan_unavailable', true); }
  if (!response.ok) {
    const fatal = ['rate_limited', 'limiter_unavailable', 'budget', 'destination_unsupported', 'query_unsupported', 'invalid_url'].includes(payload.error) &&
      (kind === 'site' || !['destination_unsupported', 'query_unsupported', 'invalid_url'].includes(payload.error));
    throw new ApiError(payload.error === 'limiter_unavailable' ? 'quota' : payload.error, fatal, payload.usage);
  }
  return payload;
}

function updateProgress({step, max, type, url}) {
  get('progress-bar').max = max || 1;
  get('progress-bar').value = step;
  get('progress-count').textContent = `${number(step)} / ${number(max)}`;
  get('progress-phase').textContent = t(type) || t('loading');
  get('progress-url').textContent = url;
  announcement(`${t(type) || t('loading')} ${url}`);
}

function setRunning(running) {
  get('submit').disabled = running;
  get('scan-progress').hidden = !running;
  get('report-empty').hidden = running || Boolean(report);
  resultArea.hidden = running || !report;
  get('exports').hidden = running || !report;
}

function inputOptions() {
  let url;
  let competitors;
  try {
    url = cleanUrl(get('address').value);
    competitors = get('competitors').value.split(/\r?\n/).map(entry => entry.trim()).filter(Boolean).map(cleanUrl);
  } catch { throw new ApiError('invalid_url'); }
  const keywords = get('keywords').value.split(/[,،]/).map(value => value.trim()).filter(Boolean);
  if (keywords.length > 5 || keywords.some(keyword => keyword.length > 80)) throw new ApiError('keywords_invalid');
  if (competitors.length > MAX_COMPETITORS || competitors.includes(url) || new Set(competitors).size !== competitors.length) throw new ApiError('competitors_invalid');
  const crawl = new FormData(form).get('mode') === 'crawl';
  return {url, competitors, keywords, pageLimit: crawl ? Math.min(activePageLimit, Number(get('page-limit').value)) : 1,
    depthLimit: crawl ? Number(get('depth-limit').value) : 0};
}

form.addEventListener('change', () => { get('crawl-controls').hidden = new FormData(form).get('mode') !== 'crawl'; });
get('cancel').addEventListener('click', () => controller?.abort());
get('resume').addEventListener('click', () => {
  if (resume) runAudit(resume.options, resume.checkpoint);
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (controller) return;
  let options;
  try { options = inputOptions(); }
  catch (error) {
    report = null;
    resume = null;
    resultArea.replaceChildren();
    get('resume').hidden = true;
    setRunning(false);
    errorDisplay(errorMessage(error.code));
    return;
  }
  runAudit(options);
});

async function runAudit(options, checkpoint) {
  if (controller) return;
  report = null;
  resume = null;
  resultArea.replaceChildren();
  get('resume').hidden = true;
  controller = new AbortController();
  const signal = controller.signal;
  errorDisplay('');
  setRunning(true);
  try {
    const candidate = await scan({...options, initial: checkpoint, signal, throttle: 300, onProgress: updateProgress,
      request: (kind, body) => request(kind, body, signal)});
    if (candidate.checkpoint) resume = {options, checkpoint: candidate.checkpoint};
    if (candidate.pages.length || candidate.site?.robots || candidate.comparison.some(entry => entry.status)) {
      report = excludesCheckpoint(candidate);
      render(report);
      get('report-title').focus();
    }
    const reason = candidate.reason || candidate.siteError || candidate.errors[0]?.code;
    if (candidate.status !== 'complete') {
      errorDisplay([t(candidate.status), reason && errorMessage(reason), resume && t('resumeHint')].filter(Boolean).join(' '));
    }
    announcement(t(candidate.status));
  } catch (error) {
    errorDisplay(error.code ? errorMessage(error.code) : t('reportFail'));
  } finally {
    controller = null;
    setRunning(false);
    get('resume').hidden = !resume;
    if (signal.aborted) (resume ? get('resume') : get('submit')).focus();
  }
}

function evidence(item) {
  return item.evidence.length ? item.evidence.map(value => t(value) || String(value)).join(' · ') : '—';
}

function definitions(entries, className = 'metrics') {
  return block('dl', entries.map(([name, value]) => block('div', [node('dt', name),
    block('dd', [node('bdi', value ?? '—')])])), className);
}

function issueDetail(item, printing = false) {
  const copy = rule(item.code);
  const chip = node('span', t(item.severity), 'chip');
  chip.dataset.severity = item.severity;
  const summary = block(printing ? 'h3' : 'summary', [node('span', copy.label, 'issue-title'), chip,
    node('bdi', item.url, 'issue-url')]);
  const content = definitions([[t('evidence'), evidence(item)], [t('reason'), copy.explanation], [t('fix'), copy.fix], [t('benefit'), copy.benefit],
    [t('difficulty'), t(copy.difficulty)], [t('weight'), number(item.weight)]], 'issue-detail');
  if (copy.example) content.append(block('div', [node('dt', t('exampleFix')), block('dd', [node('code', copy.example)])]));
  if (!printing && SEVERITIES.indexOf(item.severity) < 4) {
    const action = button(t('copyFix'), async () => {
      try { await navigator.clipboard.writeText(copy.fix); announcement(t('copied')); }
      catch { announcement(t('copyUnavailable')); }
    }, 'secondary');
    return block('details', [summary, content, action], 'issue');
  }
  return block(printing ? 'div' : 'details', [summary, content], 'issue');
}

function overview(data, filterIssues) {
  const overall = data.scores.overall;
  const issues = data.findings.filter(item => SEVERITIES.indexOf(item.severity) < 4);
  const total = Object.values(data.scores.categories).reduce((sum, group) => sum + group.tested, 0);
  const scoreNumber = node('p', number(overall), 'big-score');
  if (overall !== null) scoreNumber.append(node('small', '/ 100'));
  const mainScore = block('div', [node('h3', t('score')), scoreNumber, definitions([
    [t('testedPages'), number(data.pages.length)], [t('checks'), number(total)],
    [t('measurementCoverage'), `${number(data.scores.coverage)}%`], [t('confidence'), t(data.scores.confidence)],
    [t('priority'), number(issues.filter(item => ['critical', 'high'].includes(item.severity)).length)]
  ], 'mini-summary')], 'panel score-panel');
  const chart = block('div', [node('h3', t('categoryScores')), node('p', t('scoresHint'))], 'panel chart-panel');
  for (const category of CATEGORIES) {
    const group = data.scores.categories[category];
    const row = button('', () => filterIssues(category), 'category-row');
    row.append(node('span', t(category)));
    if (group.score === null) row.append(node('span'));
    else {
      const meter = node('meter');
      meter.max = 100;
      meter.value = group.score;
      meter.setAttribute('aria-hidden', 'true');
      row.append(meter);
    }
    row.append(node('strong', number(group.score)));
    chart.append(row);
  }
  const actions = block('section', [node('h3', t('action')), issues.length ? block('div', issues.slice(0, 5).map(item => issueDetail(item)), 'issue-list') : node('p', t('noIssues'))], 'panel action-panel');
  if (issues.length > 5) actions.append(button(t('issues'), () => filterIssues('all', 'open'), 'secondary'));
  const previous = listHistory().find(entry => entry.url === data.url && entry.measuredAt !== data.measuredAt &&
    entry.coverage.pageLimit === data.coverage.pageLimit && entry.coverage.depthLimit === data.coverage.depthLimit &&
    JSON.stringify(entry.keywords) === JSON.stringify(data.keywords));
  if (previous) actions.append(block('aside', [node('h3', t('previousAudit')),
    definitions([[t('scannedAt'), localDate(previous.measuredAt)],
      [t('score'), `${number(previous.scores.overall)} → ${number(data.scores.overall)}`],
      [t('measurementCoverage'), `${number(previous.scores.coverage)}% → ${number(data.scores.coverage)}%`]])], 'history-comparison'));
  if (issues.some(item => ['critical', 'high'].includes(item.severity))) {
    const link = node('a', t('assistance'));
    link.href = '/seo/';
    actions.append(link);
  }
  const coverage = block('details', [node('summary', t('coverage')), definitions(coverageStats(data))], 'panel coverage-panel');
  return [block('div', [mainScore, chart], 'overview-grid'), actions, coverage];
}

function coverageStats(data) {
  return [[t('sitemapDiscovered'), number(data.coverage.sitemapDiscovered)], [t('omitted'), number(data.coverage.remainingLinkedUrls)],
    [t('pageLimit'), number(data.coverage.pageLimit)], [t('depth'), number(data.coverage.depthLimit)],
    ...['apiRequests', 'targetRequests', 'dnsRequests', 'inspectedBytes'].map(key => [t(key), number(data.usage[key])])];
}

function filterField(label, options) {
  const select = node('select');
  for (const [value, name] of options) {
    const option = node('option', name);
    option.value = value;
    select.append(option);
  }
  return {select, label: block('label', [node('span', label), select])};
}

function findingsPanel(data) {
  const severities = filterField(t('severity'), [['all', t('all')], ['open', t('open')], ...SEVERITIES.map(key => [key, t(key)])]);
  const categories = filterField(t('category'), [['all', t('all')], ...CATEGORIES.map(key => [key, t(key)])]);
  const urls = [...new Set(data.findings.map(item => item.url))];
  const pages = filterField(t('pages'), [['all', t('all')], ...urls.map(url => [url, url])]);
  pages.select.dir = 'ltr';
  const search = node('input');
  search.type = 'search';
  search.maxLength = 100;
  const searchLabel = block('label', [node('span', t('searchFindings')), search]);
  const count = node('p', '', 'issue-count');
  count.setAttribute('aria-live', 'polite');
  const list = node('div', '', 'issue-list');
  const update = () => {
    const term = search.value.trim().normalize('NFKC').toLocaleLowerCase(locale);
    const selected = data.findings.filter(item => (!term || [item.url, rule(item.code).label, evidence(item), rule(item.code).fix]
      .some(value => value.normalize('NFKC').toLocaleLowerCase(locale).includes(term))) && (severities.select.value === 'all' || severities.select.value === item.severity ||
      (severities.select.value === 'open' && SEVERITIES.indexOf(item.severity) < 4)) &&
      (categories.select.value === 'all' || categories.select.value === item.category) &&
      (pages.select.value === 'all' || pages.select.value === item.url));
    count.textContent = `${number(selected.length)} / ${number(data.findings.length)} ${t('issues')}`;
    list.replaceChildren(...(selected.length ? selected.map(item => issueDetail(item)) : [node('p', t('noneFound'))]));
  };
  search.addEventListener('input', update);
  for (const field of [severities, categories, pages]) field.select.addEventListener('change', update);
  update();
  const panel = block('section', [block('div', [severities.label, categories.label, pages.label, searchLabel], 'issue-filters'), count, list], 'panel');
  return {panel, filter(category, severity) {
    categories.select.value = category;
    severities.select.value = severity;
    pages.select.value = 'all';
    update();
    categories.select.focus();
  }};
}

function pageMetrics(page) {
  const facts = [[t('httpStatus'), page.status], [t('response'), time(page.performance.headersMs)], [t('elapsed'), time(page.performance.elapsedMs)],
    [t('payload'), `${number(page.performance.htmlBytes)}${page.performance.sampled ? ` · ${t('sampled')}` : ''}`], [t('crawlDepth'), number(page.depth)],
    [t('discoveredFrom'), t(page.source)], [t('compression'), page.headers.encoding || '—'], [t('caching'), page.headers.cacheControl || '—']];
  if (page.pageScores) facts.push([t('pageScore'), number(page.pageScores.overall)]);
  if (page.meta) facts.push([t('words'), number(page.content.words)], [t('headingCount'), number(page.content.headingCount)],
    [t('internal'), number(page.links.internalCount)], [t('external'), number(page.links.externalCount)], [t('schema'), number(page.structured.jsonLd)]);
  return facts;
}

function listDetails(name, values) {
  return block('details', [node('summary', name), block('ul', values.map(value => block('li', [node('bdi', value)])))]);
}

function pagesPanel(data) {
  const out = [];
  for (const page of data.pages) {
    const parts = [block('summary', [node('bdi', page.url), node('span', number(page.status), 'chip')]), definitions(pageMetrics(page))];
    if (page.meta) {
      parts.push(definitions([[rule('title').label, page.meta.titles.join(' · ')], [rule('description').label, page.meta.descriptions.join(' · ')],
        [rule('canonical').label, page.canonical.filter(Boolean).join(' · ')], [rule('indexability').label, page.indexability]]));
      if (page.content.headings.length) parts.push(listDetails(t('headingCount'), page.content.headings.map(entry => `H${entry.level} · ${entry.text}`)));
      if (page.links.internal.length) parts.push(listDetails(t('internal'), page.links.internal.map(entry => entry.url)));
      if (page.links.external.length) parts.push(listDetails(t('external'), page.links.external));
      if (page.structured.typeNames.length) parts.push(listDetails(t('schema'), page.structured.typeNames));
    }
    if (page.redirectChain.length) parts.push(listDetails(rule('redirects').label, page.redirectChain.map(hop => `${hop.status} · ${hop.url}`)));
    out.push(block('article', [block('details', parts)], 'panel page-item'));
  }
  for (const failure of data.errors) out.push(block('article', [node('bdi', failure.url), node('p', errorMessage(failure.code))], 'panel page-item'));
  return block('section', out.length ? out : [node('p', t('noPages'), 'panel')], 'page-list');
}

function comparisonTable(data) {
  if (!data.comparison.length) return node('p', t('noComparisons'));
  const main = data.pages[0] || {url: data.url, error: data.errors[0]?.code || 'scan_unavailable'};
  const competitors = [main, ...data.comparison];
  const headings = competitors.map((entry, index) => {
    const heading = block('th', [node('bdi', entry.url)]);
    heading.scope = 'col';
    if (index === 0) heading.prepend(node('div', t('mainPage')));
    return heading;
  });
  const reads = [[t('httpStatus'), page => number(page.status)], [rule('title').label, page => page.meta?.titles[0]],
    [rule('description').label, page => page.meta?.descriptions[0]], [t('score'), page => number(page.score)],
    [t('response'), page => time(page.performance?.headersMs)], [t('payload'), page => number(page.performance?.htmlBytes)],
    [t('words'), page => number(page.content?.words)], [t('headingCount'), page => number(page.content?.headingCount)],
    [t('internal'), page => number(page.links?.internalCount)], [t('schema'), page => number(page.structured?.jsonLd)],
    [rule('indexability').label, page => page.indexability], [t('measurementCoverage'), page => page.measurement],
    [t('keywords'), page => page.content?.placements.map(entry => `${entry.keyword} (${entry.fields.length})`).join(' · ')],
    ...CATEGORIES.map(category => [t(category), page => number(page.categories?.[category]?.score)])];
  const rows = reads.map(([key, read], index) => {
    const title = node('th', key);
    title.scope = 'row';
    const row = block('tr', [title]);
    for (const entry of competitors) {
      if (entry.error) {
        if (index === 0) {
          const cell = node('td', errorMessage(entry.error));
          cell.rowSpan = reads.length;
          row.append(cell);
        }
      } else {
        const scores = entry.scores || entry.comparisonScores;
        row.append(block('td', [node('bdi', read({...entry, score: scores?.overall, categories: scores?.categories, measurement: scores ? `${number(scores.coverage)}%` : undefined}) || '—')]));
      }
    }
    return row;
  });
  const table = block('table', [block('thead', [block('tr', [node('th', t('comparisons')), ...headings])]), block('tbody', rows)], 'comp-table');
  const summaries = competitors.filter(entry => !entry.error).map(entry => {
    const categories = Object.entries((entry.scores || entry.comparisonScores)?.categories || {})
      .filter(([, group]) => group.score !== null).sort((a, b) => b[1].score - a[1].score);
    if (!categories.length) return null;
    const label = ([name, group]) => `${t(name)} · ${number(group.score)}`;
    return block('article', [node('bdi', entry.url), definitions([[t('strength'), label(categories[0])],
      [t('opportunity'), label(categories.at(-1))]])]);
  }).filter(Boolean);
  return block('div', [node('p', t('compareHint')), block('div', [table], 'comp-scroll'), ...summaries]);
}

function localDate(value) { return dateFormat.format(new Date(value)); }

function render(data) {
  const findings = findingsPanel(data);
  const sections = new Map();
  const nav = node('nav', undefined, 'report-tabs');
  nav.setAttribute('aria-label', t('dashboard'));
  const body = node('div');
  function show(key) {
    for (const [id, entry] of sections) {
      entry.button.setAttribute('aria-pressed', String(id === key));
      entry.panel.hidden = id !== key;
    }
  }
  const coverageIssue = data.status !== 'complete';
  const meta = block('div', [node('bdi', data.url), node('time', localDate(data.measuredAt))], 'report-meta');
  meta.querySelector('time').dateTime = data.measuredAt;
  resultArea.replaceChildren(meta);
  if (coverageIssue) resultArea.append(node('p', data.siteError ? `${t(data.status)} ${errorMessage(data.siteError)}` : t(data.status), 'partial-note'));
  const panels = {
    overview: block('section', overview(data, (category, severity = 'all') => { show('issues'); findings.filter(category, severity); })),
    issues: findings.panel,
    pages: pagesPanel(data),
    comparisons: block('section', [comparisonTable(data)], 'panel')
  };
  for (const [key, panel] of Object.entries(panels)) {
    panel.id = `result-${key}`;
    const control = button(t(key), () => show(key));
    control.setAttribute('aria-controls', panel.id);
    sections.set(key, {button: control, panel});
    nav.append(control);
    body.append(panel);
  }
  resultArea.append(nav, body);
  show('overview');
}

function save(content, kind, extension) {
  const objectUrl = URL.createObjectURL(new Blob([content], {type: `${kind};charset=utf-8`}));
  const link = node('a');
  link.href = objectUrl;
  link.download = `marketapro-seo-${report.measuredAt.slice(0, 10)}.${extension}`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
}

function expanded(item) {
  const copy = rule(item.code);
  return {...item, ...copy, difficultyLabel: t(copy.difficulty), localizedEvidence: evidence(item)};
}

function exportCsv(data) {
  const header = [t('scannedAt'), t('address'), t('category'), t('severity'), t('issues'), t('evidence'), t('reason'), t('fix'), t('benefit'), t('difficulty'), t('exampleFix'), t('weight'), t('score'), t('measurementCoverage'), t('methodology')];
  const full = [...data.findings, ...data.comparison.flatMap(entry => entry.findings || [])];
  const rows = sortFindings(full).map(item => {
    const copy = rule(item.code);
    return [data.measuredAt, item.url, t(item.category), t(item.severity), copy.label, evidence(item), copy.explanation, copy.fix, copy.benefit, t(copy.difficulty), copy.example, item.weight, data.scores.overall, data.scores.coverage, t('methodText')];
  });
  save('\ufeff' + [header, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n'), 'text/csv', 'csv');
}

function printableFindings(findings) {
  const counts = Object.fromEntries(SEVERITIES.map(severity => [severity, 0]));
  for (const {severity} of findings) counts[severity]++;
  const groups = new Map();
  for (const item of sortFindings(findings.filter(item => SEVERITIES.indexOf(item.severity) < 4))) {
    const key = `${item.code}/${item.severity}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const actionPlan = [...groups.values()].map(items => {
    const first = items[0];
    const copy = rule(first.code);
    const heading = node('h3', `${t(first.severity)} · ${copy.label}`);
    const scope = block('ul', items.map(item => block('li', [node('bdi', item.url), node('p', evidence(item))])));
    const details = definitions([[t('fix'), copy.fix], [t('benefit'), copy.benefit], [t('difficulty'), t(copy.difficulty)]], 'issue-detail');
    return block('div', [heading, node('strong', t('affectedPages')), scope, details], 'issue print-group');
  });
  return [definitions(SEVERITIES.map(severity => [t(severity), number(counts[severity])])),
    ...(actionPlan.length ? actionPlan : [node('p', t('noIssues'))])];
}

function populatePrint(data) {
  const score = data.scores.overall === null ? '—' : `${number(data.scores.overall)} / 100`;
  const container = get('print-report');
  container.replaceChildren(node('h1', `${t('dashboard')} · MarketAPro`), node('bdi', data.url),
    node('p', `${t('scannedAt')} ${localDate(data.measuredAt)}`), node('p', `${t('score')} ${score} · ${t('measurementCoverage')} ${number(data.scores.coverage)}%`),
    node('p', t(data.status)),
    definitions(CATEGORIES.map(key => [t(key), number(data.scores.categories[key].score)])),
    node('h2', t('methodology')), node('p', t('methodText')),
    node('h2', t('limitations')), node('p', t('measurementText')),
    node('h2', t('coverage')), definitions(coverageStats(data)),
    node('h2', t('action')), ...printableFindings(data.findings),
    node('h2', t('pages')), ...data.pages.map(page => block('div', [node('bdi', page.url), definitions(pageMetrics(page))], 'panel')));
  if (data.comparison.length) {
    container.append(node('h2', t('comparisons')), comparisonTable(data),
      ...printableFindings(data.comparison.flatMap(entry => entry.findings || [])));
  }
}

function listHistory() {
  try {
    const value = JSON.parse(localStorage.getItem(historyKey) || '[]');
    return Array.isArray(value) ? value.filter(entry => entry?.reportVersion === '2.0' && entry?.scores && Array.isArray(entry.pages)).slice(0, 3) : [];
  } catch { return []; }
}

function renderHistory() {
  const panel = get('history-list');
  const data = listHistory();
  panel.replaceChildren(...(data.length ? data.map(entry => button(`${entry.url} · ${localDate(entry.measuredAt)}`, () => {
    if (controller) return;
    report = entry;
    render(report);
    setRunning(false);
    get('report-title').focus();
  }, 'secondary')) : [node('p', t('emptyHistory'))]));
  get('clear-history').hidden = !data.length;
}

get('save-history').addEventListener('click', () => {
  if (!report) return;
  try {
    const entries = [report, ...listHistory().filter(entry => entry.measuredAt !== report.measuredAt)].slice(0, 3);
    const encoded = JSON.stringify(entries);
    if (encoded.length > 1_500_000) throw new Error('history_budget');
    localStorage.setItem(historyKey, encoded);
    renderHistory();
    announcement(t('savedHistory'));
  } catch { announcement(t('historyUnavailable')); }
});
get('clear-history').addEventListener('click', () => {
  try { localStorage.removeItem(historyKey); renderHistory(); announcement(t('clearedHistory')); }
  catch { announcement(t('historyUnavailable')); }
});
renderHistory();

get('exports').addEventListener('click', event => {
  if (!report) return;
  switch (event.target.closest('button')?.dataset.export) {
    case 'json':
      save(JSON.stringify({...report, locale, scoringMethodology: t('methodText'), measurementLimits: t('measurementText'), findings: report.findings.map(expanded),
        comparison: report.comparison.map(entry => ({...entry, findings: entry.findings?.map(expanded)}))}, null, 2), 'application/json', 'json');
      break;
    case 'csv': exportCsv(report); break;
    case 'pdf': populatePrint(report); window.print(); break;
  }
});
window.addEventListener('beforeprint', () => { if (report) populatePrint(report); });
get('submit').disabled = false;
if (!preview) {
  fetch(new URL('/health', api), {credentials: 'omit', signal: AbortSignal.timeout(3500)})
    .then(response => response.ok ? response.json() : null)
    .then(health => {
      if (!health?.analysisAvailable) return;
      if (health.stage === 'pinned-egress-configured') get('address-hint').textContent = t('publicHint');
      if (CRAWL_MODES.includes(health.pageLimit)) {
        activePageLimit = health.pageLimit;
        for (const option of get('page-limit').options) option.disabled = Number(option.value) > activePageLimit;
      }
    }).catch(() => {});
}
