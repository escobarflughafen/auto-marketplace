'use strict';

// Live browser page: watch (MJPEG stream in an <img>) and optionally drive a worker's browser.
(() => {
  const $ = (id) => document.getElementById(id);
  const token = new URLSearchParams(location.search).get('token') || '';
  const withToken = (url) => { const u = new URL(url, location.origin); if (token) u.searchParams.set('token', token); return u.pathname + u.search; };

  const state = { browsers: [], browserId: '', targetId: '', canControl: false, control: false, streamKey: '', lastInput: null, inputs: 0, frames: 0 };
  $('backLink').href = '/' + (token ? `?token=${encodeURIComponent(token)}` : '');

  async function api(url, init) {
    const response = await fetch(withToken(url), { cache: 'no-store', ...init });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error?.message || body.error || `HTTP ${response.status}`);
    return body;
  }

  function current() {
    const browser = state.browsers.find((b) => b.id === state.browserId);
    const page = browser?.pages.find((p) => p.targetId === state.targetId);
    return { browser, page };
  }

  function fillSelect(sel, items, value, label) {
    const keep = sel.value;
    sel.textContent = '';
    for (const item of items) {
      const o = document.createElement('option');
      o.value = item.value; o.textContent = label(item); sel.append(o);
    }
    sel.value = items.some((i) => i.value === value) ? value : (items.some((i) => i.value === keep) ? keep : items[0]?.value || '');
    sel.disabled = items.length < 2;
  }

  async function refresh() {
    let data;
    try { data = await api('/api/live-browsers'); }
    catch (error) { showMsg(error.message); return; }
    state.browsers = data.browsers;
    state.canControl = data.canControl;
    $('controlBtn').disabled = !data.canControl;
    $('controlBtn').title = data.canControl ? 'Send your clicks, scrolling and typing to this browser' : 'Needs the admin token';
    if (!data.browsers.length) {
      state.browserId = state.targetId = '';
      fillSelect($('browserSel'), [], '', () => '');
      fillSelect($('pageSel'), [], '', () => '');
      stopStream();
      showMsg('No worker browser is running.\nStart a collector or resolver from the Workers tab; it will appear here within a few seconds.');
      renderStatus();
      return;
    }
    if (!data.browsers.some((b) => b.id === state.browserId)) state.browserId = data.browsers[0].id;
    fillSelect($('browserSel'), data.browsers.map((b) => ({ value: b.id, b })), state.browserId, (i) => `${i.b.id} (${i.b.pages.length} page${i.b.pages.length === 1 ? '' : 's'})`);
    state.browserId = $('browserSel').value;
    const { browser } = current();
    const pages = browser.pages;
    if (!pages.some((p) => p.targetId === state.targetId)) state.targetId = (pages.find((p) => /^https?:/.test(p.url)) || pages[0])?.targetId || '';
    fillSelect($('pageSel'), pages.map((p) => ({ value: p.targetId, p })), state.targetId, (i) => (i.p.title || i.p.url || 'blank').slice(0, 80));
    state.targetId = $('pageSel').value;
    const { page } = current();
    if (page && document.activeElement !== $('urlBox')) $('urlBox').value = page.url;
    startStream();
    renderStatus();
  }

  function showMsg(text) { $('msg').textContent = text; $('msg').hidden = !text; $('msg').style.whiteSpace = 'pre-line'; }

  function startStream() {
    const key = `${state.browserId}/${state.targetId}`;
    if (!state.targetId || key === state.streamKey) return;
    state.streamKey = key;
    showMsg('Connecting…');
    const img = $('screen');
    img.onload = () => { state.frames += 1; showMsg(''); };
    img.onerror = () => { if (state.streamKey === key) { showMsg('The stream stopped. Retrying…'); state.streamKey = ''; } };
    img.src = withToken(`/api/live-browsers/${encodeURIComponent(state.browserId)}/stream?target=${encodeURIComponent(state.targetId)}&_=${Date.now()}`);
    img.alt = `Live picture of browser ${state.browserId}`;
  }

  function stopStream() { state.streamKey = ''; $('screen').removeAttribute('src'); }

  function renderStatus() {
    const { browser, page } = current();
    const s = $('status'); s.textContent = '';
    const add = (label, value) => { const span = document.createElement('span'); span.append(label + ' '); const b = document.createElement('b'); b.textContent = value; span.append(b); s.append(span); };
    const live = document.createElement('span'); live.innerHTML = `<span class="dot ${state.streamKey ? 'live' : ''}"></span>`; live.append(state.streamKey ? 'streaming' : 'not streaming'); s.append(live);
    if (browser) add('browser', `${browser.id} · ${browser.browser || ''}`);
    if (page) add('viewers', String(page.streaming || 0));
    add('control', state.control ? 'ON' : 'off');
    if (state.lastInput) add('last input', `${state.lastInput.type} ${state.lastInput.ms} ms`);
  }

  // ---------------- control
  async function send(action) {
    if (!state.control && !['navigate', 'back', 'forward', 'reload'].includes(action.type)) return;
    if (!state.canControl) return;
    const started = performance.now();
    try {
      await api(`/api/live-browsers/${encodeURIComponent(state.browserId)}/input?target=${encodeURIComponent(state.targetId)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(action),
      });
      state.lastInput = { type: action.type, ms: Math.round(performance.now() - started) };
      state.inputs += 1;
    } catch (error) {
      state.lastInput = { type: `${action.type} failed: ${error.message}`, ms: Math.round(performance.now() - started) };
    }
    renderStatus();
  }

  function setControl(on) {
    state.control = on && state.canControl;
    $('controlBtn').textContent = state.control ? 'Release' : 'Take control';
    $('controlBtn').classList.toggle('on', state.control);
    $('controlBtn').setAttribute('aria-pressed', state.control);
    $('stage').classList.toggle('control', state.control);
    $('controlWarn').hidden = !state.control;
    if (state.control) $('stage').focus();
    renderStatus();
  }

  const frac = (event) => {
    const r = $('screen').getBoundingClientRect();
    return { x: (event.clientX - r.left) / r.width, y: (event.clientY - r.top) / r.height };
  };

  $('screen').addEventListener('click', (event) => { if (state.control) { $('stage').focus(); send({ type: 'click', ...frac(event) }); } });
  $('screen').addEventListener('contextmenu', (event) => { if (state.control) { event.preventDefault(); send({ type: 'click', button: 'right', ...frac(event) }); } });

  let wheel = null;                         // batch wheel ticks into one request per 60 ms
  $('stage').addEventListener('wheel', (event) => {
    if (!state.control) return;
    event.preventDefault();
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
    if (!wheel) {
      wheel = { ...frac(event), deltaX: 0, deltaY: 0 };
      setTimeout(() => { const w = wheel; wheel = null; send({ type: 'wheel', ...w }); }, 60);
    }
    wheel.deltaX += event.deltaX * scale; wheel.deltaY += event.deltaY * scale;
  }, { passive: false });

  const SPECIAL = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']);
  let lastEsc = 0, typed = '', typeTimer = null;
  const flushText = () => { if (typed) { const t = typed; typed = ''; send({ type: 'text', text: t }); } };
  $('stage').addEventListener('keydown', (event) => {
    if (!state.control || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Escape') { const now = Date.now(); if (now - lastEsc < 600) { setControl(false); return; } lastEsc = now; }
    if (SPECIAL.has(event.key)) { event.preventDefault(); flushText(); send({ type: 'key', key: event.key }); return; }
    if (event.key.length === 1) {                // printable: batch quick typing into one request
      event.preventDefault(); typed += event.key;
      clearTimeout(typeTimer); typeTimer = setTimeout(flushText, 80);
    }
  });

  $('controlBtn').addEventListener('click', () => setControl(!state.control));
  $('browserSel').addEventListener('change', () => { state.browserId = $('browserSel').value; state.targetId = ''; state.streamKey = ''; refresh(); });
  $('pageSel').addEventListener('change', () => { state.targetId = $('pageSel').value; state.streamKey = ''; startStream(); renderStatus(); });
  $('navBack').addEventListener('click', () => send({ type: 'back' }));
  $('navFwd').addEventListener('click', () => send({ type: 'forward' }));
  $('navReload').addEventListener('click', () => send({ type: 'reload' }));
  const go = () => { let url = $('urlBox').value.trim(); if (!url) return; if (!/^https?:\/\//i.test(url)) url = 'https://' + url; send({ type: 'navigate', url }); };
  $('navGo').addEventListener('click', go);
  $('urlBox').addEventListener('keydown', (event) => { if (event.key === 'Enter') go(); });

  // the stream holds a connection open; drop it when the tab is hidden so nothing is captured for nobody
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopStream(); else refresh(); });

  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 3000);
})();
