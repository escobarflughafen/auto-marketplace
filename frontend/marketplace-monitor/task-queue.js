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
const STRATEGY_LABELS = {
  ...Object.fromEntries(Object.entries(KINDS).map(([kind, { label }]) => [kind, label])),
  goofish_detail: 'Goofish resolve',
  facebook_detail: 'Facebook resolve',
};
const FREQUENCIES = [
  ['', 'Run once'], ['300', 'Every 5 minutes'], ['900', 'Every 15 minutes'], ['1800', 'Every 30 minutes'],
  ['3600', 'Hourly'], ['21600', 'Every 6 hours'], ['86400', 'Daily'],
];
const OUTCOME_COLORS = { succeeded: 'var(--good)', failed: 'var(--bad)', expired: 'var(--warm)', deferred: 'var(--muted)', cancelled: 'var(--muted)' };
const HOUR = 3_600_000;
const SVG = 'http://www.w3.org/2000/svg';

function strategyOf(task) { return task?.strategy || 'goofish_search'; }
function marketplaceOf(task) { return strategyOf(task).startsWith('facebook') ? 'Facebook' : 'Goofish'; }
function kindLabel(task) { return STRATEGY_LABELS[strategyOf(task)] || strategyOf(task); }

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
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function durationLabel(from, to) {
  const ms = Date.parse(to || new Date().toISOString()) - Date.parse(from);
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

function intervalLabel(ms) {
  const minutes = ms / 60_000;
  if (minutes % 1440 === 0) return minutes === 1440 ? 'Daily' : `Every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? 'Hourly' : `Every ${minutes / 60} h`;
  return `Every ${minutes} min`;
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

export function bindTaskQueue({ root, fetchJson, Tabulator }) {
  const form = root.querySelector('form');
  const kind = form.elements.namedItem('kind');
  const query = form.elements.namedItem('query');
  const queryField = query.closest('label');
  const maxItems = form.elements.namedItem('maxItems');
  const frequency = form.elements.namedItem('frequency');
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
    const spec = KINDS[kind.value] || KINDS.goofish_search;
    queryField.hidden = !spec.needsQuery;
    query.required = spec.needsQuery;
    maxItems.placeholder = `${spec.defaultItems} (default)`;
    maxItems.max = String(spec.maxItems);
    frequency.options[0].disabled = Boolean(editing);   // a schedule cannot become a one-off
    submit.textContent = editing ? 'Save changes' : frequency.value ? 'Save schedule' : 'Queue task';
    cancelEdit.hidden = !editing;
    formTitle.textContent = editing ? `Edit schedule ${editing.ref || ''}`.trim() : 'New task';
    for (const control of [kind, query, maxItems, frequency]) control.disabled = !canWrite;
    submit.disabled = submitting || !canWrite;
  }

  function startEdit(schedule) {
    editing = schedule;
    kind.value = strategyOf(schedule.task) in KINDS ? strategyOf(schedule.task) : 'goofish_search';
    query.value = schedule.task?.payload?.query || (kind.value === 'goofish_search' ? queryLabel(schedule.task) : '');
    const items = maxItemsOf(schedule.task);
    maxItems.value = items && items !== KINDS[kind.value].defaultItems ? String(items) : '';
    const seconds = String(schedule.intervalMs / 1000);
    if (![...frequency.options].some((option) => option.value === seconds)) {
      frequency.append(new Option(intervalLabel(schedule.intervalMs), seconds));
    }
    frequency.value = seconds;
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
    const body = { kind: kind.value };
    if (KINDS[kind.value].needsQuery) body.query = query.value.trim();
    if (maxItems.value) body.maxItems = Number(maxItems.value);
    if (frequency.value) body.intervalSeconds = Number(frequency.value);
    return body;
  }

  // ---------------- tables
  function actionButtons(cell) {
    const actions = cell.getValue();
    if (!canWrite || !actions?.length) return '';
    const box = el('div', 'task-actions');
    for (const action of actions) {
      const button = el('button', action.danger ? 'secondary danger' : 'secondary', action.label);
      button.type = 'button';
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
    { title: 'Kind', field: 'kind', minWidth: 130 },
    { title: 'Search', field: 'search', minWidth: 140, widthGrow: 2 },
    { title: 'Repeats', field: 'repeats', minWidth: 110 },
    { title: 'Next run', field: 'nextRun', minWidth: 140, headerSort: false },
    { title: 'Last run', field: 'lastRun', minWidth: 120 },
    actionColumn,
  ];
  const taskColumns = [
    refColumn,
    { title: 'Task', field: 'label', minWidth: 170, widthGrow: 2, formatter: 'textarea' },
    { title: 'Kind', field: 'kind', minWidth: 130 },
    { title: 'Status', field: 'status', minWidth: 110 },
    { title: 'Worker', field: 'worker', minWidth: 150, formatter: 'textarea' },
    { title: 'Result', field: 'result', minWidth: 140, widthGrow: 2, formatter: 'textarea' },
    { ...actionColumn, widthGrow: 1, minWidth: 120 },
  ];

  function taskTable(element, columns, placeholder, onRowClick) {
    let table;
    let built = false;
    let data;
    return {
      update(rows) {
        data = rows;
        if (built) return table.replaceData(rows);
        if (table) return;
        table = new Tabulator(element, { layout: 'fitColumns', placeholder, columns, index: 'id' });
        if (onRowClick) table.on('rowClick', (_event, row) => onRowClick(row.getData()));
        table.on('tableBuilt', () => {
          built = true;
          element.setAttribute('role', 'table');
          void table.replaceData(data);
        });
      },
      redraw() {
        if (built) table.redraw();
      },
    };
  }

  const scheduleTable = taskTable(scheduleElement, scheduleColumns, 'No schedules yet.');
  const taskRunTable = taskTable(taskElement, taskColumns, 'No queued or recent tasks.', (row) => openDetails(row.id));

  function scheduleRow(schedule) {
    const inProgress = ACTIVE_STATES.has(schedule.latestTask?.status);
    const isDue = Date.parse(schedule.nextRunAt) <= Date.now();
    const name = schedule.label || queryLabel(schedule.task);
    return {
      id: schedule.id,
      ref: schedule.ref || '',
      kind: kindLabel(schedule.task),
      search: KINDS[strategyOf(schedule.task)]?.needsQuery === false ? '—' : name,
      repeats: intervalLabel(schedule.intervalMs),
      nextRun: !schedule.enabled ? 'Paused' : isDue
        ? (inProgress ? 'Due after current task' : 'Due now')
        : dateLabel(schedule.nextRunAt),
      lastRun: schedule.latestTask ? TASK_STATES[schedule.latestTask.status] || schedule.latestTask.status : 'No runs yet',
      actions: [
        ...(inProgress ? [] : [{
          label: 'Run now', url: `/api/task-schedules/${encodeURIComponent(schedule.id)}/run`, done: `${name}: queued now.`,
        }]),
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
    taskRunTable.update((payload.tasks || []).map((run) => {
      const worker = workers.find((entry) => entry.sessionId === run.sessionId);
      const marketplace = marketplaceOf(run.task);
      return {
        id: run.task.taskId,
        ref: run.ref || '',
        label: shorten(run.label || queryLabel(run.task), 90),
        kind: kindLabel(run.task),
        status: TASK_STATES[run.status] || run.status,
        worker: run.status === 'queued'
          ? (run.attempt > 0 ? `Retry after ${dateLabel(run.readyAt)}` : `Next available ${marketplace} worker`)
          : (worker?.workerId || run.workerId || (run.attempt ? `Attempt ${run.attempt}` : '—')),
        result: run.lastError || (Number.isInteger(run.result?.count) ? `${run.result.count} listings` : run.result?.availability || '—'),
        actions: ACTIVE_STATES.has(run.status)
          ? [{ label: 'Cancel task', url: '/api/tasks/' + encodeURIComponent(run.task.taskId) + '/cancel' }]
          : [],
      };
    }));
    renderTimeline(payload);
  }

  // ---------------- timeline: one lane per worker with its runs, and per marketplace the
  // runs the schedules will start next. Click a run to open it, a planned run to edit it.
  function renderTimeline(payload) {
    if (!timelineElement) return;
    const attempts = payload.timeline?.attempts || [];
    const now = Date.now();
    const from = now - 6 * HOUR;
    const to = now + 6 * HOUR;
    const width = Math.max(480, timelineElement.clientWidth || 900);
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
  }

  // ---------------- one task: what it was, its attempts, and the events it produced
  const dialog = el('dialog', 'history-edit-dialog task-details-dialog');
  dialog.setAttribute('aria-label', 'Task details');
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
      ['Status', TASK_STATES[run.status] || run.status],
      ['Created', dateLabel(run.createdAt)],
      ['Schedule', run.scheduleId ? (lastPayload?.schedules || []).find((schedule) => schedule.id === run.scheduleId)?.ref || 'deleted or unknown' : 'none (queued once)'],
      ['Result', run.lastError || (Number.isInteger(run.result?.count) ? `${run.result.count} listings` : run.result?.availability || '—')],
      ['Task ID', run.task.taskId],
    ];
    for (const [term, value] of facts) meta.append(el('dt', '', term), el('dd', '', value));

    const attemptList = el('table', 'task-details-table');
    attemptList.setAttribute('aria-label', 'Attempts');
    attemptList.append(Object.assign(el('thead'), { innerHTML: '<tr><th>#</th><th>Worker</th><th>Started</th><th>Took</th><th>Outcome</th></tr>' }));
    const attemptBody = el('tbody');
    for (const attempt of attempts) {
      const row = el('tr');
      row.append(el('td', '', String(attempt.attempt)), el('td', '', attempt.workerId || attempt.sessionId),
        el('td', '', dateLabel(attempt.startedAt)), el('td', '', durationLabel(attempt.startedAt, attempt.endedAt)),
        el('td', '', attempt.error ? `${attempt.outcome || 'running'}: ${attempt.error}` : attempt.outcome || 'running'));
      attemptBody.append(row);
    }
    if (!attempts.length) attemptBody.append(Object.assign(el('tr'), { innerHTML: '<td colspan="5">No worker has taken it yet.</td>' }));
    attemptList.append(attemptBody);

    const eventList = el('ul', 'task-details-events');
    for (const event of events) {
      const item = el('li');
      const title = event.detail_title || event.card_title || event.listing_id;
      item.append(el('span', 'task-event-type', event.event_type.replace(/_/g, ' ')), ' ',
        listingLink(event.listing_id, title), ' ', el('span', 'process-meta', `${event.detail_price || ''} · ${dateLabel(event.event_at)}`));
      eventList.append(item);
    }
    if (!events.length) eventList.append(el('li', 'process-meta', 'No events yet.'));
    dialog.replaceChildren(head, meta, el('h4', '', `Attempts (${attempts.length})`), attemptList,
      el('h4', '', `Events (${events.length})`), eventList);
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
  frequency.addEventListener('change', syncForm);
  cancelEdit.addEventListener('click', stopEdit);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting || !canWrite) return;
    const body = formBody();
    if (KINDS[body.kind].needsQuery && !body.query) return;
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
        status.textContent = body.intervalSeconds ? 'Schedule saved.' : 'Task queued.';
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
        timer = setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
      }
    },
  };
}
