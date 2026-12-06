// Tasks page: queue or schedule work for the task workers (Goofish search, Facebook
// homepage and search), manage the schedules, see each worker's runs on a timeline, and
// open any task to see its attempts and the events it produced.
const ACTIVE_STATES = new Set(['queued', 'leased', 'running', 'syncing']);
const TASK_STATES = {
  queued: 'Queued',
  leased: 'Accepted',
  running: 'Running',
  syncing: 'Saving results',
  succeeded: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};
// What people can queue or schedule from the form.
const KINDS = {
  goofish_search: { label: 'Goofish search', needsQuery: true, defaultItems: 120, maxItems: 500 },
  facebook_homepage: { label: 'Facebook homepage', needsQuery: false, defaultItems: 60, maxItems: 300 },
  facebook_search: { label: 'Facebook search', needsQuery: true, defaultItems: 60, maxItems: 300 },
};
const SITE_LABELS = { facebook: 'Facebook', goofish: 'Goofish' };
const KIND_LABELS = { search: 'Search', homepage: 'Homepage', detail: 'Resolve' };
const INTERVAL_UNITS = [604800, 86400, 3600, 60, 1];
const STRATEGY_LABELS = {
  ...Object.fromEntries(Object.entries(KINDS).map(([kind, { label }]) => [kind, label])),
  goofish_detail: 'Goofish resolve',
  facebook_detail: 'Facebook resolve',
};
const FREQUENCIES = [
  ['', 'Run once'], ['300', 'Every 5 minutes'], ['900', 'Every 15 minutes'], ['1800', 'Every 30 minutes'],
  ['3600', 'Hourly'], ['21600', 'Every 6 hours'], ['86400', 'Daily'], ['604800', 'Weekly'],
  ['custom', 'Custom interval…'],
];
const OUTCOME_COLORS = { succeeded: 'var(--good)', failed: 'var(--bad)', expired: 'var(--warm)', deferred: 'var(--muted)', cancelled: 'var(--muted)' };
const HOUR = 3_600_000;
const SVG = 'http://www.w3.org/2000/svg';

function strategyOf(task) { return task?.strategy || 'goofish_search'; }
function taskSite(task) { return strategyOf(task).split('_')[0]; }
function taskKind(task) { return strategyOf(task).split('_')[1]; }
function marketplaceOf(task) { return SITE_LABELS[taskSite(task)] || taskSite(task); }
function kindLabel(task) { return KIND_LABELS[taskKind(task)] || strategyOf(task); }

function queryLabel(task) {
  if (task?.taskType === 'resolve_backlog_listing') {
    return `Resolve ${task.payload?.listingTitle || task.entityId}`;
  }
  if (task?.payload?.query) return task.payload.query;
  const args = task?.payload?.adapterArgs || [];
  const query = args.indexOf('--query');
  return query >= 0 ? args[query + 1] : task?.payload?.workflowLabel || 'Search';
}

function maxItemsOf(task) {
  if (Number.isInteger(task?.payload?.maxItems)) return task.payload.maxItems;
  const args = task?.payload?.adapterArgs || [];
  const index = args.indexOf('--max-items');
  return index >= 0 ? Number(args[index + 1]) : null;
}

function shorten(text, length) {
  const value = String(text || '');
  return value.length > length ? `${value.slice(0, length - 1)}…` : value;
}

function dateLabel(value) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.valueOf())) return '—';
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
}

function durationLabel(from, to) {
  const ms = Date.parse(to || new Date().toISOString()) - Date.parse(from);
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

function intervalLabel(ms) {
  const seconds = ms / 1000;
  if (seconds === 604800) return 'Weekly';
  if (seconds === 86400) return 'Daily';
  if (seconds === 3600) return 'Hourly';
  const labels = { 604800: 'wk', 86400: 'd', 3600: 'h', 60: 'min', 1: 's' };
  const unit = INTERVAL_UNITS.find((value) => seconds % value === 0) || 1;
  return `Every ${seconds / unit} ${labels[unit]}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function svg(tag, attributes = {}, text) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text != null) node.textContent = text;
  return node;
}

// A link that opens one listing in the dashboard, in a new tab.
function listingLink(listingId, text) {
  const url = new URL('/', location.origin);
  const token = new URLSearchParams(location.search).get('token');
  if (token) url.searchParams.set('token', token);
  url.searchParams.set('q', `listings | where id == "${String(listingId).replace(/["\\]/g, '\\$&')}"`);
  url.searchParams.set('open', listingId);
  const link = el('a', '', text);
  link.href = url.toString();
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}

function taskResultLabel(run, { detailed = false } = {}) {
  if (run.lastError) return run.lastError;
  const res = run.result;
  if (Number.isInteger(res?.count)) {
    const parts = [`${res.count} listings`];
    const hasBreakdown = Number.isInteger(res.newCount) || Number.isInteger(res.updatedCount) || Number.isInteger(res.unchangedCount);
    if (hasBreakdown) {
      const details = [];
      if (Number.isInteger(res.newCount)) details.push(`${res.newCount} new`);
      if (Number.isInteger(res.updatedCount)) details.push(`${res.updatedCount} updated`);
      if (Number.isInteger(res.unchangedCount)) details.push(`${res.unchangedCount} same`);
      if (details.length) parts.push(detailed ? details.join(' · ') : `(${details.join(', ')})`);
    }
    if (detailed && res.stopReason) parts.push(`stop: ${res.stopReason}`);
    return detailed ? parts.join(' · ') : parts.join(' ');
  }
  return res?.availability || '—';
}

function taskLiveLink(profileId, label = 'Go to Live View') {
  const url = new URL('/app/live.html', location.origin);
  const params = new URLSearchParams(location.search);
  const token = params.get('token') || params.get('apiToken');
  if (token) url.searchParams.set('token', token);
  url.searchParams.set('profile', profileId);
  const link = el('a', 'button-link', label);
  link.href = url.toString();
  link.target = '_blank';
  link.rel = 'noopener';
  link.addEventListener('click', (event) => event.stopPropagation());
  return link;
}

export function bindTaskQueue({ root, fetchJson, Tabulator }) {
  const form = root.querySelector('form');
  const kind = form.elements.namedItem('kind');
  const site = form.elements.namedItem('marketplace');
  const query = form.elements.namedItem('query');
  const queryField = query.closest('label');
  const maxItems = form.elements.namedItem('maxItems');
  const frequency = form.elements.namedItem('frequency');
  const intervalValue = form.elements.namedItem('intervalValue');
  const intervalUnit = form.elements.namedItem('intervalUnit');
  const runAt = form.elements.namedItem('runAt');
  const runAtLabel = form.querySelector('[data-run-at-label]');
  const homepage = kind.querySelector('option[value="homepage"]');
  const submit = form.querySelector('button[type="submit"]');
  const cancelEdit = form.querySelector('[data-task-cancel-edit]');
  const formTitle = root.querySelector('[data-task-form-title]');
  const status = root.querySelector('[data-task-status]');
  const readiness = root.querySelector('[data-task-readiness]');
  const facebookReadiness = root.querySelector('[data-facebook-readiness]');
  const scheduleElement = root.querySelector('[data-task-schedules]');
  const taskElement = root.querySelector('[data-task-runs]');
  const timelineElement = root.querySelector('[data-task-timeline]');
  let inFlight;
  let previous;
  let request;
  let submitting = false;
  let canWrite = false;
  let workers = [];
  let lastPayload = null;
  let editing = null;   // the schedule the form is editing
  let timer;

  for (const [value, label] of FREQUENCIES) frequency.append(new Option(label, value));

  function readinessLabel(marketplace, label) {
    const siteWorkers = workers.filter((worker) => (worker.marketplace || 'goofish') === marketplace);
    const ready = siteWorkers.filter((worker) => worker.readiness === 'ready').length;
    const states = new Set(siteWorkers.map((worker) => worker.readiness));
    if (ready) return `${ready} ${label} ${ready === 1 ? 'worker' : 'workers'} ready`;
    if (states.has('busy')) return `The ${label} worker is busy. New work waits for it.`;
    if (states.has('unknown')) return `A ${label} worker is available. Sign-in has not been verified.`;
    if (states.has('blocked')) return `A ${label} worker needs sign-in. Work will wait for an available session.`;
    if (states.has('profile_busy')) return `A ${label} Chrome profile is in use. Work will wait for an available worker.`;
    return `No ${label} worker ready. Work will wait in the queue.`;
  }

  // ---------------- the form: queue once, schedule, or edit a schedule
  function syncForm() {
    homepage.disabled = !KINDS[`${site.value}_homepage`];
    if (homepage.disabled && kind.value === 'homepage') kind.value = 'search';
    const spec = KINDS[`${site.value}_${kind.value}`];
    const custom = frequency.value === 'custom';
    intervalValue.closest('label').hidden = !custom;
    intervalUnit.closest('label').hidden = !custom;
    intervalValue.required = custom;
    intervalValue.disabled = intervalUnit.disabled = !canWrite || !custom;
    runAtLabel.textContent = editing ? 'Next run' : frequency.value ? 'First run' : 'Run at';
    runAt.title = editing ? 'Leave blank to keep the next run time' : 'Leave blank to run as soon as a worker is available';
    queryField.hidden = !spec.needsQuery;
    query.required = spec.needsQuery;
    maxItems.placeholder = `${spec.defaultItems} (default)`;
    maxItems.max = String(spec.maxItems);
    frequency.options[0].disabled = Boolean(editing);   // a schedule cannot become a one-off
    submit.textContent = editing ? 'Save changes' : frequency.value ? 'Save schedule' : 'Queue task';
    cancelEdit.hidden = !editing;
    form.classList.toggle('is-editing', Boolean(editing));
    formTitle.textContent = editing ? `Edit schedule ${editing.ref || ''}`.trim() : 'New task';
    for (const control of [kind, site, query, maxItems, frequency, runAt]) control.disabled = !canWrite;
    submit.disabled = submitting || !canWrite;
  }

  function startEdit(schedule) {
    editing = schedule;
    const strategy = strategyOf(schedule.task) in KINDS ? strategyOf(schedule.task) : 'goofish_search';
    [site.value, kind.value] = strategy.split('_');
    query.value = KINDS[strategy].needsQuery ? queryLabel(schedule.task) : '';
    const items = maxItemsOf(schedule.task);
    maxItems.value = items && items !== KINDS[strategy].defaultItems ? String(items) : '';
    const seconds = schedule.intervalMs / 1000;
    const preset = FREQUENCIES.some(([value]) => value === String(seconds));
    frequency.value = preset ? String(seconds) : 'custom';
    const unit = INTERVAL_UNITS.find((value) => seconds % value === 0) || 1;
    intervalUnit.value = String(unit);
    intervalValue.value = String(seconds / unit);
    runAt.value = '';
    status.textContent = '';
    syncForm();
    form.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    query.focus({ preventScroll: true });
  }

  function stopEdit() {
    editing = null;
    frequency.options[0].disabled = false;   // first, or the reset skips "Run once"
    form.reset();
    syncForm();
  }

  function formBody() {
    const body = { kind: `${site.value}_${kind.value}`, marketplace: site.value, operation: kind.value };
    if (KINDS[body.kind].needsQuery) body.query = query.value.trim();
    if (maxItems.value) body.maxItems = Number(maxItems.value);
    if (frequency.value === 'custom') body.intervalSeconds = Number(intervalValue.value) * Number(intervalUnit.value);
    else if (frequency.value) body.intervalSeconds = Number(frequency.value);
    if (runAt.value) body.runAt = new Date(runAt.value).toISOString();
    return body;
  }

  // ---------------- tables
  function actionButtons(cell) {
    const actions = cell.getValue();
    if (!actions?.length) return '';
    const box = el('div', 'task-actions');
    for (const action of actions) {
      if (action.profileId) {
        box.append(taskLiveLink(action.profileId, action.label));
        continue;
      }
      if (!canWrite) continue;
      const button = el('button', action.danger ? 'secondary danger' : 'secondary', action.label);
      button.type = 'button';
      button.disabled = Boolean(action.disabledReason);
      if (action.disabledReason) button.title = action.disabledReason;
      button.addEventListener('click', async (event) => {
        event.stopPropagation();   // not a row click (which opens the details)
        if (action.run) { action.run(); return; }
        if (action.confirm && !window.confirm(action.confirm)) return;
        button.disabled = true;
        status.textContent = '';
        try {
          await fetchJson(action.url, {
            method: action.method || 'POST',
            headers: { 'content-type': 'application/json' },
            body: action.method === 'DELETE' ? undefined : JSON.stringify(action.body || {}),
          });
          if (action.done) status.textContent = action.done;
          if (inFlight) await inFlight;
          await refresh();
        } catch (error) {
          status.textContent = error.message;
        } finally {
          button.disabled = false;
        }
      });
      box.append(button);
    }
    return box;
  }

  const actionColumn = { title: 'Actions', field: 'actions', headerSort: false, minWidth: 150, widthGrow: 2, formatter: actionButtons };
  const refColumn = { title: 'ID', field: 'ref', minWidth: 100, width: 105, cssClass: 'task-ref' };
  const scheduleColumns = [
    refColumn,
    { title: 'Kind', field: 'kind', minWidth: 110 },
    { title: 'Site', field: 'site', minWidth: 100 },
    { title: 'Search', field: 'search', minWidth: 140, widthGrow: 2 },
    { title: 'Repeats', field: 'repeats', minWidth: 110 },
    { title: 'Configured', field: 'configuredAt', minWidth: 175, formatter: (cell) => dateLabel(cell.getValue()) },
    { title: 'Next run', field: 'nextRun', minWidth: 140, headerSort: false },
    { title: 'Last run', field: 'lastRun', minWidth: 150, formatter: 'textarea' },
    actionColumn,
  ];
  // sorting happens on the server: only these columns sort, the rest show what the page holds
  const taskColumns = [
    { ...refColumn, headerSort: false },
    { title: 'Task', field: 'label', minWidth: 170, widthGrow: 2, formatter: 'textarea', headerSort: false },
    { title: 'Kind', field: 'kind', minWidth: 110 },
    { title: 'Site', field: 'site', minWidth: 100 },
    { title: 'Status', field: 'status', minWidth: 110 },
    { title: 'Queued at', field: 'createdAt', minWidth: 175, formatter: (cell) => dateLabel(cell.getValue()) },
    { title: 'Started', field: 'startedAt', minWidth: 175, formatter: (cell) => dateLabel(cell.getValue()) },
    { title: 'Ended', field: 'endedAt', minWidth: 175, formatter: (cell) => dateLabel(cell.getValue()) },
    { title: 'Worker', field: 'worker', minWidth: 150, formatter: 'textarea', headerSort: false },
    { title: 'Result', field: 'result', minWidth: 140, widthGrow: 2, formatter: 'textarea', headerSort: false },
    { ...actionColumn, widthGrow: 1, minWidth: 120 },
  ];

  function taskTable(element, columns, placeholder, onRowClick) {
    let table;
    let built = false;
    let data;
    let lastSig = '';
    const replacePreservingScroll = (rows) => {
      const sig = JSON.stringify(rows);
      if (sig === lastSig) return Promise.resolve();
      lastSig = sig;
      const holder = element.querySelector('.tabulator-tableholder');
      const scrollTop = holder?.scrollTop || 0;
      const scrollLeft = holder?.scrollLeft || 0;
      const winX = window.scrollX;
      const winY = window.scrollY;
      return Promise.resolve(table.replaceData(rows)).then(() => {
        if (holder) { holder.scrollTop = scrollTop; holder.scrollLeft = scrollLeft; }
        if (window.scrollX !== winX || window.scrollY !== winY) window.scrollTo(winX, winY);
      });
    };
    return {
      update(rows) {
        data = rows;
        if (built) return replacePreservingScroll(rows);
        if (table) return;
        table = new Tabulator(element, { layout: 'fitColumns', placeholder, columns, index: 'id', dataLoader: false });
        if (onRowClick) table.on('rowClick', (_event, row) => onRowClick(row.getData()));
        table.on('tableBuilt', () => {
          built = true;
          element.setAttribute('role', 'table');
          void replacePreservingScroll(data);
        });
      },
      redraw() {
        if (built) table.redraw();
      },
    };
  }

  const scheduleTable = taskTable(scheduleElement, scheduleColumns, 'No schedules yet.');
  const taskRunTable = remoteTaskTable();

  // ---------------- the Tasks table: one page at a time from /api/task-runs, like Listings
  function remoteTaskTable() {
    const filters = root.querySelector('[data-task-run-filters]');
    const count = root.querySelector('[data-task-run-count]');
    const state = { q: '', status: '', site: '', kind: '' };
    let table;
    let built = false;
    let reloading = null;
    let typing;

    async function request(_url, _config, params = {}) {
      const search = new URLSearchParams({ page: String(params.page || 1), size: String(params.size || 25) });
      for (const [name, value] of Object.entries(state)) if (value) search.set(name, value);
      const sorter = (Array.isArray(params.sort) ? params.sort : [])[0];
      if (sorter) { search.set('sort', sorter.field); search.set('dir', sorter.dir === 'asc' ? 'asc' : 'desc'); }
      const payload = await fetchJson(`/api/task-runs?${search}`);
      const filtered = Object.values(state).some(Boolean);
      count.textContent = payload.total
        ? `${payload.total} ${payload.total === 1 ? 'task' : 'tasks'}${filtered ? ' match' : ''} · page ${payload.page} of ${payload.lastPage}`
        : filtered ? 'No tasks match.' : '';
      return { data: (payload.tasks || []).map(runRow), last_page: payload.lastPage, last_row: payload.total };
    }

    function build() {
      if (table) return;
      table = new Tabulator(taskElement, {
        layout: 'fitColumns',
        placeholder: 'No tasks match.',
        columns: taskColumns,
        index: 'id',
        dataLoader: false,
        ajaxURL: '/api/task-runs',
        ajaxRequestFunc: request,
        pagination: true,
        paginationMode: 'remote',
        paginationSize: 25,
        paginationSizeSelector: [25, 50, 100, 200],
        paginationCounter: 'rows',
        sortMode: 'remote',
        columnHeaderSortMulti: false,
        initialSort: [{ column: 'createdAt', dir: 'desc' }],
      });
      table.on('rowClick', (_event, row) => openDetails(row.getData().id));
      table.on('tableBuilt', () => { built = true; taskElement.setAttribute('role', 'table'); });
    }

    // the page in view, again (statuses move while tasks run), keeping the scroll position
    function reload({ first = false } = {}) {
      if (!built) return Promise.resolve();
      if (reloading) return reloading;
      const winX = window.scrollX;
      const winY = window.scrollY;
      reloading = Promise.resolve(table.setPage(first ? 1 : table.getPage() || 1))
        .catch(() => {})
        .then(() => { if (window.scrollX !== winX || window.scrollY !== winY) window.scrollTo(winX, winY); })
        .finally(() => { reloading = null; });
      return reloading;
    }

    function readFilters() {
      const next = {
        q: filters.elements.namedItem('q').value.trim(),
        status: filters.elements.namedItem('status').value,
        site: filters.elements.namedItem('site').value,
        kind: filters.elements.namedItem('kind').value,
      };
      if (JSON.stringify(next) === JSON.stringify(state)) return;
      Object.assign(state, next);
      void reload({ first: true });
    }
    filters.addEventListener('submit', (event) => { event.preventDefault(); clearTimeout(typing); readFilters(); });
    filters.addEventListener('change', () => { clearTimeout(typing); readFilters(); });
    filters.elements.namedItem('q').addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(readFilters, 300); });
    filters.addEventListener('reset', () => { clearTimeout(typing); setTimeout(readFilters, 0); });

    return {
      update() { if (!table) build(); else void reload(); },
      redraw() { if (built) table.redraw(); },
    };
  }

  function runRow(run) {
    const worker = workers.find((entry) => entry.sessionId === run.sessionId);
    const marketplace = marketplaceOf(run.task);
    return {
      id: run.task.taskId,
      ref: run.ref || '',
      label: shorten(run.label || queryLabel(run.task), 90),
      kind: kindLabel(run.task),
      site: marketplace,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      status: TASK_STATES[run.status] || run.status,
      worker: run.status === 'queued'
        ? (run.attempt > 0 ? `Retry after ${dateLabel(run.readyAt)}`
          : Date.parse(run.readyAt) > Date.now() ? `Scheduled for ${dateLabel(run.readyAt)}` : `Next available ${marketplace} worker`)
        : (worker?.workerId || run.workerId || (run.attempt ? `Attempt ${run.attempt}` : '—')),
      result: taskResultLabel(run),
      actions: [
        ...(run.browserProfileId ? [{ profileId: run.browserProfileId }] : []),
        ...(ACTIVE_STATES.has(run.status) && canWrite
          ? [{ label: 'Cancel task', url: '/api/tasks/' + encodeURIComponent(run.task.taskId) + '/cancel' }]
          : []),
      ],
    };
  }

  function scheduleRow(schedule) {
    const currentStatus = schedule.latestTask?.status;
    const inProgress = ACTIVE_STATES.has(currentStatus);
    const waitLabel = currentStatus === 'queued' ? 'Due after queued run' : 'Due after active run';
    const isDue = Date.parse(schedule.nextRunAt) <= Date.now();
    const name = schedule.label || queryLabel(schedule.task);
    const wait = schedule.waitReason;
    let duePrefix = inProgress ? waitLabel : 'Due now';
    if (!inProgress && wait && wait.code !== 'ready') {
      duePrefix = wait.until ? `${wait.text} (until ${dateLabel(wait.until)})` : wait.text;
    }
    return {
      id: schedule.id,
      ref: schedule.ref || '',
      kind: kindLabel(schedule.task),
      site: marketplaceOf(schedule.task),
      search: KINDS[strategyOf(schedule.task)]?.needsQuery === false ? '—' : name,
      repeats: intervalLabel(schedule.intervalMs),
      configuredAt: schedule.task?.createdAt,
      nextRun: !schedule.enabled ? `Paused · ${dateLabel(schedule.nextRunAt)}` : isDue
        ? `${duePrefix} · ${dateLabel(schedule.nextRunAt)}`
        : dateLabel(schedule.nextRunAt),
      lastRun: schedule.latestTask
        ? [TASK_STATES[currentStatus] || currentStatus, dateLabel(schedule.latestTask.endedAt || schedule.latestTask.startedAt || schedule.latestTask.createdAt)].join(' · ')
        : 'No runs yet',
      actions: [
        ...(wait?.profileId && ['needs_sign_in', 'operator_held'].includes(wait.code)
          ? [{ profileId: wait.profileId, label: wait.code === 'needs_sign_in' ? 'Sign in' : 'Open Browser' }]
          : []),
        {
          label: 'Run now', url: `/api/task-schedules/${encodeURIComponent(schedule.id)}/run`, done: `${name}: queued now.`,
          disabledReason: inProgress ? `This schedule already has a ${currentStatus === 'queued' ? 'queued' : 'running'} run.` : '',
        },
        {
          label: schedule.enabled ? 'Pause schedule' : 'Resume schedule',
          url: '/api/task-schedules/' + encodeURIComponent(schedule.id),
          method: 'PATCH',
          body: { enabled: !schedule.enabled },
        },
        { label: 'Edit', run: () => startEdit(schedule) },
        {
          label: 'Delete', danger: true, method: 'DELETE',
          url: '/api/task-schedules/' + encodeURIComponent(schedule.id),
          confirm: `Delete the schedule "${name}"? Its queued run is cancelled; past runs stay in the list.`,
          done: 'Schedule deleted.',
        },
      ],
    };
  }

  function render(payload) {
    canWrite = payload.canWrite === true;
    syncForm();
    scheduleTable.update((payload.schedules || []).map(scheduleRow));
    taskRunTable.update();
    renderTimeline(payload);
  }

  // ---------------- timeline: one lane per worker with its runs, and per marketplace the
  // runs the schedules will start next. Click a run to open it, a planned run to edit it.
  let lastTimelineSig = '';
  function renderTimeline(payload) {
    if (!timelineElement) return;
    const attempts = payload.timeline?.attempts || [];
    const now = Date.now();
    const minuteBucket = Math.floor(now / 60_000);
    const width = Math.max(480, timelineElement.clientWidth || 900);
    const timelineSig = JSON.stringify([
      minuteBucket,
      width,
      workers.map((w) => [w.sessionId, w.workerId, w.marketplace, w.readiness]),
      (payload.schedules || []).map((s) => [s.id, s.enabled, s.nextRunAt, s.intervalMs, s.label]),
      attempts.map((a) => [a.taskId, a.attempt, a.startedAt, a.endedAt, a.outcome, a.workerId]),
    ]);
    if (timelineSig === lastTimelineSig) return;
    lastTimelineSig = timelineSig;
    const prevScrollLeft = timelineElement.scrollLeft || 0;
    const from = now - 6 * HOUR;
    const to = now + 6 * HOUR;
    const labelWidth = 190;
    const laneHeight = 26;
    const x = (ms) => labelWidth + ((Math.min(Math.max(ms, from), to) - from) / (to - from)) * (width - labelWidth - 8);

    // lanes: each worker seen now or in the window (one lane per worker, across its
    // sessions), grouped by marketplace, then one lane per running schedule
    const workerOf = (sessionId, fallback) => workers.find((worker) => worker.sessionId === sessionId)?.workerId || fallback || sessionId;
    const lanes = [];
    for (const marketplace of ['goofish', 'facebook']) {
      const site = marketplace === 'goofish' ? 'Goofish' : 'Facebook';
      const workerIds = new Set();
      for (const worker of workers) {
        if ((worker.marketplace || 'goofish') === marketplace) workerIds.add(worker.workerId);
      }
      for (const attempt of attempts) {
        const attemptSite = attempt.marketplace || (String(attempt.strategy).startsWith('facebook') ? 'facebook' : 'goofish');
        if (attemptSite === marketplace) workerIds.add(workerOf(attempt.sessionId, attempt.workerId));
      }
      for (const workerId of workerIds) lanes.push({ title: `${site} · ${workerId}`, workerId });
      for (const schedule of payload.schedules || []) {
        if (!schedule.enabled || marketplaceOf(schedule.task).toLowerCase() !== marketplace) continue;
        const name = schedule.label || queryLabel(schedule.task);
        lanes.push({ title: `${site} · ${name} (${intervalLabel(schedule.intervalMs).toLowerCase()})`, schedule });
      }
    }
    const height = Math.max(1, lanes.length) * laneHeight + 24;
    const chart = svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'Worker timeline' });
    // hour grid and labels
    for (let hour = Math.ceil(from / HOUR) * HOUR; hour <= to; hour += HOUR) {
      chart.append(svg('line', { x1: x(hour), x2: x(hour), y1: 0, y2: height - 18, class: 'timeline-grid' }));
      chart.append(svg('text', { x: x(hour), y: height - 4, class: 'timeline-tick', 'text-anchor': 'middle' },
        new Date(hour).toLocaleTimeString(undefined, { hour: 'numeric' })));
    }
    if (!lanes.length) {
      chart.append(svg('text', { x: labelWidth, y: 16, class: 'timeline-empty' }, 'No task workers or schedules yet.'));
    }
    lanes.forEach((lane, index) => {
      const top = index * laneHeight;
      chart.append(svg('text', { x: 0, y: top + 17, class: 'timeline-lane' }, lane.title.length > 30 ? `${lane.title.slice(0, 29)}…` : lane.title));
      chart.append(svg('line', { x1: labelWidth, x2: width - 8, y1: top + laneHeight - 0.5, y2: top + laneHeight - 0.5, class: 'timeline-rule' }));
      if (lane.schedule) {
        const { schedule } = lane;
        const first = Math.max(Date.parse(schedule.nextRunAt), now);
        const tip = `${schedule.ref || ''} ${schedule.label || queryLabel(schedule.task)} · ${kindLabel(schedule.task)} · `
          + `${intervalLabel(schedule.intervalMs).toLowerCase()} from ${dateLabel(first)} (click to edit)`;
        const step = x(first + schedule.intervalMs) - x(first);
        const marks = [];
        if (first <= to && step < 6) {
          // too close together to tell apart: one band for "runs every few minutes from here on"
          marks.push(svg('rect', { x: x(first), y: top + 9, width: Math.max(4, x(to) - x(first)), height: laneHeight - 18, rx: 2, class: 'timeline-planned' }));
        } else {
          for (let at = first; at <= to && marks.length < 200; at += schedule.intervalMs) {
            marks.push(svg('rect', { x: x(at) - 2, y: top + 6, width: 4, height: laneHeight - 12, rx: 1, class: 'timeline-planned' }));
          }
        }
        for (const mark of marks) {
          mark.setAttribute('tabindex', '0');
          mark.append(svg('title', {}, tip));
          mark.addEventListener('click', () => { if (canWrite) startEdit(schedule); });
          chart.append(mark);
        }
        return;
      }
      for (const attempt of attempts.filter((entry) => workerOf(entry.sessionId, entry.workerId) === lane.workerId)) {
        const start = Date.parse(attempt.startedAt);
        const end = attempt.endedAt ? Date.parse(attempt.endedAt) : now;
        if (end < from) continue;
        const left = x(start);
        const bar = svg('rect', {
          x: left, y: top + 5, width: Math.max(3, x(end) - left), height: laneHeight - 10, rx: 2,
          fill: attempt.endedAt ? OUTCOME_COLORS[attempt.outcome] || 'var(--muted)' : 'var(--accent)',
          class: 'timeline-run', tabindex: 0,
        });
        bar.append(svg('title', {}, `${attempt.ref} ${attempt.label} · ${STRATEGY_LABELS[attempt.strategy] || attempt.strategy} · `
          + `${attempt.endedAt ? attempt.outcome : 'running'} · ${durationLabel(attempt.startedAt, attempt.endedAt)}`));
        bar.addEventListener('click', () => openDetails(attempt.taskId));
        chart.append(bar);
      }
    });
    chart.append(svg('line', { x1: x(now), x2: x(now), y1: 0, y2: height - 18, class: 'timeline-now' }));
    timelineElement.replaceChildren(chart);
    if (prevScrollLeft) timelineElement.scrollLeft = prevScrollLeft;
  }

  // ---------------- one task: what it was, its attempts, and the events it produced
  const dialog = el('dialog', 'history-edit-dialog task-details-dialog');
  dialog.setAttribute('aria-label', 'Task details');
  let downOutsideDialog = false;
  const outsideDialog = (event) => {
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right
      || event.clientY < rect.top || event.clientY > rect.bottom;
  };
  dialog.addEventListener('pointerdown', (event) => {
    downOutsideDialog = event.target === dialog && outsideDialog(event);
  });
  dialog.addEventListener('click', (event) => {
    const shouldClose = downOutsideDialog && event.target === dialog && outsideDialog(event);
    downOutsideDialog = false;
    if (shouldClose && dialog.open) dialog.close();
  });
  root.append(dialog);

  async function openDetails(taskId) {
    dialog.replaceChildren(el('p', 'process-meta', 'Loading task…'));
    if (!dialog.open) dialog.showModal();
    let details;
    try {
      details = await fetchJson(`/api/tasks/${encodeURIComponent(taskId)}?details=1`);
    } catch (error) {
      dialog.replaceChildren(el('p', 'process-meta', `Could not load the task. ${error.message}`), closeButton());
      return;
    }
    const { task: run, attempts = [], events = [] } = details;
    const head = el('div', 'task-details-head');
    head.append(el('h3', '', `${run.ref || ''} ${shorten(run.label || queryLabel(run.task), 100)}`.trim()), closeButton());
    const meta = el('dl', 'task-details-meta');
    const facts = [
      ['Kind', kindLabel(run.task)],
      ['Site', marketplaceOf(run.task)],
      ['Status', TASK_STATES[run.status] || run.status],
      ['Queued at', dateLabel(run.createdAt)],
      ...(run.status === 'queued' && Date.parse(run.readyAt) > Date.parse(run.createdAt) ? [['Available at', dateLabel(run.readyAt)]] : []),
      ['Started', dateLabel(run.startedAt)],
      ['Ended', dateLabel(run.endedAt)],
      ['Schedule', run.scheduleId ? (lastPayload?.schedules || []).find((schedule) => schedule.id === run.scheduleId)?.ref || 'deleted or unknown' : 'none (queued once)'],
      ['Result', taskResultLabel(run, { detailed: true })],
      ['Task ID', run.task.taskId],
    ];
    for (const [term, value] of facts) meta.append(el('dt', '', term), el('dd', '', value));
    if (run.browserProfileId) {
      const browser = el('dd');
      browser.append(taskLiveLink(run.browserProfileId));
      meta.append(el('dt', '', 'Browser'), browser);
    }

    const attemptList = el('table', 'task-details-table');
    attemptList.setAttribute('aria-label', 'Attempts');
    attemptList.append(Object.assign(el('thead'), { innerHTML: '<tr><th>#</th><th>Worker</th><th>Started</th><th>Ended</th><th>Took</th><th>Outcome</th></tr>' }));
    const attemptBody = el('tbody');
    for (const attempt of attempts) {
      const row = el('tr');
      row.append(el('td', '', String(attempt.attempt)), el('td', '', attempt.workerId || attempt.sessionId),
        el('td', '', dateLabel(attempt.startedAt)), el('td', '', dateLabel(attempt.endedAt)), el('td', '', durationLabel(attempt.startedAt, attempt.endedAt)),
        el('td', '', attempt.error ? `${attempt.outcome || 'running'}: ${attempt.error}` : attempt.outcome || 'running'));
      attemptBody.append(row);
    }
    if (!attempts.length) attemptBody.append(Object.assign(el('tr'), { innerHTML: '<td colspan="6">No worker has taken it yet.</td>' }));
    attemptList.append(attemptBody);

    dialog.replaceChildren(head, meta, el('h4', '', `Attempts (${attempts.length})`), attemptList,
      el('h4', '', `Events (${events.length}${events.length >= 1000 ? ', the latest 1000' : ''})`), ...pagedEvents(events));
  }

  function eventOutcomeKey(event) {
    const raw = String(event?.outcome || event?.status || '').trim().toLowerCase();
    if (raw === 'new') return 'new';
    if (raw === 'existing_updated' || raw === 'updated') return 'updated';
    if (raw === 'existing_same' || raw === 'same') return 'same';
    return '';
  }

  // The events of one task, a page at a time, narrowed by type, outcome, or words in the listing.
  const EVENT_PAGE_SIZES = [25, 50, 100];
  function pagedEvents(events) {
    const list = el('ul', 'task-details-events');
    if (!events.length) {
      list.append(el('li', 'process-meta', 'No events yet.'));
      return [list];
    }
    const bar = el('div', 'task-details-pager');
    const search = Object.assign(el('input', 'task-details-search'), { type: 'search', placeholder: 'Find a listing', ariaLabel: 'Find a listing' });
    const type = el('select');
    type.setAttribute('aria-label', 'Event type');
    type.append(new Option('All events', ''));
    const counts = new Map();
    const outcomeCounts = { new: 0, updated: 0, same: 0 };
    for (const event of events) {
      counts.set(event.event_type, (counts.get(event.event_type) || 0) + 1);
      const key = eventOutcomeKey(event);
      if (key) outcomeCounts[key] += 1;
    }
    for (const [name, n] of [...counts].sort()) type.append(new Option(`${name.replace(/_/g, ' ')} (${n})`, name));
    const hasOutcomes = outcomeCounts.new + outcomeCounts.updated + outcomeCounts.same > 0;
    const outcomeFilter = el('select');
    outcomeFilter.setAttribute('aria-label', 'Listing outcome');
    outcomeFilter.append(new Option('All outcomes', ''));
    if (outcomeCounts.new) outcomeFilter.append(new Option(`New (${outcomeCounts.new})`, 'new'));
    if (outcomeCounts.updated) outcomeFilter.append(new Option(`Updated (${outcomeCounts.updated})`, 'updated'));
    if (outcomeCounts.same) outcomeFilter.append(new Option(`Same (${outcomeCounts.same})`, 'same'));
    outcomeFilter.hidden = !hasOutcomes;
    const size = el('select');
    size.setAttribute('aria-label', 'Events per page');
    for (const n of EVENT_PAGE_SIZES) size.append(new Option(`${n} per page`, String(n)));
    const previous = Object.assign(el('button', 'secondary', '‹ Previous'), { type: 'button' });
    const next = Object.assign(el('button', 'secondary', 'Next ›'), { type: 'button' });
    const where = el('span', 'process-meta');
    where.setAttribute('role', 'status');
    bar.append(search, type, outcomeFilter, size, previous, where, next);
    let page = 1;

    function matching() {
      const words = search.value.trim().toLowerCase();
      return events.filter((event) => (!type.value || event.event_type === type.value)
        && (!outcomeFilter.value || eventOutcomeKey(event) === outcomeFilter.value)
        && (!words || [event.detail_title, event.card_title, event.listing_id, event.detail_price]
          .some((value) => String(value || '').toLowerCase().includes(words))));
    }
    function draw() {
      const rows = matching();
      const per = Number(size.value);
      const pages = Math.max(1, Math.ceil(rows.length / per));
      page = Math.min(Math.max(1, page), pages);
      list.replaceChildren();
      for (const event of rows.slice((page - 1) * per, page * per)) {
        const item = el('li');
        const title = event.detail_title || event.card_title || event.listing_id;
        const outcome = eventOutcomeKey(event);
        item.append(el('span', 'task-event-type', event.event_type.replace(/_/g, ' ')), ' ');
        if (outcome) item.append(el('span', `task-event-outcome task-event-outcome-${outcome}`, outcome), ' ');
        item.append(listingLink(event.listing_id, title), ' ', el('span', 'process-meta', `${event.detail_price || ''} · ${dateLabel(event.event_at)}`));
        list.append(item);
      }
      if (!rows.length) list.append(el('li', 'process-meta', 'No events match.'));
      const first = rows.length ? (page - 1) * per + 1 : 0;
      where.textContent = `${first}–${Math.min(page * per, rows.length)} of ${rows.length} · page ${page} of ${pages}`;
      previous.disabled = page <= 1;
      next.disabled = page >= pages;
      bar.hidden = events.length <= EVENT_PAGE_SIZES[0] && !hasOutcomes && !search.value && !type.value && !outcomeFilter.value;
    }
    previous.addEventListener('click', () => { page -= 1; draw(); list.scrollIntoView({ block: 'nearest' }); });
    next.addEventListener('click', () => { page += 1; draw(); list.scrollIntoView({ block: 'nearest' }); });
    search.addEventListener('input', () => { page = 1; draw(); });
    type.addEventListener('change', () => { page = 1; draw(); });
    outcomeFilter.addEventListener('change', () => { page = 1; draw(); });
    size.addEventListener('change', () => { page = 1; draw(); });
    draw();
    return [bar, list];
  }

  function closeButton() {
    const button = el('button', 'secondary', 'Close');
    button.type = 'button';
    button.addEventListener('click', () => dialog.close());
    return button;
  }

  // ---------------- loading
  function refresh() {
    if (inFlight) return inFlight;
    inFlight = fetchJson('/api/tasks').then((payload) => {
      workers = payload.workers || [];
      readiness.textContent = readinessLabel('goofish', 'Goofish');
      facebookReadiness.textContent = readinessLabel('facebook', 'Facebook');
      lastPayload = payload;
      const signature = JSON.stringify(payload);
      if (signature !== previous) {
        previous = signature;
        render(payload);
      } else {
        renderTimeline(payload);   // the clock moves even when nothing else does
      }
    })
      .catch((error) => {
        if (!previous) status.textContent = `Could not load tasks. ${error.message}`;
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  kind.addEventListener('change', syncForm);
  site.addEventListener('change', syncForm);
  frequency.addEventListener('change', syncForm);
  cancelEdit.addEventListener('click', stopEdit);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting || !canWrite) return;
    const body = formBody();
    if (KINDS[body.kind].needsQuery && !body.query) return;
    if (frequency.value && (!Number.isSafeInteger(body.intervalSeconds) || body.intervalSeconds < 1)) {
      status.textContent = 'Enter a positive repeat interval in whole seconds.';
      return;
    }
    submitting = true;
    submit.disabled = true;
    status.textContent = '';
    try {
      if (editing) {
        await fetchJson('/api/task-schedules/' + encodeURIComponent(editing.id), {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        status.textContent = 'Schedule updated.';
        stopEdit();
      } else {
        // the same request ID while the form is unchanged, so a double submit queues once
        const signature = JSON.stringify(body);
        if (request?.signature !== signature) {
          const bytes = crypto.getRandomValues(new Uint8Array(16));
          request = { id: Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''), signature };
        }
        await fetchJson(body.intervalSeconds ? '/api/task-schedules' : '/api/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: request.id, ...body }),
        });
        request = null;
        status.textContent = body.intervalSeconds ? 'Schedule saved.' : body.runAt ? 'Task scheduled.' : 'Task queued.';
      }
      if (inFlight) await inFlight;
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submitting = false;
      submit.disabled = !canWrite;
    }
  });
  window.addEventListener('resize', () => { if (lastPayload) renderTimeline(lastPayload); });
  syncForm();

  return {
    setActive(active) {
      clearInterval(timer);
      if (active) {
        scheduleTable.redraw();
        taskRunTable.redraw();
        void refresh();
        timer = setInterval(() => {
          if (!document.hidden && root.closest('.panel')?.classList.contains('active')) void refresh();
        }, 5000);
      }
    },
  };
}
