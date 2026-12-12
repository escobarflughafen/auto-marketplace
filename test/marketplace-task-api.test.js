const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const { createServer } = require('../scripts/serve-marketplace-homepage');

test('saved Goofish schedule can be claimed after host restart and completes through the lease API', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-task-api-'));
  let server;
  let base;
  async function start() {
    server = createServer({
      dbPath: path.join(dir, 'marketplace.db'),
      adminToken: 'admin',
      readOnlyToken: 'reader',
      workerToken: 'worker',
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
  }
  async function close() {
    if (server?.listening) await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
  t.after(async () => {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function request(route, token, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(base + route, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  await start();
  const spec = { id: 'pentax', args: ['--query', 'Pentax 67', '--max-pages', '2'], intervalSeconds: 300 };
  assert.equal((await request('/api/task-schedules', 'reader', spec)).status, 403);
  assert.equal((await request('/api/task-schedules', 'admin', { ...spec, args: ['--query', 'Pentax', '--browser-mode', 'gui'] })).status, 400);
  assert.equal((await request('/api/task-schedules', 'admin', spec)).status, 201);
  assert.equal((await request('/api/task-schedules', 'admin', spec)).status, 201);
  assert.equal((await request('/api/task-schedules', 'admin', { ...spec, intervalSeconds: 600 })).status, 409);
  await close();
  await start();

  async function register(workerId, capable) {
    const { body, status } = await request('/api/v2/remote-workers/sessions', 'worker', {
      workerId, workerType: 'worker_endpoint', strategy: 'endpoint', capabilities: { leasedGoofish: capable },
    });
    assert.equal(status, 201);
    return `/api/v2/remote-workers/sessions/${body.sessionId}/task-queue`;
  }
  const incompatible = await register('incompatible', false);
  assert.equal((await request(incompatible, 'worker', { workerId: 'incompatible' })).status, 403);
  const one = await register('one', true);
  const two = await register('two', true);
  assert.equal((await request(one, 'admin', { workerId: 'one' })).status, 401);
  const results = await Promise.all([
    request(one, 'worker', { workerId: 'one' }), request(two, 'worker', { workerId: 'two' }),
  ]);
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.equal(results.filter(({ body }) => body.attempt).length, 1);
  const winner = results.findIndex(({ body }) => body.attempt);
  const { attempt } = results[winner].body;
  assert.equal(attempt.scheduleId, 'pentax');
  assert.deepEqual(attempt.task.payload.adapterArgs, [...spec.args, '--max-items', '120']);
  const route = (winner ? two : one) + '/' + attempt.task.taskId;
  const lease = { workerId: winner ? 'two' : 'one', leaseId: attempt.leaseId };
  assert.equal((await request(route + '/finish', 'worker', lease)).status, 409);
  assert.equal((await request(route + '/start', 'worker', lease)).status, 200);
  assert.equal((await request(route + '/renew', 'worker', lease)).status, 200);
  assert.equal((await request(route + '/sync', 'worker', lease)).status, 200);
  assert.equal((await request(route + '/finish', 'worker', { ...lease, result: { count: 30 } })).status, 200);
  const { body: view } = await request('/api/tasks', 'reader');
  assert.equal(view.schedules.length, 1);
  assert.equal(view.tasks.length, 1);
  assert.equal(view.tasks[0].status, 'succeeded');
  assert.equal(view.tasks[0].result.count, 30);
  assert.ok(Date.parse(view.tasks[0].startedAt) <= Date.parse(view.tasks[0].endedAt));
  assert.equal(view.schedules[0].latestTask.endedAt, view.tasks[0].endedAt);
  const { body: followed, status } = await request(`/api/tasks/${encodeURIComponent(attempt.task.taskId)}`, 'reader');
  assert.equal(status, 200, 'a reader can follow one task');
  assert.equal(followed.task.status, 'succeeded');
  assert.equal(followed.task.task.taskId, attempt.task.taskId);
  assert.equal((await request('/api/tasks/no-such-task', 'reader')).status, 404);

  const future = new Date(Date.now() + 86_400_000).toISOString();
  const later = new Date(Date.now() + 172_800_000).toISOString();
  const definition = { marketplace: 'goofish', operation: 'search', query: 'Later' };
  const oneOff = await request('/api/tasks', 'admin', { ...definition, id: 'later', runAt: future });
  assert.equal(oneOff.status, 201);
  assert.equal(oneOff.body.task.readyAt, future);
  assert.equal((await request('/api/tasks', 'admin', { ...definition, id: 'later', runAt: later })).status, 409);
  const custom = await request('/api/task-schedules', 'admin', { ...definition, id: 'custom', intervalSeconds: 1209600, runAt: future });
  assert.equal(custom.status, 201);
  assert.equal(custom.body.schedule.nextRunAt, future);
  assert.equal(custom.body.schedule.intervalMs, 1209600000);
  const moved = await request('/api/task-schedules/custom', 'admin', { ...definition, intervalSeconds: 91, runAt: later }, 'PATCH');
  assert.equal(moved.status, 200);
  assert.equal(moved.body.schedule.nextRunAt, later);
  assert.equal(moved.body.schedule.intervalMs, 91000);
  assert.equal((await request('/api/task-schedules', 'admin', { ...definition, intervalSeconds: 0 })).status, 400);
  assert.equal((await request('/api/tasks', 'admin', { ...definition, runAt: '2030-06-01T10:15' })).status, 400);
});

test('Facebook feed and search tasks reach a Facebook worker at once and their listings and events are kept', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-task-api-fb-'));
  const server = createServer({ dbPath: path.join(dir, 'marketplace.db'), adminToken: 'admin', readOnlyToken: 'reader', workerToken: 'worker' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function request(route, token, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(base + route, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  assert.equal((await request('/api/tasks', 'admin', { kind: 'facebook_search' })).status, 400, 'a search needs keywords');
  assert.equal((await request('/api/tasks', 'admin', { kind: 'facebook_homepage', maxItems: 5000 })).status, 400);
  assert.equal((await request('/api/tasks', 'admin', { kind: 'ebay_search' })).status, 400, 'an eBay search needs keywords');
  assert.equal((await request('/api/tasks', 'admin', { kind: 'ebay_search', query: 'x', maxItems: 5000 })).status, 400, 'at most 200 eBay listings');
  assert.equal((await request('/api/tasks', 'admin', { kind: 'unknown_search', query: 'x' })).status, 400);
  assert.equal((await request('/api/tasks', 'admin', { marketplace: 'facebook', operation: 'search', kind: 'goofish_search', query: 'x' })).status, 400);
  const goofish = await request('/api/tasks', 'admin', { marketplace: 'goofish', operation: 'search', query: 'Pentax 67', maxItems: 20 });
  assert.equal(goofish.status, 201);
  assert.equal(goofish.body.task.task.strategy, 'goofish_search');
  assert.equal(goofish.body.task.task.taskType, 'collect_search_results');

  const { body: registered } = await request('/api/v2/remote-workers/sessions', 'worker', {
    workerId: 'fb', workerType: 'worker_endpoint', strategy: 'endpoint',
    capabilities: { leasedFacebookResolve: true, leasedFacebookCollect: true, facebookProfileId: 'fb-profile' },
  });
  const queue = `/api/v2/remote-workers/sessions/${registered.sessionId}/task-queue`;

  // an idle worker's claim is held until work arrives
  const started = Date.now();
  const claiming = request(queue, 'worker', { workerId: 'fb', readiness: 'ready', waitMs: 10_000 });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const { body: queued } = await request('/api/tasks', 'admin', { marketplace: 'facebook', operation: 'search', query: 'Pentax 67', maxItems: 20 });
  const { body: claimed } = await claiming;
  assert.ok(Date.now() - started < 5_000, 'answered when the task arrived, not at the end of the wait');
  assert.equal(claimed.waited, true);
  assert.equal(claimed.attempt.task.strategy, 'facebook_search');
  assert.equal(claimed.attempt.task.taskType, goofish.body.task.task.taskType);
  assert.equal(claimed.attempt.task.taskId, queued.task.task.taskId);
  assert.match(claimed.attempt.ref, /^FS-/);
  // every Facebook task names its area: a plain Marketplace search shows San Francisco
  assert.deepEqual(claimed.attempt.task.payload.adapterArgs,
    ['--keyword-targets', JSON.stringify([{ keyword: 'Pentax 67', area: 'vancouver' }]), '--area', 'vancouver', '--max-items', '20', '--max-runtime-seconds', '300']);

  const route = `${queue}/${claimed.attempt.task.taskId}`;
  const lease = { workerId: 'fb', leaseId: claimed.attempt.leaseId };
  await request(route + '/start', 'worker', lease);
  await request(route + '/sync', 'worker', lease);
  const finished = await request(route + '/finish', 'worker', {
    ...lease, result: { count: 1 },
    observations: [{ listingId: '1234567890', query: 'Pentax 67', title: 'Pentax 67 body', text: '$900 · Pentax 67 body', price: '$900', rank: 1 }],
  });
  assert.equal(finished.status, 200);

  const { body: details } = await request(`/api/tasks/${claimed.attempt.task.taskId}?details=1`, 'reader');
  assert.equal(details.task.status, 'succeeded');
  assert.equal(details.task.result.newCount, 1);
  assert.equal(details.task.result.updatedCount, 0);
  assert.equal(details.task.result.unchangedCount, 0);
  assert.equal(details.attempts.length, 1);
  assert.equal(details.attempts[0].workerId, 'fb');
  assert.equal(details.events.length, 1, 'the listing it found is bound to the task');
  assert.equal(details.events[0].listing_id, '1234567890');
  assert.equal(details.events[0].href, 'https://www.facebook.com/marketplace/item/1234567890/');

  // schedules: edit, run now, delete
  assert.equal((await request('/api/task-schedules', 'admin', { id: 'feed', kind: 'facebook_homepage', intervalSeconds: 3600 })).status, 201);
  const edit = await request('/api/task-schedules/feed', 'admin', { kind: 'facebook_homepage', maxItems: 30, intervalSeconds: 900 }, 'PATCH');
  assert.equal(edit.status, 200);
  assert.equal(edit.body.schedule.intervalMs, 900_000);
  assert.equal(edit.body.schedule.task.payload.maxItems, 30);
  assert.equal((await request('/api/task-schedules/feed', 'reader', { enabled: false }, 'PATCH')).status, 403);
  const { body: list } = await request('/api/tasks', 'reader');
  assert.equal(list.schedules[0].label, 'Facebook homepage');
  assert.ok(Array.isArray(list.timeline.attempts));
  assert.equal((await request('/api/task-schedules/feed', 'admin', null, 'DELETE')).status, 200);
  assert.equal((await request('/api/task-schedules/feed', 'admin', null, 'DELETE')).status, 404);
  assert.equal((await request('/api/task-schedules/missing/run', 'admin', {})).status, 404);
});

test('a signed-out Goofish worker still resolves public Facebook listings, and nothing else', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-task-api-public-fb-'));
  const server = createServer({ dbPath: path.join(dir, 'marketplace.db'), adminToken: 'admin', workerToken: 'worker' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = async (route, token, body) => {
    const response = await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const register = async (workerId, capabilities) => {
    const { body } = await request('/api/v2/remote-workers/sessions', 'worker', {
      workerId, workerType: 'worker_endpoint', strategy: 'endpoint', capabilities,
    });
    return (readiness) => request(`/api/v2/remote-workers/sessions/${body.sessionId}/task-queue`, 'worker', { workerId, readiness });
  };

  assert.equal((await request('/api/task-schedules', 'admin', { id: 'explore', args: ['--query', 'Leica'], intervalSeconds: 600 })).status, 201);
  const href = 'https://www.facebook.com/marketplace/item/2149531935914104/';
  assert.equal((await request('/api/listings/manual', 'admin', { url: href, title: 'Contax 645 body' })).status, 201);
  const queued = await request('/api/listings/resolve', 'admin', { listingId: '2149531935914104', mode: 'listing' });
  assert.equal(queued.body.task.task.strategy, 'facebook_detail');

  const older = await register('older-goofish', { leasedGoofish: true, leasedGoofishResolve: true, goofishProfileId: 'old' });
  assert.equal((await older('blocked')).body.attempt, null, 'a blocked worker without the capability gets nothing');
  const signedOut = await register('signed-out', {
    leasedGoofish: true, leasedGoofishResolve: true, publicFacebookResolve: true, goofishProfileId: 'g1',
  });
  const first = await signedOut('blocked');
  assert.equal(first.body.attempt.task.strategy, 'facebook_detail', 'the public Facebook resolve, not the Goofish search');
  assert.equal(first.body.attempt.task.payload.listing.href, href);
});

test('a signed-out Goofish host runs public Facebook searches, but not the Facebook feed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-task-api-public-fb-search-'));
  const server = createServer({ dbPath: path.join(dir, 'marketplace.db'), adminToken: 'admin', workerToken: 'worker' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = async (route, token, body) => {
    const response = await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  assert.equal((await request('/api/tasks', 'admin', { marketplace: 'facebook', operation: 'homepage', maxItems: 20 })).status, 201);
  const search = await request('/api/tasks', 'admin', { marketplace: 'facebook', operation: 'search', query: 'pentax 67 105', maxItems: 20 });
  assert.equal(search.status, 201);
  const registered = await request('/api/v2/remote-workers/sessions', 'worker', {
    workerId: 'goofish-only', workerType: 'worker_endpoint', strategy: 'endpoint',
    capabilities: { apiVersion: 'v2', hosts: [{ profileId: 'gf', site: 'goofish', jobKinds: ['collect_search_results', 'resolve_backlog_listing'] }] },
  });
  const claim = (siteReadiness) => request(`/api/v2/remote-workers/sessions/${registered.body.sessionId}/task-queue`, 'worker', {
    workerId: 'goofish-only', hosts: [{ profileId: 'gf', site: 'goofish', readiness: 'blocked', siteReadiness }],
  });

  assert.equal((await claim({ goofish: 'blocked', facebook: 'blocked' })).body.attempt, null,
    'a host Facebook has blocked takes no Facebook work');
  const claimed = await claim({ goofish: 'blocked' });
  assert.equal(claimed.body.attempt.task.taskId, search.body.task.task.taskId, 'the search, not the feed');
  assert.equal(claimed.body.attempt.browserProfileId, 'gf');
  assert.equal((await claim({ goofish: 'blocked' })).body.attempt, null, 'the feed still needs a Facebook profile');

  // Any idle browser will do: one held for an operator takes nothing, and of two free
  // browsers the one already open starts the search.
  const next = await request('/api/tasks', 'admin', { marketplace: 'facebook', operation: 'search', query: 'mamiya 7', maxItems: 20 });
  const two = await request('/api/v2/remote-workers/sessions', 'worker', {
    workerId: 'two-profiles', workerType: 'worker_endpoint', strategy: 'endpoint',
    capabilities: { apiVersion: 'v2', hosts: [
      { profileId: 'cold', site: 'goofish', jobKinds: ['collect_search_results'] },
      { profileId: 'warm', site: 'goofish', jobKinds: ['collect_search_results'] },
    ] },
  });
  const claimTwo = (cold, warm) => request(`/api/v2/remote-workers/sessions/${two.body.sessionId}/task-queue`, 'worker', {
    workerId: 'two-profiles',
    hosts: [
      { profileId: 'cold', site: 'goofish', readiness: 'ready', health: { state: cold } },
      { profileId: 'warm', site: 'goofish', readiness: 'ready', health: { state: warm } },
    ],
  });
  assert.equal((await claimTwo('paused', 'busy')).body.attempt, null, 'no idle browser, no claim');
  const warm = await claimTwo('stopped', 'idle');
  assert.equal(warm.body.attempt.task.taskId, next.body.task.task.taskId);
  assert.equal(warm.body.attempt.browserProfileId, 'warm');
});

test('two browser hosts on one worker report per-host health separately from claims and interoperate with legacy workers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-task-api-two-hosts-'));
  const server = createServer({ dbPath: path.join(dir, 'marketplace.db'), adminToken: 'admin', readOnlyToken: 'reader', workerToken: 'worker' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = async (route, token, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(base + route, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  // Queue a Goofish search and a Facebook search before any health report.
  const gfSearch = await request('/api/tasks', 'admin', { marketplace: 'goofish', operation: 'search', query: 'Nikon F3', maxItems: 20 });
  const fbSearch = await request('/api/tasks', 'admin', { marketplace: 'facebook', operation: 'search', query: 'Leica M6', maxItems: 20 });
  assert.equal(gfSearch.status, 201);
  assert.equal(fbSearch.status, 201);

  // Register one modern worker hosting both a Goofish profile and a Facebook profile.
  const modern = await request('/api/v2/remote-workers/sessions', 'worker', {
    workerId: 'dual-worker',
    workerType: 'worker_endpoint',
    strategy: 'endpoint',
    capabilities: {
      apiVersion: 'v2',
      hosts: [
        { profileId: 'gf-profile', site: 'goofish', jobKinds: ['collect_search_results', 'resolve_backlog_listing'] },
        { profileId: 'fb-profile', site: 'facebook', jobKinds: ['collect_search_results', 'resolve_backlog_listing'] },
      ],
    },
  });
  assert.equal(modern.status, 201);
  const modernId = modern.body.sessionId;

  // Report per-host health through heartbeat: must NOT claim any queued task.
  const hb = await request(`/api/v2/remote-workers/sessions/${modernId}/heartbeat`, 'worker', {
    workerId: 'dual-worker',
    runtimeState: 'idle',
    hosts: [
      { profileId: 'gf-profile', site: 'goofish', readiness: 'blocked', health: { profileId: 'gf-profile', site: 'goofish', state: 'idle', jobs: 4 } },
      { profileId: 'fb-profile', site: 'facebook', readiness: 'ready', health: { profileId: 'fb-profile', site: 'facebook', state: 'idle', jobs: 7 } },
    ],
  });
  assert.equal(hb.status, 200);
  assert.equal(hb.body.hosts.length, 2);

  // Both tasks are still queued, and per-host health is visible on /api/tasks and /api/remote-workers.
  const tasksView = await request('/api/tasks', 'reader');
  assert.equal(tasksView.body.tasks.filter((task) => task.status === 'queued').length, 2);
  assert.deepEqual(
    tasksView.body.hosts.map((host) => [host.profileId, host.site, host.readiness, host.health.jobs]),
    [['gf-profile', 'goofish', 'blocked', 4], ['fb-profile', 'facebook', 'ready', 7]],
  );
  const workersView = await request('/api/remote-workers', 'reader');
  const dualRow = workersView.body.workers.find((worker) => worker.sessionId === modernId);
  assert.equal(dualRow.hosts.length, 2);
  assert.equal(dualRow.hosts[0].profileId, 'gf-profile');
  assert.equal(dualRow.hosts[1].profileId, 'fb-profile');

  // Claim with Goofish blocked and Facebook ready: gets the Facebook search on fb-profile, NOT Goofish.
  const claimedFb = await request(`/api/v2/remote-workers/sessions/${modernId}/task-queue`, 'worker', {
    workerId: 'dual-worker',
    hosts: [
      { profileId: 'gf-profile', site: 'goofish', readiness: 'blocked', health: { state: 'idle', jobs: 4 } },
      { profileId: 'fb-profile', site: 'facebook', readiness: 'ready', health: { state: 'idle', jobs: 7 } },
    ],
  });
  assert.equal(claimedFb.status, 200);
  assert.equal(claimedFb.body.attempt.task.taskId, fbSearch.body.task.task.taskId);
  assert.equal(claimedFb.body.attempt.browserProfileId, 'fb-profile');

  // Finish the Facebook task.
  const fbRoute = `/api/v2/remote-workers/sessions/${modernId}/task-queue/${fbSearch.body.task.task.taskId}`;
  const fbLease = { workerId: 'dual-worker', leaseId: claimedFb.body.attempt.leaseId };
  assert.equal((await request(`${fbRoute}/start`, 'worker', fbLease)).status, 200);
  const runningWorkers = await request('/api/remote-workers', 'reader');
  const runningDual = runningWorkers.body.workers.find((worker) => worker.sessionId === modernId);
  assert.equal(runningDual.currentTask.taskId, fbSearch.body.task.task.taskId);
  assert.equal(runningDual.currentTask.status, 'running');
  assert.equal(runningDual.currentTask.label, 'Leica M6');
  assert.equal((await request(`${fbRoute}/sync`, 'worker', fbLease)).status, 200);
  assert.equal((await request(`${fbRoute}/finish`, 'worker', { ...fbLease, result: { count: 0 } })).status, 200);
  const idleWorkers = await request('/api/remote-workers', 'reader');
  assert.equal(idleWorkers.body.workers.find((worker) => worker.sessionId === modernId).currentTask, undefined);

  // Queue a public Facebook Resolve. With gf-profile blocked on Goofish and fb-profile busy in Live,
  // gf-profile takes the public Facebook Resolve without any rewrite rule.
  const fbHref = 'https://www.facebook.com/marketplace/item/999888777666/';
  assert.equal((await request('/api/listings/manual', 'admin', { url: fbHref, title: 'Hasselblad 500C' })).status, 201);
  const fbResolve = await request('/api/listings/resolve', 'admin', { listingId: '999888777666', mode: 'listing' });
  assert.equal(fbResolve.status, 202);

  // If gf-profile is also blocked on Facebook (verification page), it does not claim the Facebook Resolve.
  const skipped = await request(`/api/v2/remote-workers/sessions/${modernId}/task-queue`, 'worker', {
    workerId: 'dual-worker',
    hosts: [
      { profileId: 'gf-profile', site: 'goofish', readiness: 'blocked', siteReadiness: { goofish: 'blocked', facebook: 'blocked' } },
      { profileId: 'fb-profile', site: 'facebook', readiness: 'profile_busy' },
    ],
  });
  assert.equal(skipped.body.attempt, null);

  // Once Facebook is not blocked on gf-profile, gf-profile claims the public Facebook Resolve.
  const claimedPublicFb = await request(`/api/v2/remote-workers/sessions/${modernId}/task-queue`, 'worker', {
    workerId: 'dual-worker',
    hosts: [
      { profileId: 'gf-profile', site: 'goofish', readiness: 'blocked', siteReadiness: { goofish: 'blocked' } },
      { profileId: 'fb-profile', site: 'facebook', readiness: 'profile_busy' },
    ],
  });
  assert.equal(claimedPublicFb.body.attempt.task.taskId, fbResolve.body.task.task.taskId);
  assert.equal(claimedPublicFb.body.attempt.browserProfileId, 'gf-profile');

  // Mixed-version worker: a legacy Goofish worker can still claim the queued Goofish search.
  const legacy = await request('/api/v2/remote-workers/sessions', 'worker', {
    workerId: 'legacy-goofish',
    workerType: 'worker_endpoint',
    strategy: 'endpoint',
    capabilities: { leasedGoofish: true, leasedGoofishResolve: true, goofishProfileId: 'legacy-gf' },
  });
  assert.equal(legacy.status, 201);
  const claimedGf = await request(`/api/v2/remote-workers/sessions/${legacy.body.sessionId}/task-queue`, 'worker', {
    workerId: 'legacy-goofish',
    readiness: 'ready',
  });
  assert.equal(claimedGf.status, 200);
  assert.equal(claimedGf.body.attempt.task.taskId, gfSearch.body.task.task.taskId);

  // Dedicated health endpoint updates host health without claiming.
  const healthReply = await request(`/api/v2/remote-workers/sessions/${modernId}/task-queue/health`, 'worker', {
    workerId: 'dual-worker',
    hosts: [
      { profileId: 'gf-profile', site: 'goofish', readiness: 'ready', health: { state: 'idle', jobs: 5 } },
      { profileId: 'fb-profile', site: 'facebook', readiness: 'ready', health: { state: 'idle', jobs: 8 } },
    ],
  });
  assert.equal(healthReply.status, 200);
  assert.equal(healthReply.body.ok, true);
  assert.equal(healthReply.body.hosts.find((h) => h.profileId === 'gf-profile').readiness, 'ready');
});

test('worker policy API validates, persists, exposes on /api/remote-workers, and clears cooldown and working/blackout time rules', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-worker-policy-api-'));
  const server = createServer({ dbPath: path.join(dir, 'marketplace.db'), adminToken: 'admin', readOnlyToken: 'reader', workerToken: 'worker' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = async (route, token, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(base + route, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  // Register a worker session so it appears in /api/remote-workers.
  const reg = await request('/api/v2/remote-workers/sessions', 'worker', {
    workerId: 'paced-worker-01', workerType: 'worker_endpoint', strategy: 'endpoint',
    capabilities: { apiVersion: 'v2', hosts: [{ profileId: 'gf-1', site: 'goofish', jobKinds: ['collect_search_results'] }] },
  });
  assert.equal(reg.status, 201);

  // Rejects invalid bounds, partial window, and unknown site/mode.
  assert.equal((await request('/api/remote-workers/paced-worker-01/policy', 'admin', {
    cooldownMinSeconds: 120, cooldownMaxSeconds: 60,
  }, 'PATCH')).status, 400);
  assert.equal((await request('/api/remote-workers/paced-worker-01/policy', 'admin', {
    cooldownMinSeconds: 30, cooldownMaxSeconds: 90,
    timeRule: { mode: 'blackout', windows: [{ start: '23:00', end: '' }] },
  }, 'PATCH')).status, 400);
  assert.equal((await request('/api/remote-workers/paced-worker-01/policy', 'admin', {
    site: 'ebay', cooldownMinSeconds: 30, cooldownMaxSeconds: 60,
  }, 'PATCH')).status, 400);

  // Read-only token cannot edit policy.
  assert.equal((await request('/api/remote-workers/paced-worker-01/policy', 'reader', {
    cooldownMinSeconds: 45, cooldownMaxSeconds: 180,
  }, 'PATCH')).status, 403);

  // Admin saves multiple blackout windows on "all" scope.
  const saved = await request('/api/remote-workers/paced-worker-01/policy', 'admin', {
    cooldownMinSeconds: 45, cooldownMaxSeconds: 180,
    timeRule: {
      mode: 'blackout',
      utcOffsetMinutes: -480,
      windows: [{ start: '23:00', end: '07:00' }, { start: '12:00', end: '13:30' }],
    },
  }, 'PATCH');
  assert.equal(saved.status, 200);
  assert.equal(saved.body.policy.cooldownMinSeconds, 45);
  assert.equal(saved.body.policy.cooldownMaxSeconds, 180);
  assert.deepEqual(saved.body.policy.timeRule, {
    mode: 'blackout',
    utcOffsetMinutes: -480,
    windows: [{ start: '23:00', end: '07:00' }, { start: '12:00', end: '13:30' }],
  });

  // Admin saves working-hours-only policy on "goofish" scope.
  const gfSaved = await request('/api/remote-workers/paced-worker-01/policy', 'admin', {
    site: 'goofish', cooldownMinSeconds: 60, cooldownMaxSeconds: 180,
    timeRule: {
      mode: 'working',
      utcOffsetMinutes: -480,
      windows: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '21:00' }],
    },
  }, 'PATCH');
  assert.equal(gfSaved.status, 200);
  assert.equal(gfSaved.body.policy.site, 'goofish');
  assert.equal(gfSaved.body.policy.timeRule.mode, 'working');

  // Visible on /api/remote-workers.
  const workers = await request('/api/remote-workers', 'reader');
  const row = workers.body.workers.find((w) => w.workerId === 'paced-worker-01');
  assert.equal(row.policies.all.timeRule.windows.length, 2);
  assert.equal(row.policies.goofish.timeRule.mode, 'working');
  assert.equal(row.policies.goofish.timeRule.windows.length, 2);

  // Clear policy.
  const cleared = await request('/api/remote-workers/paced-worker-01/policy', 'admin', {
    cooldownMinSeconds: 0, cooldownMaxSeconds: 0, timeRule: null,
  }, 'PATCH');
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.policy.cooldownMinSeconds, 0);
  assert.equal(cleared.body.policy.timeRule, null);
});

test('the page a failed resolve ended on is kept to a web address, a title and a JPEG', () => {
  const { failureEvidence } = require('../scripts/marketplace-task-api');
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  assert.deepEqual(
    failureEvidence({ finalUrl: 'https://www.facebook.com/marketplace/toronto/', pageTitle: 'Marketplace', screenshot: { data: jpeg }, extra: 'dropped' }),
    { finalUrl: 'https://www.facebook.com/marketplace/toronto/', pageTitle: 'Marketplace', screenshot: { contentType: 'image/jpeg', data: jpeg } },
  );
  assert.deepEqual(failureEvidence({ finalUrl: 'file:///etc/passwd', pageTitle: 'x' }), { finalUrl: '', pageTitle: 'x' });
  assert.equal(failureEvidence({ screenshot: { data: '<script>' } }), null);
  assert.equal(failureEvidence({ screenshot: { data: 'A'.repeat(700_001) } }), null, 'too large');
  assert.equal(failureEvidence('text'), null);
  assert.equal(failureEvidence(null), null);
});

test('"Check now" queues one small copy of each kind of task on that browser only', async (t) => {
  const { queueHealthCheck } = require('../scripts/marketplace-task-api');
  const { openMarketplaceTaskStore } = require('../scripts/marketplace-task-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-check-'));
  const store = await openMarketplaceTaskStore({ dbPath: path.join(dir, 'tasks.db') });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const searchCap = { workerType: 'collector', strategy: 'goofish_search' };
  const resolveCap = { workerType: 'resolver', strategy: 'goofish_detail' };
  const hosts = [{ profileId: 'gf-main', site: 'goofish', readiness: 'ready', capabilities: [searchCap, resolveCap], publicCapabilities: [], resolving: true }];
  // a search that worked, to copy
  await store.submit({
    taskId: 'search-1', taskSource: 'operator', taskType: 'collect_search_results', ...searchCap,
    payload: { workflowLabel: 'Goofish Search Explorer', adapterArgs: ['--query', 'pentax 67', '--max-items', '120'], groupId: 'RG-1', requestedBy: 'web-ui' },
  });
  const claimed = await store.claim({ sessionId: 's1', worker: { id: 'local-worker-01' }, hosts });
  const lease = { taskId: claimed.task.taskId, sessionId: 's1', leaseId: claimed.leaseId };
  await store.start(lease);
  await store.sync(lease);
  await store.finish(lease, { result: { count: 20 } });

  await assert.rejects(queueHealthCheck(store, { profileId: 'nobody' }), { statusCode: 404 });
  await assert.rejects(queueHealthCheck(store, { profileId: '../x y' }), { statusCode: 400 });
  const first = await queueHealthCheck(store, { profileId: 'gf-main' });
  assert.equal(first.queued.length, 1);
  assert.deepEqual(first.skipped, [{ strategy: 'goofish_detail', reason: 'No recent task of this kind to copy.' }]);
  const check = await store.get(first.queued[0].taskId);
  assert.deepEqual(check.task.payload.adapterArgs, ['--query', 'pentax 67', '--max-items', '10'], 'small');
  assert.equal(check.task.payload.groupId, undefined);
  assert.equal(check.task.payload.workflowLabel, 'Health check: Goofish search');
  assert.deepEqual(check.origin, { kind: 'hook', hook: 'health-check', label: 'Health check of gf-main' });
  // pressing again while it waits does not queue another
  const again = await queueHealthCheck(store, { profileId: 'gf-main' });
  assert.equal(again.queued[0].taskId, first.queued[0].taskId);
  // only that browser takes it
  const elsewhere = await store.claim({ sessionId: 's2', worker: { id: 'other' }, hosts: [{ ...hosts[0], profileId: 'gf-other' }] });
  assert.equal(elsewhere, null);
});
