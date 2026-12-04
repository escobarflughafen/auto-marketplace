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

function queryLabel(task) {
  if (task?.taskType === 'resolve_backlog_listing') {
    return `Resolve ${task.payload?.listingTitle || task.entityId}`;
  }
  const args = task?.payload?.adapterArgs || [];
  const query = args.indexOf('--query');
  return query >= 0 ? args[query + 1] : task?.payload?.workflowLabel || 'Search';
}

function dateLabel(value) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.valueOf())) return '—';
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function bindTaskQueue({ root, fetchJson, Tabulator }) {
  const form = root.querySelector('form');
  const query = form.elements.namedItem('query');
  const frequency = form.elements.namedItem('frequency');
  const submit = form.querySelector('button');
  const status = root.querySelector('[data-task-status]');
  const readiness = root.querySelector('[data-task-readiness]');
  const scheduleElement = root.querySelector('[data-task-schedules]');
  const taskElement = root.querySelector('[data-task-runs]');
  const facebookReadiness = root.querySelector('[data-facebook-readiness]');
  let inFlight;
  let previous;
  let request;
  let submitting = false;
  let canWrite = false;
  let workers = [];
  let timer;

  function readinessLabel(marketplace, label) {
    const siteWorkers = workers.filter((worker) => (worker.marketplace || 'goofish') === marketplace);
    const ready = siteWorkers.filter((worker) => worker.readiness === 'ready').length;
    const states = new Set(siteWorkers.map((worker) => worker.readiness));
    if (ready) return `${ready} ${label} ${ready === 1 ? 'worker' : 'workers'} ready`;
    if (states.has('unknown')) return `A ${label} worker is available. Sign-in has not been verified.`;
    if (states.has('blocked')) return `A ${label} worker needs sign-in. Work will wait for an available session.`;
    if (states.has('profile_busy')) return `A ${label} Chrome profile is in use. Work will wait for an available worker.`;
    return `No ${label} worker ready. Work will wait in the queue.`;
  }

  function actionButton(cell) {
    const action = cell.getValue();
    if (!canWrite || !action) return '';
    const { label, url, method = 'POST', body } = action;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = label;
    button.addEventListener('click', async () => {
      button.disabled = true;
      status.textContent = '';
      try {
        await fetchJson(url, {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
        });
        if (inFlight) await inFlight;
        await refresh();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  const actionColumn = { title: 'Actions', field: 'action', headerSort: false, minWidth: 145, formatter: actionButton };
  const scheduleColumns = [
    { title: 'Search', field: 'search', minWidth: 150, widthGrow: 2 },
    { title: 'Repeats', field: 'repeats', minWidth: 110, sorter: 'number', formatter: (cell) => `Every ${cell.getValue()} min` },
    { title: 'Next run', field: 'nextRun', minWidth: 145, headerSort: false },
    { title: 'Last run', field: 'lastRun', minWidth: 125 },
    actionColumn,
  ];
  const taskColumns = [
    { title: 'Task', field: 'label', minWidth: 185, widthGrow: 2, formatter: 'textarea' },
    { title: 'Marketplace', field: 'marketplace', minWidth: 125 },
    { title: 'Status', field: 'status', minWidth: 110 },
    { title: 'Worker', field: 'worker', minWidth: 155, formatter: 'textarea' },
    { title: 'Result', field: 'result', minWidth: 145, widthGrow: 2, formatter: 'textarea' },
    actionColumn,
  ];

  function taskTable(element, columns, placeholder) {
    let table;
    let built = false;
    let data;
    return {
      update(rows) {
        data = rows;
        if (built) return table.replaceData(rows);
        if (table) return;
        table = new Tabulator(element, { layout: 'fitColumns', placeholder, columns, index: 'id' });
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

  const scheduleTable = taskTable(scheduleElement, scheduleColumns, 'No Explore schedules yet.');
  const taskRunTable = taskTable(taskElement, taskColumns, 'No queued or recent tasks.');

  function render(payload) {
    canWrite = payload.canWrite === true;
    query.disabled = !canWrite;
    frequency.disabled = !canWrite;
    submit.disabled = submitting || !canWrite;
    scheduleTable.update((payload.schedules || []).map((schedule) => {
      const inProgress = ACTIVE_STATES.has(schedule.latestTask?.status);
      const isDue = Date.parse(schedule.nextRunAt) <= Date.now();
      return {
        id: schedule.id,
        search: queryLabel(schedule.task),
        repeats: schedule.intervalMs / 60_000,
        nextRun: !schedule.enabled ? 'Paused' : isDue
          ? (inProgress ? 'Due after current task' : 'Due now')
          : dateLabel(schedule.nextRunAt),
        lastRun: schedule.latestTask ? TASK_STATES[schedule.latestTask.status] || schedule.latestTask.status : 'No runs yet',
        action: {
          label: schedule.enabled ? 'Pause schedule' : 'Resume schedule',
          url: '/api/task-schedules/' + encodeURIComponent(schedule.id),
          method: 'PATCH',
          body: { enabled: !schedule.enabled },
        },
      };
    }));
    taskRunTable.update((payload.tasks || []).map((run) => {
      const worker = workers.find((entry) => entry.sessionId === run.sessionId);
      const marketplace = run.task.strategy === 'facebook_detail' ? 'Facebook' : 'Goofish';
      return {
        id: run.task.taskId,
        label: queryLabel(run.task),
        marketplace,
        status: TASK_STATES[run.status] || run.status,
        worker: run.status === 'queued'
          ? (run.attempt > 0 ? `Retry after ${dateLabel(run.readyAt)}` : `Next available ${marketplace} worker`)
          : (worker?.workerId || (run.attempt ? `Attempt ${run.attempt}` : '—')),
        result: run.lastError || (Number.isInteger(run.result?.count) ? `${run.result.count} listings` : run.result?.availability || '—'),
        action: ACTIVE_STATES.has(run.status)
          ? { label: 'Cancel task', url: '/api/tasks/' + encodeURIComponent(run.task.taskId) + '/cancel' }
          : null,
      };
    }));
  }

  function refresh() {
    if (inFlight) return inFlight;
    inFlight = fetchJson('/api/tasks').then((payload) => {
        workers = payload.workers || [];
        readiness.textContent = readinessLabel('goofish', 'Goofish');
        facebookReadiness.textContent = readinessLabel('facebook', 'Facebook');
        const signature = JSON.stringify(payload);
        if (signature !== previous) {
          previous = signature;
          render(payload);
        }
      })
      .catch((error) => {
        if (!previous) status.textContent = `Could not load tasks. ${error.message}`;
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  frequency.addEventListener('change', () => {
    submit.textContent = frequency.value ? 'Save schedule' : 'Queue search';
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const words = query.value.trim();
    if (!words || submitting || !canWrite) return;
    const intervalSeconds = Number(frequency.value);
    const signature = JSON.stringify([words, intervalSeconds]);
    if (request?.signature !== signature) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
      request = { id, signature };
    }
    submitting = true;
    submit.disabled = true;
    status.textContent = '';
    try {
      const body = { id: request.id, args: ['--query', words] };
      if (intervalSeconds) body.intervalSeconds = intervalSeconds;
      await fetchJson(intervalSeconds ? '/api/task-schedules' : '/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      request = null;
      status.textContent = intervalSeconds ? 'Schedule saved.' : 'Search queued.';
      if (inFlight) await inFlight;
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submitting = false;
      submit.disabled = !canWrite;
    }
  });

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
