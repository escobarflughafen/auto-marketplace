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
});
