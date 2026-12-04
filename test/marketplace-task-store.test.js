const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openMarketplaceTaskStore } = require('../scripts/marketplace-task-store');

const capability = { workerType: 'collector', strategy: 'goofish_search' };
function envelope(taskId, query = 'Pentax 67') {
  return { taskId, taskSource: 'operator', taskType: 'collect_search_results', ...capability, payload: { query } };
}
function worker(sessionId) {
  return { sessionId, capabilities: [capability], leaseMs: 100 };
}
function credentials(attempt) {
  return { taskId: attempt.task.taskId, sessionId: attempt.sessionId, leaseId: attempt.leaseId };
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-task-store-'));
  let now = Date.parse('2026-12-04T12:00:00Z');
  const stores = new Set();
  t.after(async () => {
    for (const store of stores) await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    advance: (ms) => { now += ms; },
    async open() {
      const store = await openMarketplaceTaskStore({ dbPath: path.join(dir, 'tasks.db'), clock: () => now, retryMs: 20 });
      stores.add(store);
      return store;
    },
    async close(store) { await store.close(); stores.delete(store); },
  };
}

test('task submission is idempotent and only one eligible worker can claim it', async (t) => {
  const fixture = setup(t);
  const host = await fixture.open();
  const secondHost = await fixture.open();
  assert.equal((await host.submit(envelope('task-1'))).status, 'queued');
  assert.equal((await host.submit(envelope('task-1'))).task.taskId, 'task-1');
  await assert.rejects(host.submit(envelope('task-1', 'Leica')), { code: 'task_id_conflict' });
  assert.equal(await host.claim({ ...worker('indexer'), capabilities: [{ workerType: 'indexer', strategy: 'metadata' }] }), null);
  const attempts = await Promise.all([host.claim(worker('one')), secondHost.claim(worker('two'))]);
  assert.equal(attempts.filter(Boolean).length, 1);
  const lease = credentials(attempts.find(Boolean));
  await assert.rejects(host.finish(lease, {}), { code: 'stale_task_lease' });
  assert.equal((await host.start(lease)).status, 'running');
  await host.submit(envelope('task-2'));
  assert.equal(await host.claim(worker(lease.sessionId)), null);
  assert.equal((await host.sync(lease)).status, 'syncing');
  assert.equal((await host.finish(lease, { result: { count: 30 } })).result.count, 30);
});

test('a restarted host recovers expired work and fences the old attempt', async (t) => {
  const fixture = setup(t);
  let host = await fixture.open();
  await host.submit(envelope('task-retry'), { maxAttempts: 2 });
  const first = credentials(await host.claim(worker('one')));
  await host.start(first);
  fixture.advance(80);
  await host.renew(first, 100);
  await fixture.close(host);
  host = await fixture.open();
  fixture.advance(30);
  await host.materializeDue();
  assert.equal((await host.get('task-retry')).status, 'running');
  fixture.advance(70);
  await host.materializeDue();
  assert.equal(await host.claim(worker('two')), null);
  fixture.advance(20);
  const second = await host.claim(worker('two'));
  assert.equal(second.attempt, 2);
  await assert.rejects(host.sync(first), { code: 'stale_task_lease' });
  assert.equal((await host.finish(credentials(second), { error: 'Browser closed', retryable: true })).status, 'failed');
});

test('repeating work survives a restart and never accumulates overlapping runs', async (t) => {
  const fixture = setup(t);
  let host = await fixture.open();
  await host.createSchedule({ id: 'explore', task: envelope('template'), intervalMs: 1000 });
  await fixture.close(host);
  host = await fixture.open();
  const [first] = await host.materializeDue();
  assert.equal(first.scheduleId, 'explore');
  assert.equal(first.status, 'queued');
  fixture.advance(5000);
  assert.deepEqual(await host.materializeDue(), []);
  const lease = credentials(await host.claim(worker('replacement')));
  await host.start(lease);
  await host.sync(lease);
  await host.finish(lease);
  const [second] = await host.materializeDue();
  assert.notEqual(first.task.taskId, second.task.taskId);
  assert.equal(second.task.payload.query, 'Pentax 67');
  assert.equal((await host.cancel(second.task.taskId)).status, 'cancelled');
  await host.setScheduleEnabled('explore', false);
  fixture.advance(5000);
  assert.deepEqual(await host.materializeDue(), []);
});

test('Resolve prefers the collecting profile while it is ready and falls back when it is busy or stale', async (t) => {
  const fixture = setup(t);
  const host = await fixture.open();
  const resolver = (sessionId, profileId, readiness = 'ready') => ({
    sessionId, capabilities: [{ workerType: 'resolver', strategy: 'goofish_detail' }],
    worker: { id: sessionId, profileId, readiness, resolving: true },
  });
  const submitResolve = (id) => host.submit({
    ...envelope(id), workerType: 'resolver', strategy: 'goofish_detail', taskType: 'resolve_backlog_listing',
  }, { preferredProfile: 'original-profile', preferredWorker: 'original-session' });

  // The original browser profile has returned under a new worker session.
  const origin = resolver('renewed-session', 'original-profile');
  const fallback = resolver('other-session', 'different-profile');
  assert.equal(await host.claim(origin), null);
  await submitResolve('first');
  assert.equal(await host.claim(fallback), null);
  const first = await host.claim(origin);
  assert.equal(first.task.taskId, 'first');
  assert.equal(first.sessionId, 'renewed-session');

  await submitResolve('second');
  const second = await host.claim(fallback);
  assert.equal(second.task.taskId, 'second');
  await host.cancel(first.task.taskId);
  await host.cancel(second.task.taskId);

  fixture.advance(30_001);
  await submitResolve('third');
  const third = await host.claim(fallback);
  assert.equal(third.task.taskId, 'third');
  await host.cancel(third.task.taskId);

  assert.equal(await host.claim(resolver('renewed-session', 'original-profile', 'blocked')), null);
  await submitResolve('fourth');
  assert.equal((await host.claim(fallback)).task.taskId, 'fourth');
});

test('a held Chrome profile and a launch race do not exhaust task retries', async (t) => {
  const fixture = setup(t);
  const host = await fixture.open();
  const session = (id, readiness = 'ready') => ({
    ...worker(id), worker: { id, profileId: 'shared-profile', readiness, resolving: true },
  });
  await host.submit(envelope('waiting'), { maxAttempts: 1 });
  assert.equal(await host.claim(session('older', 'profile_busy')), null);
  assert.equal((await host.get('waiting')).attempt, 0);
  const attempt = await host.claim(session('older'));
  await host.start(credentials(attempt));
  fixture.advance(1);
  await host.submit(envelope('other'));
  assert.equal(await host.claim(session('newer')), null, 'only one live lease per Chrome profile');
  assert.equal((await host.defer(credentials(attempt))).status, 'queued');
  assert.equal((await host.list()).workers.find((entry) => entry.sessionId === 'older').readiness, 'profile_busy');
  const replacement = await host.claim(session('newer'));
  assert.equal(replacement.task.taskId, 'waiting');
  await host.start(credentials(replacement));
  await host.sync(credentials(replacement));
  assert.equal((await host.finish(credentials(replacement))).status, 'succeeded');
});
