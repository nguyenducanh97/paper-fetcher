// ==UserScript==
// @name         DOI Paper Fetcher helper
// @namespace    paper-fetcher
// @version      1.4.0
// @description  Saves the article PDF and supplementary files for DOIs queued from the DOI Paper Fetcher page, using your own browser session (university access).
// @match        *://*/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_openInTab
// @grant        GM_xmlhttpRequest
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_download
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const QUEUE_TTL = 6 * 60 * 60 * 1000; // queued DOIs expire after 6 hours (long batches wait their turn)

  // =====================================================================
  // 1. On the DOI Paper Fetcher site: accept the queue, open tabs, relay status
  // =====================================================================
  if (document.querySelector('meta[name="paperdl-site"]')) {
    document.documentElement.dataset.paperdl = 'ready';
    document.dispatchEvent(new CustomEvent('paperdl:ready'));

    const MAX_TABS = 4;            // articles processed at the same time
    const TAB_TIMEOUT = 120000;    // give up on a tab after 2 minutes
    const waiting = [];            // DOIs not opened yet
    const active = new Map();      // key -> { tab, timer }
    const doiOf = new Map();       // key -> DOI as typed

    const relay = (val) => document.dispatchEvent(new CustomEvent('paperdl:status', { detail: JSON.stringify(val) }));

    document.addEventListener('paperdl:queue', (e) => {
      let items;
      try { items = JSON.parse(e.detail); } catch { return; }
      const q = pruneQueue(GM_getValue('queue', {}));
      const now = Date.now();
      for (const it of items) {
        const k = it.doi.toLowerCase();
        q[k] = { ...it, queuedAt: now };
        if (doiOf.has(k) && (active.has(k) || waiting.includes(k))) continue;
        if (!doiOf.has(k)) GM_addValueChangeListener('status:' + k, onStatus);
        doiOf.set(k, it.doi);
        waiting.push(k);
      }
      GM_setValue('queue', q);
      pump();
    });

    function pump() {
      while (active.size < MAX_TABS && waiting.length) {
        const k = waiting.shift();
        // restart the expiry clock now that the article is actually being opened
        const q = GM_getValue('queue', {});
        if (q[k]) { q[k].queuedAt = Date.now(); GM_setValue('queue', q); }
        const tab = GM_openInTab('https://doi.org/' + doiOf.get(k) + '#paperdl', { active: false, insert: true, setParent: true });
        const timer = setTimeout(() => {
          relay({ doi: doiOf.get(k), state: 'failed', msg: 'Timed out: the article page did not finish (bot check or slow site). Its tab is left open for you.', files: [] });
          finish(k, false);
        }, TAB_TIMEOUT);
        active.set(k, { tab, timer });
      }
    }

    function onStatus(_name, _old, val) {
      if (!val) return;
      relay(val);
      if (['done', 'partial', 'failed'].includes(val.state)) finish(val.doi.toLowerCase(), val.state === 'done');
    }

    function finish(k, closeTab) {
      const a = active.get(k);
      if (!a) return;
      clearTimeout(a.timer);
      active.delete(k);
      if (closeTab && a.tab && a.tab.close) setTimeout(() => a.tab.close(), 1500);
      pump();
    }
    return;
  }

  // =====================================================================
  // 2. A PDF tab we opened ourselves (publishers like ScienceDirect only reveal
  //    the real PDF address after their own JavaScript runs): save it, report back.
  // =====================================================================
  const handoff = GM_getValue('handoff', null);
  if (handoff && Date.now() - handoff.t < 90000
      && (document.contentType === 'application/pdf' || /\.pdf$/i.test(location.pathname))) {
    GM_setValue('handoff', null);
    const done = (ok, why) => GM_setValue(handoff.key, { ok, why, t: Date.now() });
    // This tab already shows the PDF, so read it from here (same site, same cookies)
    // instead of asking another component to download the address again.
    (async () => {
      try {
        const r = await fetch(location.href, { credentials: 'include' });
        const blob = await r.blob();
        if ((await blob.slice(0, 5).text()) !== '%PDF-') return done(false, 'the PDF tab did not hold a PDF');
        const name = safe(handoff.base) + '.pdf';
        await saveFile(blob, name, handoff.folder);
        done(true);
      } catch (e) { done(false, 'could not read the PDF tab: ' + e.message); }
    })();
    return;
  }

  // =====================================================================
  // 3. On any other page: act only if it is an article we queued
  // =====================================================================
  const queue = pruneQueue(GM_getValue('queue', {}));
  if (!Object.keys(queue).length) return;

  // Give script-heavy publisher pages (ScienceDirect, Wiley) time to render links.
  setTimeout(() => scan(0), 2500);

  function scan(attempt) {
    const q = pruneQueue(GM_getValue('queue', {}));
    const key = findPageDoi(q);
    if (!key) {
      if (attempt < 2) setTimeout(() => scan(attempt + 1), 3000);
      return;
    }
    const item = q[key];
    delete q[key]; // claim it so a reload does not download twice
    GM_setValue('queue', q);
    processArticle(item).catch((err) => report(item.doi, 'failed', 'Error: ' + err.message, []));
  }

  async function processArticle(item) {
    const toast = makeToast();
    toast('Paper Fetcher: saving ' + item.doi + '…');
    report(item.doi, 'working', 'Article page found at ' + location.hostname + '. Downloading…', []);

    const saved = [];
    let mainSource = null;
    currentFolder = item.folder;
    attempts.length = 0;
    htmlPdfLinks.length = 0;

    // --- main PDF: the publisher first (uses your institution's access), then Unpaywall
    const pdfCandidates = findPdfCandidates();
    for (const url of pdfCandidates) {
      if (await fetchAndSave(url, item.base + '.pdf', { mustBePdf: true })) { mainSource = 'publisher'; break; }
    }
    if (!mainSource) {
      // A publisher link that answered with a web page: let a real tab follow it to the PDF.
      for (const url of htmlPdfLinks.filter((u) => sameSite(u)).slice(0, 2)) {
        report(item.doi, 'working', 'Opening the PDF link in a tab so the publisher can redirect to the file…', []);
        if (await openPdfInTab(url, item)) { mainSource = 'publisher'; break; }
        attempts.push(shortUrl(url) + ' → opened in a tab, no PDF arrived');
      }
    }
    if (!mainSource && item.oaUrl) {
      if (await fetchAndSave(item.oaUrl, item.base + '.pdf', { mustBePdf: true })) mainSource = 'open access (Unpaywall)';
    }
    if (mainSource) saved.push(item.base + '.pdf');

    // --- supplementary files
    const supps = findSupplements(new Set(pdfCandidates));
    let n = 0;
    for (const s of supps) {
      n += 1;
      const name = await fetchAndSave(s, `${item.base}_SI${n}`, { prefixOnly: true });
      if (name) saved.push(name); else n -= 1;
    }

    let state, msg;
    if (mainSource) {
      state = 'done';
      msg = `PDF from ${mainSource}; ${n} supplementary file${n === 1 ? '' : 's'}.`;
    } else if (n) {
      state = 'partial';
      msg = `No PDF access here (not subscribed, and no open-access copy found); saved ${n} supplementary file${n === 1 ? '' : 's'}.`;
    } else {
      state = 'failed';
      msg = pdfCandidates.length
        ? 'The publisher did not hand over the PDF (no subscription, or a bot check) and Unpaywall found no free copy.'
        : 'No PDF link found on the page, and Unpaywall found no free copy.';
      if (!item.oaUrl && !item.isOA) msg += ' (Unpaywall: ' + (item.upError ? 'not checked, add your email on the site' : 'no free copy') + ')';
      if (attempts.length) msg += ' Tried: ' + attempts.slice(0, 6).join(' | ');
    }
    report(item.doi, state, msg, saved);
    toast('Paper Fetcher: ' + msg, state === 'done' ? 6000 : 12000);
  }

  // =====================================================================
  // helpers
  // =====================================================================
  function pruneQueue(q) {
    const now = Date.now();
    for (const k of Object.keys(q)) if (now - (q[k].queuedAt || 0) > QUEUE_TTL) delete q[k];
    return q;
  }

  function report(doi, state, msg, files) {
    GM_setValue('status:' + doi.toLowerCase(), { doi, state, msg, files, t: Date.now() });
  }

  function normDoi(s) {
    if (!s) return '';
    try { s = decodeURIComponent(s); } catch { /* ignore */ }
    const m = s.match(/10\.\d{4,9}\/[^\s"'<>#?&]+/);
    return m ? m[0].replace(/[.,;)]+$/, '').toLowerCase() : '';
  }

  function findPageDoi(q) {
    const keys = Object.keys(q);
    const sel = ['citation_doi', 'dc.identifier', 'DC.identifier', 'DC.Identifier', 'dc.Identifier', 'prism.doi', 'bepress_citation_doi', 'citation_DOI']
      .map((n) => `meta[name="${n}"], meta[property="${n}"]`).join(',');
    const candidates = [...document.querySelectorAll(sel)].map((m) => normDoi(m.content));
    candidates.push(normDoi(location.href));
    for (const c of candidates) if (c && q[c]) return c;
    // Fallback: a queued DOI that appears in the URL or the page text.
    const href = decodeURIComponent(location.href).toLowerCase();
    const text = (document.body ? document.body.innerText : '').slice(0, 60000).toLowerCase();
    return keys.find((k) => href.includes(k) || text.includes(k)) || null;
  }

  function abs(u) { try { return new URL(u, location.href).href; } catch { return null; } }

  function findPdfCandidates() {
    const out = [];
    const add = (u) => { u = abs(u); if (u && !out.includes(u)) out.push(u); };
    document.querySelectorAll('meta[name="citation_pdf_url"], meta[name="bepress_citation_pdf_url"], meta[name="eprints.document_url"]').forEach((m) => add(m.content));
    document.querySelectorAll('link[type="application/pdf"]').forEach((l) => add(l.href));
    if (out.length) return out.map((u) => u.replace('/doi/epdf/', '/doi/pdfdirect/')).slice(0, 3);
    for (const a of document.querySelectorAll('a[href]')) {
      if (a.closest('aside, [class*="recommend" i], [id*="recommend" i], [class*="related" i], [id*="related" i], [class*="cited-by" i]')) continue;
      const h = a.getAttribute('href');
      const t = (a.textContent + ' ' + (a.getAttribute('aria-label') || '') + ' ' + (a.title || '')).toLowerCase();
      if (SUPP_HREF.test(h) || SUPP_TEXT.test(t)) continue;
      if (/\/(pdf|epdf|pdfdirect|pdfft)(\/|\?|$)|\.pdf(\?|$)/i.test(h) && /pdf|download/.test(t)) add(h);
    }
    // Wiley: epdf is a viewer; pdfdirect is the file.
    return out.map((u) => u.replace('/doi/epdf/', '/doi/pdfdirect/')).slice(0, 5);
  }

  const SUPP_HREF = /(\/suppl\/|suppl_file|\/esm\/|moesm\d|[-_]mmc\d|\/suppdata\/|downloadSupplement|supplementary[-_]?(material|file|data|information)|\/supplements?\/|data_sheet_\d|_si_\d|[-_]sup[-_]\d|\/media-\d|type=supplementary)/i;
  const SUPP_TEXT = /(supplementary|supplemental|supporting information|electronic supplementary|\besi\b|additional file|data sheet|appendix [a-z0-9])/i;
  const FILE_EXT = /\.(pdf|docx?|xlsx?|csv|tsv|txt|zip|rar|7z|gz|tgz|tar|pptx?|mp4|mov|avi|wmv|tiff?|png|jpe?g|gif|cif|xyz|mol2?|sdf|pdb|json|xml|r|py|ipynb|m|mat|h5|nc|rtf|odt|ods)(\?|#|$)/i;
  const NO_EXT_OK = /(downloadSupplement|suppl_file|\/esm\/|type=supplementary|mdpi\.com\/.+\/s\d+$)/i;

  function findSupplements(exclude) {
    const out = [];
    for (const a of document.querySelectorAll('a[href]')) {
      const h = abs(a.getAttribute('href'));
      if (!h || !/^https?:/.test(h) || exclude.has(h) || out.includes(h)) continue;
      const t = (a.textContent + ' ' + (a.title || '') + ' ' + (a.getAttribute('aria-label') || '')).toLowerCase();
      const hrefMatch = SUPP_HREF.test(h) || NO_EXT_OK.test(h);
      const fileLike = FILE_EXT.test(h) || NO_EXT_OK.test(h);
      const inSuppSection = !!a.closest('[id*="supp" i], [class*="supp" i], [id*="esi" i], [data-title*="Supplementary" i]');
      if (fileLike && (hrefMatch || SUPP_TEXT.test(t) || inSuppSection)) out.push(h);
      if (out.length >= 40) break;
    }
    return out;
  }

  let currentFolder = 'Papers'; // folder inside the browser's download folder, from the site's setting
  const attempts = []; // what each download attempt got back, for the status message
  const htmlPdfLinks = []; // PDF links that answered with a web page instead of a file

  function sameSite(u) { try { return new URL(u).origin === location.origin; } catch { return false; } }

  async function openPdfInTab(url, item) {
    // one hand-off at a time, so parallel article tabs never swap file names
    for (let h = GM_getValue('handoff', null); h && Date.now() - h.t < 60000; h = GM_getValue('handoff', null)) {
      await new Promise((r) => setTimeout(r, 1000));
    }
    return new Promise((resolve) => {
      const key = 'handoff:' + item.doi.toLowerCase() + ':' + Date.now();
      GM_setValue('handoff', { key, base: item.base, folder: currentFolder, t: Date.now() });
      const tab = GM_openInTab(url, { active: false, insert: true });
      let finished = false;
      const end = (ok) => {
        if (finished) return;
        finished = true;
        GM_removeValueChangeListener(lid);
        const h = GM_getValue('handoff', null);
        if (h && h.key === key) GM_setValue('handoff', null); // release the turn if the tab never took it
        setTimeout(() => { try { tab.close(); } catch { /* ignore */ } }, ok ? 1500 : 0);
        resolve(ok);
      };
      const lid = GM_addValueChangeListener(key, (_n, _o, v) => {
        if (!v) return;
        if (!v.ok && v.why) attempts.push(v.why);
        end(!!v.ok);
      });
      setTimeout(() => end(false), 60000);
    });
  }

  function shortUrl(u) {
    try { const x = new URL(u); return x.hostname.replace(/^www\./, '') + x.pathname.slice(0, 40); } catch { return String(u).slice(0, 50); }
  }

  // Same-site links are fetched by the page itself (exactly like a click: same cookies,
  // same headers, so bot checks see a normal visit). Other sites go through Tampermonkey.
  async function request(url) {
    let sameOrigin = false;
    try { sameOrigin = new URL(url).origin === location.origin; } catch { /* ignore */ }
    if (sameOrigin) {
      try {
        const r = await fetch(url, { credentials: 'include', redirect: 'follow' });
        const headers = [...r.headers].map(([k, v]) => k + ': ' + v).join('\r\n');
        return { status: r.status, response: await r.blob(), responseHeaders: headers, finalUrl: r.url, viaPage: true };
      } catch { /* fall through to Tampermonkey */ }
    }
    return gmRequest(url);
  }

  function gmRequest(url) {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: 'GET', url, responseType: 'blob', timeout: 120000,
        onload: (r) => resolve(r), onerror: () => resolve(null), ontimeout: () => resolve(null),
      });
    });
  }

  function headerFilename(headers) {
    const m = /filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i.exec(headers || '');
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch { return m[1]; }
  }

  function urlFilename(u) {
    try {
      const url = new URL(u);
      const f = url.searchParams.get('file') || url.pathname.split('/').filter(Boolean).pop();
      return f ? decodeURIComponent(f) : null;
    } catch { return null; }
  }

  function safe(name) { return name.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').slice(0, 150); }

  // Returns the saved filename, or null on failure.
  async function fetchAndSave(url, name, opts = {}, depth = 0) {
    const r = await request(url);
    if (!r || r.status < 200 || r.status >= 300 || !r.response || r.response.size < 800) {
      attempts.push(shortUrl(url) + ' → ' + (r ? 'HTTP ' + r.status : 'network error'));
      return null;
    }
    const blob = r.response;
    const head = await blob.slice(0, 5).text();
    const isPdf = head === '%PDF-';
    const isHtml = /text\/html/i.test(r.responseHeaders || '') || /^\s*</.test(head);
    if (opts.mustBePdf && !isPdf) {
      attempts.push(shortUrl(url) + ' → ' + (isHtml ? 'web page, not a PDF' : 'not a PDF'));
      if (isHtml && depth === 0 && !htmlPdfLinks.includes(url)) htmlPdfLinks.push(url);
    }

    if (opts.mustBePdf && !isPdf) {
      // Some publishers (e.g. ScienceDirect) answer with an HTML page that redirects to the real PDF.
      if (isHtml && depth < 2) {
        const html = (await blob.text()).replace(/\\\//g, '/').replace(/\\u002F/gi, '/').replace(/&amp;/g, '&');
        if (/challenge-platform|cf-chl|are you a robot|captcha/i.test(html)) { attempts.push(shortUrl(url) + ' → bot check'); return null; }
        const m = html.match(/https?:\/\/pdf\.sciencedirectassets\.com[^"'\s<>\\]*/i)
          || html.match(/(?:window\.location(?:\.href)?\s*=|location\.replace\(|http-equiv="refresh"[^>]*url=)\s*['"]?([^'"\s>)]+)/i)
          || html.match(/https?:\/\/[^"'\s<>\\]+\.pdf(?:\?[^"'\s<>\\]*)?/i);
        const next = m && abs(m[1] || m[0]);
        if (next && next !== url) return fetchAndSave(next, name, opts, depth + 1);
      }
      return null;
    }
    if (!opts.mustBePdf && isHtml) return null; // a landing page, not a file

    let filename = name;
    if (opts.prefixOnly) {
      const orig = headerFilename(r.responseHeaders) || urlFilename(r.finalUrl || url) || 'file';
      filename = `${name}_${orig}`;
      if (!/\.[a-z0-9]{1,5}$/i.test(filename) && isPdf) filename += '.pdf';
    }
    filename = safe(filename);
    await saveFile(blob, filename, currentFolder);
    await new Promise((res) => setTimeout(res, 300)); // space downloads out
    return filename;
  }

  // Save a file we already hold. Tampermonkey's downloader puts it straight into the chosen
  // folder inside the browser's download folder, with no prompt; a normal browser download is the fallback.
  function cleanFolder(f) {
    if (f == null) return 'Papers';
    return String(f).replace(/\\/g, '/').split('/').map((p) => p.replace(/[:*?"<>|\x00-\x1f]+/g, '_').trim())
      .filter((p) => p && p !== '.' && p !== '..').join('/');
  }

  function saveFile(blob, filename, folder) {
    const dir = cleanFolder(folder);
    return new Promise((resolve) => {
      const objUrl = URL.createObjectURL(blob);
      const fallback = () => { anchorSave(blob, filename); resolve(); };
      if (typeof GM_download !== 'function') return fallback();
      try {
        GM_download({
          url: objUrl, name: (dir ? dir + '/' : '') + filename, saveAs: false, conflictAction: 'uniquify',
          onload: () => { setTimeout(() => URL.revokeObjectURL(objUrl), 60000); resolve(); },
          onerror: fallback, ontimeout: fallback,
        });
      } catch { fallback(); }
    });
  }

  function anchorSave(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
  }

  function makeToast() {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:360px;padding:10px 14px;'
      + 'background:#1d1d1b;color:#fff;font:13px/1.45 system-ui,sans-serif;border-radius:8px;box-shadow:0 4px 18px rgba(0,0,0,.25)';
    let timer;
    return (text, ttl) => {
      box.textContent = text;
      if (!box.isConnected) document.body.appendChild(box);
      clearTimeout(timer);
      if (ttl) timer = setTimeout(() => box.remove(), ttl);
    };
  }
})();
