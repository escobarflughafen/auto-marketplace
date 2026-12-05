const { randomUUID } = require('node:crypto');

const GOOFISH_SEARCH = { workerType: 'collector', strategy: 'goofish_search' };
const GOOFISH_RESOLVE = { workerType: 'resolver', strategy: 'goofish_detail' };
const FACEBOOK_RESOLVE = { workerType: 'resolver', strategy: 'facebook_detail' };
const FACEBOOK_HOMEPAGE = { workerType: 'collector', strategy: 'facebook_homepage' };
const FACEBOOK_SEARCH = { workerType: 'collector', strategy: 'facebook_search' };
// The kinds of work people can queue or schedule from the Tasks page.
const TASK_KINDS = new Set(['goofish_search', 'facebook_homepage', 'facebook_search']);
// An idle worker's claim may wait this long for work (a long poll), so new work starts at once.
const MAX_CLAIM_WAIT_MS = 25_000;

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
    throw badRequest('This task queue supports Goofish search and Facebook homepage and search.');
  }
  if (body.kind != null && !TASK_KINDS.has(body.kind)) throw badRequest('Unknown kind of task.');
}

function intervalMs(body) {
  const interval = body.intervalSeconds;
  if (!Number.isSafeInteger(interval) || interval < 60 || interval > 604800) {
    throw badRequest('Schedule interval must be between 60 seconds and one week.');
  }
  return interval * 1000;
}

function createMarketplaceTaskApi({ getStore, getWorker, workerAccess, readJson, writeJson, writeAuthError, buildTask, listTaskEvents = async () => [] }) {
  return async (request, response, url, access) => {
    const pathname = url.pathname;
    const workerRoute = pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/task-queue(?:\/([^/]+)\/(start|renew|sync|finish|defer))?$/);
    const scheduleToggle = pathname.match(/^\/api\/task-schedules\/([^/]+)$/);
    const scheduleRun = pathname.match(/^\/api\/task-schedules\/([^/]+)\/run$/);
    const taskCancel = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
    const taskRead = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (!workerRoute && !scheduleToggle && !scheduleRun && !taskCancel && !taskRead && !['/api/tasks', '/api/task-schedules'].includes(pathname)) return false;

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
        const facebookCollect = facebook && capabilities.leasedFacebookCollect === true;
        if ((!goofish && !facebook) || worker.ended_at || worker.worker_id !== body.workerId) {
          writeJson(response, 403, { error: { code: 'ineligible_task_worker', message: 'A registered marketplace lease worker is required.' } });
          return true;
        }
        const store = await getStore();
        const action = workerRoute[3];
        if (!action) {
          const publicFacebook = goofish && capabilities.publicFacebookResolve === true;
          let readiness = ['ready', 'blocked', 'draining', 'profile_busy'].includes(body.readiness) ? body.readiness : 'unknown';
          let supported = goofish
            ? [GOOFISH_SEARCH, ...(capabilities.leasedGoofishResolve === true ? [GOOFISH_RESOLVE] : []), ...(publicFacebook ? [FACEBOOK_RESOLVE] : [])]
            : [FACEBOOK_RESOLVE, ...(facebookCollect ? [FACEBOOK_HOMEPAGE, FACEBOOK_SEARCH] : [])];
          // Blocked on its own site (signed out of Goofish), a worker can still open public
          // Facebook listings, so it keeps those.
          let marketplace = goofish ? 'goofish' : 'facebook';
          if (readiness === 'blocked' && publicFacebook) {
            supported = [FACEBOOK_RESOLVE];
            readiness = 'ready';
            marketplace = 'facebook';   // so Goofish tasks preferring it are not held for it
          }
          const claimOnce = async () => {
            await store.materializeDue();
            return store.claim({
              sessionId,
              capabilities: supported,
              worker: {
                id: worker.worker_id,
                profileId: goofish ? capabilities.goofishProfileId : capabilities.facebookProfileId,
                readiness,
                marketplace,
                resolving: supported.some((capability) => capability.workerType === 'resolver'),
              },
            });
          };
          let attempt = await claimOnce();
          let waited = false;
          // Long poll: an idle, ready worker waits here and is answered as soon as there is
          // work for it (or a command, which it reads when this returns).
          const waitMs = Math.min(Math.max(0, Number(body.waitMs) || 0), MAX_CLAIM_WAIT_MS);
          if (!attempt && waitMs > 0 && ['ready', 'unknown'].includes(readiness)) {
            // a worker that hung up (stopping, or its request timed out) must not be handed a task
            let gone = false;
            response.once('close', () => { gone = true; });
            await store.waitForWork(waitMs);
            if (gone) return true;
            attempt = await claimOnce();
            waited = true;
          }
          // waited: the host held this claim, so the worker need not pause before the next
          // (not said for a blocked or draining worker, which should pause as usual)
          writeJson(response, 200, { attempt, waited });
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
        const interval = intervalMs(body);
        const task = buildTask(id, body);
        const store = await getStore();
        const schedule = await store.createSchedule({ id, task, intervalMs: interval });
        writeJson(response, 201, { schedule });
      } else if (method === 'PATCH' && scheduleToggle) {
        const id = decodeURIComponent(scheduleToggle[1]);
        const store = await getStore();
        const editing = body.args != null || body.intervalSeconds != null || body.kind != null;
        if (!editing && typeof body.enabled !== 'boolean') throw badRequest('Expected an enabled flag or new schedule settings.');
        let schedule = null;
        if (editing) {
          checkWorkflow(body);
          schedule = await store.updateSchedule(id, { task: buildTask(id, body), intervalMs: intervalMs(body) });
          if (!schedule) {
            writeJson(response, 404, { error: 'No such schedule.' });
            return true;
          }
        }
        const updated = typeof body.enabled === 'boolean' ? await store.setScheduleEnabled(id, body.enabled) : Boolean(schedule);
        writeJson(response, updated ? 200 : 404, { updated, schedule });
      } else if (method === 'DELETE' && scheduleToggle) {
        const deleted = await (await getStore()).deleteSchedule(decodeURIComponent(scheduleToggle[1]));
        writeJson(response, deleted ? 200 : 404, { deleted });
      } else if (method === 'POST' && scheduleRun) {
        const task = await (await getStore()).runScheduleNow(decodeURIComponent(scheduleRun[1]));
        writeJson(response, task ? 201 : 404, task ? { task } : { error: 'No such schedule.' });
      } else if (method === 'GET' && taskRead) {
        // One task: its progress, its attempts and the events it produced
        const store = await getStore();
        const taskId = decodeURIComponent(taskRead[1]);
        const task = await store.get(taskId);
        if (!task) {
          writeJson(response, 404, { error: 'No such task.' });
        } else if (url.searchParams.get('details') === '1') {
          const [attempts, events] = await Promise.all([store.attempts(taskId), listTaskEvents(taskId)]);
          writeJson(response, 200, { task, attempts, events });
        } else {
          writeJson(response, 200, { task });
        }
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
