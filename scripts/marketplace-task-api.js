const { randomUUID } = require('node:crypto');

const GOOFISH_SEARCH = { workerType: 'collector', strategy: 'goofish_search' };
const GOOFISH_RESOLVE = { workerType: 'resolver', strategy: 'goofish_detail' };
const FACEBOOK_RESOLVE = { workerType: 'resolver', strategy: 'facebook_detail' };

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400, code: 'invalid_task_request' });
}

function requestId(value) {
  if (value == null) return randomUUID();
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw badRequest('Invalid request ID.');
  return value;
}

function checkWorkflow(body) {
  if (body.workflowId != null && body.workflowId !== 'goofish-search-explore') {
    throw badRequest('This task queue currently supports Goofish search.');
  }
}

function createMarketplaceTaskApi({ getStore, getWorker, workerAccess, readJson, writeJson, writeAuthError, buildTask }) {
  return async (request, response, url, access) => {
    const pathname = url.pathname;
    const workerRoute = pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/task-queue(?:\/([^/]+)\/(start|renew|sync|finish|defer))?$/);
    const scheduleToggle = pathname.match(/^\/api\/task-schedules\/([^/]+)$/);
    const taskCancel = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
    if (!workerRoute && !scheduleToggle && !taskCancel && !['/api/tasks', '/api/task-schedules'].includes(pathname)) return false;

    const method = request.method;
    if (workerRoute) {
      const auth = workerAccess(request);
      if (!auth.ok) {
        writeJson(response, 401, { error: auth.error });
        return true;
      }
    } else if (!access.role || (method !== 'GET' && !access.canWrite)) {
      writeAuthError(response, access);
      return true;
    }

    try {
      const body = ['POST', 'PATCH'].includes(method) ? await readJson(request, { maxBytes: 4 * 1024 * 1024 }) : {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Expected a JSON object.');
      if (workerRoute && method === 'POST') {
        const sessionId = decodeURIComponent(workerRoute[1]);
        const worker = await getWorker(sessionId);
        const capabilities = worker && JSON.parse(worker.capabilities_json || '{}');
        const goofish = capabilities?.leasedGoofish === true;
        const facebook = capabilities?.leasedFacebookResolve === true;
        if ((!goofish && !facebook) || worker.ended_at || worker.worker_id !== body.workerId) {
          writeJson(response, 403, { error: { code: 'ineligible_task_worker', message: 'A registered marketplace lease worker is required.' } });
          return true;
        }
        const store = await getStore();
        const action = workerRoute[3];
        if (!action) {
          await store.materializeDue();
          const supported = goofish
            ? (capabilities.leasedGoofishResolve === true ? [GOOFISH_SEARCH, GOOFISH_RESOLVE] : [GOOFISH_SEARCH])
            : [FACEBOOK_RESOLVE];
          const readiness = ['ready', 'blocked', 'draining', 'profile_busy'].includes(body.readiness) ? body.readiness : 'unknown';
          writeJson(response, 200, { attempt: await store.claim({
            sessionId,
            capabilities: supported,
            worker: {
              id: worker.worker_id,
              profileId: goofish ? capabilities.goofishProfileId : capabilities.facebookProfileId,
              readiness,
              marketplace: goofish ? 'goofish' : 'facebook',
              resolving: supported.some((capability) => capability.workerType === 'resolver'),
            },
          }) });
        } else {
          const lease = { sessionId, taskId: decodeURIComponent(workerRoute[2]), leaseId: body.leaseId };
          if (typeof lease.leaseId !== 'string' || !lease.leaseId) throw badRequest('A lease ID is required.');
          const observations = body.observations ?? [];
          if (action === 'finish' && (!Array.isArray(observations) || observations.length > 500)) {
            throw badRequest('Expected at most 500 listing observations.');
          }
          const result = action === 'finish'
            ? await store.finish(lease, {
              result: body.result ?? null,
              error: body.error == null ? null : String(body.error).slice(0, 2048),
              retryable: body.retryable === true,
              observations,
              detail: body.detail ?? null,
              worker,
            })
            : action === 'defer'
              ? await store.defer(lease, { readiness: body.reason === 'draining' ? 'draining' : 'profile_busy' })
              : await store[action](lease);
          writeJson(response, 200, { attempt: result });
        }
        return true;
      }

      if (method === 'GET' && ['/api/tasks', '/api/task-schedules'].includes(pathname)) {
        const store = await getStore();
        writeJson(response, 200, { ...await store.list(), canWrite: access.canWrite });
      } else if (method === 'POST' && pathname === '/api/tasks') {
        checkWorkflow(body);
        const task = buildTask(requestId(body.id), body);
        writeJson(response, 201, { task: await (await getStore()).submit(task) });
      } else if (method === 'POST' && pathname === '/api/task-schedules') {
        checkWorkflow(body);
        const id = requestId(body.id);
        const interval = body.intervalSeconds;
        if (!Number.isSafeInteger(interval) || interval < 60 || interval > 604800) {
          throw badRequest('Schedule interval must be between 60 seconds and one week.');
        }
        const task = buildTask(id, body);
        const store = await getStore();
        const schedule = await store.createSchedule({ id, task, intervalMs: interval * 1000 });
        writeJson(response, 201, { schedule });
      } else if (method === 'PATCH' && scheduleToggle) {
        if (typeof body.enabled !== 'boolean') throw badRequest('Expected an enabled flag.');
        const updated = await (await getStore()).setScheduleEnabled(decodeURIComponent(scheduleToggle[1]), body.enabled);
        writeJson(response, updated ? 200 : 404, { updated });
      } else if (method === 'POST' && taskCancel) {
        const task = await (await getStore()).cancel(decodeURIComponent(taskCancel[1]));
        writeJson(response, task ? 200 : 409, { task });
      } else {
        writeJson(response, 405, { error: 'Unsupported method for this task endpoint.' });
      }
    } catch (error) {
      if (!error.statusCode) throw error;
      if (workerRoute) {
        writeJson(response, error.statusCode, { error: { code: error.code, message: error.message } });
      } else {
        writeJson(response, error.statusCode, { error: error.message, code: error.code });
      }
    }
    return true;
  };
}

module.exports = { createMarketplaceTaskApi };
