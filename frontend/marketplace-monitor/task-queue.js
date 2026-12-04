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
    return `Resolve ${task.payload.listingTitle || task.entityId}`;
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

function cell(row, text) {
  const element = row.insertCell();
  element.textContent = text;
  return element;
}

export function bindTaskQueue({ root, fetchJson }) {
  const form = root.querySelector('form');
  const query = form.elements.namedItem('query');
  const frequency = form.elements.namedItem('frequency');
  const submit = form.querySelector('button');
  const status = root.querySelector('[data-task-status]');
  const readiness = root.querySelector('[data-task-readiness]');
  const schedules = root.querySelector('[data-task-schedules]');
  const tasks = root.querySelector('[data-task-runs]');
  let inFlight;
  let previous;
  let request;
  let submitting = false;
  let canWrite = false;
  let workers = [];
  let timer;

  function setWorkers(nextWorkers) {
    workers = nextWorkers;
    const goofishWorkers = workers.filter((worker) => worker.marketplace !== 'facebook');
    const ready = goofishWorkers.filter((worker) => worker.readiness === 'ready');
    const unknown = goofishWorkers.some((worker) => worker.readiness === 'unknown');
    const blocked = goofishWorkers.some((worker) => worker.readiness === 'blocked');
    const inUse = goofishWorkers.some((worker) => worker.readiness === 'profile_busy');
    readiness.textContent = ready.length
      ? `${ready.length} Goofish ${ready.length === 1 ? 'worker' : 'workers'} ready`
      : unknown ? 'A Goofish worker is available. Sign-in has not been verified.'
        : blocked ? 'A Goofish worker needs sign-in. Work will wait for an available session.'
          : inUse ? 'A Chrome profile is in use. Work will wait for an available worker.'
            : 'No Goofish worker ready. Work will wait in the queue.';
  }

  function actionCell(row, { label, url, method = 'POST', body }) {
    const td = cell(row, '');
    if (!canWrite) return;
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
        button.disabled = false;
      }
    });
    td.append(button);
  }

  function empty(tbody, message, width) {
    const row = tbody.insertRow();
    cell(row, message).colSpan = width;
  }

  function render(payload) {
    canWrite = payload.canWrite === true;
    query.disabled = !canWrite;
    frequency.disabled = !canWrite;
    submit.disabled = submitting || !canWrite;
    schedules.replaceChildren();
    tasks.replaceChildren();
    for (const schedule of payload.schedules || []) {
      const row = schedules.insertRow();
      cell(row, queryLabel(schedule.task));
      cell(row, `Every ${schedule.intervalMs / 60_000} min`);
      const inProgress = ['queued', 'leased', 'running', 'syncing'].includes(schedule.latestTask?.status);
      const isDue = Date.parse(schedule.nextRunAt) <= Date.now();
      cell(row, !schedule.enabled ? 'Paused' : isDue
        ? (inProgress ? 'Due after current task' : 'Due now')
        : dateLabel(schedule.nextRunAt));
      cell(row, schedule.latestTask ? TASK_STATES[schedule.latestTask.status] || schedule.latestTask.status : 'No runs yet');
      actionCell(row, {
        label: schedule.enabled ? 'Pause schedule' : 'Resume schedule',
        url: '/api/task-schedules/' + encodeURIComponent(schedule.id),
        method: 'PATCH',
        body: { enabled: !schedule.enabled },
      });
    }
    if (!schedules.rows.length) empty(schedules, 'No Explore schedules yet.', 5);

    for (const run of payload.tasks || []) {
      const row = tasks.insertRow();
      cell(row, queryLabel(run.task));
      cell(row, TASK_STATES[run.status] || run.status);
      const worker = workers.find((entry) => entry.sessionId === run.sessionId);
      cell(row, run.status === 'queued'
        ? (run.attempt > 0 ? `Retry after ${dateLabel(run.readyAt)}` : 'Next available worker')
        : (worker?.workerId || (run.attempt ? `Attempt ${run.attempt}` : '—')));
      cell(row, run.lastError || (Number.isInteger(run.result?.count) ? `${run.result.count} listings` : run.result?.availability || '—'));
      if (['queued', 'leased', 'running', 'syncing'].includes(run.status)) {
        actionCell(row, { label: 'Cancel task', url: '/api/tasks/' + encodeURIComponent(run.task.taskId) + '/cancel' });
      } else {
        cell(row, '');
      }
    }
    if (!tasks.rows.length) empty(tasks, 'No queued Explore runs yet.', 5);
  }

  function refresh() {
    if (inFlight) return inFlight;
    inFlight = fetchJson('/api/tasks').then((payload) => {
        setWorkers(payload.workers || []);
        const signature = JSON.stringify([payload, workers.map(({ workerId, sessionId }) => [workerId, sessionId])]);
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
        void refresh();
        timer = setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
      }
    },
  };
}
