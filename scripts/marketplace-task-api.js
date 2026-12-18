const { randomUUID } = require('node:crypto');
const { summarizeHostHealth, TASK_KINDS: HEALTH_TASK_KINDS } = require('./marketplace-host-health');
const {
  exportSchedulesYaml,
  parseSchedulesYaml,
  scheduleEntryToApiBody,
  planScheduleDiff,
  scheduleChanges,
  scheduleToEntry,
} = require('./marketplace-schedules-yaml');

const GOOFISH_SEARCH = { workerType: 'collector', strategy: 'goofish_search' };
const GOOFISH_RESOLVE = { workerType: 'resolver', strategy: 'goofish_detail' };
const FACEBOOK_RESOLVE = { workerType: 'resolver', strategy: 'facebook_detail' };
const FACEBOOK_HOMEPAGE = { workerType: 'collector', strategy: 'facebook_homepage' };
const FACEBOOK_SEARCH = { workerType: 'collector', strategy: 'facebook_search' };
const { MAX_CYCLE_OBSERVATIONS } = require('./marketplace-facebook-explorer');
const FACEBOOK_EXPLORE = { workerType: 'collector', strategy: 'facebook_explore' };
// The kinds of work people can queue or schedule from the Tasks page.
const TASK_KINDS = new Set(['goofish_search', 'facebook_homepage', 'facebook_search', 'facebook_explore', 'ebay_search', 'ebay_explore', 'resolve_query']);
// An idle worker's claim may wait this long for work (a long poll), so new work starts at once.
const MAX_CLAIM_WAIT_MS = 25_000;

// Why a resolve failed, as the worker's browser saw it (marketplace-error-codes.js)
const FAILURE_CODES = new Set(['listing_unavailable', 'detail_inaccessible']);
const MAX_EVIDENCE_SCREENSHOT_CHARS = 700_000;   // about 500 KB of JPEG

// The page a failed resolve ended on, kept to its address, title and a small JPEG.
function failureEvidence(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const finalUrl = typeof value.finalUrl === 'string' && /^https?:\/\//i.test(value.finalUrl) ? value.finalUrl.slice(0, 2048) : '';
  const pageTitle = typeof value.pageTitle === 'string' ? value.pageTitle.slice(0, 300) : '';
  const data = value.screenshot?.data;
  const screenshot = typeof data === 'string' && data.length <= MAX_EVIDENCE_SCREENSHOT_CHARS && /^[A-Za-z0-9+/=]+$/.test(data)
    ? { contentType: 'image/jpeg', data }
    : null;
  if (!finalUrl && !pageTitle && !screenshot) return null;
  return { finalUrl, pageTitle, ...(screenshot && { screenshot }) };
}

// "Check now" on one browser: one small real task of each kind it runs, which only that
// browser may take, copied from the last task of that kind that worked (its search, a
// listing it resolved). The results show in its health like any other task. An explore
// cycle is left out: a search tests the same pages at a fraction of the cost.
const HEALTH_CHECK_ITEMS = 10;
async function queueHealthCheck(store, body) {
  const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
  if (!/^[A-Za-z0-9._:-]{1,120}$/.test(profileId)) throw badRequest('A browser profile ID is required.');
  const { hosts } = await store.healthInputs({ days: 2 });
  // one report per site the browser signs in to
  const reports = hosts.filter((entry) => entry.profileId === profileId && (!body.workerId || entry.workerId === body.workerId));
  if (!reports.length) throw Object.assign(new Error('That browser has not reported in the last two days.'), { statusCode: 404 });
  const host = { workerId: reports[0].workerId };
  const strategies = [...new Set(reports.flatMap((entry) => [...entry.capabilities, ...entry.publicCapabilities]))]
    .filter((strategy) => HEALTH_TASK_KINDS[strategy] && !['facebook_explore', 'ebay_explore'].includes(strategy));
  const queued = [];
  const skipped = [];
  for (const strategy of strategies) {
    const model = await store.latestSucceeded(strategy);
    if (!model) { skipped.push({ strategy, reason: 'No recent task of this kind to copy.' }); continue; }
    const { createdAt: _created, ...envelope } = model;
    const payload = { ...envelope.payload };
    for (const key of ['groupId', 'groupLabel', 'batch', 'manualTrigger', 'scheduledFor', 'requestedBy']) delete payload[key];
    if (Number.isInteger(payload.maxItems)) payload.maxItems = Math.min(payload.maxItems, HEALTH_CHECK_ITEMS);
    if (Array.isArray(payload.adapterArgs)) {
      payload.adapterArgs = payload.adapterArgs.map((arg, index, args) => (args[index - 1] === '--max-items' ? String(Math.min(Number(arg) || HEALTH_CHECK_ITEMS, HEALTH_CHECK_ITEMS)) : arg));
    }
    payload.workflowLabel = `Health check: ${HEALTH_TASK_KINDS[strategy].label}`;
    payload.origin = { kind: 'hook', hook: 'health-check', label: `Health check of ${profileId}` };
    const task = await store.submit({ ...envelope, taskId: randomUUID(), payload }, {
      maxAttempts: 1,
      requiredProfile: profileId,
      activeKey: `health-check:${profileId}:${strategy}`,
    });
    queued.push({ strategy, taskId: task.task.taskId, ref: task.ref });
  }
  return { profileId, workerId: host.workerId, queued, skipped };
}

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400, code: 'invalid_task_request' });
}

function requestId(value) {
  if (value == null) return randomUUID();
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw badRequest('Invalid request ID.');
  return value;
}

function normalizeWorkflow(body) {
  if (body.workflowId != null && body.workflowId !== 'goofish-search-explore') {
    throw badRequest('This task queue supports Goofish search, Facebook homepage and search, and eBay search.');
  }
  if (body.marketplace == null && body.operation == null) {
    if (body.kind != null && !TASK_KINDS.has(body.kind)) throw badRequest('Unknown kind of task.');
    return body;
  }
  if (typeof body.marketplace !== 'string' || typeof body.operation !== 'string') {
    throw badRequest('A task needs a marketplace and an operation.');
  }
  const kind = `${body.marketplace}_${body.operation}`;
  if (!TASK_KINDS.has(kind) || (body.kind != null && body.kind !== kind)) {
    throw badRequest('Unsupported marketplace and operation for this task.');
  }
  return { ...body, kind };
}

function scheduledTime(value) {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !/(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    throw badRequest('Enter a schedule time with a time zone.');
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time) || time > Date.UTC(9999, 0, 1)) throw badRequest('Invalid schedule time.');
  return new Date(time).toISOString();
}

function intervalMs(body, start) {
  const duration = body.intervalSeconds * 1000;
  const maximum = Date.UTC(9999, 0, 1) - Math.max(Date.now(), start ? Date.parse(start) : 0);
  if (!Number.isSafeInteger(body.intervalSeconds) || body.intervalSeconds < 1 || duration > maximum) {
    throw badRequest('Enter a positive interval in whole seconds that fits the scheduling calendar.');
  }
  return duration;
}

function normalizeTimeRule(value) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest('Invalid time window policy.');
  }
  const clockRe = /^([01]\d|2[0-3]):([0-5]\d)$/;
  // Support legacy single-window { start, end, utcOffsetMinutes } as a blackout rule.
  const rawMode = value.mode == null ? 'blackout' : String(value.mode).trim().toLowerCase();
  if (!['blackout', 'working'].includes(rawMode)) {
    throw badRequest('Time rule mode must be blackout or working.');
  }
  const rawWindows = Array.isArray(value.windows)
    ? value.windows
    : (value.start != null || value.end != null ? [{ start: value.start, end: value.end }] : []);
  const windows = [];
  for (const entry of rawWindows) {
    if (!entry || typeof entry !== 'object') throw badRequest('Invalid time window entry.');
    const start = typeof entry.start === 'string' ? entry.start.trim() : '';
    const end = typeof entry.end === 'string' ? entry.end.trim() : '';
    if (!start && !end) continue;
    if (!clockRe.test(start) || !clockRe.test(end)) {
      throw badRequest('Enter window start and end times in HH:MM format.');
    }
    if (start === end) {
      throw badRequest('Window start and end times must differ.');
    }
    windows.push({ start, end });
  }
  if (!windows.length) return null;
  if (windows.length > 12) throw badRequest('At most 12 time windows are allowed per policy.');
  const rawOffset = value.utcOffsetMinutes;
  const utcOffsetMinutes = rawOffset == null ? 0 : Number(rawOffset);
  if (!Number.isInteger(utcOffsetMinutes) || utcOffsetMinutes < -720 || utcOffsetMinutes > 840) {
    throw badRequest('Invalid timezone offset.');
  }
  return { mode: rawMode, windows, utcOffsetMinutes };
}

const VALID_READINESS = new Set(['ready', 'unknown', 'blocked', 'draining', 'profile_busy']);

// Derive each host's capabilities from registration. Supports the per-host list and,
// for one release, the legacy flat capability flags from older workers.
function registeredHostsFromCapabilities(capabilities) {
  if (!capabilities || typeof capabilities !== 'object') return [];
  if (Array.isArray(capabilities.hosts) && capabilities.hosts.length > 0) {
    const hosts = [];
    for (const entry of capabilities.hosts) {
      const site = entry?.site === 'goofish' || entry?.site === 'facebook' ? entry.site : '';
      if (!site) continue;
      const kinds = new Set(Array.isArray(entry.jobKinds) ? entry.jobKinds : []);
      const canCollect = kinds.has('collect_search_results');
      const canResolve = kinds.has('resolve_backlog_listing');
      const siteCapabilities = site === 'goofish'
        ? [...(canCollect ? [GOOFISH_SEARCH] : []), ...(canResolve ? [GOOFISH_RESOLVE] : [])]
        : [...(canResolve ? [FACEBOOK_RESOLVE] : []), ...(canCollect ? [FACEBOOK_HOMEPAGE, FACEBOOK_SEARCH, FACEBOOK_EXPLORE] : [])];
      // Facebook listings and searches open signed out, so a profile for any other site can
      // run them in its browser (a Facebook profile already has them as its own work).
      const publicCapabilities = site !== 'facebook'
        ? [...(canResolve ? [FACEBOOK_RESOLVE] : []), ...(canCollect ? [FACEBOOK_SEARCH, FACEBOOK_EXPLORE] : [])]
        : [];
      if (!siteCapabilities.length && !publicCapabilities.length) continue;
      hosts.push({
        profileId: String(entry.profileId || ''),
        site,
        capabilities: siteCapabilities,
        publicCapabilities,
        resolving: canResolve,
      });
    }
    return hosts;
  }
  const hosts = [];
  if (capabilities.leasedGoofish === true) {
    const canResolve = capabilities.leasedGoofishResolve === true;
    const publicFacebook = capabilities.publicFacebookResolve === true;
    hosts.push({
      profileId: String(capabilities.goofishProfileId || ''),
      site: 'goofish',
      capabilities: [GOOFISH_SEARCH, ...(canResolve ? [GOOFISH_RESOLVE] : [])],
      publicCapabilities: publicFacebook ? [FACEBOOK_RESOLVE] : [],
      resolving: canResolve || publicFacebook,
    });
  }
  if (capabilities.leasedFacebookResolve === true) {
    const canCollect = capabilities.leasedFacebookCollect === true;
    hosts.push({
      profileId: String(capabilities.facebookProfileId || ''),
      site: 'facebook',
      capabilities: [FACEBOOK_RESOLVE, ...(canCollect ? [FACEBOOK_HOMEPAGE, FACEBOOK_SEARCH, FACEBOOK_EXPLORE] : [])],
      publicCapabilities: [],
      resolving: true,
    });
  }
  return hosts;
}

function mergeReportedHosts(worker, capabilities, body = {}) {
  const registered = registeredHostsFromCapabilities(capabilities);
  if (!registered.length) return [];
  const reported = Array.isArray(body?.hosts) ? body.hosts : null;
  const fallbackReadiness = VALID_READINESS.has(body?.readiness) ? body.readiness : 'unknown';
  return registered.map((host) => {
    const report = reported
      ? reported.find((entry) => entry && ((host.profileId && entry.profileId === host.profileId)
        || (!host.profileId && entry.site === host.site)))
      : null;
    const readiness = report && VALID_READINESS.has(report.readiness)
      ? report.readiness
      : reported ? 'unknown' : fallbackReadiness;
    const facebookBlocked = report?.siteReadiness?.facebook === 'blocked';
    const publicCapabilities = facebookBlocked
      ? host.publicCapabilities.filter((cap) => !cap.strategy.startsWith('facebook_'))
      : host.publicCapabilities;
    const health = report?.health && typeof report.health === 'object'
      ? report.health
      : report
        ? {
          profileId: report.profileId ?? host.profileId,
          site: report.site ?? host.site,
          state: report.state || '',
          jobs: report.jobs ?? 0,
          launchedAt: report.launchedAt ?? null,
          lastJobAt: report.lastJobAt ?? null,
          lastError: report.lastError ?? null,
          egressStats: report.egressStats ?? null,
          operatorReleasedAt: report.operatorReleasedAt ?? null,
        }
        : {};
    return {
      ...host,
      workerId: worker.worker_id,
      readiness,
      publicCapabilities,
      health,
    };
  });
}

const TASK_STATUS_FILTERS = new Set(['active', 'queued', 'leased', 'running', 'syncing', 'succeeded', 'failed', 'cancelled']);

// checkTask(task, { facts }) -> { errors: [string], facts: [string] }: the server's look at a task
// before it is saved (a KQL query that cannot run is an error; what a query matches is a fact).
// A save passes { facts: false }: it needs the errors alone, not the counting.
function createMarketplaceTaskApi({ getStore, getWorker, workerAccess, readJson, writeJson, writeAuthError, buildTask, listTaskEvents = async () => [], profileNames = () => new Map(), checkTask = async () => ({ errors: [], facts: [] }) }) {
  // a task that would not run is refused with what is wrong
  async function refuseUnrunnable(task) {
    const { errors = [] } = await checkTask(task, { facts: false });
    if (errors.length) throw Object.assign(badRequest(errors.join(' ')), { errors });
  }

  async function reportWorkerHealth(sessionId, body = {}) {
    const worker = await getWorker(sessionId);
    const capabilities = worker && JSON.parse(worker.capabilities_json || '{}');
    const hosts = worker && !worker.ended_at && worker.worker_id === body.workerId
      ? mergeReportedHosts(worker, capabilities, body)
      : [];
    if (!hosts.length) return null;
    const store = await getStore();
    if (body?.releaseOrphaned === true) {
      await store.releaseSessionLeases(sessionId, {
        reason: typeof body.reason === 'string' && body.reason ? body.reason : 'Worker restarted before finishing',
      });
    }
    return store.reportHosts({ sessionId, workerId: worker.worker_id, hosts });
  }

  const handler = async (request, response, url, access) => {
    const pathname = url.pathname;
    const workerHealthRoute = pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/task-queue\/health$/);
    const workerRoute = workerHealthRoute ? null : pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/task-queue(?:\/([^/]+)\/(start|renew|sync|finish|late|defer))?$/);
    const scheduleExport = pathname === '/api/task-schedules/export';
    const scheduleImport = pathname === '/api/task-schedules/import';
    const scheduleToggle = (scheduleExport || scheduleImport) ? null : pathname.match(/^\/api\/task-schedules\/([^/]+)$/);
    const scheduleRun = pathname.match(/^\/api\/task-schedules\/([^/]+)\/run$/);
    const taskCancel = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
    const taskRead = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (!workerHealthRoute && !workerRoute && !scheduleExport && !scheduleImport && !scheduleToggle && !scheduleRun && !taskCancel && !taskRead && !['/api/tasks', '/api/task-schedules', '/api/task-runs', '/api/browser-health', '/api/browser-health/check'].includes(pathname)) return false;

    const method = request.method;
    if (workerHealthRoute || workerRoute) {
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
      if (workerHealthRoute && method === 'POST') {
        const sessionId = decodeURIComponent(workerHealthRoute[1]);
        const worker = await getWorker(sessionId);
        const capabilities = worker && JSON.parse(worker.capabilities_json || '{}');
        const hosts = worker && !worker.ended_at && worker.worker_id === body.workerId
          ? mergeReportedHosts(worker, capabilities, body)
          : [];
        if (!hosts.length) {
          writeJson(response, 403, { error: { code: 'ineligible_task_worker', message: 'A registered marketplace lease worker is required.' } });
          return true;
        }
        const store = await getStore();
        if (body.releaseOrphaned === true) {
          await store.releaseSessionLeases(sessionId, {
            reason: typeof body.reason === 'string' && body.reason ? body.reason : 'Worker restarted before finishing',
          });
        }
        const reported = await store.reportHosts({ sessionId, workerId: worker.worker_id, hosts });
        writeJson(response, 200, { ok: true, hosts: reported });
        return true;
      }
      if (workerRoute && method === 'POST') {
        const sessionId = decodeURIComponent(workerRoute[1]);
        const worker = await getWorker(sessionId);
        const capabilities = worker && JSON.parse(worker.capabilities_json || '{}');
        const hosts = worker && !worker.ended_at && worker.worker_id === body.workerId
          ? mergeReportedHosts(worker, capabilities, body)
          : [];
        if (!hosts.length) {
          writeJson(response, 403, { error: { code: 'ineligible_task_worker', message: 'A registered marketplace lease worker is required.' } });
          return true;
        }
        const store = await getStore();
        const action = workerRoute[3];
        if (!action) {
          const claimOnce = async () => store.claim({
            sessionId,
            worker: { id: worker.worker_id },
            hosts,
            releaseOrphaned: body.releaseOrphaned === true,
          });
          let attempt = await claimOnce();
          let waited = false;
          // Long poll: an idle worker with at least one ready/unknown host waits here and is
          // answered as soon as there is work for it (or a command, which it reads when this returns).
          const waitMs = Math.min(Math.max(0, Number(body.waitMs) || 0), MAX_CLAIM_WAIT_MS);
          const canWait = hosts.some((host) => ['ready', 'unknown'].includes(host.readiness)
            || (host.readiness === 'blocked' && host.publicCapabilities?.length > 0 && host.siteReadiness?.facebook !== 'blocked'));
          if (!attempt && waitMs > 0 && canWait) {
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
          // an explore cycle hands in every distinct listing of all its searches at once
          if (['finish', 'late'].includes(action) && (!Array.isArray(observations) || observations.length > MAX_CYCLE_OBSERVATIONS)) {
            throw badRequest(`Expected at most ${MAX_CYCLE_OBSERVATIONS} listing observations.`);
          }
          // a result handed in after its lease ran out (the host was unreachable): kept, see finishLate
          if (action === 'late') {
            const late = await store.finishLate(lease, {
              result: body.result ?? null,
              error: body.error == null ? null : String(body.error).slice(0, 2048),
              observations,
              detail: body.detail ?? null,
              worker,
            });
            writeJson(response, 200, { attempt: late.task, late: late.late });
            return true;
          }
          const result = action === 'finish'
            ? await store.finish(lease, {
              result: body.result ?? null,
              error: body.error == null ? null : String(body.error).slice(0, 2048),
              // a failure the site itself explained (gone, or not shown), and the page it ended on
              ...(body.error != null && FAILURE_CODES.has(body.errorCode) && { errorCode: body.errorCode }),
              ...(body.error != null && failureEvidence(body.evidence) && { evidence: failureEvidence(body.evidence) }),
              retryable: body.retryable === true,
              observations,
              detail: body.detail ?? null,
              worker,
            })
            : action === 'defer'
              ? await store.defer(lease, {
                readiness: body.reason === 'draining' ? 'draining' : 'profile_busy',
                profileId: typeof body.profileId === 'string' ? body.profileId : '',
              })
              : await store[action](lease);
          writeJson(response, 200, { attempt: result });
        }
        return true;
      }

      if (method === 'GET' && pathname === '/api/task-runs') {
        // one page of the task history, for the Tasks table (search, filters, presets, grouping, sort, pager)
        const params = url.searchParams;
        const status = params.get('status') || '';
        const site = params.get('site') || '';
        const kind = params.get('kind') || '';
        const preset = params.get('preset') || '';
        const since = params.get('since') || '';
        const groupId = params.get('groupId') || '';
        const grouped = params.get('grouped') === '1' || params.get('grouped') === 'true';
        if (status && !TASK_STATUS_FILTERS.has(status)) throw badRequest('Unknown task status.');
        if (site && !/^[a-z]{1,20}$/.test(site)) throw badRequest('Unknown site.');
        if (kind && !/^[a-z]{1,20}$/.test(kind)) throw badRequest('Unknown task kind.');
        if (preset && !['all', 'collections', 'resolves', 'sold_checks', 'attention'].includes(preset)) throw badRequest('Unknown task preset.');
        if (since && !['24h', '7d', '30d', 'all'].includes(since)) throw badRequest('Unknown time window.');
        if (groupId && !/^[a-zA-Z0-9_-]{1,80}$/.test(groupId)) throw badRequest('Invalid group ID.');
        const result = await (await getStore()).queryTasks({
          text: params.get('q') || '', status, site, kind, preset: preset === 'all' ? '' : preset,
          since: since === 'all' ? '' : since, groupId, grouped,
          sort: params.get('sort') || 'createdAt', dir: params.get('dir') || 'desc',
          page: params.get('page') || 1, size: params.get('size') || 25,
        });
        writeJson(response, 200, { ...result, canWrite: access.canWrite });
      } else if (method === 'GET' && pathname === '/api/browser-health') {
        // can each browser do each kind of task, from what its recent tasks did
        const inputs = await (await getStore()).healthInputs();
        const browsers = summarizeHostHealth(inputs, { profileNames: profileNames() });
        writeJson(response, 200, { browsers, checkedAt: new Date().toISOString(), canWrite: access.canWrite });
      } else if (method === 'POST' && pathname === '/api/browser-health/check') {
        writeJson(response, 201, await queueHealthCheck(await getStore(), body));
      } else if (method === 'GET' && ['/api/tasks', '/api/task-schedules'].includes(pathname)) {
        const store = await getStore();
        const timelineFrom = url.searchParams.get('timelineFrom') || undefined;
        const timelineTo = url.searchParams.get('timelineTo') || undefined;
        writeJson(response, 200, { ...await store.list({ timelineFrom, timelineTo }), canWrite: access.canWrite });
      } else if (method === 'POST' && pathname === '/api/tasks') {
        const task = buildTask(requestId(body.id), normalizeWorkflow(body));
        await refuseUnrunnable(task);
        // queued by a person (Tasks page) or a script calling the API
        task.payload.origin = { kind: body.requestedBy === 'web-ui' || task.payload.requestedBy === 'web-ui' ? 'tasks_page' : 'api' };
        const readyAt = scheduledTime(body.runAt);
        if (readyAt) task.payload.scheduledFor = readyAt;
        writeJson(response, 201, { task: await (await getStore()).submit(task, { readyAt }) });
      } else if (method === 'GET' && scheduleExport) {
        const store = await getStore();
        const { schedules = [] } = await store.list();
        const yaml = exportSchedulesYaml(schedules);
        if (url.searchParams.get('format') === 'yaml') {
          response.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8' });
          response.end(yaml);
        } else {
          writeJson(response, 200, { yaml, count: schedules.length });
        }
      } else if (method === 'POST' && scheduleImport) {
        const yamlText = typeof body.yaml === 'string' ? body.yaml : '';
        const dryRun = body.dryRun !== false;
        const prune = body.prune === true;
        const parsed = parseSchedulesYaml(yamlText);
        const errors = [...parsed.errors];
        const prepared = [];
        for (const entry of parsed.schedules) {
          try {
            const apiBody = scheduleEntryToApiBody(entry);
            const id = requestId(apiBody.id);
            const definition = normalizeWorkflow(apiBody);
            const interval = intervalMs(apiBody);
            const task = buildTask(id, definition);
            const { errors: taskErrors = [] } = await checkTask(task, { facts: false });
            if (taskErrors.length) throw new Error(taskErrors.join(' '));
            prepared.push({ entry, id, interval, task });
          } catch (err) {
            errors.push(`${entry.key}: ${err.message}`);
          }
        }
        const store = await getStore();
        const { schedules: existing = [] } = await store.list();
        const plan = planScheduleDiff(existing, parsed.schedules, { prune });
        if (errors.length) {
          writeJson(response, 400, { ok: false, dryRun: true, error: errors.join(' | '), errors, plan });
          return true;
        }
        if (dryRun) {
          writeJson(response, 200, { ok: true, dryRun: true, errors: [], plan });
          return true;
        }
        const byKey = new Map(prepared.map((item) => [item.id, item]));
        let created = 0;
        let updated = 0;
        let pruned = 0;
        for (const item of plan.create) {
          const spec = byKey.get(item.key);
          if (!spec) continue;
          await store.createSchedule({ id: spec.id, task: spec.task, intervalMs: spec.interval });
          if (!spec.entry.enabled) await store.setScheduleEnabled(spec.id, false);
          created += 1;
        }
        for (const item of plan.update) {
          const spec = byKey.get(item.key);
          if (!spec) continue;
          await store.updateSchedule(spec.id, { task: spec.task, intervalMs: spec.interval });
          await store.setScheduleEnabled(spec.id, spec.entry.enabled);
          updated += 1;
        }
        if (prune) {
          for (const item of plan.prune) {
            if (await store.deleteSchedule(item.key)) pruned += 1;
          }
        }
        writeJson(response, 200, { ok: true, dryRun: false, applied: { created, updated, pruned }, plan });
      } else if (method === 'POST' && pathname === '/api/task-schedules') {
        const definition = normalizeWorkflow(body);
        const id = requestId(body.id);
        const firstRunAt = scheduledTime(body.runAt);
        const interval = intervalMs(body, firstRunAt);
        const task = buildTask(id, definition);
        await refuseUnrunnable(task);
        if (firstRunAt) task.payload.scheduledFor = firstRunAt;
        const store = await getStore();
        const schedule = await store.createSchedule({ id, task, intervalMs: interval, firstRunAt });
        writeJson(response, 201, { schedule });
      } else if (method === 'PATCH' && scheduleToggle) {
        const id = decodeURIComponent(scheduleToggle[1]);
        const store = await getStore();
        const editing = ['args', 'intervalSeconds', 'kind', 'marketplace', 'operation', 'runAt'].some((field) => body[field] != null);
        if (!editing && typeof body.enabled !== 'boolean') throw badRequest('Expected an enabled flag or new schedule settings.');
        let schedule = null;
        if (editing && body.dryRun === true) {
          // a check of the edit, nothing saved: what changes, and the server's look at the task
          const { schedules = [] } = await store.list();
          const existing = schedules.find((candidate) => candidate.id === id);
          if (!existing) {
            writeJson(response, 404, { error: 'No such schedule.' });
            return true;
          }
          const nextRunAt = scheduledTime(body.runAt);
          const task = buildTask(id, normalizeWorkflow(body));
          // the stored schedule read the way an edit is built, so defaults it never stored (an
          // area, a cap) are not reported as changes
          let before = existing;
          try {
            const asBody = { ...scheduleEntryToApiBody(scheduleToEntry(existing)), intervalSeconds: Math.round(existing.intervalMs / 1000) };
            before = { ...existing, task: buildTask(id, normalizeWorkflow(asBody)) };
          } catch { /* a schedule the builder cannot read again is compared as stored */ }
          const changes = scheduleChanges(before, { ...existing, task, intervalMs: intervalMs(body, nextRunAt) });
          if (nextRunAt) changes.push({ field: 'nextRun', from: existing.nextRunAt || null, to: nextRunAt });
          const { errors = [], facts = [] } = await checkTask(task);
          writeJson(response, 200, { ok: errors.length === 0, dryRun: true, changes, errors, facts });
          return true;
        }
        if (editing) {
          const nextRunAt = scheduledTime(body.runAt);
          const task = buildTask(id, normalizeWorkflow(body));
          await refuseUnrunnable(task);
          schedule = await store.updateSchedule(id, {
            task,
            intervalMs: intervalMs(body, nextRunAt),
            nextRunAt,
          });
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
      if (workerHealthRoute || workerRoute) {
        writeJson(response, error.statusCode, { error: { code: error.code, message: error.message } });
      } else {
        writeJson(response, error.statusCode, { error: error.message, code: error.code });
      }
    }
    return true;
  };
  handler.reportWorkerHealth = reportWorkerHealth;
  return handler;
}

module.exports = { createMarketplaceTaskApi, normalizeTimeRule, failureEvidence, queueHealthCheck };
