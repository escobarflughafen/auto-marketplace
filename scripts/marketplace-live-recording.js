'use strict';

// Recording mode for the Live browser view: keeps a reference of what a person did, so
// worker behaviour can be built from it (how to navigate, which elements were used, what
// each page contained, how login went).
//
// artifacts/recordings/<id>/
//   summary.json      label, browser, start/end, pages visited, event counts, auth changes
//   events.jsonl      one line per event: navigate, page, mouse, key, text, wheel, auth_state…
//   pages/NNN.jpg     screenshot of what was on screen at each snapshot
//   pages/NNN-full.jpg  the whole page, top to bottom (capped at FULL_PAGE_MAX_HEIGHT)
//   pages/NNN.html    the page's HTML with <script> bodies removed (Facebook keeps session
//                     tokens in them)
//   pages/NNN.json    url, title, page type, text, links, listing cards, forms
//   api/NNNN-<api>.json  data responses the page loaded (Goofish mtop APIs), see API_CAPTURE
//
// The recorder follows the person: input sent to another tab moves the recording there,
// and a tab opened from the recorded one (a link with target=_blank) is followed as soon
// as it opens. Closing the recorded tab goes back to the tab it came from.
//
// Privacy: text typed into password, email/phone/username and one-time-code fields is
// never stored, only "[redacted: …]" and its length. Cookies are never stored here (see the
// session saver for that, which writes to secrets/). API responses are kept only for the
// APIs in API_CAPTURE; responses that describe the signed-in viewer are skipped, and every
// buyer*/b2cBuyer* field (the viewer's account) is removed from the rest.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SAFE_RECORDING_ID = /^rec-\d{8}-\d{6}-[a-f0-9]{6}$/;
const FULL_PAGE_MAX_HEIGHT = 16000;
const API_BODY_MAX_BYTES = 2 * 1024 * 1024;

// Data APIs worth keeping, by URL. Facebook GraphQL is deliberately not here: its
// responses are full of the signed-in account's own data.
const API_CAPTURE = Object.freeze([
  {
    site: 'goofish',
    match: /^https:\/\/[\w.-]*(goofish|taobao)\.com\/h5\/(mtop\.[\w.]+)\//i,
    name: (m) => m[2].toLowerCase(),
    // about the viewer, not the page: who is signed in, unread messages, own nav menu
    skip: /loginuser|user\.page\.nav|redpoint|idlemessage/i,
  },
]);

function apiCaptureFor(url) {
  for (const rule of API_CAPTURE) {
    const m = String(url || '').match(rule.match);
    if (!m) continue;
    const name = rule.name(m);
    return rule.skip.test(name) ? { skip: true, name } : { site: rule.site, name };
  }
  return null;
}

// Removes the viewer's account: buyerDO, b2cBuyerDO and every buyer* key, at any depth.
function stripViewerData(value) {
  if (Array.isArray(value)) return value.map(stripViewerData);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (/^(b2c)?buyer/i.test(key)) continue;
    out[key] = stripViewerData(child);
  }
  return out;
}

// mtop answers JSON or JSONP (mtopjsonp1({...})).
function parseApiBody(text) {
  const raw = String(text || '').trim();
  try { return JSON.parse(raw); } catch {}
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  try { return JSON.parse(raw.slice(first, last + 1)); } catch { return null; }
}

// Element under a point, climbing to the nearest thing a person would call a control.
const ELEMENT_AT = `(x, y) => {
  const start = document.elementFromPoint(x, y);
  if (!start) return null;
  const interactive = start.closest('a,button,input,textarea,select,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=option],[tabindex]') || start;
  const el = interactive;
  const cssPath = (node) => {
    const parts = [];
    for (let n = node; n && n.nodeType === 1 && parts.length < 6; n = n.parentElement) {
      let part = n.tagName.toLowerCase();
      if (n.id && !/\\d{3,}/.test(n.id)) { parts.unshift(part + '#' + n.id); break; }
      const label = n.getAttribute('aria-label');
      if (label && label.length < 40) part += '[aria-label="' + label.replace(/"/g, '\\\\"') + '"]';
      else if (n.getAttribute('role')) part += '[role="' + n.getAttribute('role') + '"]';
      parts.unshift(part);
    }
    return parts.join(' > ');
  };
  const sensitive = el.tagName === 'INPUT' && /password|email|tel/i.test(el.type || '');
  return {
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute('role') || '',
    type: el.getAttribute('type') || '',
    name: el.getAttribute('name') || '',
    ariaLabel: (el.getAttribute('aria-label') || '').slice(0, 120),
    placeholder: (el.getAttribute('placeholder') || '').slice(0, 120),
    text: sensitive ? '' : (el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
    href: el.href || '',
    path: cssPath(el),
  };
}`;

// What kind of field has focus, to decide whether typed text may be kept.
const ACTIVE_FIELD = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  return {
    tag: el.tagName.toLowerCase(),
    type: (el.getAttribute('type') || '').toLowerCase(),
    name: (el.getAttribute('name') || '').toLowerCase(),
    autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
    ariaLabel: (el.getAttribute('aria-label') || '').slice(0, 120),
    placeholder: (el.getAttribute('placeholder') || '').slice(0, 120),
    editable: el.isContentEditable === true,
    formHasPassword: Boolean(el.closest('form') && el.closest('form').querySelector('input[type=password]')),
  };
})()`;

// Typed text is kept only when the focused field is positively known to be an ordinary
// text box (search, plain text, text area). Anything else — no focus, a frame, a widget, a
// login/password/code field, or a field in a form with a password — is redacted.
function redactionReason(field) {
  if (!field) return 'unknown field';
  const why = sensitiveField(field);
  if (why) return why;
  if (field.formHasPassword) return 'field in a login form';
  const plainInput = field.tag === 'input' && ['', 'text', 'search', 'url', 'number'].includes(field.type);
  if (plainInput || field.tag === 'textarea') return '';
  return 'unknown field';
}

function sensitiveField(field) {
  if (!field) return '';
  if (field.type === 'password' || /password/.test(field.autocomplete) || /pass/.test(field.name)) return 'password field';
  if (/one-time-code/.test(field.autocomplete) || /code|otp|approvals/.test(field.name)) return 'verification code field';
  if (['email', 'tel'].includes(field.type) || /username|email|tel/.test(field.autocomplete) || /^(email|login|user(name)?|phone)$/.test(field.name)) {
    return 'login identifier field';
  }
  if (/email|phone|mobile|password/i.test(`${field.ariaLabel} ${field.placeholder}`)) return 'login field';
  return '';
}

function stripScripts(html) {
  return String(html || '')
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, '<script$1>/* removed by recorder */</script>')
    .replace(/(<input\b[^>]*\btype=["']?password["']?[^>]*?)\svalue=(["'])[^"']*\2/gi, '$1');
}

const PAGE_FACTS = `(() => ({
  url: location.href,
  title: document.title,
  text: (document.body ? document.body.innerText : '').slice(0, 200000),
  html: document.documentElement.outerHTML,
  viewport: { width: innerWidth, height: innerHeight, scrollY },
  links: document.querySelectorAll('a[href]').length,
  listingCards: new Set(Array.from(document.querySelectorAll('a[href*="/marketplace/item/"]')).map((a) => (a.href.match(/item\\/(\\d+)/) || [])[1]).filter(Boolean)).size,
  forms: Array.from(document.querySelectorAll('form')).slice(0, 10).map((f) => ({
    action: f.getAttribute('action') || '',
    fields: Array.from(f.querySelectorAll('input,textarea,select')).slice(0, 20).map((i) => ({ tag: i.tagName.toLowerCase(), type: i.type || '', name: i.name || '' })),
  })),
  hasPasswordField: Boolean(document.querySelector('input[type=password]')),
}))()`;

function createRecorder({ rootDir, CdpConnection, classify, log = () => {} }) {
  const baseDir = path.join(rootDir, 'artifacts', 'recordings');
  const active = new Map(); // browserId -> recording

  function newId() {
    const d = new Date();
    const stamp = d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    return `rec-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
  }

  function write(rec, event) {
    const line = { t: Date.now() - rec.startedAt, at: new Date().toISOString(), ...event };
    rec.events += 1;
    rec.counts[event.type] = (rec.counts[event.type] || 0) + 1;
    fs.appendFileSync(path.join(rec.dir, 'events.jsonl'), `${JSON.stringify(line)}\n`, { mode: 0o600 });
  }

  function saveSummary(rec) {
    const summary = {
      id: rec.id,
      label: rec.label,
      browser: rec.browserId,
      startedAt: new Date(rec.startedAt).toISOString(),
      endedAt: rec.endedAt ? new Date(rec.endedAt).toISOString() : null,
      recording: !rec.endedAt,
      pages: rec.pages,
      events: rec.events,
      apiResponses: rec.apiCount || 0,
      counts: rec.counts,
      authChanges: rec.authChanges,
    };
    fs.writeFileSync(path.join(rec.dir, 'summary.json'), JSON.stringify(summary, null, 2), { mode: 0o600 });
    return summary;
  }

  async function authState(rec) {
    const r = await rec.cdp.send('Network.getCookies', { urls: ['https://www.facebook.com/'] }).catch(() => null);
    if (!r) return null;
    return { facebookLoggedIn: r.cookies.some((c) => c.name === 'c_user' && c.value) };
  }

  async function snapshot(rec, reason) {
    if (rec.endedAt) return;
    const cdp = rec.cdp;
    const n = String(rec.pages.length + 1).padStart(3, '0');
    try {
      const facts = (await cdp.send('Runtime.evaluate', { expression: PAGE_FACTS, returnByValue: true })).result.value;
      const pagesDir = path.join(rec.dir, 'pages');
      const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 60 }).catch(() => null);
      if (shot?.data) fs.writeFileSync(path.join(pagesDir, `${n}.jpg`), Buffer.from(shot.data, 'base64'), { mode: 0o600 });
      const full = await fullPageScreenshot(cdp);
      if (full) fs.writeFileSync(path.join(pagesDir, `${n}-full.jpg`), full.buffer, { mode: 0o600 });
      fs.writeFileSync(path.join(pagesDir, `${n}.html`), stripScripts(facts.html), { mode: 0o600 });
      const kind = classify(facts.url);
      const { html, ...rest } = facts;
      const apis = rec.apiSinceSnapshot.splice(0);
      fs.writeFileSync(path.join(pagesDir, `${n}.json`), JSON.stringify({ n, reason, kind, tab: rec.targetId, apis, fullPage: full ? { height: full.height, cut: full.cut } : null, ...rest }, null, 2), { mode: 0o600 });
      const page = {
        n, at: new Date().toISOString(), url: facts.url, title: facts.title, kind: kind.type, query: kind.query || '',
        listingCards: facts.listingCards, loginForm: facts.hasPasswordField, tab: rec.targetId,
        fullPage: Boolean(full), apis: apis.map((a) => a.file),
      };
      rec.pages.push(page);
      write(rec, { type: 'page', reason, ...page });
      const auth = await authState(rec);
      if (auth && auth.facebookLoggedIn !== rec.lastAuth) {
        if (rec.lastAuth !== undefined) {
          rec.authChanges.push({ at: page.at, facebookLoggedIn: auth.facebookLoggedIn, afterPage: n });
          write(rec, { type: 'auth_state', ...auth, afterPage: n });
        } else write(rec, { type: 'auth_state', ...auth, initial: true });
        rec.lastAuth = auth.facebookLoggedIn;
      }
      saveSummary(rec);
    } catch (error) {
      write(rec, { type: 'snapshot_failed', reason, error: error.message });
    }
  }

  // The whole page as one picture. Pages taller than FULL_PAGE_MAX_HEIGHT are cut there.
  async function fullPageScreenshot(cdp) {
    try {
      const metrics = await cdp.send('Page.getLayoutMetrics');
      const size = metrics.cssContentSize || metrics.contentSize;
      const view = metrics.cssLayoutViewport || metrics.layoutViewport;
      const width = Math.ceil(Math.max(size?.width || 0, view?.clientWidth || 0));
      const pageHeight = Math.ceil(size?.height || 0);
      if (!width || !pageHeight) return null;
      const height = Math.min(pageHeight, FULL_PAGE_MAX_HEIGHT);
      const shot = await cdp.send('Page.captureScreenshot', {
        format: 'jpeg', quality: 55, captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height, scale: 1 },
      });
      return shot?.data ? { buffer: Buffer.from(shot.data, 'base64'), height: pageHeight, cut: pageHeight > height } : null;
    } catch { return null; }
  }

  function scheduleSnapshot(rec, reason, delayMs = 2000) {
    clearTimeout(rec.snapTimer);              // pages settle (and SPAs re-render) before we look
    rec.snapTimer = setTimeout(() => snapshot(rec, reason), delayMs);
  }

  // Keeps the data responses (API_CAPTURE) the recorded tab loads.
  function watchApis(rec, cdp) {
    const pending = new Map();   // requestId -> { name, site, url, status }
    cdp.on('Network.responseReceived', ({ requestId, response, type }) => {
      if (cdp !== rec.cdp || !['XHR', 'Fetch', 'Script', 'Other'].includes(type)) return;
      const rule = apiCaptureFor(response.url);
      if (!rule) return;
      if (rule.skip) { rec.counts.api_skipped = (rec.counts.api_skipped || 0) + 1; return; }
      pending.set(requestId, { ...rule, url: response.url.split('?')[0], status: response.status });
    });
    cdp.on('Network.loadingFailed', ({ requestId }) => pending.delete(requestId));
    cdp.on('Network.loadingFinished', async ({ requestId, encodedDataLength }) => {
      const info = pending.get(requestId);
      if (!info) return;
      pending.delete(requestId);
      if (cdp !== rec.cdp || rec.endedAt) return;
      try {
        const body = await cdp.send('Network.getResponseBody', { requestId });
        const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
        if (text.length > API_BODY_MAX_BYTES) { write(rec, { type: 'api', api: info.name, status: info.status, skipped: 'too large', bytes: text.length }); return; }
        const json = parseApiBody(text);
        const kept = json ? stripViewerData(json) : { unparsed: text.slice(0, 2000) };
        rec.apiCount += 1;
        const file = `api/${String(rec.apiCount).padStart(4, '0')}-${info.name.replace(/[^\w.-]/g, '_').slice(0, 80)}.json`;
        fs.writeFileSync(path.join(rec.dir, file), JSON.stringify({ api: info.name, url: info.url, status: info.status, tab: rec.targetId, at: new Date().toISOString(), body: kept }, null, 2), { mode: 0o600 });
        const ret = Array.isArray(json?.ret) ? String(json.ret[0] || '') : '';
        rec.apiSinceSnapshot.push({ file, api: info.name, ret });
        write(rec, { type: 'api', api: info.name, site: info.site, status: info.status, ret, bytes: encodedDataLength || text.length, file });
      } catch (error) {
        write(rec, { type: 'api', api: info.name, recordError: error.message });
      }
    });
  }

  // Points the recording at one tab: navigation, API responses and snapshots come from it.
  async function attachTab(rec, targetId, wsUrl) {
    const cdp = await new CdpConnection(wsUrl).open();
    const previous = rec.cdp;
    rec.cdp = cdp;
    rec.targetId = targetId;
    rec.wsUrl = wsUrl;
    if (previous) previous.close();
    await cdp.send('Page.enable');
    await cdp.send('Network.enable', { maxResourceBufferSize: API_BODY_MAX_BYTES, maxTotalBufferSize: API_BODY_MAX_BYTES * 8 }).catch(() => {});
    cdp.on('Page.frameNavigated', ({ frame }) => {
      if (cdp !== rec.cdp || frame.parentId) return;            // main frame of the recorded tab only
      write(rec, { type: 'navigate', url: frame.url, how: 'load' });
      scheduleSnapshot(rec, 'navigated');
    });
    cdp.on('Page.navigatedWithinDocument', ({ url }) => {   // Facebook moves between pages without loads
      if (cdp !== rec.cdp) return;
      write(rec, { type: 'navigate', url, how: 'in_page' });
      scheduleSnapshot(rec, 'navigated_in_page');
    });
    watchApis(rec, cdp);
    cdp.on('close', () => { if (cdp === rec.cdp && !rec.endedAt) tabClosed(rec); });
  }

  async function switchTab(rec, target, reason) {
    if (!target || target.targetId === rec.targetId || rec.endedAt) return;
    const from = rec.targetId;
    rec.tabTrail.push({ targetId: from, wsUrl: rec.wsUrl });
    await attachTab(rec, target.targetId, target.wsUrl);
    write(rec, { type: 'tab_switched', reason, from, to: target.targetId, url: target.url || '' });
    scheduleSnapshot(rec, `tab_${reason}`, reason === 'opened' ? 3000 : 1500);
  }

  // The recorded tab went away: go back to the tab it came from, if that is still open.
  async function tabClosed(rec) {
    const closed = rec.targetId;
    while (rec.tabTrail.length) {
      const back = rec.tabTrail.pop();
      try {
        await attachTab(rec, back.targetId, back.wsUrl);
        write(rec, { type: 'tab_switched', reason: 'closed', from: closed, to: back.targetId });
        scheduleSnapshot(rec, 'tab_closed', 1000);
        return;
      } catch { /* that one is gone too */ }
    }
    stop(rec.browserId, 'browser_closed');
  }

  // Browser-level events: a tab opened from the recorded tab is followed when it opens.
  async function watchNewTabs(rec, browser) {
    if (!browser.port) return;
    try {
      const version = await (await fetch(`http://127.0.0.1:${browser.port}/json/version`)).json();
      const cdp = await new CdpConnection(version.webSocketDebuggerUrl).open();
      rec.browserCdp = cdp;
      const existing = new Set();   // tabs already open when watching starts are never "opened"
      let ready = false;
      cdp.on('Target.targetCreated', ({ targetInfo }) => {
        if (!ready) { existing.add(targetInfo.targetId); return; }
        if (rec.endedAt || targetInfo.type !== 'page' || existing.has(targetInfo.targetId)) return;
        if (!targetInfo.openerId || targetInfo.openerId !== rec.targetId) return;
        const wsUrl = `ws://127.0.0.1:${browser.port}/devtools/page/${targetInfo.targetId}`;
        switchTab(rec, { targetId: targetInfo.targetId, wsUrl, url: targetInfo.url }, 'opened')
          .catch((error) => write(rec, { type: 'tab_switch_failed', to: targetInfo.targetId, error: error.message }));
      });
      await cdp.send('Target.setDiscoverTargets', { discover: true });   // reports open tabs first
      ready = true;
    } catch (error) {
      write(rec, { type: 'tab_watch_failed', error: error.message });
    }
  }

  async function start(browser, page, label = '') {
    if (active.has(browser.id)) throw Object.assign(new Error('This browser is already being recorded'), { status: 409 });
    const id = newId();
    const dir = path.join(baseDir, id);
    fs.mkdirSync(path.join(dir, 'pages'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, 'api'), { recursive: true, mode: 0o700 });
    const rec = {
      id, dir, cdp: null, browserCdp: null, label: String(label || '').slice(0, 120), browserId: browser.id, targetId: '', wsUrl: '',
      tabTrail: [], apiCount: 0, apiSinceSnapshot: [],
      startedAt: Date.now(), endedAt: null, pages: [], events: 0, counts: {}, authChanges: [], lastAuth: undefined,
    };
    await attachTab(rec, page.targetId, page.webSocketDebuggerUrl);
    active.set(browser.id, rec);
    write(rec, { type: 'recording_started', label: rec.label, browser: browser.id, browserVersion: browser.browser, tab: page.targetId });
    await watchNewTabs(rec, browser);
    saveSummary(rec);
    await snapshot(rec, 'start');
    log(`live_view_recording_started id=${id} browser=${browser.id}`);
    return saveSummary(rec);
  }

  function stop(browserId, reason = 'stopped') {
    const rec = active.get(browserId);
    if (!rec) return null;
    clearTimeout(rec.snapTimer);
    write(rec, { type: 'recording_stopped', reason });
    rec.endedAt = Date.now();
    active.delete(browserId);
    if (rec.cdp) rec.cdp.close();
    if (rec.browserCdp) rec.browserCdp.close();
    log(`live_view_recording_stopped id=${rec.id} pages=${rec.pages.length} events=${rec.events} apis=${rec.apiCount} reason=${reason}`);
    return saveSummary(rec);
  }

  // Called by the input handler before the action is sent to the browser. `page` is the
  // tab the input goes to; when it is not the recorded tab, the recording moves there first.
  async function beforeInput(browserId, action, point, page = null) {
    const rec = active.get(browserId);
    if (!rec) return;
    if (page && page.targetId && page.targetId !== rec.targetId) {
      await switchTab(rec, { targetId: page.targetId, wsUrl: page.webSocketDebuggerUrl, url: page.url }, 'input')
        .catch((error) => write(rec, { type: 'tab_switch_failed', to: page.targetId, error: error.message }));
    }
    const type = action.type;
    if (type === 'mouse' && action.phase === 'move' && !action.pressed) return;   // hover is too noisy to keep
    const base = { type: type === 'mouse' ? `mouse_${action.phase}` : type, modifiers: action.modifiers || 0 };
    try {
      if (point && ['click', 'mouse'].includes(type)) {
        const r = await rec.cdp.send('Runtime.evaluate', { expression: `(${ELEMENT_AT})(${point.x}, ${point.y})`, returnByValue: true });
        write(rec, { ...base, x: point.x, y: point.y, button: action.button || 'left', clickCount: action.clickCount || 1, element: r.result?.value || null });
      } else if (type === 'wheel') {
        write(rec, { ...base, x: point?.x, y: point?.y, deltaX: action.deltaX || 0, deltaY: action.deltaY || 0 });
      } else if (type === 'text') {
        const field = (await rec.cdp.send('Runtime.evaluate', { expression: ACTIVE_FIELD, returnByValue: true })).result?.value || null;
        const why = redactionReason(field);
        const text = String(action.text || '');
        write(rec, { ...base, field, text: why ? `[redacted: ${why}, ${text.length} chars]` : text, redacted: Boolean(why) });
      } else if (type === 'key') {
        const field = (await rec.cdp.send('Runtime.evaluate', { expression: ACTIVE_FIELD, returnByValue: true })).result?.value || null;
        write(rec, { ...base, key: action.key, field, submitsLogin: action.key === 'Enter' && Boolean(sensitiveField(field) || field?.formHasPassword) });
      } else if (['navigate', 'back', 'forward', 'reload'].includes(type)) {
        write(rec, { ...base, type: `operator_${type}`, url: action.url || '' });
      }
    } catch (error) {
      write(rec, { ...base, recordError: error.message });
    }
    if (type === 'mouse' && action.phase === 'up') scheduleSnapshot(rec, 'after_click', 2500);
    if (type === 'key' && action.key === 'Enter') scheduleSnapshot(rec, 'after_enter', 2500);
  }

  function list() {
    let ids = [];
    try { ids = fs.readdirSync(baseDir).filter((d) => SAFE_RECORDING_ID.test(d)); } catch {}
    return ids.map((id) => { try { return JSON.parse(fs.readFileSync(path.join(baseDir, id, 'summary.json'), 'utf8')); } catch { return null; } })
      .filter(Boolean).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  function read(id) {
    if (!SAFE_RECORDING_ID.test(id)) return null;
    const dir = path.join(baseDir, id);
    try {
      const summary = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
      const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      return { summary, events };
    } catch { return null; }
  }

  // file inside a recording, e.g. pages/003.jpg; null for anything else
  function filePath(id, name) {
    if (!SAFE_RECORDING_ID.test(id) || !/^pages\/\d{3}(-full)?\.jpg$|^pages\/\d{3}\.(html|json)$|^api\/\d{4}-[\w.-]+\.json$|^events\.jsonl$|^summary\.json$/.test(name)) return null;
    return path.join(baseDir, id, name);
  }

  const status = (browserId) => {
    const rec = active.get(browserId);
    return rec ? { id: rec.id, label: rec.label, startedAt: new Date(rec.startedAt).toISOString(), pages: rec.pages.length, events: rec.events } : null;
  };

  function stopAll(reason) { for (const id of [...active.keys()]) stop(id, reason); }

  return { start, stop, stopAll, beforeInput, list, read, filePath, status, snapshot: (browserId) => { const r = active.get(browserId); return r ? snapshot(r, 'manual') : null; } };
}

module.exports = { API_CAPTURE, apiCaptureFor, createRecorder, parseApiBody, redactionReason, sensitiveField, stripScripts, stripViewerData };
