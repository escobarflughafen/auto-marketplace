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
  const { body: followed, status } = await request(`/api/tasks/${encodeURIComponent(attempt.task.taskId)}`, 'reader');
  assert.equal(status, 200, 'a reader can follow one task');
  assert.equal(followed.task.status, 'succeeded');
  assert.equal(followed.task.task.taskId, attempt.task.taskId);
  assert.equal((await request('/api/tasks/no-such-task', 'reader')).status, 404);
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

  const { body: registered } = await request('/api/v2/remote-workers/sessions', 'worker', {
    workerId: 'fb', workerType: 'worker_endpoint', strategy: 'endpoint',
    capabilities: { leasedFacebookResolve: true, leasedFacebookCollect: true, facebookProfileId: 'fb-profile' },
  });
  const queue = `/api/v2/remote-workers/sessions/${registered.sessionId}/task-queue`;

  // an idle worker's claim is held until work arrives
  const started = Date.now();
  const claiming = request(queue, 'worker', { workerId: 'fb', readiness: 'ready', waitMs: 10_000 });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const { body: queued } = await request('/api/tasks', 'admin', { kind: 'facebook_search', query: 'Pentax 67', maxItems: 20 });
  const { body: claimed } = await claiming;
  assert.ok(Date.now() - started < 5_000, 'answered when the task arrived, not at the end of the wait');
  assert.equal(claimed.waited, true);
  assert.equal(claimed.attempt.task.strategy, 'facebook_search');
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
