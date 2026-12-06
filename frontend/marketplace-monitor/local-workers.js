// Workers page: start a task worker on this machine with chosen browser profiles, see the
// ones running, end them, and read their recent output. A started worker registers with the
// dashboard like any other, so it also appears in Remote Worker Health below and takes tasks.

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
  root.innerHTML = '<div class="process-header"><div><div class="label">Local workers</div>'
    + '<div class="process-meta">Task workers on this machine. Start one with a Goofish and/or Facebook browser profile; it registers below and takes tasks for those sites. End finishes or hands back its current task and closes its browsers.</div></div></div>'
    + '<form class="local-worker-form" data-local-form>'
    + '<label class="settings-field">Name<input type="text" name="workerId" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}" placeholder="automatic (local-worker-01)" autocomplete="off"></label>'
    + '<label class="settings-field">Goofish profile<select name="goofishProfile"></select></label>'
    + '<label class="settings-field">Facebook profile<select name="facebookProfile"></select></label>'
    + '<button type="submit">Start worker</button>'
    + '</form>'
    + '<p class="process-meta" data-local-status role="status"></p>'
    + '<div class="utility-table" data-local-table aria-label="Local workers"></div>'
    + '<div data-local-log hidden><div class="process-header"><strong data-local-log-title></strong>'
    + '<button type="button" class="secondary" data-local-log-close>Close</button></div><pre class="local-worker-log" data-local-log-text></pre></div>';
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
      const end = el('button', 'secondary danger', worker.stopping ? 'Ending…' : 'End worker');
      end.type = 'button';
      end.disabled = worker.stopping;
      end.addEventListener('click', (event) => {
        event.stopPropagation();
        if (!window.confirm(`End ${worker.id}? It finishes or hands back its current task, then closes its browsers.`)) return;
        end.disabled = true;
        void act(`/api/local-workers/${encodeURIComponent(worker.id)}/stop`, {}, `${worker.id} is ending.`);
      });
      box.append(end);
    }
    if (canWrite && !worker.running) {
      const again = el('button', 'secondary', 'Start again');
      again.type = 'button';
      again.addEventListener('click', (event) => {
        event.stopPropagation();
        void act('/api/local-workers', { workerId: worker.id, goofishProfile: worker.goofishProfile, facebookProfile: worker.facebookProfile }, `${worker.id} started.`);
      });
      const remove = el('button', 'secondary', 'Remove');
      remove.type = 'button';
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        void act(`/api/local-workers/${encodeURIComponent(worker.id)}/remove`, {}, `${worker.id} removed from the list.`);
      });
      box.append(again, remove);
    }
    if (canWrite) {
      const output = el('button', 'secondary', 'Output');
      output.type = 'button';
      output.addEventListener('click', (event) => { event.stopPropagation(); void showLog(worker.id); });
      box.append(output);
    }
    return box;
  }

  const columns = [
    { title: 'Worker', field: 'id', minWidth: 140, widthGrow: 2 },
    { title: 'State', field: 'state', minWidth: 100 },
    { title: 'Goofish profile', field: 'goofishProfile', minWidth: 140, formatter: (cell) => cell.getValue() || '—' },
    { title: 'Facebook profile', field: 'facebookProfile', minWidth: 140, formatter: (cell) => cell.getValue() || '—' },
    { title: 'Started', field: 'started', minWidth: 130 },
    { title: 'Up for', field: 'uptime', minWidth: 80, headerSort: false },
    { title: 'Actions', field: 'actions', minWidth: 220, widthGrow: 2, headerSort: false, formatter: actions },
  ];

  function render(payload) {
    canWrite = payload.canWrite === true;
    enabled = payload.enabled === true;
    const profiles = payload.profiles || [];
    const profileSig = JSON.stringify(profiles);
    if (profileSig !== lastProfiles) {
      lastProfiles = profileSig;
      for (const [name, guess] of [['goofishProfile', /goofish/i], ['facebookProfile', /facebook/i]]) {
        const select = form.elements.namedItem(name);
        const kept = select.value;
        select.replaceChildren(new Option('None', ''));
        for (const profile of profiles) select.append(new Option(profile, profile));
        select.value = profiles.includes(kept) ? kept : '';
        if (!select.value && !kept) select.value = profiles.find((profile) => guess.test(profile)) || '';
      }
    }
    form.hidden = !canWrite;
    for (const control of form.elements) control.disabled = !enabled || busy;
    if (!canWrite) status.textContent = 'Sign in with the admin link to start or end workers.';
    else if (!enabled) status.textContent = 'Starting workers here needs a worker token: run the dashboard with MARKETPLACE_REMOTE_WORKER_TOKEN set.';
    rows = (payload.workers || []).map((worker) => ({
      ...worker,
      state: worker.stopping ? 'Ending' : worker.running ? 'Running' : 'Ended',
      started: timeLabel(worker.startedAt),
      uptime: worker.running ? since(worker.startedAt) : '—',
    }));
    const sig = JSON.stringify([canWrite, rows.map(({ uptime, ...rest }) => rest)]);
    if (!table) {
      table = new Tabulator(tableElement, { layout: 'fitColumns', placeholder: 'No local workers yet.', columns, index: 'id', data: rows });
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
    logTitle.textContent = `Output of ${id} (latest lines)`;
    logBox.hidden = false;
    try {
      const { log } = await fetchJson(`/api/local-workers/${encodeURIComponent(id)}/log`);
      if (logFor !== id) return;
      logText.textContent = log || '(nothing yet)';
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
      status.textContent = `Could not load local workers. ${error.message}`;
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
      const started = await act('/api/local-workers', body, `${body.workerId || 'The worker'} started. It appears in Remote Worker Health once it registers.`);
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
