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
  // While you are only watching, Live follows the page a worker opens, unless you picked
  // a page yourself in the last minute. A listing you sent to Resolve on the dashboard is
  // followed into whichever browser opens it.
  const FOLLOW_KEY = 'marketplaceLiveFollow';
  const PICKED_HOLD_MS = 60_000;
  let pagePickedAt = 0;
  function followRequest() {
    try {
      const request = JSON.parse(localStorage.getItem(FOLLOW_KEY) || 'null');
      if (request?.listingId && Date.now() - request.at < 15 * 60_000) return request;
    } catch {}
    return null;
  }
  function listingPagePattern(listingId) {
    // stored IDs can carry the site ("goofish:1094…"); the page address has only the number
    const id = String(listingId).split(':').pop().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:[?&]id=|/item/)${id}(?:\\D|$)`);
  }
  function followListing(browsers) {
    const request = followRequest();
    if (!request || state.control) return '';
    const pattern = listingPagePattern(request.listingId);
    for (const b of browsers) {
      const page = b.pages.find((p) => pattern.test(p.url));
      if (!page) continue;
      const switched = b.id !== state.browserId;
      state.browserId = b.id; state.targetId = page.targetId; state.streamKey = '';
      if (switched) state.collectedRun = '';
      state.lastInput = { type: `following listing ${request.listingId}`, ms: 0 };
      try { localStorage.removeItem(FOLLOW_KEY); } catch {}
      return switched ? 'browser' : 'page';
    }
    return '';
  }
  window.addEventListener('storage', (event) => { if (event.key === FOLLOW_KEY && followRequest()) refresh(); });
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

  // The browser list ends with "＋ Open a browser…" (admin only): choosing it shows the open
  // form instead of switching browsers.
  const OPEN_CHOICE = '__open__';
  function addOpenChoice(canControl) {
    const sel = $('browserSel');
    if (!canControl) return;
    if (!sel.options.length) {
      const none = document.createElement('option');
      none.value = ''; none.textContent = 'No browser running'; sel.append(none);
    }
    const o = document.createElement('option');
    o.value = OPEN_CHOICE; o.textContent = '＋ Open a browser…'; sel.append(o);
    sel.disabled = false;
  }
  function showOpenForm() {
    $('openForm').hidden = false; state.openFormByUser = true;
    $('openUrl').focus({ preventScroll: false });
  }

  async function refresh() {
    if (state.hiddenByHost) return;            // the dashboard is showing another tab
    let data;
    try { data = await api('/api/live-browsers'); state.refreshError = ''; }
    catch (error) {
      // one failed poll must not cover a picture that is still streaming; say it in the status
      state.refreshError = error.message;
      if (state.streamKey) renderStatus(); else showMsg(error.message);
      return;
    }
    state.browsers = data.browsers;
    state.canControl = data.canControl;
    state.canCollect = data.canCollect;
    if (!$('openProfile').options.length) fillSelect($('openProfile'), data.profiles.map((p) => ({ value: p })), 'facebook-marketplace', (i) => i.value);
    $('openProfile').disabled = false;
    $('controlBtn').disabled = !data.canControl;
    $('controlBtn').title = data.canControl ? 'Send your clicks, scrolling and typing to this browser' : 'Needs the admin token';
    if (!data.browsers.length) {
      state.browserId = state.targetId = '';
      fillSelect($('browserSel'), [], '', () => '');
      addOpenChoice(data.canControl);
      fillSelect($('pageSel'), [], '', () => '');
      stopStream();
      showMsg(data.canControl
        ? 'No browser is running.\nOpen one yourself (Running → ＋ Open a browser…), or start a worker from the Workers tab.'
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
    const followed = followListing(data.browsers);
    if (!data.browsers.some((b) => b.id === state.browserId)) state.browserId = data.browsers[0].id;
    fillSelect($('browserSel'), data.browsers.map((b) => ({ value: b.id, b })), state.browserId, (i) => `${i.b.id} (${i.b.pages.length} page${i.b.pages.length === 1 ? '' : 's'})`);
    state.browserId = $('browserSel').value;
    addOpenChoice(data.canControl);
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
    } else if (opened.length && !followed && !state.control && Date.now() - pagePickedAt > PICKED_HOLD_MS) {
      const next = opened.find((p) => /^https?:/.test(p.url)) || opened[opened.length - 1];
      state.targetId = next.targetId;           // the page the worker is working on now
      state.streamKey = '';
      state.lastInput = { type: 'followed the page the worker opened', ms: 0 };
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
    if (followed === 'browser') loadCollected();
  }

  function showMsg(text) { $('msg').textContent = text; $('msg').hidden = !text; $('msg').style.whiteSpace = 'pre-line'; }

  function startStream() {
    const key = `${state.browserId}/${state.targetId}`;
    if (state.hiddenByHost || !state.targetId || key === state.streamKey) return;
    state.streamKey = key;
    showMsg('Connecting…');
    const img = $('screen');
    img.src = BLANK;                           // end the previous stream before opening the next
    const keepShape = () => { if (img.naturalWidth > 1 && img.naturalHeight > 1) $('stage').style.setProperty('--live-ratio', String(img.naturalWidth / img.naturalHeight)); };
    img.onload = () => { state.frames += 1; showMsg(''); keepShape(); };
    // Chrome does not reliably fire load for each part of a live (MJPEG) stream: hide the
    // "Connecting…" message as soon as the first picture has arrived
    clearInterval(state.firstFrameTimer);
    state.firstFrameTimer = setInterval(() => {
      if (img.naturalWidth > 1) { clearInterval(state.firstFrameTimer); showMsg(''); keepShape(); }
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
    if (state.refreshError) chip(`server not answering: ${state.refreshError}`, 'error');
    if (state.lastInput) chip(`last input ${state.lastInput.type} · ${state.lastInput.ms} ms`, /failed/.test(state.lastInput.type) ? 'error' : '');
  }

  // ---------------- open / close a browser by hand
  $('openCancel').addEventListener('click', () => { $('openForm').hidden = true; state.openFormByUser = false; });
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

  // ---------------- bookmarks: the sites' own pages (feed, search) and pages people saved.
  // Opening one goes to the page in the browser on screen; with no browser running it
  // becomes where "Open browser" starts.
  const SITE_TAG = { facebook: 'FB', goofish: '闲鱼' };
  const TYPE_TAG = { homepage: 'feed', search: 'search', detail: 'listing' };
  const bookmarkTag = (b) => [SITE_TAG[b.site] || '', b.collectable ? TYPE_TAG[b.type] || '' : ''].filter(Boolean).join(' · ');
  function bookmarkHint(text) { $('bookmarkHint').textContent = text; $('bookmarkHint').hidden = !text; }

  function sessionHint(text) { $('sessionHint').textContent = text; $('sessionHint').hidden = !text; }

  // Opens url in the live browser: a bookmark, or a listing from the session lists.
  // A browser opened by hand is taken over (clicking is asking to use it); a worker's
  // browser is only driven once you have taken control, because that pauses the worker.
  async function openInLiveBrowser(url, hint, what) {
    hint('');
    const { browser } = current();
    if (!browser) {
      if (!state.canControl) { hint('Opening pages needs the admin token.'); return; }
      $('openUrl').value = url;
      $('openForm').hidden = false; state.openFormByUser = true;
      $('openBtn').focus();
      hint('No browser is running: “Open browser” will start at this page.');
      return;
    }
    if (!state.control) {
      if (!state.canControl) { hint('Opening pages needs the admin token.'); return; }
      if (!browser.operator) { hint('Take control first: this browser belongs to a worker, and taking control pauses it. “site ↗” opens the page in a new tab instead.'); return; }
      await setControl(true);
      if (!state.control) return;
    }
    await send({ type: 'navigate', url });
    state.lastInput = { type: what, ms: state.lastInput?.ms || 0 };
    $('stage').focus({ preventScroll: true });
  }
  const openBookmark = (url) => openInLiveBrowser(url, bookmarkHint, 'opened bookmark');

  function bookmarkItem(b, canEdit) {
    const li = document.createElement('li');
    li.className = 'live-bookmark';
    if (b.needsQuery) {
      const form = document.createElement('form');
      const input = document.createElement('input');
      input.type = 'text'; input.placeholder = b.label; input.setAttribute('aria-label', b.label); input.maxLength = 120;
      const go = document.createElement('button'); go.type = 'submit'; go.className = 'secondary'; go.textContent = 'Search';
      form.append(input, go);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const words = input.value.trim();
        if (!words) { input.focus(); return; }
        openBookmark(b.url.replace('{query}', encodeURIComponent(words)));
      });
      li.append(form);
      return li;
    }
    const go = document.createElement('button');
    go.type = 'button'; go.className = 'secondary go'; go.title = b.url;
    const label = document.createElement('span'); label.textContent = b.label;
    const tag = document.createElement('small'); tag.textContent = bookmarkTag(b);
    go.append(label, tag);
    go.addEventListener('click', () => openBookmark(b.url));
    li.append(go);
    if (!b.builtIn && canEdit) {
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'secondary remove'; remove.textContent = '×';
      remove.title = `Remove “${b.label}”`; remove.setAttribute('aria-label', remove.title);
      remove.addEventListener('click', async () => {
        if (!confirm(`Remove the bookmark “${b.label}”?`)) return;
        try { await api('/api/live-bookmarks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'remove', id: b.id }) }); }
        catch (error) { bookmarkHint(error.message); }
        loadBookmarks();
      });
      li.append(remove);
    }
    return li;
  }

  async function loadBookmarks() {
    let data;
    try { data = await api('/api/live-bookmarks'); } catch (error) { bookmarkHint(error.message); return; }
    const list = $('bookmarkList'); list.textContent = '';
    for (const b of data.builtIn) list.append(bookmarkItem(b, state.canControl));
    if (data.saved.length) {
      const head = document.createElement('li'); head.className = 'group'; head.textContent = 'Saved'; list.append(head);
      for (const b of data.saved) list.append(bookmarkItem(b, state.canControl));
    }
    $('bookmarkAdd').disabled = !state.canControl;
  }
  $('bookmarkAdd').addEventListener('click', async () => {
    const { page } = current();
    if (!page || !/^https?:/.test(page.url)) { bookmarkHint('Open a page in the browser first.'); return; }
    const label = prompt('Bookmark name', (page.title || page.url).slice(0, 80));
    if (label === null) return;
    try {
      await api('/api/live-bookmarks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label, url: page.url }) });
      bookmarkHint('Saved.');
    } catch (error) { bookmarkHint(`Not saved: ${error.message}`); }
    loadBookmarks();
  });

  // ---------------- collect the page on screen
  const KIND_LABEL = { homepage: 'home feed', search: 'search results', detail: 'listing', other: 'not a listing page' };
  function renderKind(page) {
    const k = page?.kind;
    let text = 'page: –';
    if (k) {
      text = `page: ${k.site === 'goofish' ? 'Goofish ' : ''}${KIND_LABEL[k.type] || k.type}`;
      if (k.type === 'search') text += ` · “${k.query}”`;
      if (k.type === 'detail') text += ` ${k.listingId}`;
      if (k.type === 'homepage' && (k.area || k.category)) text += ` · ${[k.area, k.category].filter(Boolean).join(' / ')}`;
      if (k.type === 'other') text += ` (${k.reason})`;
    }
    $('pageKind').textContent = text;
    $('pageKind').className = `status ${k && k.type !== 'other' ? 'done' : ''}`;
    const can = Boolean(k && k.type !== 'other' && state.canControl && state.canCollect);
    $('collectBtn').disabled = !can || state.collecting;
    $('collectBtn').title = '';
    let tapText = '';
    if (k?.site === 'goofish' && k.type !== 'other') {
      tapText = page.tapped > 0
        ? `Reads the ${page.tapped} Goofish response${page.tapped === 1 ? '' : 's'} this tab has loaded (every feed page scrolled so far): no reload.`
        : page.tapped === 0
          ? 'Watching this tab’s Goofish responses; none seen since it loaded. Collecting reloads it once if needed.'
          : 'This tab’s Goofish responses are not being read yet, so collecting reloads it once.';
    }
    $('tapHint').textContent = tapText;
    $('tapHint').hidden = !tapText;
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
      else if (r.type === 'detail') logCollected(`listing ${r.listingId} → ${r.status}${r.title ? ` · ${r.title}` : ''}${r.price ? ` · ${r.price}` : ''}${r.photos ? ` · ${r.photos} photos` : ''}${r.relatedCards ? ` · ${r.relatedCards} more listings it shows` : ''}${r.reloaded ? ' · page reloaded' : ''}`, r.status !== 'unavailable');
      else {
        const o = Object.entries(r.outcomes || {}).map(([k, v]) => `${k} ${v}`).join(', ');
        const pages = r.feedPages > 1 ? ` from ${r.feedPages} feed pages` : '';
        logCollected(`${KIND_LABEL[r.type]}${r.query ? ` “${r.query}”` : ''} → ${r.cards} listing${r.cards === 1 ? '' : 's'}${pages}${o ? ` (${o})` : ''}${r.reloaded ? ' · page reloaded' : ''}${reason === 'auto' ? ' · auto' : ''}`, r.cards > 0);
      }
    } catch (error) {
      logCollected(`collect failed: ${error.message}`, false);
      state.lastCollectedUrl = page?.url;      // do not retry the same page in a loop
    } finally {
      state.collecting = false; renderKind(current().page);
      state.collectedRun = '';                  // follow the session the collect went into
      loadCollected();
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
    $('recDot').textContent = rec ? '●' : '';
    $('recDot').style.color = rec ? 'var(--bad)' : '';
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
      $('recHint').textContent = browser.recording ? 'Recording saved: see the list below.' : 'Recording. Every page and every click/key is being kept.';
    } catch (error) { $('recHint').textContent = `Recording: ${error.message}`; }
    await refresh(); loadRecordings();
  });
  $('recSnapBtn').addEventListener('click', () => api(`/api/live-browsers/${encodeURIComponent(state.browserId)}/record?target=${encodeURIComponent(state.targetId)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'snapshot' }) }).then(refresh).catch(() => {}));
  setInterval(() => renderRecording(current().browser), 1000);   // keep the REC clock moving

  async function loadRecordings() {
    if (!state.canControl) { $('recList').innerHTML = '<tr><td colspan="4">Recordings need the admin token.</td></tr>'; return; }
    let data;
    try { data = await api('/api/live-recordings'); } catch { return; }
    const body = $('recList'); body.textContent = '';
    if (!data.recordings.length) { body.innerHTML = '<tr><td colspan="4">No recordings yet.</td></tr>'; return; }
    for (const r of data.recordings.slice(0, 20)) {
      const tr = document.createElement('tr');
      const signIn = r.authChanges?.length ? ` · ${r.authChanges.map((a) => (a.facebookLoggedIn ? 'signed in' : 'signed out')).join(' → ')}` : '';
      const cells = [new Date(r.startedAt).toLocaleString([], { hour12: false, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }), r.label || '(no label)', `${r.pages.length} · ${r.events} events${signIn}`];
      for (const value of cells) { const td = document.createElement('td'); td.textContent = value; tr.append(td); }
      const td = document.createElement('td'); const a = document.createElement('a');
      a.href = withToken(`/app/recording.html?id=${encodeURIComponent(r.id)}`); a.textContent = r.recording ? 'recording… view' : 'View';
      if (embedded) { a.target = '_blank'; a.rel = 'noopener'; }   // keep the dashboard where it is
      td.append(a); tr.append(td); body.append(tr);
    }
  }

  // ---------------- collected this session: every listing collected at this browser in the
  // current session (the listing events written with the session's run id), linked to the
  // listing in the dashboard. Polled only while the tab is shown.
  const EVENT_LABEL = {
    detail_capture_succeeded: ['details saved', 'done'],
    detail_capture_bypassed: ['sold / reserved', 'pending'],
    listing_unavailable: ['gone', 'error'],
    content_changed: ['changed since last time', 'pending'],
    listing_observed: ['card seen', ''],
  };
  const ORIGIN_LABEL = {
    goofish_home_feed: 'Goofish home feed', goofish_item_recommend: 'Goofish 为你推荐 (under an item)', goofish_search: 'Goofish search',
    goofish_homepage: 'Goofish home feed', facebook_homepage: 'Facebook feed', facebook_search: 'Facebook search',
  };
  const dashboardQuery = (query, openId = '') => {
    const u = new URL('/', location.origin);
    if (token) u.searchParams.set('token', token);
    u.searchParams.set('q', query);
    if (openId) u.searchParams.set('open', openId);
    return `${u.pathname}${u.search}#/listings`;
  };
  const kqlString = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const shortTime = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour12: false }) : '');
  const runLabel = (r) => `${new Date(r.started_at).toLocaleString([], { hour12: false, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · ${r.listings} listing${r.listings === 1 ? '' : 's'}`;

  const sessionTabs = new Set(['collectedPanel', 'eventsPanel']);   // the two views of one collect session
  const sessionShown = () => !$('rightPanel').hidden && !$('liveApp').classList.contains('right-off') && [...sessionTabs].some((id) => !$(id).hidden);
  function showSubtab(id) {
    for (const tab of document.querySelectorAll('.live-subtab')) {
      const on = tab.dataset.subtab === id;
      tab.classList.toggle('active', on); tab.setAttribute('aria-selected', String(on));
    }
    for (const panel of document.querySelectorAll('.live-subpanel')) panel.hidden = panel.id !== id;
    $('sessionBar').hidden = !sessionTabs.has(id);
    try { localStorage.setItem('live-side-tab', id); } catch {}
    if (sessionTabs.has(id)) loadCollected();
    else if (id === 'recordingsPanel') loadRecordings();
    else if (id === 'signinPanel') { loadSessions(); loadAuth(); }
  }
  for (const tab of document.querySelectorAll('.live-subtab')) tab.addEventListener('click', () => showSubtab(tab.dataset.subtab));

  // side panes slide shut to give the picture the whole width (◧ / ◨, or double-click the
  // bar beside a pane) and are resized by dragging that bar; both remembered in this browser
  const SIDE_LIMITS = { left: [200, 520], right: [280, 760] };
  const store = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
  const stored = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
  function setSide(side, on) {
    $('liveApp').classList.toggle(`${side}-off`, !on);
    $(`${side}Toggle`).setAttribute('aria-pressed', String(on));
    $(`${side}Panel`).inert = !on;                // a collapsed pane takes no focus or clicks
    store(`live-${side}-panel`, on ? 'on' : 'off');
  }
  const toggleSide = (side) => {
    const on = $('liveApp').classList.contains(`${side}-off`);
    setSide(side, on);
    if (on && side === 'right' && sessionShown()) loadCollected();   // it was not polled while shut
  };
  function setSideWidth(side, px) {
    const [min, max] = SIDE_LIMITS[side];
    const width = Math.round(Math.min(max, Math.max(min, px)));
    $('liveApp').style.setProperty(`--live-${side}`, `${width}px`);
    return width;
  }
  for (const side of ['left', 'right']) {
    const width = Number(stored(`live-${side}-width`));
    if (width) setSideWidth(side, width);
    setSide(side, stored(`live-${side}-panel`) !== 'off');
    $(`${side}Toggle`).addEventListener('click', () => toggleSide(side));
    const grip = $(`${side}Grip`);
    grip.addEventListener('dblclick', () => toggleSide(side));
    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      grip.setPointerCapture(event.pointerId);
      const app = $('liveApp');
      const box = app.getBoundingClientRect();
      const startX = event.clientX;
      let moved = false;
      app.classList.add('resizing'); grip.classList.add('active');
      const onMove = (e) => {
        if (!moved && Math.abs(e.clientX - startX) < 3) return;
        moved = true;
        if (app.classList.contains(`${side}-off`)) setSide(side, true);   // dragging a collapsed pane slides it open
        const px = side === 'left' ? e.clientX - box.left : box.right - e.clientX;
        store(`live-${side}-width`, String(setSideWidth(side, px)));
      };
      const onUp = () => {
        grip.removeEventListener('pointermove', onMove);
        app.classList.remove('resizing'); grip.classList.remove('active');
        if (!moved && app.classList.contains(`${side}-off`)) setSide(side, true);  // a click on a collapsed pane's bar opens it
      };
      grip.addEventListener('pointermove', onMove);
      grip.addEventListener('pointerup', onUp, { once: true });
      grip.addEventListener('pointercancel', onUp, { once: true });
    });
  }

  const cardPriceOf = (item) => (String(item.card_text || '').match(/(?:¥|CA\$|\$)\s?[\d,.]+/) || [])[0] || '';
  const el = (tag, cls = '', text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  // The title opens the listing in the live browser (a plain link to its site, so ⌘/Ctrl-
  // click still gives a new tab); details ↗ opens it in the dashboard; site ↗ on its site.
  function listingLink(item, text) {
    const label = text || item.detail_title || item.card_title || item.listing_id;
    if (!item.href) return detailsLink(item, label, 'live-item-title');
    const link = el('a', 'live-item-title', label);
    link.href = item.href; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.dataset.liveUrl = item.href;
    link.title = `${item.listing_id}: open in the live browser`;
    return link;
  }
  function detailsLink(item, text = 'details ↗', cls = '') {
    const link = el('a', cls, text);
    link.href = dashboardQuery(`listings | where id == ${kqlString(item.listing_id)}`, item.listing_id);
    link.target = '_blank';                      // a new tab: the live view keeps running here
    link.rel = 'noopener';
    link.title = `${item.listing_id}: open this listing in the dashboard`;
    return link;
  }
  function siteLink(href) {
    const a = el('a', '', 'site ↗'); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.title = 'Open the listing on its site in a new tab';
    return a;
  }

  function collectedRow(item) {
    const types = item.event_types || [];
    const detailed = types.some((t) => t !== 'listing_observed');
    const li = el('li', `live-item ${detailed ? 'detail' : 'observed'}`);
    li.append(listingLink(item));
    const line = el('div', 'live-item-line');
    const price = item.detail_price || cardPriceOf(item);
    if (price) line.append(el('span', 'price', price));
    if (item.detail_location) line.append(el('span', '', item.detail_location));
    for (const type of [...new Set([item.last_event_type, ...types])].filter(Boolean)) {
      const [label, cls] = EVENT_LABEL[type] || [type, ''];
      line.append(el('span', `status ${cls}`, label));
    }
    li.append(line);
    const meta = el('div', 'live-item-line');
    meta.append(el('span', '', shortTime(item.last_event_at)));
    meta.append(el('span', 'grow', `${ORIGIN_LABEL[item.origin] || item.origin || (detailed ? 'its own page' : '')}${item.source_keyword ? ` · “${item.source_keyword}”` : ''}`));
    if (item.href) meta.append(detailsLink(item));
    if (item.href) meta.append(siteLink(item.href));
    li.append(meta);
    return li;
  }

  // Events, newest first. The cards one collect stored share one time, so they show as one
  // entry ("23 cards seen · Goofish home feed") that opens to the listings.
  function groupEvents(events) {
    const groups = [];
    for (const event of events) {
      const last = groups[groups.length - 1];
      if (event.event_type === 'listing_observed' && last && last.type === 'listing_observed'
        && last.at === event.event_at && last.pageUrl === (event.page_url || '')) {
        last.events.push(event);
        continue;
      }
      groups.push({ type: event.event_type, at: event.event_at, pageUrl: event.page_url || '', events: [event] });
    }
    return groups;
  }
  function eventEntry(group) {
    const li = el('li', 'live-event');
    const first = group.events[0];
    const time = el('span', 'live-event-time', shortTime(group.at));
    const [label, cls] = EVENT_LABEL[group.type] || [group.type, ''];
    if (group.type === 'listing_observed') {
      const counts = {};
      for (const e of group.events) counts[e.status || 'seen'] = (counts[e.status || 'seen'] || 0) + 1;
      const details = el('details');
      const summary = el('summary');
      summary.append(time, el('span', 'status', `${group.events.length} card${group.events.length === 1 ? '' : 's'} seen`), document.createTextNode(` · ${ORIGIN_LABEL[first.origin] || first.origin || 'a page'}`));
      details.append(summary);
      const line = el('div', 'live-item-line', Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · '));
      if (group.pageUrl) { const a = el('a', '', 'page ↗'); a.href = group.pageUrl; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.dataset.liveUrl = group.pageUrl; line.append(a); }
      details.append(line);
      const ol = el('ol');
      for (const e of [...group.events].sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))) {
        const item = el('li');
        item.append(listingLink(e));
        const price = e.detail_price || cardPriceOf(e);
        if (price) item.append(document.createTextNode(` · ${price}`));
        if (e.href) item.append(document.createTextNode(' · '), detailsLink(e), document.createTextNode(' · '), siteLink(e.href));
        ol.append(item);
      }
      details.append(ol);
      li.append(details);
      return li;
    }
    const head = el('div');
    head.append(time, el('span', `status ${cls}`, label));
    li.append(head, listingLink(first));
    const line = el('div', 'live-item-line');
    if (first.detail_price) line.append(el('span', 'price', first.detail_price));
    if (first.error) line.append(el('span', '', first.error));
    if (first.href) line.append(detailsLink(first), siteLink(first.href));
    li.append(line);
    return li;
  }
  function renderEvents(events) {
    const list = $('eventsList'); list.textContent = '';
    const groups = groupEvents(events);
    $('eventsCount').textContent = groups.length ? `(${groups.length})` : '';
    if (!groups.length) { list.append(el('li', 'empty', 'No events in this session yet.')); return; }
    for (const group of groups) list.append(eventEntry(group));
  }

  async function loadCollected() {
    // the browser on screen; with none running, the last one shown or the profile picked to open
    const browserId = state.browserId || state.lastBrowserId || $('openProfile').value || '';
    if (state.browserId) state.lastBrowserId = state.browserId;
    const body = $('collectedList');
    const say = (text) => { body.textContent = ''; body.append(el('li', 'empty', text)); };
    if (!browserId) { say('No browser yet.'); return; }
    let data;
    try {
      const run = state.collectedRun ? `&run=${encodeURIComponent(state.collectedRun)}` : '';
      data = await api(`/api/live-collected?browser=${encodeURIComponent(browserId)}${run}`);
    } catch (error) {
      say(error.message);
      return;
    }
    const runs = data.runs || [];
    fillSelect($('runSel'), runs.map((r) => ({ value: r.run_id, r })), data.runId, (i) => `${i.r.run_id === data.currentRunId ? 'current · ' : ''}${runLabel(i.r)}`);
    if (!runs.length) { $('runSel').disabled = true; }
    $('newRunBtn').disabled = !state.canControl;
    $('runFilterLink').hidden = !data.runId;
    if (data.runId) {
      $('runFilterLink').href = dashboardQuery(`listings | where collected_in == ${kqlString(data.runId)} | sort by last_seen_at desc`);
      $('runFilterLink').target = '_blank';
    }
    const show = $('collectedShow').value;
    const items = (data.items || []).filter((item) => {
      const detailed = (item.event_types || []).some((t) => t !== 'listing_observed');
      return !show || (show === 'detail' ? detailed : !detailed);
    });
    const details = (data.items || []).filter((item) => (item.event_types || []).some((t) => t !== 'listing_observed')).length;
    $('collectedCount').textContent = data.items?.length ? `(${data.items.length})` : '';
    $('collectedHint').textContent = data.runId
      ? `${data.items.length} listing${data.items.length === 1 ? '' : 's'} · ${details} opened · ${data.items.length - details} seen as cards${data.runId === data.currentRunId ? '' : ' · an earlier session'}`
      : 'Nothing collected at this browser yet. “Collect this page” (or auto-collect) adds listings here.';
    renderEvents(data.events || []);
    if (!items.length) { say(data.items?.length ? 'Nothing of this kind in this session.' : 'Nothing collected in this session yet.'); return; }
    body.textContent = '';
    for (const item of items) body.append(collectedRow(item));
  }
  $('runSel').addEventListener('change', () => { state.collectedRun = $('runSel').value; loadCollected(); });
  $('openProfile').addEventListener('change', () => { if (!state.browserId) { state.lastBrowserId = ''; state.collectedRun = ''; loadCollected(); } });
  $('collectedShow').addEventListener('change', loadCollected);
  $('newRunBtn').addEventListener('click', async () => {
    const browserId = state.browserId || state.lastBrowserId || $('openProfile').value;
    if (!browserId) return;
    try {
      await api('/api/live-collected/new', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ browser: browserId }) });
      state.collectedRun = '';
      $('collectedHint').textContent = 'New session started: what you collect next is listed here.';
    } catch (error) { $('collectedHint').textContent = `New session: ${error.message}`; return; }
    loadCollected();
  });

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
    try { const m = await sessionCall('save', name); $('sessionHint').textContent = `Session “${m.name}” saved (${m.facebookLoggedIn ? 'Facebook signed in' : 'Facebook NOT signed in'}, ${m.cookieCount} cookies).`; $('sessionName').value = ''; }
    catch (error) { $('sessionHint').textContent = `Save session: ${error.message}`; }
    loadSessions(); loadAuth();
  });
  $('sessionRestore').addEventListener('click', async () => {
    const name = $('sessionSel').value; if (!name) return;
    try { const r = await sessionCall('restore', name); $('sessionHint').textContent = `Session “${r.name}” restored (${r.restoredCookies} cookies${r.skippedExpired ? `, ${r.skippedExpired} expired skipped` : ''}). Reload the page to use it.`; }
    catch (error) { $('sessionHint').textContent = `Restore: ${error.message}`; }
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
    $('controlBtn').textContent = state.control ? '■ Release control' : '● Take control';
    $('controlBtn').classList.toggle('danger', !state.control);       // red: taking control pauses a worker
    $('controlBtn').classList.toggle('live-release', state.control);   // outlined while you hold it
    $('controlBtn').setAttribute('aria-pressed', state.control);
    $('stage').classList.toggle('control', state.control);
    $('controlWarn').hidden = !state.control;
    if (state.control) $('stage').focus();
    renderStatus();
  }

  // Where on the browser's page a point of the picture is (0..1 each way). The picture is
  // letterboxed inside the <img> box (object-fit: contain), so the bars are left out.
  function pictureRect() {
    const img = $('screen');
    const box = img.getBoundingClientRect();
    const nw = img.naturalWidth, nh = img.naturalHeight;
    if (!(nw > 1 && nh > 1)) return box;
    const scale = Math.min(box.width / nw, box.height / nh);
    const width = nw * scale, height = nh * scale;
    return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
  }
  const frac = (event) => {
    const r = pictureRect();
    const clamp = (v) => Math.min(1, Math.max(0, v));
    return { x: clamp((event.clientX - r.left) / r.width), y: clamp((event.clientY - r.top) / r.height) };
  };

  // Raw pointer events (press / move / release) so dragging, hover menus, double-clicks and
  // touch all reach the page the way a real mouse would. Requests go out in order.
  const mods = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
  const BUTTONS = ['left', 'middle', 'right'];
  let queue = Promise.resolve(), pressed = false, lastMove = 0, moveTimer = null, pendingMove = null;
  const enqueue = (action) => { queue = queue.then(() => send(action)).catch(() => {}); };
  const screen = $('screen');
  const inPicture = (event) => {
    const r = pictureRect();
    return event.clientX >= r.left && event.clientX <= r.left + r.width && event.clientY >= r.top && event.clientY <= r.top + r.height;
  };
  screen.addEventListener('pointerdown', (event) => {
    if (!state.control) return;
    if (!inPicture(event)) { $('stage').focus({ preventScroll: true }); return; }   // the black bars are not the page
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
  // A listing title (or a feed's page ↗) in Collected / Events opens in the live browser.
  // ⌘/Ctrl/Shift/middle click keeps the normal new tab.
  function openFromList(event) {
    const link = event.target.closest('a[data-live-url]');
    if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openInLiveBrowser(link.dataset.liveUrl, sessionHint, 'opened from the session list');
  }
  for (const id of ['collectedList', 'eventsList']) $(id).addEventListener('click', openFromList);
  $('browserSel').addEventListener('change', async () => {
    if ($('browserSel').value === OPEN_CHOICE) { $('browserSel').value = state.browserId; showOpenForm(); return; }
    if (state.control) await setControl(false); state.browserId = $('browserSel').value; state.targetId = ''; state.streamKey = ''; state.collectedRun = ''; await refresh(); loadCollected(); });
  $('pageSel').addEventListener('change', () => { pagePickedAt = Date.now(); state.targetId = $('pageSel').value; state.streamKey = ''; startStream(); renderStatus(); });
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

  let savedTab = 'collectedPanel';
  try { savedTab = localStorage.getItem('live-side-tab') || savedTab; } catch {}
  refresh().then(() => { loadBookmarks(); showSubtab($(savedTab)?.classList.contains('live-subpanel') ? savedTab : 'collectedPanel'); loadSessions(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 3000);
  setInterval(() => { if (!document.hidden && !$('recordingsPanel').hidden) loadRecordings(); }, 15000);
  setInterval(() => { if (!document.hidden && sessionShown()) loadCollected(); }, 10000);
  setInterval(() => { if (!document.hidden && $('autoCollect').checked) refresh(); }, 1000); // notice new pages sooner
})();
