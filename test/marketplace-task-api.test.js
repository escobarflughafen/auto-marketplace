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
  assert.equal((await request('/api/tasks', 'admin', { kind: 'ebay_search', query: 'x' })).status, 400);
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
  assert.deepEqual(claimed.attempt.task.payload.adapterArgs,
    ['--keyword-targets', JSON.stringify([{ keyword: 'Pentax 67' }]), '--max-items', '20', '--max-runtime-seconds', '300']);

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
  assert.equal((await request(`${fbRoute}/sync`, 'worker', fbLease)).status, 200);
  assert.equal((await request(`${fbRoute}/finish`, 'worker', { ...fbLease, result: { count: 0 } })).status, 200);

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
