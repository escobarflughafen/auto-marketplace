'use strict';

// Recording viewer: summary, pages visited (picture, HTML, facts) and the event timeline.
(() => {
  const t = window.t || ((key) => key);
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const token = params.get('token') || '';
  const id = params.get('id') || '';
  const withToken = (url) => { const u = new URL(url, location.origin); if (token) u.searchParams.set('token', token); return u.pathname + u.search; };
  const fileUrl = (name) => withToken(`/api/live-recordings/${encodeURIComponent(id)}/file?name=${encodeURIComponent(name)}`);
  const dashboard = (route) => '/' + (token ? `?token=${encodeURIComponent(token)}` : '') + (route ? `#${route}` : '');
  $('homeLink').href = dashboard();
  for (const a of document.querySelectorAll('[data-route]')) a.href = dashboard(a.dataset.route);
  $('liveLink').href = withToken('/app/live.html');
  $('eventsFile').href = fileUrl('events.jsonl');
  $('summaryFile').href = fileUrl('summary.json');

  const time = (ms) => { const s = Math.floor(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0').slice(0, 1)}`; };
  const chip = (box, text, cls = '') => { const c = document.createElement('span'); c.className = `status ${cls}`; c.textContent = text; box.append(c); };

  function describe(e) {
    const el = e.element;
    const target = el ? `${el.tag}${el.role ? `[${el.role}]` : ''}${el.ariaLabel ? ` “${el.ariaLabel}”` : el.text ? ` “${el.text}”` : el.placeholder ? ` (${el.placeholder})` : ''}${el.href ? ` → ${el.href}` : ''}` : '';
    switch (e.type) {
      case 'page': return `#${e.n} ${e.kind}${e.query ? ` “${e.query}”` : ''} · ${e.title || ''} · ${t('recording.log.listingCards', { count: e.listingCards })}${e.loginForm ? ` · ${t('recording.loginForm')}` : ''}\n${e.url}`;
      case 'navigate': return `${e.how === 'in_page' ? `${t('recording.log.inPage')} ` : ''}→ ${e.url}`;
      case 'mouse_down': case 'mouse_up': case 'click': return `${e.button} ${e.clickCount > 1 ? `×${e.clickCount} ` : ''}${t('recording.log.at', { x: e.x, y: e.y, target })}${el?.path ? `\n${el.path}` : ''}`;
      case 'mouse_move': return t('recording.log.dragTo', { x: e.x, y: e.y });
      case 'wheel': return `${t(e.deltaY > 0 ? 'recording.log.scrollDown' : 'recording.log.scrollUp', { amount: Math.abs(e.deltaY) })}${e.deltaX ? ` / x ${e.deltaX}` : ''}`;
      case 'text': return `“${e.text}”${e.field ? ` ${t('recording.log.into')} ${e.field.tag}${e.field.type ? `[${e.field.type}]` : ''}${e.field.ariaLabel ? ` “${e.field.ariaLabel}”` : ''}` : ''}`;
      case 'key': return `${e.modifiers ? `${['Alt', 'Ctrl', 'Meta', 'Shift'].filter((_, i) => e.modifiers & (1 << i)).join('+')}+` : ''}${e.key}${e.submitsLogin ? ` ${t('recording.log.submitsLogin')}` : ''}`;
      case 'auth_state': return e.facebookLoggedIn ? t('recording.log.facebookSignedIn') : t('recording.log.facebookSignedOut');
      case 'operator_navigate': return t('recording.log.typedAddress', { url: e.url });
      case 'tab_switched': return `${['input', 'opened', 'closed'].includes(e.reason) ? t(`recording.log.tab.${e.reason}`) : e.reason} → ${t('recording.log.tab.to', { id: String(e.to || '').slice(0, 8) })}${e.url ? `\n${e.url}` : ''}`;
      case 'api': return e.recordError || e.skipped ? t('recording.log.apiNotKept', { api: e.api, reason: e.recordError || e.skipped }) : `${e.api} · ${e.status} · ${e.ret || t('recording.log.noRet')} · ${Math.round((e.bytes || 0) / 1024)} KB\n${e.file}`;
      default: { const { t, at, type, ...rest } = e; return JSON.stringify(rest); }
    }
  }

  let events = [];
  const hidden = new Set(['mouse_move']);
  function renderEvents() {
    const body = $('events'); body.textContent = '';
    for (const e of events) {
      if (hidden.has(e.type)) continue;
      const tr = document.createElement('tr');
      if (e.type === 'page') tr.className = 'page';
      if (e.type === 'auth_state') tr.className = 'auth';
      for (const [cls, text] of [['', time(e.t)], ['', e.type], ['d', describe(e)]]) {
        const td = document.createElement('td'); td.className = cls; td.textContent = text; td.style.whiteSpace = 'pre-wrap'; tr.append(td);
      }
      body.append(tr);
    }
  }

  async function load() {
    const response = await fetch(withToken(`/api/live-recordings/${encodeURIComponent(id)}`), { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) { $('title').textContent = data.error || t('recording.notFound'); return; }
    const s = data.summary;
    events = data.events;
    $('title').textContent = s.label || t('recording.noLabel');
    $('state').textContent = s.recording ? t('recording.stillRecording') : t('recording.finished');
    $('state').className = `status ${s.recording ? 'error' : 'done'}`;
    const f = $('facts'); f.textContent = '';
    chip(f, t('recording.fact.browser', { browser: s.browser }));
    chip(f, t('recording.fact.started', { time: new Date(s.startedAt).toLocaleString([], { hour12: false }) }));
    if (s.endedAt) chip(f, t('recording.fact.length', { length: time(Date.parse(s.endedAt) - Date.parse(s.startedAt)).slice(0, 5) }));
    chip(f, t('recording.fact.pages', { count: s.pages.length }));
    if (s.apiResponses) chip(f, t('recording.fact.apiResponses', { count: s.apiResponses }));
    for (const [type, n] of Object.entries(s.counts || {})) chip(f, `${type} ${n}`);
    for (const a of s.authChanges || []) chip(f, t(a.facebookLoggedIn ? 'recording.fact.signedInAfter' : 'recording.fact.signedOutAfter', { page: a.afterPage }), a.facebookLoggedIn ? 'done' : 'pending');

    const pages = $('pages'); pages.textContent = '';
    for (const p of s.pages) {
      const card = document.createElement('div'); card.className = 'rec-page';
      const img = document.createElement('img'); img.loading = 'lazy'; img.alt = t('recording.pageAlt', { n: p.n }); img.src = fileUrl(`pages/${p.n}.jpg`);
      const link = document.createElement('a'); link.href = fileUrl(`pages/${p.n}.jpg`); link.target = '_blank'; link.append(img);
      const info = document.createElement('div');
      const head = document.createElement('strong'); head.textContent = `#${p.n} ${p.kind}${p.query ? ` “${p.query}”` : ''}${p.loginForm ? ` · ${t('recording.loginForm')}` : ''}`;
      const title = document.createElement('span'); title.textContent = p.title || '';
      const url = document.createElement('span'); url.className = 'url'; url.textContent = p.url;
      const files = document.createElement('span');
      const fileLinks = [[`pages/${p.n}.html`, t('recording.file.html')], [`pages/${p.n}.json`, t('recording.file.facts')]];
      if (p.fullPage) fileLinks.unshift([`pages/${p.n}-full.jpg`, t('recording.file.wholePage')]);
      for (const [name, label] of fileLinks) { const a = document.createElement('a'); a.href = fileUrl(name); a.target = '_blank'; a.rel = 'noopener'; a.textContent = label; files.append(a); }
      info.append(head, title, url, files);
      if (p.apis && p.apis.length) {
        const apis = document.createElement('span'); apis.className = 'apis';
        apis.append(`${t('recording.apiResponsesList', { count: p.apis.length })} `);
        for (const name of p.apis) { const a = document.createElement('a'); a.href = fileUrl(name); a.target = '_blank'; a.rel = 'noopener'; a.textContent = name.replace(/^api\/\d+-/, '').replace(/\.json$/, ''); apis.append(a); }
        info.append(apis);
      }
      card.append(link, info); pages.append(card);
    }

    const filter = $('filter'); filter.textContent = '';
    const types = [...new Set(events.map((e) => e.type))].sort();
    for (const type of types) {
      const label = document.createElement('label'); const box = document.createElement('input');
      box.type = 'checkbox'; box.checked = !hidden.has(type);
      box.addEventListener('change', () => { if (box.checked) hidden.delete(type); else hidden.add(type); renderEvents(); });
      label.append(box, ` ${type} (${events.filter((e) => e.type === type).length})`); filter.append(label);
    }
    renderEvents();
    if (s.recording) setTimeout(load, 5000);
  }
  load();
})();
