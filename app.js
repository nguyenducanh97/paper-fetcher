'use strict';

const $ = (s) => document.querySelector(s);
const doisEl = $('#dois');
const emailEl = $('#email');
const autoEl = $('#auto');
const folderEl = $('#folder');
const resultsEl = $('#results');
const rows = new Map(); // key (lowercase doi) -> { item, el }
let helperReady = false;

// ---------- settings ----------
emailEl.value = localStorage.getItem('pdl-email') || '';
autoEl.checked = localStorage.getItem('pdl-auto') !== '0';
emailEl.addEventListener('change', () => localStorage.setItem('pdl-email', emailEl.value.trim()));
folderEl.value = localStorage.getItem('pdl-folder') ?? 'Papers';
folderEl.addEventListener('change', () => localStorage.setItem('pdl-folder', folderEl.value.trim()));
autoEl.addEventListener('change', () => localStorage.setItem('pdl-auto', autoEl.checked ? '1' : '0'));

// ---------- helper detection ----------
function markHelper() {
  if (helperReady) return;
  helperReady = true;
  $('#helper').className = 'helper on';
  $('#helper-text').textContent = 'Helper script active. Articles open in background tabs and their files are saved automatically.';
}
if (document.documentElement.dataset.paperdl === 'ready') markHelper();
document.addEventListener('paperdl:ready', markHelper);
document.addEventListener('paperdl:status', (e) => {
  let s;
  try { s = JSON.parse(e.detail); } catch { return; }
  if (!s || !s.doi) return;
  const row = rows.get(s.doi.toLowerCase());
  if (row) setStatus(row, s.state, s.msg, s.files);
});

// ---------- DOI parsing ----------
function parseDOIs(text) {
  const clean = text.replace(/%2F/gi, '/').replace(/%28/gi, '(').replace(/%29/gi, ')');
  const re = /10\.\d{4,9}\/[^\s"'<>,;]+/g;
  const seen = new Set();
  const out = [];
  for (const m of clean.matchAll(re)) {
    let d = m[0].replace(/[.:\]}>]+$/, '');
    // drop a trailing ")" only when it is unbalanced, e.g. "(see 10.1000/xyz)"
    while (d.endsWith(')') && (d.match(/\(/g) || []).length < (d.match(/\)/g) || []).length) d = d.slice(0, -1);
    d = d.replace(/[.]+$/, '');
    const k = d.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(d); }
  }
  return out;
}

// ---------- metadata ----------
async function getJSON(url) {
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
  return r.json();
}

function baseName(meta, doi) {
  const last = (meta.author || 'Unknown').normalize('NFKD').replace(/[^\w-]/g, '');
  const words = (meta.title || doi).normalize('NFKD').replace(/<[^>]+>/g, '')
    .replace(/[^\w\s-]/g, '').trim().split(/\s+/).slice(0, 7).join('-');
  return `${last}${meta.year || ''}_${words}`.slice(0, 90) || doi.replace(/[^\w.-]/g, '_');
}

async function resolve(doi) {
  const email = emailEl.value.trim();
  const [cr, up] = await Promise.allSettled([
    getJSON(`https://api.crossref.org/works/${encodeURIComponent(doi)}`),
    email ? getJSON(`https://api.unpaywall.org/v2/${encodeURI(doi)}?email=${encodeURIComponent(email)}`)
          : Promise.reject(new Error('no email')),
  ]);
  const meta = {};
  if (cr.status === 'fulfilled') {
    const w = cr.value.message || {};
    meta.title = (w.title || [])[0];
    meta.journal = (w['container-title'] || [])[0];
    meta.author = ((w.author || [])[0] || {}).family;
    const dp = (w.issued || w.published || {})['date-parts'];
    meta.year = dp && dp[0] && dp[0][0];
    meta.publisher = w.publisher;
  }
  if (up.status === 'fulfilled') {
    const u = up.value;
    meta.title = meta.title || u.title;
    meta.journal = meta.journal || u.journal_name;
    meta.year = meta.year || u.year;
    const best = u.best_oa_location;
    if (best) meta.oaUrl = best.url_for_pdf || null, meta.oaPage = best.url_for_landing_page || best.url;
    meta.isOA = !!u.is_oa;
  } else if (email) {
    meta.upError = 'Unpaywall lookup failed (' + up.reason.message + '). Use your real email; Unpaywall rejects placeholder addresses.';
  } else {
    meta.upError = 'Add your email above to enable the open-access fallback.';
  }
  meta.found = cr.status === 'fulfilled' || up.status === 'fulfilled';
  return meta;
}

// ---------- rendering ----------
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

const LABELS = { queued: 'Looking up', ready: 'Ready', working: 'Downloading', done: 'Saved', partial: 'Partly saved', failed: 'Not saved', opened: 'Opened' };

function setStatus(row, state, msg, files) {
  const chip = row.el.querySelector('.chip');
  chip.className = 'chip ' + state;
  chip.textContent = LABELS[state] || state;
  row.el.querySelector('.msg').textContent = msg || '';
  const ul = row.el.querySelector('.files');
  ul.innerHTML = (files || []).map((f) => `<li>${esc(f)}</li>`).join('');
}

function renderRow(doi) {
  const el = document.createElement('article');
  el.className = 'paper';
  el.innerHTML = `<div class="top"><div><div class="title">${esc(doi)}</div><div class="meta"></div></div><span class="chip queued">Looking up</span></div>
    <div class="links"></div><div class="msg"></div><ul class="files"></ul>`;
  resultsEl.appendChild(el);
  return el;
}

function fillRow(row) {
  const { item, el } = row;
  el.querySelector('.title').textContent = item.title || item.doi;
  el.querySelector('.meta').innerHTML = [item.author && `${esc(item.author)} et al.`, item.year, item.journal && `<i>${esc(item.journal)}</i>`]
    .filter(Boolean).join(' · ') + ` <span class="doi">${esc(item.doi)}</span>`;
  const links = [`<a href="https://doi.org/${esc(item.doi)}" target="_blank" rel="noopener">Article page</a>`];
  if (item.oaUrl) links.push(`<a href="${esc(item.oaUrl)}" target="_blank" rel="noopener">Open-access PDF</a>`);
  else if (item.oaPage) links.push(`<a href="${esc(item.oaPage)}" target="_blank" rel="noopener">Open-access copy</a>`);
  el.querySelector('.links').innerHTML = links.join('');
}

function ensureBar(count) {
  let bar = resultsEl.querySelector('.bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'bar';
    bar.innerHTML = '<span class="count"></span><button class="ghost" type="button" id="clear">Clear list</button>';
    resultsEl.prepend(bar);
    bar.querySelector('#clear').onclick = () => { rows.clear(); resultsEl.innerHTML = ''; };
  }
  bar.querySelector('.count').textContent = `${count} paper${count === 1 ? '' : 's'}`;
}

// ---------- main ----------
async function run() {
  const dois = parseDOIs(doisEl.value).filter((d) => !rows.has(d.toLowerCase()));
  if (!dois.length) return;
  for (const d of dois) rows.set(d.toLowerCase(), { item: { doi: d }, el: renderRow(d) });
  ensureBar(rows.size);
  doisEl.value = '';

  const items = await Promise.all(dois.map(async (doi) => {
    const row = rows.get(doi.toLowerCase());
    let meta = {};
    try { meta = await resolve(doi); } catch { /* keep going with the DOI alone */ }
    row.item = { doi, ...meta, base: baseName(meta, doi), folder: folderEl.value.trim() };
    fillRow(row);
    if (!meta.found) setStatus(row, 'ready', 'Crossref and Unpaywall did not recognise this DOI; trying the article page anyway.');
    else setStatus(row, 'ready', helperReady ? 'Opening article…' : (meta.oaUrl ? 'An open-access PDF is available.' : (meta.upError || '')));
    return row.item;
  }));

  if (helperReady) {
    document.dispatchEvent(new CustomEvent('paperdl:queue', { detail: JSON.stringify(items) }));
    for (const it of items) setStatus(rows.get(it.doi.toLowerCase()), 'opened', 'Opened in a background tab; waiting for the page to load…' + (it.upError ? ' ' + it.upError : ''));
  } else {
    // Without the helper, browsers only allow the first pop-up per click.
    window.open(`https://doi.org/${items[0].doi}`, '_blank', 'noopener');
    setStatus(rows.get(items[0].doi.toLowerCase()), 'opened', 'Opened the article page. Install the helper to save PDFs and supplements automatically.');
  }
}

$('#go').addEventListener('click', run);
doisEl.addEventListener('paste', () => { if (autoEl.checked) setTimeout(run, 50); });
doisEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) run(); });

// Allow ?doi=10.xxx/yyy links (e.g. from a bookmarklet).
const qp = new URLSearchParams(location.search).get('doi');
if (qp) { doisEl.value = qp; setTimeout(run, 300); }
