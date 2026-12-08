// Workers page: start a task worker on this machine with chosen browser profiles, see the
// ones running, end them, and read their recent output. A started worker registers with the
// dashboard like any other, so it also appears in Remote Worker Health below and takes tasks.

import { t } from './i18n.js';

const h = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function since(value) {
  const ms = Date.now() - Date.parse(value);
  if (!Number.isFinite(ms)) return '—';
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)} h`;
  return `${(ms / 86_400_000).toFixed(1)} d`;
}

function timeLabel(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.valueOf())
    ? date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : '—';
}

export function bindLocalWorkers({ root, fetchJson, Tabulator, onChange = () => {} }) {
  root.className = 'card local-workers-card';
  root.innerHTML = `<div class="process-header"><div><div class="label">${h(t('localWorkers.title'))}</div>`
    + `<div class="process-meta">${h(t('localWorkers.intro'))}</div></div></div>`
    + '<form class="local-worker-form" data-local-form>'
    + `<label class="settings-field">${h(t('localWorkers.name'))}<input type="text" name="workerId" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}" placeholder="${h(t('localWorkers.namePlaceholder'))}" autocomplete="off"></label>`
    + `<label class="settings-field">${h(t('localWorkers.goofishProfile'))}<select name="goofishProfile"></select></label>`
    + `<label class="settings-field">${h(t('localWorkers.facebookProfile'))}<select name="facebookProfile"></select></label>`
    + `<button type="submit">${h(t('localWorkers.start'))}</button>`
    + '</form>'
    + '<p class="process-meta" data-local-status role="status"></p>'
    + `<div class="utility-table" data-local-table aria-label="${h(t('localWorkers.title'))}"></div>`
    + '<div data-local-log hidden><div class="process-header"><strong data-local-log-title></strong>'
    + `<button type="button" class="secondary" data-local-log-close>${h(t('localWorkers.close'))}</button></div><pre class="local-worker-log" data-local-log-text></pre></div>`;
  const form = root.querySelector('[data-local-form]');
  const status = root.querySelector('[data-local-status]');
  const tableElement = root.querySelector('[data-local-table]');
  const logBox = root.querySelector('[data-local-log]');
  const logText = root.querySelector('[data-local-log-text]');
  const logTitle = root.querySelector('[data-local-log-title]');
  let canWrite = false;
  let enabled = false;
  let table;
  let built = false;
  let rows = [];
  let lastSig = '';
  let lastProfiles = '';
  let timer;
  let logFor = '';
  let busy = false;

  async function act(url, body, done) {
    status.textContent = '';
    try {
      await fetchJson(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
      await refresh();
      if (done) status.textContent = done;
      onChange();
      return true;
    } catch (error) {
      status.textContent = error.message;
      return false;
    }
  }

  function actions(cell) {
    const worker = cell.getRow().getData();
    const box = el('div', 'task-actions');
    if (canWrite && worker.running) {
      const end = el('button', 'secondary danger', worker.stopping ? t('localWorkers.ending') : t('localWorkers.end'));
      end.type = 'button';
      end.disabled = worker.stopping;
      end.addEventListener('click', (event) => {
        event.stopPropagation();
        if (!window.confirm(t('localWorkers.endConfirm', { id: worker.id }))) return;
        end.disabled = true;
        void act(`/api/local-workers/${encodeURIComponent(worker.id)}/stop`, {}, t('localWorkers.isEnding', { id: worker.id }));
      });
      box.append(end);
    }
    if (canWrite && !worker.running) {
      const again = el('button', 'secondary', t('localWorkers.startAgain'));
      again.type = 'button';
      again.addEventListener('click', (event) => {
        event.stopPropagation();
        void act('/api/local-workers', { workerId: worker.id, goofishProfile: worker.goofishProfile, facebookProfile: worker.facebookProfile }, t('localWorkers.started', { id: worker.id }));
      });
      const remove = el('button', 'secondary', t('localWorkers.remove'));
      remove.type = 'button';
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        void act(`/api/local-workers/${encodeURIComponent(worker.id)}/remove`, {}, t('localWorkers.removed', { id: worker.id }));
      });
      box.append(again, remove);
    }
    if (canWrite) {
      const output = el('button', 'secondary', t('localWorkers.output'));
      output.type = 'button';
      output.addEventListener('click', (event) => { event.stopPropagation(); void showLog(worker.id); });
      box.append(output);
    }
    return box;
  }

  const columns = [
    { title: t('localWorkers.column.worker'), field: 'id', minWidth: 140, widthGrow: 2 },
    { title: t('localWorkers.column.state'), field: 'state', minWidth: 100 },
    { title: t('localWorkers.goofishProfile'), field: 'goofishProfile', minWidth: 140, formatter: (cell) => cell.getValue() || (cell.getRow().getData().poolMode ? t('localWorkers.sharedPool') : '—') },
    { title: t('localWorkers.facebookProfile'), field: 'facebookProfile', minWidth: 140, formatter: (cell) => cell.getValue() || (cell.getRow().getData().poolMode ? t('localWorkers.sharedPool') : '—') },
    { title: t('localWorkers.column.started'), field: 'started', minWidth: 130 },
    { title: t('localWorkers.column.upFor'), field: 'uptime', minWidth: 80, headerSort: false },
    { title: t('localWorkers.column.actions'), field: 'actions', minWidth: 220, widthGrow: 2, headerSort: false, formatter: actions },
  ];

  function render(payload) {
    canWrite = payload.canWrite === true;
    enabled = payload.enabled === true;
    const profiles = payload.profiles || [];
    const profileSig = JSON.stringify(profiles);
    if (profileSig !== lastProfiles) {
      lastProfiles = profileSig;
      for (const name of ['goofishProfile', 'facebookProfile']) {
        const select = form.elements.namedItem(name);
        const kept = select.value;
        select.replaceChildren(new Option(t('localWorkers.autoPool'), ''));
        for (const profile of profiles) select.append(new Option(profile, profile));
        select.value = profiles.includes(kept) ? kept : '';
      }
    }
    form.hidden = !canWrite;
    for (const control of form.elements) control.disabled = !enabled || busy;
    if (!canWrite) status.textContent = t('localWorkers.needsAdmin');
    else if (!enabled) status.textContent = t('localWorkers.needsToken');
    rows = (payload.workers || []).map((worker) => ({
      ...worker,
      state: worker.stopping ? t('localWorkers.state.ending') : worker.running ? t('localWorkers.state.running') : t('localWorkers.state.ended'),
      started: timeLabel(worker.startedAt),
      uptime: worker.running ? since(worker.startedAt) : '—',
    }));
    const sig = JSON.stringify([canWrite, rows.map(({ uptime, ...rest }) => rest)]);
    if (!table) {
      table = new Tabulator(tableElement, { layout: 'fitColumns', placeholder: t('localWorkers.empty'), columns, index: 'id', data: rows, dataLoader: false });
      table.on('tableBuilt', () => { built = true; tableElement.setAttribute('role', 'table'); });
      lastSig = sig;
    } else if (built && sig !== lastSig) {
      lastSig = sig;
      void table.replaceData(rows);
    } else if (built) {
      for (const row of rows) table.updateData([{ id: row.id, uptime: row.uptime }]).catch(() => {});
    }
  }

  async function showLog(id) {
    logFor = id;
    logTitle.textContent = t('localWorkers.outputOf', { id });
    logBox.hidden = false;
    try {
      const { log } = await fetchJson(`/api/local-workers/${encodeURIComponent(id)}/log`);
      if (logFor !== id) return;
      logText.textContent = log || t('localWorkers.nothingYet');
      logText.scrollTop = logText.scrollHeight;
    } catch (error) {
      logText.textContent = error.message;
    }
  }
  root.querySelector('[data-local-log-close]').addEventListener('click', () => { logFor = ''; logBox.hidden = true; });

  async function refresh() {
    try {
      render(await fetchJson('/api/local-workers'));
      if (logFor && !logBox.hidden) void showLog(logFor);
    } catch (error) {
      status.textContent = t('localWorkers.loadFailed', { error: error.message });
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const body = {
      workerId: form.elements.namedItem('workerId').value.trim(),
      goofishProfile: form.elements.namedItem('goofishProfile').value,
      facebookProfile: form.elements.namedItem('facebookProfile').value,
    };
    busy = true;
    for (const control of form.elements) control.disabled = true;
    try {
      const started = await act('/api/local-workers', body, t('localWorkers.startedNew', { id: body.workerId || t('localWorkers.theWorker') }));
      if (started) form.elements.namedItem('workerId').value = '';
    } finally {
      busy = false;
      for (const control of form.elements) control.disabled = !enabled;
    }
  });

  return {
    setActive(active) {
      clearInterval(timer);
      if (!active) return;
      if (built) table.redraw();
      void refresh();
      timer = setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
    },
  };
}
