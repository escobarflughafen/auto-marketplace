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
  assert.equal((await host.get(first.task.taskId)).browserProfileId, 'original-profile');
  assert.equal((await host.list()).tasks.find((run) => run.task.taskId === first.task.taskId).browserProfileId, 'original-profile');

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

test('schedules can be edited, run now and deleted; tasks carry short stable references', async (t) => {
  const env = setup(t);
  const store = await env.open();
  await store.createSchedule({ id: 'leica', task: envelope('leica', 'Leica M3'), intervalMs: 3_600_000 });
  const [first] = await store.materializeDue();
  assert.match(first.ref, /^GS-[0-9A-Z]{6}$/);
  assert.equal((await store.get(first.task.taskId)).ref, first.ref, 'the same task keeps its reference');
  assert.equal(first.label, 'Leica M3');

  await assert.rejects(store.runScheduleNow('leica'), { code: 'schedule_run_active' }, 'one run at a time');
  await store.cancel(first.task.taskId);
  const now = await store.runScheduleNow('leica');
  assert.equal(now.scheduleId, 'leica');
  assert.equal(now.status, 'queued');

  const edited = await store.updateSchedule('leica', { task: envelope('leica', 'Leica M6'), intervalMs: 600_000 });
  assert.equal(edited.label, 'Leica M6');
  assert.equal(edited.intervalMs, 600_000);
  assert.ok(Date.parse(edited.nextRunAt) <= Date.parse('2026-12-04T12:10:00Z'), 'a shorter interval brings the next run closer');
  assert.match(edited.ref, /^S-/);
  assert.equal(await store.updateSchedule('missing', { task: envelope('missing'), intervalMs: 600_000 }), null);

  assert.equal(await store.deleteSchedule('leica'), true);
  const view = await store.list();
  assert.equal(view.schedules.length, 0);
  assert.equal(view.tasks.find((task) => task.task.taskId === now.task.taskId).status, 'cancelled', 'its queued run goes too');
  assert.ok(view.tasks.every((task) => task.scheduleId === null), 'history stays, detached');
  assert.equal(await store.deleteSchedule('leica'), false);
});

test('attempts are listed per task and on the worker timeline', async (t) => {
  const env = setup(t);
  const store = await env.open();
  await store.submit(envelope('t1'));
  const attempt = await store.claim(worker('session-1'));
  await store.start(credentials(attempt));
  await store.sync(credentials(attempt));
  const attempts = await store.attempts('t1');
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].sessionId, 'session-1');
  const { timeline } = await store.list();
  assert.equal(timeline.attempts.length, 1);
  assert.equal(timeline.attempts[0].taskId, 't1');
  assert.equal(timeline.attempts[0].label, 'Pentax 67');
  assert.match(timeline.attempts[0].ref, /^GS-/);
});

test('an idle claim wait ends when work arrives, or when a schedule falls due', async (t) => {
  const env = setup(t);
  const store = await env.open();
  let started = Date.now();
  const waiting = store.waitForWork(5_000);
  setTimeout(() => store.submit(envelope('wake')), 30);
  await waiting;
  assert.ok(Date.now() - started < 2_000, 'a new task ends the wait');

  started = Date.now();
  await store.waitForWork(60);
  assert.ok(Date.now() - started >= 50, 'with nothing coming it waits the whole time');

  // the store clock says a schedule is due in 40ms: the wait stops then, not at 5s
  await store.createSchedule({ id: 'soon', task: envelope('soon'), intervalMs: 60_000, firstRunAt: new Date(Date.parse('2026-12-04T12:00:00Z') + 40).toISOString() });
  started = Date.now();
  await store.waitForWork(5_000);
  assert.ok(Date.now() - started < 2_000, 'a schedule falling due ends the wait');
});

test('a worker with two hosts prefers the task preferred profile and falls back when that profile is busy', async (t) => {
  const env = setup(t);
  const store = await env.open();
  const resolveCap = { workerType: 'resolver', strategy: 'goofish_detail' };
  const resolveTask = (id, preferredProfile) => store.submit({
    ...envelope(id), workerType: 'resolver', strategy: 'goofish_detail', taskType: 'resolve_backlog_listing',
  }, { preferredProfile });

  await resolveTask('prefer-two', 'gf-2');
  const first = await store.claim({
    sessionId: 'dual-session',
    worker: { id: 'dual-worker' },
    hosts: [
      { profileId: 'gf-1', site: 'goofish', readiness: 'ready', capabilities: [resolveCap], publicCapabilities: [], resolving: true },
      { profileId: 'gf-2', site: 'goofish', readiness: 'ready', capabilities: [resolveCap], publicCapabilities: [], resolving: true },
    ],
  });
  assert.equal(first.task.taskId, 'prefer-two');
  assert.equal(first.browserProfileId, 'gf-2', 'selects the preferred host on the same worker');
  await store.cancel('prefer-two');

  await resolveTask('fallback-to-one', 'gf-2');
  const second = await store.claim({
    sessionId: 'dual-session',
    worker: { id: 'dual-worker' },
    hosts: [
      { profileId: 'gf-1', site: 'goofish', readiness: 'ready', capabilities: [resolveCap], publicCapabilities: [], resolving: true },
      { profileId: 'gf-2', site: 'goofish', readiness: 'profile_busy', capabilities: [resolveCap], publicCapabilities: [], resolving: true },
    ],
  });
  assert.equal(second.task.taskId, 'fallback-to-one');
  assert.equal(second.browserProfileId, 'gf-1', 'falls back to the other available host when the preferred profile is busy');
});
