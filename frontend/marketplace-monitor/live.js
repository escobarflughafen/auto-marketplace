'use strict';

// Live browser page: watch (MJPEG stream in an <img>) and optionally drive a worker's browser.
(() => {
  const $ = (id) => document.getElementById(id);
  const token = new URLSearchParams(location.search).get('token') || '';
  const withToken = (url) => { const u = new URL(url, location.origin); if (token) u.searchParams.set('token', token); return u.pathname + u.search; };

  const holder = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)); // this tab's control lease id
  let renewTimer = null;
  const state = { browsers: [], browserId: '', targetId: '', canControl: false, control: false, streamKey: '', lastInput: null, inputs: 0, frames: 0 };
  // follow tabs the page opens (links with target=_blank, window.open) right after your click
  const knownTargets = new Map();   // browserId -> Set of targetIds seen on the last refresh
  let followNewTabUntil = 0;
  const FOLLOW_WINDOW_MS = 6000;
  function expectNewTab() {
    if (!state.control) return;
    followNewTabUntil = Date.now() + FOLLOW_WINDOW_MS;
    for (const ms of [700, 1800, 3500]) setTimeout(() => { if (Date.now() < followNewTabUntil) refresh(); }, ms);
  }
  // dashboard links keep the token so moving between the two pages needs no re-entry
  const dashboard = (route = '') => '/' + (token ? `?token=${encodeURIComponent(token)}` : '') + (route ? `#${route}` : '');
  $('homeLink').href = dashboard();
  for (const link of document.querySelectorAll('[data-route]')) link.href = dashboard(link.dataset.route);
  $('tokenWarning').hidden = Boolean(token);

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
    sel.disabled = items.length === 0;
  }

  async function refresh() {
    if (state.hiddenByHost) return;            // the dashboard is showing another tab
    let data;
    try { data = await api('/api/live-browsers'); }
    catch (error) { showMsg(error.message); return; }
    state.browsers = data.browsers;
    state.canControl = data.canControl;
    state.canCollect = data.canCollect;
    if (!$('openProfile').options.length) fillSelect($('openProfile'), data.profiles.map((p) => ({ value: p })), 'facebook-marketplace', (i) => i.value);
    $('openProfile').disabled = false;
    $('openToggle').hidden = !data.canControl;
    $('controlBtn').disabled = !data.canControl;
    $('controlBtn').title = data.canControl ? 'Send your clicks, scrolling and typing to this browser' : 'Needs the admin token';
    if (!data.browsers.length) {
      state.browserId = state.targetId = '';
      fillSelect($('browserSel'), [], '', () => '');
      fillSelect($('pageSel'), [], '', () => '');
      stopStream();
      showMsg(data.canControl
        ? 'No browser is running.\nOpen one yourself with “Open browser” above, or start a worker from the Workers tab.'
        : 'No browser is running.\nStart a worker from the Workers tab; it will appear here within a few seconds.');
      $('openForm').hidden = !data.canControl;
      $('closeBrowserBtn').hidden = true;
      renderKind(null);
      renderRecording(null);
      $('authChip').textContent = 'Facebook: –'; state.authFor = '';
      renderStatus();
      return;
    }
    if (!state.openFormByUser) $('openForm').hidden = true;   // shown automatically only while nothing runs
    if (!data.browsers.some((b) => b.id === state.browserId)) state.browserId = data.browsers[0].id;
    fillSelect($('browserSel'), data.browsers.map((b) => ({ value: b.id, b })), state.browserId, (i) => `${i.b.id} (${i.b.pages.length} page${i.b.pages.length === 1 ? '' : 's'})`);
    state.browserId = $('browserSel').value;
    const { browser } = current();
    const pages = browser.pages;
    const known = knownTargets.get(browser.id);
    const opened = known ? pages.filter((p) => !known.has(p.targetId)) : [];
    knownTargets.set(browser.id, new Set(pages.map((p) => p.targetId)));
    if (opened.length && state.control && Date.now() < followNewTabUntil) {
      followNewTabUntil = 0;
      state.targetId = opened[0].targetId;      // the tab your click opened
      state.streamKey = '';
      state.lastInput = { type: 'switched to the new tab', ms: 0 };
    }
    if (!pages.some((p) => p.targetId === state.targetId)) state.targetId = (pages.find((p) => /^https?:/.test(p.url)) || pages[0])?.targetId || '';
    fillSelect($('pageSel'), pages.map((p) => ({ value: p.targetId, p })), state.targetId, (i) => (i.p.title || i.p.url || 'blank').slice(0, 80));
    state.targetId = $('pageSel').value;
    if (state.control && !browser.control?.held) applyControl(false);   // lease ended on the server
    const { page } = current();
    if (page && document.activeElement !== $('urlBox')) $('urlBox').value = page.url;
    $('closeBrowserBtn').hidden = !(browser.operator && state.canControl);
    renderKind(page);
    renderRecording(browser);
    if (state.authFor !== browser.id) { state.authFor = browser.id; loadAuth(); }
    autoCollect(page);
    startStream();
    renderStatus();
  }

  function showMsg(text) { $('msg').textContent = text; $('msg').hidden = !text; $('msg').style.whiteSpace = 'pre-line'; }

  function startStream() {
    const key = `${state.browserId}/${state.targetId}`;
    if (state.hiddenByHost || !state.targetId || key === state.streamKey) return;
    state.streamKey = key;
    showMsg('Connecting…');
    const img = $('screen');
    img.src = BLANK;                           // end the previous stream before opening the next
    img.onload = () => { state.frames += 1; showMsg(''); };
    // Chrome does not reliably fire load for each part of a live (MJPEG) stream: hide the
    // "Connecting…" message as soon as the first picture has arrived
    clearInterval(state.firstFrameTimer);
    state.firstFrameTimer = setInterval(() => {
      if (img.naturalWidth > 1) { clearInterval(state.firstFrameTimer); showMsg(''); }
    }, 150);
    img.onerror = () => {
      if (img.src.startsWith('data:')) return;  // the blank placeholder, not the stream
      if (state.streamKey === key) { showMsg('The stream stopped. Retrying…'); state.streamKey = ''; }
    };
    img.alt = `Live picture of browser ${state.browserId}`;
    // open the new stream only after the blank picture has taken effect; set in the same
    // tick, Chrome skips the blank and leaves the previous stream running
    const url = withToken(`/api/live-browsers/${encodeURIComponent(state.browserId)}/stream?target=${encodeURIComponent(state.targetId)}&_=${Date.now()}`);
    setTimeout(() => { if (state.streamKey === key) img.src = url; }, 60);
  }

  // Removing an <img> src does not reliably close a running MJPEG response in Chrome, so
  // point it at a blank picture first: that aborts the stream and the server sees the viewer go.
  const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'; // valid 1x1 GIF
  function stopStream() { state.streamKey = ''; clearInterval(state.firstFrameTimer); $('screen').src = BLANK; }

  function renderStatus() {                 // same .status chips the dashboard uses for worker state
    const { browser, page } = current();
    const s = $('status'); s.textContent = '';
    const chip = (text, cls = '') => { const c = document.createElement('span'); c.className = `status ${cls}`.trim(); c.textContent = text; s.append(c); };
    chip(state.streamKey ? '● streaming' : '○ not streaming', state.streamKey ? 'live' : '');
    if (browser) chip(`${browser.id} · ${browser.browser || 'Chromium'}`);
    if (page) chip(`viewers ${page.streaming || 0}`);
    chip(state.control ? 'you have control' : 'control off', state.control ? 'on' : '');
    const c = browser?.control;
    if (c?.held && c.workerWaiting) chip(`worker paused before ${c.waitingBefore} (pid ${c.workerPid})`, 'pending');
    else if (c?.held && c.workerPaused) chip(`worker pausing… finishing its current step (pid ${c.workerPid})`, 'processing');
    else if (browser?.operator) chip('opened by hand · closes after 10 min unused', '');
    else if (c?.held) chip('no worker attached to pause', '');
    if (c?.held && !state.control) chip('someone else has control', 'error');
    if (state.lastInput) chip(`last input ${state.lastInput.type} · ${state.lastInput.ms} ms`, /failed/.test(state.lastInput.type) ? 'error' : '');
  }

  // ---------------- open / close a browser by hand
  $('openToggle').addEventListener('click', () => { $('openForm').hidden = !$('openForm').hidden; state.openFormByUser = !$('openForm').hidden; });
  $('openForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    $('openBtn').disabled = true; $('openHint').textContent = 'Starting the browser…';
    try {
      await api('/api/live-browsers/open', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profile: $('openProfile').value, url: $('openUrl').value.trim() }) });
      $('openForm').hidden = true; state.openFormByUser = false;
      state.browserId = $('openProfile').value; state.targetId = ''; state.streamKey = '';
      await refresh();
      await setControl(true);                 // you opened it to use it
      $('openHint').textContent = 'Uses the workers\' profile, so a Facebook login you do here is kept for them. It closes by itself after 10 minutes unused.';
    } catch (error) {
      $('openHint').textContent = `Could not open: ${error.message}`;
    } finally { $('openBtn').disabled = false; }
  });
  $('closeBrowserBtn').addEventListener('click', async () => {
    if (state.control) await setControl(false);
    try { await api(`/api/live-browsers/${encodeURIComponent(state.browserId)}/close`, { method: 'POST' }); }
    catch (error) { state.lastInput = { type: `close failed: ${error.message}`, ms: 0 }; }
    stopStream(); setTimeout(refresh, 1500);
  });

  // ---------------- collect the page on screen
  const KIND_LABEL = { homepage: 'Marketplace feed', search: 'search results', detail: 'listing', other: 'not a listing page' };
  function renderKind(page) {
    const k = page?.kind;
    let text = 'page: –';
    if (k) {
      text = `page: ${KIND_LABEL[k.type] || k.type}`;
      if (k.type === 'search') text += ` · “${k.query}”`;
      if (k.type === 'detail') text += ` ${k.listingId}`;
      if (k.type === 'homepage' && (k.area || k.category)) text += ` · ${[k.area, k.category].filter(Boolean).join(' / ')}`;
      if (k.type === 'other') text += ` (${k.reason})`;
    }
    $('pageKind').textContent = text;
    $('pageKind').className = `status ${k && k.type !== 'other' ? 'done' : ''}`;
    const can = Boolean(k && k.type !== 'other' && state.canControl && state.canCollect);
    $('collectBtn').disabled = !can || state.collecting;
    $('autoCollect').disabled = !(state.canControl && state.canCollect);
    $('collectBar').title = state.canCollect ? '' : 'Collecting pages needs the admin token and the SQLite deployment';
  }

  function logCollected(text, ok) {
    const li = document.createElement('li');
    li.className = ok ? 'ok' : 'bad';
    li.textContent = `${new Date().toLocaleTimeString([], { hour12: false })}  ${text}`;
    $('collected').prepend(li);
    while ($('collected').children.length > 6) $('collected').lastChild.remove();
  }

  async function collect(reason = 'manual') {
    if (state.collecting) return;
    state.collecting = true; renderKind(current().page);
    const { page } = current();
    try {
      const r = await api(`/api/live-browsers/${encodeURIComponent(state.browserId)}/capture?target=${encodeURIComponent(state.targetId)}`, { method: 'POST' });
      state.lastCollectedUrl = r.url;
      if (!r.stored) logCollected(`not collected: ${r.reason}`, false);
      else if (r.type === 'detail') logCollected(`listing ${r.listingId} → ${r.status}${r.title ? ` · ${r.title}` : ''}${r.price ? ` · ${r.price}` : ''}`, true);
      else {
        const o = Object.entries(r.outcomes || {}).map(([k, v]) => `${k} ${v}`).join(', ');
        logCollected(`${KIND_LABEL[r.type]}${r.query ? ` “${r.query}”` : ''} → ${r.cards} listing${r.cards === 1 ? '' : 's'}${o ? ` (${o})` : ''}${reason === 'auto' ? ' · auto' : ''}`, r.cards > 0);
      }
    } catch (error) {
      logCollected(`collect failed: ${error.message}`, false);
      state.lastCollectedUrl = page?.url;      // do not retry the same page in a loop
    } finally {
      state.collecting = false; renderKind(current().page);
    }
  }
  $('collectBtn').addEventListener('click', () => collect('manual'));

  // auto-collect: once per address, after the page has stayed on it for a moment
  function autoCollect(page) {
    if (!$('autoCollect').checked || !page || page.kind?.type === 'other' || !page.kind) return;
    if (page.url !== state.settleUrl) { state.settleUrl = page.url; state.settleSince = Date.now(); return; }
    if (page.url !== state.lastCollectedUrl && Date.now() - state.settleSince >= 2500) collect('auto');
  }
  $('autoCollect').addEventListener('change', () => { state.lastCollectedUrl = $('autoCollect').checked ? '' : state.lastCollectedUrl; });

  // ---------------- recording mode
  const fmtDur = (ms) => { const s2 = Math.floor(ms / 1000); return `${String(Math.floor(s2 / 60)).padStart(2, '0')}:${String(s2 % 60).padStart(2, '0')}`; };
  function renderRecording(browser) {
    const rec = browser?.recording;
    const can = Boolean(browser && state.canControl);
    $('recBtn').disabled = !can;
    $('recBtn').textContent = rec ? '■ Stop recording' : '● Start recording';
    $('recBtn').classList.toggle('danger', Boolean(rec));
    $('recSnapBtn').hidden = !rec;
    $('recLabel').disabled = Boolean(rec) || !can;
    $('recChip').className = `status ${rec ? 'rec' : ''}`;
    $('recChip').textContent = rec ? `● REC ${fmtDur(Date.now() - Date.parse(rec.startedAt))} · ${rec.pages} pages · ${rec.events} events` : 'not recording';
    for (const id of ['sessionName', 'sessionSave', 'sessionSel', 'sessionRestore', 'sessionDelete']) $(id).disabled = !can;
  }
  $('recBtn').addEventListener('click', async () => {
    const { browser } = current();
    if (!browser) return;
    try {
      await api(`/api/live-browsers/${encodeURIComponent(state.browserId)}/record?target=${encodeURIComponent(state.targetId)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(browser.recording ? { action: 'stop' } : { action: 'start', label: $('recLabel').value.trim() }),
      });
      if (browser.recording) $('recLabel').value = '';
      $('recHint').textContent = browser.recording ? 'Recording saved — see the list below.' : 'Recording. Every page and every click/key is being kept.';
    } catch (error) { $('recHint').textContent = `Recording: ${error.message}`; }
    await refresh(); loadRecordings();
  });
  $('recSnapBtn').addEventListener('click', () => api(`/api/live-browsers/${encodeURIComponent(state.browserId)}/record?target=${encodeURIComponent(state.targetId)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'snapshot' }) }).then(refresh).catch(() => {}));
  setInterval(() => renderRecording(current().browser), 1000);   // keep the REC clock moving

  async function loadRecordings() {
    if (!state.canControl) { $('recList').innerHTML = '<tr><td colspan="6">Recordings need the admin token.</td></tr>'; return; }
    let data;
    try { data = await api('/api/live-recordings'); } catch { return; }
    const body = $('recList'); body.textContent = '';
    if (!data.recordings.length) { body.innerHTML = '<tr><td colspan="6">No recordings yet.</td></tr>'; return; }
    for (const r of data.recordings.slice(0, 20)) {
      const tr = document.createElement('tr');
      const cells = [new Date(r.startedAt).toLocaleString([], { hour12: false }), r.label || '(no label)', r.pages.length, r.events,
        r.authChanges?.length ? r.authChanges.map((a) => (a.facebookLoggedIn ? 'signed in' : 'signed out')).join(' → ') : '–'];
      for (const value of cells) { const td = document.createElement('td'); td.textContent = value; tr.append(td); }
      const td = document.createElement('td'); const a = document.createElement('a');
      a.href = withToken(`/app/recording.html?id=${encodeURIComponent(r.id)}`); a.textContent = r.recording ? 'recording… view' : 'View';
      if (embedded) { a.target = '_blank'; a.rel = 'noopener'; }   // keep the dashboard where it is
      td.append(a); tr.append(td); body.append(tr);
    }
  }

  // ---------------- session saver
  async function loadSessions() {
    if (!state.canControl) return;
    try {
      const data = await api('/api/live-sessions');
      const keep = $('sessionSel').value;
      $('sessionSel').textContent = '';
      if (!data.sessions.length) { const o = document.createElement('option'); o.value = ''; o.textContent = 'no saved sessions'; $('sessionSel').append(o); }
      for (const x of data.sessions) {
        const o = document.createElement('option'); o.value = x.name;
        o.textContent = `${x.name} · ${x.facebookLoggedIn ? 'signed in' : 'signed out'} · ${new Date(x.savedAt).toLocaleDateString()}`;
        $('sessionSel').append(o);
      }
      if ([...$('sessionSel').options].some((o) => o.value === keep)) $('sessionSel').value = keep;
    } catch {}
  }
  async function loadAuth() {
    const { browser } = current();
    if (!browser || !state.canControl) { $('authChip').textContent = 'Facebook: –'; return; }
    try {
      const st = await api(`/api/live-browsers/${encodeURIComponent(state.browserId)}/session`);
      $('authChip').textContent = st.facebookLoggedIn ? 'Facebook: signed in' : 'Facebook: signed out';
      $('authChip').className = `status ${st.facebookLoggedIn ? 'done' : 'pending'}`;
    } catch { $('authChip').textContent = 'Facebook: ?'; }
  }
  const sessionCall = async (action, name) => api(`/api/live-browsers/${encodeURIComponent(state.browserId)}/session`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, name }) });
  $('sessionSave').addEventListener('click', async () => {
    const name = $('sessionName').value.trim() || `${state.browserId}-${new Date().toISOString().slice(0, 10)}`;
    try { const m = await sessionCall('save', name); $('recHint').textContent = `Session “${m.name}” saved (${m.facebookLoggedIn ? 'Facebook signed in' : 'Facebook NOT signed in'}, ${m.cookieCount} cookies).`; $('sessionName').value = ''; }
    catch (error) { $('recHint').textContent = `Save session: ${error.message}`; }
    loadSessions(); loadAuth();
  });
  $('sessionRestore').addEventListener('click', async () => {
    const name = $('sessionSel').value; if (!name) return;
    try { const r = await sessionCall('restore', name); $('recHint').textContent = `Session “${r.name}” restored (${r.restoredCookies} cookies${r.skippedExpired ? `, ${r.skippedExpired} expired skipped` : ''}). Reload the page to use it.`; }
    catch (error) { $('recHint').textContent = `Restore: ${error.message}`; }
    loadAuth();
  });
  $('sessionDelete').addEventListener('click', async () => {
    const name = $('sessionSel').value; if (!name || !confirm(`Delete saved session “${name}”?`)) return;
    await api(`/api/live-sessions/${encodeURIComponent(name)}/delete`, { method: 'POST' }).catch(() => {});
    loadSessions();
  });
  setInterval(() => { if (!document.hidden) loadAuth(); }, 20000);

  // ---------------- control
  async function send(action) {
    if (!state.control) { state.lastInput = { type: `${action.type} ignored: take control first`, ms: 0 }; renderStatus(); return; }
    if (!state.canControl) return;
    const started = performance.now();
    try {
      await api(`/api/live-browsers/${encodeURIComponent(state.browserId)}/input?target=${encodeURIComponent(state.targetId)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...action, holder }),
      });
      state.lastInput = { type: action.type, ms: Math.round(performance.now() - started) };
      state.inputs += 1;
    } catch (error) {
      state.lastInput = { type: `${action.type} failed: ${error.message}`, ms: Math.round(performance.now() - started) };
    }
    renderStatus();
  }

  const controlUrl = () => `/api/live-browsers/${encodeURIComponent(state.browserId)}/control?target=${encodeURIComponent(state.targetId)}`;
  async function lease(action) {
    return api(controlUrl(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, holder }) });
  }
  async function setControl(on) {
    clearInterval(renewTimer);
    if (on) {
      try { await lease('take'); }
      catch (error) { state.lastInput = { type: `take control failed: ${error.message}`, ms: 0 }; renderStatus(); return; }
      renewTimer = setInterval(() => lease('renew').catch(() => applyControl(false)), 15000);
    } else if (state.control) {
      await lease('release').catch(() => {});
    }
    applyControl(on);
    refresh();
  }
  function applyControl(on) {
    if (!on) clearInterval(renewTimer);
    state.control = on && state.canControl;
    $('controlBtn').textContent = state.control ? 'Release' : 'Take control';
    $('controlBtn').classList.toggle('danger', state.control);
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

  // Raw pointer events (press / move / release) so dragging, hover menus, double-clicks and
  // touch all reach the page the way a real mouse would. Requests go out in order.
  const mods = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
  const BUTTONS = ['left', 'middle', 'right'];
  let queue = Promise.resolve(), pressed = false, lastMove = 0, moveTimer = null, pendingMove = null;
  const enqueue = (action) => { queue = queue.then(() => send(action)).catch(() => {}); };
  const screen = $('screen');
  screen.addEventListener('pointerdown', (event) => {
    if (!state.control) return;
    event.preventDefault();
    $('stage').focus({ preventScroll: true });
    screen.setPointerCapture(event.pointerId);
    pressed = true;
    enqueue({ type: 'mouse', phase: 'move', ...frac(event), modifiers: mods(event) });
    enqueue({ type: 'mouse', phase: 'down', ...frac(event), button: BUTTONS[event.button] || 'left', clickCount: event.detail || 1, modifiers: mods(event) });
  });
  screen.addEventListener('pointermove', (event) => {
    if (!state.control) return;
    pendingMove = { type: 'mouse', phase: 'move', ...frac(event), pressed, modifiers: mods(event) };
    const gap = pressed ? 40 : 120;                         // drags follow closely; hover is sampled
    const wait = lastMove + gap - Date.now();
    if (wait <= 0) { lastMove = Date.now(); enqueue(pendingMove); pendingMove = null; }
    else if (!moveTimer) moveTimer = setTimeout(() => { moveTimer = null; if (pendingMove) { lastMove = Date.now(); enqueue(pendingMove); pendingMove = null; } }, wait);
  });
  screen.addEventListener('pointerup', (event) => {
    if (!state.control || !pressed) return;
    pressed = false;
    expectNewTab();
    enqueue({ type: 'mouse', phase: 'up', ...frac(event), button: BUTTONS[event.button] || 'left', clickCount: event.detail || 1, modifiers: mods(event) });
  });
  screen.addEventListener('contextmenu', (event) => { if (state.control) event.preventDefault(); });

  let wheel = null;                         // batch wheel ticks into one request per 60 ms
  $('stage').addEventListener('wheel', (event) => {
    if (!state.control) return;
    event.preventDefault();
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
    if (!wheel) {
      wheel = { ...frac(event), deltaX: 0, deltaY: 0 };
      setTimeout(() => { const w = wheel; wheel = null; enqueue({ type: 'wheel', ...w }); }, 60);
    }
    wheel.deltaX += event.deltaX * scale; wheel.deltaY += event.deltaY * scale;
  }, { passive: false });

  const SPECIAL = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', 'F5']);
  let lastEsc = 0, typed = '', typeTimer = null;
  const flushText = () => { if (typed) { const t = typed; typed = ''; enqueue({ type: 'text', text: t }); } };
  $('stage').addEventListener('keydown', (event) => {
    if (!state.control) return;
    if (event.key === 'Escape') { const now = Date.now(); if (now - lastEsc < 600) { setControl(false); return; } lastEsc = now; }
    const m = mods(event);
    if (SPECIAL.has(event.key) || ((m & 7) && /^[a-zA-Z0-9]$/.test(event.key))) {   // keys and shortcuts (Ctrl+A, Shift+Tab…)
      event.preventDefault(); flushText(); if (event.key === 'Enter') expectNewTab(); enqueue({ type: 'key', key: event.key, modifiers: m }); return;
    }
    if (m & 7) return;
    if (event.key.length === 1) {                // printable: batch quick typing into one request
      event.preventDefault(); typed += event.key;
      clearTimeout(typeTimer); typeTimer = setTimeout(flushText, 80);
    }
  });

  $('controlBtn').addEventListener('click', () => setControl(!state.control));
  $('browserSel').addEventListener('change', async () => {
    if (state.control) await setControl(false); state.browserId = $('browserSel').value; state.targetId = ''; state.streamKey = ''; refresh(); });
  $('pageSel').addEventListener('change', () => { state.targetId = $('pageSel').value; state.streamKey = ''; startStream(); renderStatus(); });
  $('navBack').addEventListener('click', () => send({ type: 'back' }));
  $('navFwd').addEventListener('click', () => send({ type: 'forward' }));
  $('navReload').addEventListener('click', () => send({ type: 'reload' }));
  const go = () => { let url = $('urlBox').value.trim(); if (!url) return; if (!/^https?:\/\//i.test(url)) url = 'https://' + url; send({ type: 'navigate', url }); };
  $('navGo').addEventListener('click', go);
  $('urlBox').addEventListener('keydown', (event) => { if (event.key === 'Enter') go(); });

  // the stream holds a connection open; drop it when the tab is hidden so nothing is captured for nobody
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopStream(); else refresh(); });
  // embedded in the dashboard: stream only while the Live browser tab is shown, and hand
  // control back (so the worker resumes) when you switch tabs
  const embedded = new URLSearchParams(location.search).get('embedded') === '1';
  window.addEventListener('message', async (event) => {
    if (event.origin !== location.origin || !event.data || typeof event.data !== 'object') return;
    if (event.data.type === 'marketplace-live-visibility') {
      if (!event.data.visible) {
        state.hiddenByHost = true;               // first, so nothing below can reopen the stream
        stopStream();
        if (state.control) await setControl(false);
      } else {
        state.hiddenByHost = false;
        refresh();
      }
    } else if (event.data.type === 'marketplace-theme' && typeof event.data.theme === 'string') {
      document.documentElement.dataset.theme = event.data.theme;
    }
  });
  // leaving the page hands control back so the worker resumes at once (the lease would end it within a minute anyway)
  window.addEventListener('pagehide', () => {
    if (!state.control) return;
    navigator.sendBeacon(withToken(controlUrl()), new Blob([JSON.stringify({ action: 'release', holder })], { type: 'application/json' }));
  });

  refresh().then(() => { loadRecordings(); loadSessions(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 3000);
  setInterval(() => { if (!document.hidden) loadRecordings(); }, 15000);
  setInterval(() => { if (!document.hidden && $('autoCollect').checked) refresh(); }, 1000); // notice new pages sooner
})();
