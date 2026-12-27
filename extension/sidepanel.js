const WORKER_URL = 'YOUR_WORKER_URL_HERE'; // your Cloudflare Worker address: see the README

const MAX_CHARS = 60000;
const STORAGE_KEY = 'kernotab_saved_papers';

const MODE_LABELS = {
  kernel: 'Paper Kernel',
  flaws: 'Limitations & Flaws',
  jargon: 'Jargon Decoder',
  ask: 'Ask the Paper',
  chart: 'Explain Visible Chart',
  cite: 'Cite Paper',
  explain: 'Explain Selection',
};

const LOADING_TEXT = {
  kernel: 'Distilling the core idea…',
  flaws: 'Reviewing like a skeptic…',
  jargon: 'Decoding the jargon…',
  ask: 'Searching the paper…',
  chart: 'Reading the chart on your screen…',
  cite: 'Building APA, MLA, and BibTeX citations…',
  explain: 'Explaining the highlighted passage…',
};

// Reading level sent to the Worker. Citations don't depend on it.
const LEVEL_KEY = 'kernotab_level';
const LEVELS = { simple: 'Simple', standard: 'Standard', technical: 'Technical' };
const LEVELED_MODES = new Set(['kernel', 'flaws', 'jargon', 'ask', 'chart', 'explain']);

// Set by background.js when the user picks "Explain with KernoTab" from the right-click menu.
const PENDING_EXPLAIN_KEY = 'kernotab_pending_explain';

// ---------- State ----------
const state = {
  paper: null, // { title, url, text }
  results: {}, // mode -> latest markdown for the current paper (what Save stores)
  cache: {}, // "mode|level" -> markdown, so switching levels back and forth is instant
  level: 'standard',
  lastMode: null,
  lastQuestion: '',
  busy: false,
};

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const els = {
  scanBtn: $('scanBtn'),
  paperCard: $('paperCard'),
  paperTitle: $('paperTitle'),
  paperUrl: $('paperUrl'),
  paperMeta: $('paperMeta'),
  scanNotice: $('scanNotice'),
  manualBox: $('manualBox'),
  manualTitle: $('manualTitle'),
  manualText: $('manualText'),
  useManualBtn: $('useManualBtn'),
  modeBtns: document.querySelectorAll('.mode-btn[data-mode]'),
  chartBtn: $('chartBtn'),
  levelBtns: document.querySelectorAll('#levelToggle [data-level]'),
  digDeeper: $('digDeeper'),
  digChips: $('digChips'),
  askForm: $('askForm'),
  askInput: $('askInput'),
  askBtn: $('askBtn'),
  output: $('output'),
  outputLabel: $('outputLabel'),
  loading: $('loading'),
  loadingText: $('loadingText'),
  result: $('result'),
  copyBtn: $('copyBtn'),
  saveBtn: $('saveBtn'),
  tabs: document.querySelectorAll('.tab'),
  savedCount: $('savedCount'),
  savedList: $('savedList'),
  savedEmpty: $('savedEmpty'),
  exportBtn: $('exportBtn'),
};

// ---------- Page extraction (runs inside the target tab) ----------
function extractPaperFromPage() {
  const meta = (name) =>
    document.querySelector(`meta[name="${name}"], meta[property="${name}"]`)?.content?.trim() || '';

  const isPdf =
    document.contentType === 'application/pdf' ||
    /\.pdf($|[?#])/i.test(location.href) ||
    !!document.querySelector('embed[type="application/pdf"]');

  const title =
    meta('citation_title') ||
    meta('dc.title') ||
    meta('og:title') ||
    document.querySelector('h1')?.innerText?.trim() ||
    document.title ||
    'Untitled page';

  // Prefer the main content container used by common publishers.
  const selectors = [
    '.ltx_page_main',           // arXiv HTML
    '#abs',                      // arXiv abstract page
    'article',
    '[role="main"]',
    'main',
    '#main-content',
    '.article__body',
    '.c-article-body',           // Nature / Springer
    '#maincontent',              // PubMed / PMC
    '.abstract',
    '#gs_res_ccl_mid',           // Google Scholar results
    '#content',
  ];

  let best = null;
  let bestLen = 0;
  for (const sel of selectors) {
    for (const el of document.querySelectorAll(sel)) {
      const len = (el.innerText || '').length;
      if (len > bestLen) {
        best = el;
        bestLen = len;
      }
    }
    if (bestLen > 3000) break; // good enough
  }

  let text = best && bestLen > 500 ? best.innerText : document.body?.innerText || '';

  const abstract = meta('citation_abstract') || meta('dc.description') || meta('description');
  if (abstract && !text.includes(abstract.slice(0, 80))) {
    text = `Abstract: ${abstract}\n\n${text}`;
  }

  text = text
    .replace(/ /g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();

  // Publisher citation tags (Highwire/Dublin Core/OpenGraph), used by "Cite Paper".
  const metaAll = (...names) => {
    for (const n of names) {
      const vals = [...document.querySelectorAll(`meta[name="${n}" i], meta[property="${n}" i]`)]
        .map((m) => m.content?.trim())
        .filter(Boolean);
      if (vals.length) return vals;
    }
    return [];
  };
  const doi = (meta('citation_doi') || meta('dc.identifier') || meta('prism.doi')).replace(/^(doi:|https?:\/\/(dx\.)?doi\.org\/)/i, '');
  const citation = {
    title: meta('citation_title') || meta('dc.title') || '',
    authors: metaAll('citation_author', 'dc.creator', 'author').slice(0, 60),
    date: meta('citation_publication_date') || meta('citation_date') || meta('citation_online_date') ||
      meta('dc.date') || meta('article:published_time') || '',
    journal: meta('citation_journal_title') || meta('citation_conference_title') || meta('prism.publicationName') || '',
    publisher: meta('citation_publisher') || meta('dc.publisher') || '',
    volume: meta('citation_volume') || '',
    issue: meta('citation_issue') || '',
    firstPage: meta('citation_firstpage') || '',
    lastPage: meta('citation_lastpage') || '',
    doi: /^10\.\d{4,}\//.test(doi) ? doi : '',
    arxivId: meta('citation_arxiv_id') || '',
    siteName: meta('og:site_name') || '',
  };

  return { title, url: location.href, text, isPdf, citation };
}

// ---------- Scanning ----------
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function runExtraction(tabId) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: extractPaperFromPage,
  });
  return res?.result;
}

// An error whose message is safe and friendly to show the user as-is.
class ScanError extends Error {}

const RESTRICTED_URL = /^(chrome|edge|brave|about|chrome-extension|chrome-search|devtools|view-source):/i;
const WEBSTORE_URL = /^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i;

function isRestrictedUrl(url) {
  if (!url) return false;
  return RESTRICTED_URL.test(url) || WEBSTORE_URL.test(url);
}

function isPdfUrl(url) {
  if (!url) return false;
  try {
    return /\.pdf$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

// Returns the arXiv id (e.g. "2401.12345v2" or "hep-th/9901001") for arxiv.org/pdf/... links.
function arxivIdFromPdfUrl(url) {
  if (!url) return null;
  const m = url.match(/^https?:\/\/(?:www\.|export\.)?arxiv\.org\/pdf\/([^?#]+?)(?:\.pdf)?\/?(?:[?#]|$)/i);
  return m ? m[1] : null;
}

// Turn a fetched HTML string into readable plain text.
function htmlToText(root) {
  root.querySelectorAll(
    'script, style, noscript, nav, header, footer, annotation, annotation-xml, .ltx_bibliography, .ltx_page_footer, .ltx_page_header'
  ).forEach((el) => el.remove());
  root.querySelectorAll('p, div, section, h1, h2, h3, h4, h5, h6, li, figcaption, caption, tr, br, blockquote')
    .forEach((el) => el.append('\n'));
  return (root.textContent || '')
    .replace(/ /g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function fetchHtml(url) {
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) return null;
  return new DOMParser().parseFromString(await res.text(), 'text/html');
}

// Fetch an arXiv paper's text in the background: full HTML version first, abstract page second.
async function fetchArxivPaper(id) {
  const absUrl = `https://arxiv.org/abs/${id}`;
  // The abstract page carries the citation tags; fetch it alongside the full text.
  const absDocPromise = fetchHtml(absUrl).catch(() => null);

  try {
    const doc = await fetchHtml(`https://arxiv.org/html/${id}`);
    const main = doc?.querySelector('.ltx_page_main, .ltx_document, article');
    if (main) {
      const title = doc.querySelector('.ltx_title_document')?.textContent || doc.title;
      const text = htmlToText(main);
      if (text.length > 2000) {
        const citation = arxivCitationFromDoc(await absDocPromise, id);
        return { title: cleanTitle(title), url: absUrl, text, source: 'html', citation };
      }
    }
  } catch (err) {
    console.warn('KernoTab: arXiv HTML fetch failed', err);
  }

  try {
    const doc = await absDocPromise;
    if (doc) {
      const meta = (n) => doc.querySelector(`meta[name="${n}"]`)?.content?.trim() || '';
      const title = meta('citation_title') || doc.querySelector('h1.title')?.textContent?.replace(/^Title:\s*/i, '') || '';
      const abstract =
        meta('citation_abstract') ||
        doc.querySelector('blockquote.abstract')?.textContent?.replace(/^\s*Abstract:\s*/i, '') ||
        '';
      const authors = [...doc.querySelectorAll('meta[name="citation_author"]')].map((m) => m.content).join('; ');
      if (abstract.trim().length > 100) {
        const text = [`Title: ${title}`, authors && `Authors: ${authors}`, `Abstract: ${abstract.trim()}`]
          .filter(Boolean)
          .join('\n\n');
        return { title: cleanTitle(title), url: absUrl, text, source: 'abstract', citation: arxivCitationFromDoc(doc, id) };
      }
    }
  } catch (err) {
    console.warn('KernoTab: arXiv abstract fetch failed', err);
  }

  return null;
}

// Citation fields from an arXiv /abs/ page.
function arxivCitationFromDoc(doc, id) {
  if (!doc) return { arxivId: id };
  const meta = (n) => doc.querySelector(`meta[name="${n}"]`)?.content?.trim() || '';
  return {
    title: meta('citation_title'),
    authors: [...doc.querySelectorAll('meta[name="citation_author"]')].map((m) => m.content.trim()).filter(Boolean),
    date: meta('citation_date') || meta('citation_online_date'),
    journal: 'arXiv',
    doi: meta('citation_doi'),
    arxivId: meta('citation_arxiv_id') || id,
    primaryClass: doc.querySelector('.primary-subject')?.textContent.match(/\(([^)]+)\)/)?.[1] || '',
  };
}

// arXiv id from any arxiv.org abs / pdf / html link.
function arxivIdFromUrl(url) {
  const m = (url || '').match(/^https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html)\/([^?#]+?)(?:\.pdf)?\/?(?:[?#]|$)/i);
  return m ? m[1] : null;
}

// Try the arXiv fast path; returns true if a paper was loaded.
async function loadFromArxiv(id) {
  setScanStatus('Fetching the arXiv text version…');
  const paper = await fetchArxivPaper(id);
  if (!paper) return false;
  hideNotice();
  setPaper(paper);
  if (paper.source === 'abstract') {
    showNotice(
      'arXiv has no full-text HTML version of this paper, so KernoTab loaded the abstract only. For a full analysis, paste the paper text below.',
      'info'
    );
  }
  return true;
}

function showPdfHelp(title, url) {
  const id = arxivIdFromPdfUrl(url);
  const links = id
    ? ` You can also open the <a href="${escapeHtml(`https://arxiv.org/html/${id}`)}" target="_blank" rel="noopener">HTML</a> or <a href="${escapeHtml(`https://arxiv.org/abs/${id}`)}" target="_blank" rel="noopener">abstract</a> page and scan that.`
    : '';
  showNotice(
    'This is a PDF, and Chrome’s PDF viewer doesn’t let extensions read its text. Click inside the PDF, press <kbd>Ctrl/⌘</kbd>+<kbd>A</kbd> then <kbd>Ctrl/⌘</kbd>+<kbd>C</kbd>, and paste it below.' +
      links,
    'warn',
    true
  );
  if (title) els.manualTitle.value = cleanTitle(title);
  els.manualBox.open = true;
  els.manualText.focus();
}

function friendlyScanError(err) {
  if (err instanceof ScanError) return err.message;
  const msg = String(err?.message || err || '');
  if (/cannot access|cannot be scripted|missing host permission|permission/i.test(msg)) {
    return 'Chrome didn’t let KernoTab read this page.';
  }
  if (/no tab with id|tab was closed|frame/i.test(msg)) {
    return 'The tab changed while scanning. Try again.';
  }
  return 'Something went wrong while reading this page.';
}

function setScanStatus(msg) {
  showNotice(msg, 'info');
}

async function scanCurrentPaper() {
  hideNotice();
  els.scanBtn.disabled = true;
  els.scanBtn.classList.add('working');

  let tab;
  try {
    tab = await getActiveTab();
    if (!tab?.id) throw new ScanError('No active tab found.');

    // tab.url is undefined unless KernoTab has access to this tab, so guard every use.
    const tabUrl = tab?.url || '';

    if (isRestrictedUrl(tabUrl)) {
      throw new ScanError('Chrome doesn’t allow extensions to read this kind of page.');
    }

    // arXiv PDF: skip the PDF viewer and fetch the HTML/abstract version directly.
    const arxivId = arxivIdFromPdfUrl(tabUrl);
    if (arxivId) {
      if (await loadFromArxiv(arxivId)) return;
      hideNotice();
      showPdfHelp(tab.title, tabUrl);
      return;
    }

    // Any other PDF: its text isn't reachable from an extension without a PDF parser.
    if (isPdfUrl(tabUrl)) {
      showPdfHelp(tab.title, tabUrl);
      return;
    }

    let data;
    try {
      data = await runExtraction(tab.id);
    } catch (firstErr) {
      console.warn('KernoTab: first extraction attempt failed', firstErr);
      // activeTab may not cover this tab (e.g. the panel was opened earlier, then the tab switched).
      // Ask for host access once, then retry. When tab.url is hidden, ask for all http(s) sites.
      const origins = /^https?:/i.test(tabUrl)
        ? [new URL(tabUrl).origin + '/*']
        : ['https://*/*', 'http://*/*'];
      const granted = await chrome.permissions.request({ origins }).catch(() => false);
      if (!granted) throw new ScanError('KernoTab needs permission to read this page.');
      data = await runExtraction(tab.id);
    }

    if (!data) throw new ScanError('The page returned no content.');

    // The URL was hidden before extraction; now we know it, so re-check for PDFs.
    if (data.isPdf || isPdfUrl(data.url)) {
      const id = arxivIdFromPdfUrl(data.url);
      if (id && (await loadFromArxiv(id))) return;
      hideNotice();
      if (data.text && data.text.length >= 2000) {
        setPaper({ title: cleanTitle(data.title), url: data.url, text: data.text, citation: data.citation });
      } else {
        showPdfHelp(data.title, data.url);
      }
      return;
    }

    if (!data.text || data.text.length < 200) {
      throw new ScanError('Very little readable text was found on this page.');
    }

    setPaper({ title: cleanTitle(data.title), url: data.url, text: data.text, citation: data.citation });
  } catch (err) {
    console.warn('KernoTab scan failed:', err);
    showNotice(`${friendlyScanError(err)} You can paste the paper text below instead.`, 'warn');
    els.manualBox.open = true;
    if (tab?.title && !els.manualTitle.value) els.manualTitle.value = tab.title;
  } finally {
    els.scanBtn.disabled = false;
    els.scanBtn.classList.remove('working');
  }
}

function cleanTitle(t) {
  return (t || 'Untitled paper').replace(/\s+/g, ' ').trim().slice(0, 300);
}

function useManualText() {
  const text = els.manualText.value.trim();
  if (text.length < 50) {
    showNotice('Please paste at least a paragraph of the paper (50+ characters).', 'warn');
    return;
  }
  hideNotice();
  getActiveTab()
    .then((tab) => tab?.url || '')
    .catch(() => '')
    .then((url) => {
      setPaper({
        title: cleanTitle(els.manualTitle.value || 'Pasted paper'),
        url: url && /^https?:/.test(url) ? url : '',
        text,
      });
      els.manualBox.open = false;
    });
}

function setPaper(paper) {
  const truncated = paper.text.length > MAX_CHARS;
  paper = { ...paper, title: cleanLatex(paper.title) || 'Untitled paper' };
  state.paper = { ...paper, text: paper.text.slice(0, MAX_CHARS) };
  state.results = {};
  state.cache = {};
  state.lastMode = null;

  els.paperTitle.textContent = paper.title;
  if (paper.url) {
    els.paperUrl.href = paper.url;
    els.paperUrl.textContent = prettyUrl(paper.url);
    els.paperUrl.classList.remove('hidden');
  } else {
    els.paperUrl.classList.add('hidden');
  }
  const words = Math.round(state.paper.text.split(/\s+/).length);
  els.paperMeta.textContent =
    `${words.toLocaleString()} words captured` + (truncated ? ' · trimmed to 60,000 characters' : '');
  els.paperCard.classList.remove('hidden');

  els.output.classList.add('hidden');
  setControlsEnabled(true);
}

function prettyUrl(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.length > 40 ? u.pathname.slice(0, 40) + '…' : u.pathname;
    return u.hostname.replace(/^www\./, '') + path;
  } catch {
    return url;
  }
}

function setControlsEnabled(on) {
  const enabled = on && !!state.paper && !state.busy;
  els.modeBtns.forEach((b) => (b.disabled = !enabled));
  els.askInput.disabled = !enabled;
  els.askBtn.disabled = !enabled;
  // Charts don't need a scanned paper, only an idle panel.
  els.chartBtn.disabled = state.busy;
  els.levelBtns.forEach((b) => (b.disabled = state.busy));
  els.digChips.querySelectorAll('.chip').forEach((c) => (c.disabled = !enabled));
}

// ---------- Analysis ----------
async function analyze(mode, question = '') {
  if (!state.paper || state.busy) return;

  if (WORKER_URL.includes('YOUR_WORKER_URL_HERE')) {
    showOutput(mode, question);
    renderError('KernoTab isn’t connected yet. Set WORKER_URL at the top of sidepanel.js to your Cloudflare Worker URL.');
    return;
  }

  // Serve cached results for the same paper (per reading level; citations don't depend on it).
  const cacheKey = mode === 'cite' ? 'cite' : `${mode}|${state.level}`;
  if (mode !== 'ask' && state.cache[cacheKey]) {
    state.results[mode] = state.cache[cacheKey];
    showOutput(mode);
    renderResult(state.cache[cacheKey]);
    return;
  }

  state.busy = true;
  setControlsEnabled(false);
  showOutput(mode, question);
  els.loadingText.textContent = LOADING_TEXT[mode];
  els.loading.classList.remove('hidden');
  els.result.innerHTML = '';
  document.querySelector(`.mode-btn[data-mode="${mode}"]`)?.classList.add('active');

  try {
    const payload = { paperText: state.paper.text, mode, question, level: state.level };
    if (mode === 'cite') {
      payload.paperText = state.paper.text.slice(0, CITE_CONTEXT_CHARS);
      payload.metadata = await citationMetadata();
    }
    const data = await callWorker(payload, showRetryLabel);
    const result = cleanLatex(data.result);
    if (mode !== 'ask') {
      state.results[mode] = result;
      state.cache[cacheKey] = result;
    } else state.results.ask = (state.results.ask || []).concat({ q: question, a: result });
    renderResult(result);
  } catch (err) {
    renderError(err instanceof ScanError ? err.message : 'Something went wrong. Please try again.');
  } finally {
    state.busy = false;
    els.loading.classList.add('hidden');
    els.modeBtns.forEach((b) => b.classList.remove('active'));
    setControlsEnabled(true);
    runQueuedExplain();
  }
}

// ---------- Citations ----------
const CITE_CONTEXT_CHARS = 8000;

// Everything known about the paper for "Cite Paper". The Worker treats this as ground truth.
async function citationMetadata() {
  const p = state.paper;
  const c = { ...(p.citation || {}) };
  const id = c.arxivId || arxivIdFromUrl(p.url);
  if (id && !c.authors?.length) {
    // e.g. an arXiv HTML page scanned directly: its abs page has the author tags.
    try {
      const fetched = arxivCitationFromDoc(await fetchHtml(`https://arxiv.org/abs/${id}`), id);
      for (const [k, v] of Object.entries(fetched)) if (hasValue(v) && !hasValue(c[k])) c[k] = v;
      p.citation = c;
    } catch (err) {
      console.warn('KernoTab: arXiv metadata fetch failed', err);
    }
  }
  const out = { pageTitle: p.title, url: p.url || '' };
  for (const [k, v] of Object.entries(c)) if (hasValue(v)) out[k] = v;
  if (id && !out.arxivId) out.arxivId = id;
  return out;
}

function hasValue(v) {
  return Array.isArray(v) ? v.length > 0 : !!v;
}

function showOutput(mode, question = '') {
  state.lastMode = mode;
  state.lastQuestion = question;
  els.outputLabel.textContent =
    mode === 'ask'
      ? `Ask the Paper — “${question}”`
      : MODE_LABELS[mode] + (LEVELED_MODES.has(mode) ? ` · ${LEVELS[state.level]}` : '');
  renderChips([]);
  els.output.classList.remove('hidden');
  els.saveBtn.disabled = true;
  els.saveBtn.title = 'Save to Saved Papers';
  els.copyBtn.disabled = true;
  els.output.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderResult(markdown) {
  const { body, questions } = splitDigDeeper(markdown);
  els.result.innerHTML = renderAnalysisHtml(body);
  els.result.dataset.raw = markdown;
  renderChips(questions);
  els.copyBtn.disabled = false;
  els.saveBtn.disabled = false;
  els.saveBtn.textContent = 'Save';
}

function renderError(msg) {
  els.result.innerHTML = `<div class="error">${escapeHtml(msg)}</div>`;
  els.result.dataset.raw = '';
  renderChips([]);
}

// ---------- Evidence strength score (Limitations & Flaws) ----------
// Matches "SCORE: 7/10 — Solid Lab Study", tolerating stray Markdown like "**SCORE:** 7/10 - ...".
const SCORE_LINE = /^[\s#>*_-]*SCORE\s*\**\s*:?\s*\**\s*(\d{1,2}(?:\.\d+)?)\s*(?:\/|out of)\s*10\b\s*\**\s*(?:[—–:|-]+\s*)?(.*)$/i;

function parseScore(md) {
  const lines = String(md || '').split('\n');
  // The score should be line 1; allow a couple of stray lines before it.
  for (let i = 0; i < Math.min(lines.length, 4); i++) {
    const m = lines[i].match(SCORE_LINE);
    if (!m) continue;
    const score = Math.min(10, Math.max(1, Math.round(Number(m[1]))));
    const verdict = m[2].replace(/[*_"“”]/g, '').trim().slice(0, 60);
    const body = [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n').trim();
    return { score, verdict, body };
  }
  return null;
}

function scoreTier(score) {
  return score >= 8 ? 'high' : score >= 5 ? 'mid' : 'low';
}

function scoreBadgeHtml({ score, verdict }) {
  const tier = scoreTier(score);
  const label = `Evidence strength: ${score} out of 10${verdict ? ` (${verdict})` : ''}`;
  const meter = Array.from({ length: 10 }, (_, i) => `<i class="${i < score ? 'on' : ''}"></i>`).join('');
  return `<div class="score-row">
    <div class="score-badge ${tier}" role="img" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">
      <span class="score-num">${score}<small>/10</small></span>
      ${verdict ? `<span class="score-verdict">${escapeHtml(verdict)}</span>` : ''}
    </div>
    <div class="score-meta"><span class="score-caption">Evidence strength</span><span class="score-meter ${tier}" aria-hidden="true">${meter}</span></div>
  </div>`;
}

// Markdown -> HTML, with a SCORE line (if any) turned into the color-coded badge.
function renderAnalysisHtml(md) {
  const parsed = parseScore(md);
  return parsed ? scoreBadgeHtml(parsed) + renderMarkdown(parsed.body) : renderMarkdown(md);
}

// ---------- Explain a highlighted passage (right-click menu) ----------
const EXPLAIN_CONTEXT_CHARS = 8000;
let lastPendingAt = 0;

function normalizeSpace(t) {
  return String(t || '').replace(/\s+/g, ' ').trim();
}

// Paper text around the passage, so the model knows what its terms and symbols refer to.
function explainContext(snippet, pageUrl) {
  if (!state.paper) return '';
  const text = normalizeSpace(state.paper.text);
  const needle = normalizeSpace(snippet).slice(0, 80);
  const at = needle.length >= 12 ? text.indexOf(needle) : -1;
  const samePage = !!pageUrl && !!state.paper.url && pageUrl.split('#')[0] === state.paper.url.split('#')[0];
  if (at < 0 && !samePage) return ''; // the passage is from some other page
  const head = `Title: ${state.paper.title}\n\n`;
  if (at < 0) return head + text.slice(0, EXPLAIN_CONTEXT_CHARS - head.length);
  const half = Math.floor((EXPLAIN_CONTEXT_CHARS - head.length) / 2);
  const start = Math.max(0, at - half);
  return head + (start > 0 ? '… ' : '') + text.slice(start, start + half * 2);
}

function handlePendingExplain(pending) {
  if (!pending?.text || pending.at === lastPendingAt) return;
  lastPendingAt = pending.at;
  chrome.storage.session.remove(PENDING_EXPLAIN_KEY).catch(() => {});
  if (Date.now() - pending.at > 2 * 60 * 1000) return; // stale: the panel wasn't open to receive it
  switchTab('analyze');
  if (state.busy) {
    state.queuedExplain = pending; // runs as soon as the current request finishes
    return;
  }
  explainSelection(pending);
}

function runQueuedExplain() {
  const pending = state.queuedExplain;
  if (!pending) return;
  state.queuedExplain = null;
  setTimeout(() => explainSelection(pending), 0);
}

async function explainSelection({ text, title, url }) {
  if (state.busy) return;
  const snippet = String(text).trim().slice(0, 4000);
  const quote = `<blockquote class="snippet-quote">${escapeHtml(snippet.length > 280 ? snippet.slice(0, 280) + '…' : snippet)}</blockquote>`;

  state.busy = true;
  setControlsEnabled(false);
  showOutput('explain');
  els.loadingText.textContent = LOADING_TEXT.explain;
  els.loading.classList.remove('hidden');
  els.result.innerHTML = quote;

  try {
    const data = await callWorker(
      {
        mode: 'explain',
        snippet,
        pageTitle: title || '',
        paperText: explainContext(snippet, url),
        level: state.level,
      },
      showRetryLabel
    );
    const result = cleanLatex(data.result);
    renderResult(result);
    els.result.insertAdjacentHTML('afterbegin', quote);
    if (state.paper) {
      state.results.explains = (state.results.explains || []).concat({ q: snippet, a: result });
    } else {
      els.saveBtn.disabled = true;
      els.saveBtn.title = 'Scan a paper first to save explanations with it';
    }
  } catch (err) {
    console.warn('KernoTab explain failed:', err);
    renderError(err instanceof ScanError ? err.message : 'Something went wrong while explaining that passage.');
    els.result.insertAdjacentHTML('afterbegin', quote);
  } finally {
    state.busy = false;
    els.loading.classList.add('hidden');
    setControlsEnabled(true);
    runQueuedExplain();
  }
}

// ---------- Dig Deeper follow-up chips ----------
const DIG_DEEPER_HEADING = /^(?:#{1,6}\s*)?(?:\d+[.)]\s*)?\**\s*Dig Deeper\s*\**\s*:?\s*\**$/i;

// Pulls the "## Dig Deeper" questions out of a kernel answer so they can be shown as chips.
function splitDigDeeper(md) {
  const lines = String(md || '').split('\n');
  const start = lines.findIndex((l) => DIG_DEEPER_HEADING.test(l.trim()));
  if (start < 0) return { body: md, questions: [] };
  const questions = [];
  let end = start + 1;
  for (; end < lines.length; end++) {
    const line = lines[end].trim();
    if (/^#{1,6}\s/.test(line)) break;
    const m = line.match(/^(?:[-*•]|\d+[.)])\s+(.+)$/);
    if (m) questions.push(m[1].replace(/\*\*|__/g, '').replace(/^["“]|["”]$/g, '').trim());
  }
  return {
    body: [...lines.slice(0, start), ...lines.slice(end)].join('\n').trim(),
    questions: questions.filter(Boolean).slice(0, 3),
  };
}

function renderChips(questions) {
  const enabled = !!state.paper && !state.busy;
  els.digChips.replaceChildren(
    ...questions.map((q) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.textContent = q;
      chip.title = 'Ask the paper this question';
      chip.disabled = !enabled;
      chip.addEventListener('click', () => analyze('ask', q));
      return chip;
    })
  );
  els.digDeeper.classList.toggle('hidden', questions.length === 0);
}

// ---------- Reading level ----------
function setLevel(level, { userChange = false } = {}) {
  if (!LEVELS[level]) level = 'standard';
  const changed = level !== state.level;
  state.level = level;
  els.levelBtns.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.level === level)));
  if (!userChange || !changed) return;

  chrome.storage.local.set({ [LEVEL_KEY]: level }).catch(() => {});
  // Re-run the analysis on screen at the new level (served from cache when already fetched).
  const showing = !els.output.classList.contains('hidden') && els.result.dataset.raw;
  if (showing && state.paper && !state.busy && ['kernel', 'flaws', 'jargon'].includes(state.lastMode)) {
    analyze(state.lastMode);
  }
}

// ---------- Worker calls with automatic retry ----------
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const RETRY_DELAYS_MS = [2000, 3000];

// POSTs to the Worker, retrying busy/network failures so users never have to click twice.
async function callWorker(payload, onRetry) {
  let lastError;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) {
      onRetry?.(attempt, RETRY_DELAYS_MS.length);
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt - 1]));
    }

    let res;
    try {
      res = await fetch(WORKER_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      lastError = new ScanError('Network error: could not reach the KernoTab server.');
      continue; // network failure: retry
    }

    const data = await res.json().catch(() => ({}));
    if (res.ok && data.result) return data;

    lastError = new ScanError(data.error || `Request failed (HTTP ${res.status}).`);

    // KernoTab's own hourly limit returns a long Retry-After; retrying in seconds won't help.
    const retryAfter = Number(res.headers.get('Retry-After')) || 0;
    if (res.status === 429 && retryAfter > 30) break;
    if (!RETRY_STATUS.has(res.status)) break;
  }
  throw lastError;
}

function showRetryLabel(attempt, total) {
  els.loadingText.textContent = `Server busy, auto-retrying (${attempt}/${total})...`;
}

// ---------- Explain Visible Chart ----------
const CHART_CONTEXT_CHARS = 4000;
const MAX_IMAGE_DATAURL_CHARS = 12_000_000; // stay under the Worker's ~10 MB image limit

// Runs inside the page: a full-screen overlay where the user drags a box around a chart.
// Resolves with the box (CSS pixels, relative to the viewport), "full", or null if cancelled.
function kernoSelectRegion() {
  return new Promise((resolve) => {
    document.getElementById('__kernotab_select')?.remove();

    const host = document.createElement('div');
    host.id = '__kernotab_select';
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .layer, .bar { font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
        .layer { position: fixed; inset: 0; cursor: crosshair; background: rgba(15, 23, 42, .42); }
        .layer.dragging { background: transparent; }
        .sel { position: fixed; display: none; border: 2px solid #d8b260; border-radius: 3px;
               box-shadow: 0 0 0 100vmax rgba(15, 23, 42, .42); pointer-events: none; }
        .size { position: absolute; right: 0; bottom: -24px; padding: 2px 6px; border-radius: 4px;
                background: #1f3a5f; color: #fff; font-size: 11px; white-space: nowrap; }
        .bar { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); display: flex;
               align-items: center; gap: 8px; padding: 8px 10px 8px 14px; border-radius: 10px;
               background: #1f3a5f; color: #fff; box-shadow: 0 6px 24px rgba(0,0,0,.35); cursor: default;
               max-width: calc(100vw - 32px); flex-wrap: wrap; justify-content: center; }
        .bar b { font-weight: 600; }
        button { font: inherit; font-weight: 600; border: 0; border-radius: 7px; padding: 6px 11px; cursor: pointer; }
        .full { background: #d8b260; color: #1d2433; }
        .cancel { background: rgba(255,255,255,.14); color: #fff; }
        button:hover { filter: brightness(1.08); }
      </style>
      <div class="layer"></div>
      <div class="sel"><span class="size"></span></div>
      <div class="bar">
        <span><b>KernoTab:</b> drag a box around the chart or table</span>
        <button class="full" type="button">Or capture entire visible screen</button>
        <button class="cancel" type="button">Cancel (Esc)</button>
      </div>`;

    const layer = root.querySelector('.layer');
    const sel = root.querySelector('.sel');
    const size = root.querySelector('.size');
    let start = null;
    let done = false;

    const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });

    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      window.removeEventListener('keydown', onKey, true);
      host.remove();
      // Wait for the page to repaint without the overlay before the screenshot is taken.
      // The timeout is a backstop in case animation frames are throttled.
      let sent = false;
      const send = () => { if (!sent) { sent = true; resolve(result); } };
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(send, 60)));
      setTimeout(send, 250);
    };

    const box = (e) => {
      const x = Math.max(0, Math.min(start.x, e.clientX));
      const y = Math.max(0, Math.min(start.y, e.clientY));
      const right = Math.min(window.innerWidth, Math.max(start.x, e.clientX));
      const bottom = Math.min(window.innerHeight, Math.max(start.y, e.clientY));
      return { x, y, width: right - x, height: bottom - y };
    };

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      }
    };

    layer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      start = { x: e.clientX, y: e.clientY };
      layer.setPointerCapture(e.pointerId);
    });

    layer.addEventListener('pointermove', (e) => {
      if (!start) return;
      const r = box(e);
      layer.classList.add('dragging');
      Object.assign(sel.style, {
        display: 'block', left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px`,
      });
      size.textContent = `${Math.round(r.width)} × ${Math.round(r.height)}`;
    });

    layer.addEventListener('pointerup', (e) => {
      if (!start) return;
      const r = box(e);
      start = null;
      if (r.width < 12 || r.height < 12) {
        // Just a click: reset and let them try again.
        layer.classList.remove('dragging');
        sel.style.display = 'none';
        return;
      }
      finish({ mode: 'region', rect: r, viewport: viewport(), dpr: window.devicePixelRatio || 1 });
    });

    root.querySelector('.full').addEventListener('click', () =>
      finish({ mode: 'full', viewport: viewport(), dpr: window.devicePixelRatio || 1 })
    );
    root.querySelector('.cancel').addEventListener('click', () => finish(null));
    window.addEventListener('keydown', onKey, true);
    const timer = setTimeout(() => finish(null), 3 * 60 * 1000); // give up after 3 minutes

    (document.documentElement || document.body).appendChild(host);
  });
}

// Run a function in the tab; if access is missing, ask once and retry.
async function runInTab(tab, func, origins) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func });
    return res?.result;
  } catch (firstErr) {
    console.warn('KernoTab: script injection failed, asking for permission', firstErr);
    const granted = await chrome.permissions.request({ origins }).catch(() => false);
    if (!granted) throw firstErr;
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func });
    return res?.result;
  }
}

// Full-resolution PNG of what's visible in the tab (no downscaling).
async function captureTab() {
  return chrome.tabs.captureVisibleTab(null, { format: 'png' });
}

async function captureScreenshot() {
  try {
    return await captureTab();
  } catch (firstErr) {
    console.warn('KernoTab: capture failed, asking for permission', firstErr);
    const msg = String(firstErr?.message || firstErr);
    if (/chrome:\/\/|chrome-extension|webstore|devtools/i.test(msg)) {
      throw new ScanError('Chrome doesn’t allow screenshots of this kind of page.');
    }
    const granted = await chrome.permissions.request({ origins: ['<all_urls>'] }).catch(() => false);
    if (!granted) throw new ScanError('KernoTab needs permission to take a screenshot of this tab.');
    try {
      return await captureTab();
    } catch (err) {
      console.warn('KernoTab: capture failed after permission', err);
      throw new ScanError('Chrome didn’t allow a screenshot of this page.');
    }
  }
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// Crop the full-resolution screenshot to the selected box (or keep it whole), with no scaling.
async function prepareChartImage(screenshotDataUrl, selection) {
  const bitmap = await createImageBitmap(await (await fetch(screenshotDataUrl)).blob());
  try {
    let sx = 0, sy = 0, sw = bitmap.width, sh = bitmap.height;

    if (selection?.mode === 'region') {
      // Screenshot pixels per CSS pixel. This is window.devicePixelRatio; measuring it from the
      // image keeps the crop exact even with page zoom or an unusual display setup.
      const measured = selection.viewport?.width ? bitmap.width / selection.viewport.width : 0;
      const ratio = measured > 0 ? measured : selection.dpr || 1;
      const r = selection.rect;
      sx = Math.max(0, Math.floor(r.x * ratio));
      sy = Math.max(0, Math.floor(r.y * ratio));
      sw = Math.min(bitmap.width - sx, Math.ceil(r.width * ratio));
      sh = Math.min(bitmap.height - sy, Math.ceil(r.height * ratio));
      if (sw < 4 || sh < 4) throw new ScanError('The selected area was too small. Try a bigger box.');
    }

    if (sx === 0 && sy === 0 && sw === bitmap.width && sh === bitmap.height) {
      if (screenshotDataUrl.length <= MAX_IMAGE_DATAURL_CHARS) return screenshotDataUrl;
    }

    const canvas = new OffscreenCanvas(sw, sh);
    canvas.getContext('2d').drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
    let out = await blobToDataUrl(await canvas.convertToBlob({ type: 'image/png' }));
    // A huge full-screen PNG can exceed the upload limit; fall back to near-lossless JPEG.
    if (out.length > MAX_IMAGE_DATAURL_CHARS) {
      out = await blobToDataUrl(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 }));
    }
    return out;
  } finally {
    bitmap.close();
  }
}

async function explainChart() {
  if (state.busy) return;

  state.busy = true;
  setControlsEnabled(false);
  showOutput('chart');
  els.loadingText.textContent = 'Drag a box around the chart on the page (Esc to cancel)…';
  els.loading.classList.remove('hidden');
  els.result.innerHTML = '';
  els.chartBtn.classList.add('active');

  try {
    const tab = await getActiveTab();
    if (!tab?.id) throw new ScanError('No active tab found.');
    if (isRestrictedUrl(tab.url)) {
      throw new ScanError('Chrome doesn’t allow screenshots of this kind of page.');
    }

    // 1. Let the user pick the exact chart. If the page can't be scripted (e.g. Chrome's PDF
    //    viewer), fall back to the whole visible screen.
    let selection;
    try {
      selection = await runInTab(tab, kernoSelectRegion, ['<all_urls>']);
    } catch (err) {
      console.warn('KernoTab: selection overlay unavailable, using full screen', err);
      selection = { mode: 'full', fallback: true };
    }
    if (!selection) {
      els.output.classList.add('hidden'); // cancelled
      return;
    }

    // 2. Capture at full resolution and crop to the box.
    els.loadingText.textContent = 'Capturing the chart…';
    const image = await prepareChartImage(await captureScreenshot(), selection);

    // 3. Explain it.
    els.loadingText.textContent = LOADING_TEXT.chart;
    const data = await callWorker(
      {
        mode: 'chart',
        imageBase64: image,
        paperText: state.paper ? `Title: ${state.paper.title}\n\n${state.paper.text.slice(0, CHART_CONTEXT_CHARS)}` : '',
      },
      showRetryLabel
    );

    const result = cleanLatex(data.result);
    if (state.paper) state.results.charts = (state.results.charts || []).concat(result);
    renderResult(result);
    if (!state.paper) {
      els.saveBtn.disabled = true;
      els.saveBtn.title = 'Scan a paper first to save chart notes with it';
    }
  } catch (err) {
    console.warn('KernoTab chart failed:', err);
    renderError(err instanceof ScanError ? err.message : 'Something went wrong while reading the chart.');
  } finally {
    state.busy = false;
    els.loading.classList.add('hidden');
    els.chartBtn.classList.remove('active');
    setControlsEnabled(true);
    runQueuedExplain();
  }
}

// ---------- LaTeX → readable Unicode ----------
const TEX_SYMBOLS = {
  // Greek
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π',
  rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  // Relations & operators
  infty: '∞', infin: '∞', leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', sim: '~',
  simeq: '≃', equiv: '≡', propto: '∝', times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', ll: '≪', gg: '≫',
  to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐', leftrightarrow: '↔',
  iff: '⇔', implies: '⇒', mapsto: '↦', in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃',
  cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅', forall: '∀', exists: '∃', neg: '¬', land: '∧', lor: '∨',
  wedge: '∧', vee: '∨', sum: '∑', prod: '∏', int: '∫', oint: '∮', partial: '∂', nabla: '∇', sqrt: '√',
  ldots: '…', cdots: '⋯', dots: '…', circ: '∘', degree: '°', prime: '′', star: '⋆', ast: '∗', bullet: '•',
  langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉', mid: '|', vert: '|', Vert: '‖',
  // Spacing
  quad: ' ', qquad: '  ', ',': ' ', ';': ' ', ':': ' ', '!': '',
};

const BLACKBOARD = { R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ', E: '𝔼', H: 'ℍ' };

const SUPERSCRIPT = {
  0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', i: 'ⁱ', T: 'ᵀ', '*': '*', '′': '′',
};
const SUBSCRIPT = {
  0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎', a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ',
  l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ', r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
};

// Use Unicode super/subscripts when every character has one; otherwise fall back to plain text.
function scriptText(body, table, marker) {
  const chars = [...body.trim()];
  if (chars.length && chars.every((c) => table[c])) return chars.map((c) => table[c]).join('');
  return marker === '^' ? `^(${body.trim()})` : `_${body.trim()}`;
}

function texToText(s, inMath) {
  let out = s;
  // Nested commands are unwrapped from the inside out.
  for (let i = 0; i < 6; i++) {
    const before = out;
    out = out
      .replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (_, a, b) => {
        const wrap = (x) => (/^[\w.′√]+$/.test(x.trim()) ? x.trim() : `(${x.trim()})`);
        return `${wrap(a)}/${wrap(b)}`;
      })
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, (_, a) => (/^\w+$/.test(a) ? `√${a}` : `√(${a})`))
      .replace(/\\mathbb\s*\{\s*([A-Z])\s*\}/g, (_, c) => BLACKBOARD[c] || c)
      .replace(/\\mathbb\s*([A-Z])/g, (_, c) => BLACKBOARD[c] || c)
      .replace(/\\(?:text|textrm|textbf|textit|mathrm|mathbf|mathit|mathsf|mathtt|mathcal|mathscr|mathfrak|operatorname|emph|boldsymbol|bm|hat|bar|tilde|vec|overline|underline|widehat|widetilde)\s*\{([^{}]*)\}/g, '$1')
      .replace(/\^\s*\{([^{}]*)\}/g, (_, a) => scriptText(a, SUPERSCRIPT, '^'))
      .replace(/_\s*\{([^{}]*)\}/g, (_, a) => scriptText(a, SUBSCRIPT, '_'));
    if (out === before) break;
  }

  out = out
    .replace(/\\(?:left|right|big|Big|bigg|Bigg)\s*([()[\]|.]|\\[{}|])/g, (_, d) => (d === '.' ? '' : d.replace('\\', '')))
    .replace(/\\([{}%&#_$])/g, '$1')
    .replace(/\\([A-Za-z]+|[,;:!])/g, (m, name) => (name in TEX_SYMBOLS ? TEX_SYMBOLS[name] : name));

  if (inMath) {
    out = out
      .replace(/\^([A-Za-z0-9+\-*′])/g, (m, c) => scriptText(c, SUPERSCRIPT, '^'))
      .replace(/_([A-Za-z0-9])/g, (m, c) => scriptText(c, SUBSCRIPT, '_'))
      .replace(/[{}]/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }
  return out;
}

// Looks like math (not a price such as "$5 and $10")?
function looksLikeMath(body) {
  if (/^\s|\s$/.test(body)) return false;
  return /[\\^_{}=<>]/.test(body) || /^[A-Za-z]$/.test(body) || /^[A-Za-z][\w+\-*/().,′ ]{0,30}$/.test(body);
}

function cleanLatex(text) {
  if (!text || typeof text !== 'string') return text || '';
  // Never rewrite inside ``` fences: BibTeX braces and keys must stay exact.
  if (text.includes('```')) {
    return text
      .split(/(```[\s\S]*?(?:```|$))/)
      .map((part, i) => (i % 2 ? part : cleanLatexText(part)))
      .join('');
  }
  return cleanLatexText(text);
}

function cleanLatexText(text) {
  let out = text
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, m) => texToText(m, true))
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, m) => texToText(m, true))
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => texToText(m, true))
    .replace(/\$([^$\n]{1,200}?)\$/g, (m, body) => (looksLikeMath(body) ? texToText(body, true) : m));
  // Undelimited LaTeX commands in ordinary text (e.g. "\mathbb{R}^{n}" with no $ signs).
  if (/\\[A-Za-z]|[_^]\{/.test(out)) out = texToText(out, false);
  return out;
}

// ---------- Minimal, safe Markdown renderer ----------
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function inline(s) {
  return escapeHtml(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
}

function renderMarkdown(md) {
  const lines = cleanLatex(md).replace(/\r/g, '').split('\n');
  let html = '';
  let list = null; // 'ul' | 'ol'
  let para = [];

  const flushPara = () => {
    if (para.length) html += `<p>${inline(para.join(' '))}</p>`;
    para = [];
  };
  const closeList = () => {
    if (list) html += `</${list}>`;
    list = null;
  };

  let code = null; // { lines: [] } while inside a ``` fence

  for (const raw of lines) {
    if (code) {
      if (/^\s*```\s*$/.test(raw)) {
        html += snippetHtml(code.lines, code.lang);
        code = null;
      } else {
        code.lines.push(raw);
      }
      continue;
    }
    const line = raw.trimEnd();
    let m;
    if ((m = line.match(/^\s*```([\w-]*)\s*$/))) {
      flushPara();
      closeList();
      code = { lines: [], lang: m[1] };
    } else if (!line.trim()) {
      flushPara();
      closeList();
    } else if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      flushPara();
      closeList();
      const level = Math.min(m[1].length + 1, 4); // h2–h4
      html += `<h${level}>${inline(m[2])}</h${level}>`;
    } else if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) {
      flushPara();
      if (list !== 'ul') {
        closeList();
        html += '<ul>';
        list = 'ul';
      }
      html += `<li>${inline(m[1])}</li>`;
    } else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      flushPara();
      if (list !== 'ol') {
        closeList();
        html += '<ol>';
        list = 'ol';
      }
      html += `<li>${inline(m[1])}</li>`;
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flushPara();
      closeList();
      html += '<hr>';
    } else {
      closeList();
      para.push(line.trim());
    }
  }
  flushPara();
  closeList();
  if (code) html += snippetHtml(code.lines, code.lang);
  return html;
}

// A copyable block (used for citations). Copy clicks are handled by one delegated listener.
// Untagged fences (APA, MLA) read as prose; tagged ones (```bibtex) stay monospace.
function snippetHtml(lines, lang = '') {
  const text = lines.join('\n').replace(/^\n+|\s+$/g, '');
  return `<div class="snippet${lang ? '' : ' prose'}"><pre><code>${escapeHtml(text)}</code></pre>` +
    `<button type="button" class="btn-ghost copy-snippet" title="Copy this citation">Copy</button></div>`;
}

// ---------- Copy ----------
async function copyResult() {
  const raw = els.result.dataset.raw;
  if (!raw) return;
  try {
    await navigator.clipboard.writeText(raw);
    flash(els.copyBtn, 'Copied');
  } catch {
    flash(els.copyBtn, 'Failed');
  }
}

function flash(btn, text) {
  const orig = btn.textContent;
  btn.textContent = text;
  setTimeout(() => (btn.textContent = orig), 1400);
}

// ---------- Saved papers ----------
async function loadSaved() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  return Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : [];
}

async function writeSaved(list) {
  await chrome.storage.local.set({ [STORAGE_KEY]: list });
  renderSaved(list);
}

async function saveCurrent() {
  if (!state.paper) return;
  const list = await loadSaved();
  const key = state.paper.url || state.paper.title;
  const existing = list.find((p) => (p.url || p.title) === key);

  const entry = existing || {
    id: crypto.randomUUID(),
    title: state.paper.title,
    url: state.paper.url,
    savedAt: new Date().toISOString(),
    notes: {},
  };

  // Always save whatever analyses exist for this paper; kernel is the headline.
  for (const mode of ['kernel', 'flaws', 'jargon', 'cite']) {
    if (state.results[mode]) entry.notes[mode] = state.results[mode];
  }
  if (state.results.ask?.length) {
    entry.notes.ask = (entry.notes.ask || []).concat(state.results.ask)
      .filter((v, i, arr) => arr.findIndex((x) => x.q === v.q && x.a === v.a) === i);
  }
  if (state.results.explains?.length) {
    entry.notes.explains = (entry.notes.explains || []).concat(state.results.explains)
      .filter((v, i, arr) => arr.findIndex((x) => x.q === v.q && x.a === v.a) === i);
  }
  if (state.results.charts?.length) {
    entry.notes.charts = [...new Set((entry.notes.charts || []).concat(state.results.charts))];
  }
  entry.updatedAt = new Date().toISOString();

  const next = existing ? list.map((p) => (p.id === entry.id ? entry : p)) : [entry, ...list];
  await writeSaved(next);
  els.saveBtn.textContent = 'Saved ✓';
  els.saveBtn.disabled = true;
}

function renderSaved(list) {
  els.savedCount.textContent = list.length;
  els.savedEmpty.classList.toggle('hidden', list.length > 0);
  els.exportBtn.disabled = list.length === 0;
  els.savedList.innerHTML = '';

  for (const p of list) {
    const li = document.createElement('li');
    li.className = 'saved-item';

    const head = document.createElement('div');
    head.className = 'saved-item-head';

    const title = document.createElement('h3');
    title.textContent = cleanLatex(p.title);
    head.appendChild(title);

    const del = document.createElement('button');
    del.className = 'btn-ghost danger';
    del.textContent = 'Remove';
    del.addEventListener('click', async () => {
      const current = await loadSaved();
      await writeSaved(current.filter((x) => x.id !== p.id));
    });
    head.appendChild(del);
    li.appendChild(head);

    const meta = document.createElement('p');
    meta.className = 'meta';
    meta.textContent = new Date(p.savedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    if (p.url) {
      meta.append(' · ');
      const a = document.createElement('a');
      a.href = p.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = prettyUrl(p.url);
      meta.appendChild(a);
    }
    li.appendChild(meta);

    const sections = [
      ['kernel', 'Kernel'],
      ['flaws', 'Limitations & Flaws'],
      ['jargon', 'Jargon'],
      ['cite', 'Citations'],
    ];
    for (const [mode, label] of sections) {
      if (!p.notes?.[mode]) continue;
      const d = document.createElement('details');
      const s = document.createElement('summary');
      s.textContent = label;
      d.appendChild(s);
      const body = document.createElement('div');
      body.className = 'result';
      body.innerHTML = renderAnalysisHtml(p.notes[mode]);
      d.appendChild(body);
      li.appendChild(d);
    }
    if (p.notes?.ask?.length) {
      const d = document.createElement('details');
      const s = document.createElement('summary');
      s.textContent = `Q&A (${p.notes.ask.length})`;
      d.appendChild(s);
      const body = document.createElement('div');
      body.className = 'result';
      body.innerHTML = p.notes.ask
        .map((qa) => `<h4>Q: ${inline(qa.q)}</h4>${renderMarkdown(qa.a)}`)
        .join('');
      d.appendChild(body);
      li.appendChild(d);
    }
    if (p.notes?.explains?.length) {
      const d = document.createElement('details');
      const s = document.createElement('summary');
      s.textContent = `Explained passages (${p.notes.explains.length})`;
      d.appendChild(s);
      const body = document.createElement('div');
      body.className = 'result';
      body.innerHTML = p.notes.explains
        .map((x) => `<blockquote class="snippet-quote">${escapeHtml(x.q.length > 280 ? x.q.slice(0, 280) + '…' : x.q)}</blockquote>${renderMarkdown(x.a)}`)
        .join('');
      d.appendChild(body);
      li.appendChild(d);
    }
    if (p.notes?.charts?.length) {
      const d = document.createElement('details');
      const s = document.createElement('summary');
      s.textContent = `Charts (${p.notes.charts.length})`;
      d.appendChild(s);
      const body = document.createElement('div');
      body.className = 'result';
      body.innerHTML = p.notes.charts
        .map((c, i) => `<h4>Chart ${i + 1}</h4>${renderMarkdown(c)}`)
        .join('');
      d.appendChild(body);
      li.appendChild(d);
    }

    els.savedList.appendChild(li);
  }
}

function toMarkdown(list) {
  const out = ['# KernoTab — Saved Papers', '', `_Exported ${new Date().toLocaleString()}_`, ''];
  for (const p of list) {
    out.push('---', '', `## ${cleanLatex(p.title)}`, '');
    if (p.url) out.push(`**Source:** <${p.url}>  `);
    out.push(`**Saved:** ${new Date(p.savedAt).toLocaleDateString()}`, '');
    const sections = [
      ['kernel', 'Paper Kernel'],
      ['flaws', 'Limitations & Flaws'],
      ['jargon', 'Jargon Decoder'],
      ['cite', 'Citations'],
    ];
    for (const [mode, label] of sections) {
      if (!p.notes?.[mode]) continue;
      out.push(`### ${label}`, '', demoteHeadings(cleanLatex(p.notes[mode])), '');
    }
    if (p.notes?.ask?.length) {
      out.push('### Ask the Paper', '');
      for (const qa of p.notes.ask) out.push(`**Q: ${qa.q}**`, '', demoteHeadings(cleanLatex(qa.a)), '');
    }
    if (p.notes?.explains?.length) {
      out.push('### Explained Passages', '');
      for (const x of p.notes.explains) {
        out.push(x.q.split('\n').map((l) => `> ${l}`).join('\n'), '', demoteHeadings(cleanLatex(x.a)), '');
      }
    }
    if (p.notes?.charts?.length) {
      out.push('### Charts', '');
      p.notes.charts.forEach((c, i) => out.push(`**Chart ${i + 1}**`, '', demoteHeadings(cleanLatex(c)), ''));
    }
  }
  return out.join('\n');
}

// Nest model headings under the paper's "###" section.
function demoteHeadings(md) {
  return md.replace(/^(#{1,4})\s/gm, (_, h) => '#'.repeat(Math.min(h.length + 3, 6)) + ' ');
}

async function exportMarkdown() {
  const list = await loadSaved();
  if (!list.length) return;
  const blob = new Blob([toMarkdown(list)], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `kernotab-papers-${new Date().toISOString().slice(0, 10)}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ---------- Tabs & notices ----------
function switchTab(name) {
  els.tabs.forEach((t) => {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  });
  $('view-analyze').classList.toggle('hidden', name !== 'analyze');
  $('view-saved').classList.toggle('hidden', name !== 'saved');
  if (name === 'saved') loadSaved().then(renderSaved);
}

function showNotice(msg, kind = 'info', allowHtml = false) {
  els.scanNotice.className = `notice ${kind}`;
  if (allowHtml) els.scanNotice.innerHTML = msg;
  else els.scanNotice.textContent = msg;
}

function hideNotice() {
  els.scanNotice.className = 'notice hidden';
  els.scanNotice.textContent = '';
}

// ---------- Wire up ----------
els.scanBtn.addEventListener('click', scanCurrentPaper);
els.useManualBtn.addEventListener('click', useManualText);
els.modeBtns.forEach((b) => b.addEventListener('click', () => analyze(b.dataset.mode)));
els.chartBtn.addEventListener('click', explainChart);
els.askForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = els.askInput.value.trim();
  if (!q) return;
  analyze('ask', q);
  els.askInput.value = '';
});
els.copyBtn.addEventListener('click', copyResult);
els.saveBtn.addEventListener('click', saveCurrent);
els.exportBtn.addEventListener('click', exportMarkdown);
els.tabs.forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));
els.levelBtns.forEach((b) => {
  b.addEventListener('click', () => setLevel(b.dataset.level, { userChange: true }));
  b.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const btns = [...els.levelBtns];
    const next = btns[(btns.indexOf(b) + (e.key === 'ArrowRight' ? 1 : btns.length - 1)) % btns.length];
    next.focus();
    setLevel(next.dataset.level, { userChange: true });
  });
});
// Copy buttons on citation blocks (in results and in Saved Papers).
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('.copy-snippet');
  if (!btn) return;
  try {
    await navigator.clipboard.writeText(btn.parentElement.querySelector('pre').textContent);
    flash(btn, 'Copied');
  } catch {
    flash(btn, 'Failed');
  }
});
chrome.storage.local.get(LEVEL_KEY).then((d) => setLevel(d[LEVEL_KEY])).catch(() => {});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) renderSaved(changes[STORAGE_KEY].newValue || []);
  if (area === 'session' && changes[PENDING_EXPLAIN_KEY]?.newValue) {
    handlePendingExplain(changes[PENDING_EXPLAIN_KEY].newValue);
  }
});
// The panel may have been opened by the right-click menu: pick up the passage it was given.
chrome.storage.session
  ?.get(PENDING_EXPLAIN_KEY)
  .then((d) => handlePendingExplain(d[PENDING_EXPLAIN_KEY]))
  .catch(() => {});

loadSaved().then(renderSaved);
