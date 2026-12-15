const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { isBlockedByTimeRule, openMarketplaceTaskStore, taskOrigin } = require('../scripts/marketplace-task-store');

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
  assert.equal(await host.claim(worker('two')), null);
  assert.equal((await host.get('task-retry')).status, 'running');
  fixture.advance(70);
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
  const first = await host.claim(worker('replacement'));
  assert.equal(first.scheduleId, 'explore');
  assert.equal(first.status, 'leased');
  const lease = credentials(first);
  await host.start(lease);
  await host.renew(lease, 10_000);
  fixture.advance(5000);
  assert.equal(await host.claim(worker('other')), null);
  await host.sync(lease);
  await host.finish(lease);
  fixture.advance(2000);
  const second = await host.claim(worker('replacement'));
  assert.notEqual(first.task.taskId, second.task.taskId);
  assert.equal(second.task.payload.query, 'Pentax 67');
  assert.equal((await host.cancel(second.task.taskId)).status, 'cancelled');
  await host.setScheduleEnabled('explore', false);
  fixture.advance(5000);
  assert.equal(await host.claim(worker('replacement')), null);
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
  const first = await store.claim(worker('one'));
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

test('a worker runs one task per browser at once, and an older worker one task at a time', async (t) => {
  const env = setup(t);
  const store = await env.open();
  for (const id of ['long-1', 'long-2', 'long-3']) await store.submit(envelope(id, id));
  const host = (profileId, readiness = 'ready') => ({
    profileId, site: 'goofish', readiness, capabilities: [capability], publicCapabilities: [], resolving: false,
  });
  const claim = (hosts) => store.claim({ sessionId: 'pool-session', worker: { id: 'pool-worker' }, hosts });

  const first = await claim([host('gf-1'), host('gf-2')]);
  const second = await claim([host('gf-1'), host('gf-2')]);
  assert.deepEqual([first.task.taskId, second.task.taskId], ['long-1', 'long-2'], 'the second browser gets work while the first runs');
  assert.notEqual(first.browserProfileId, second.browserProfileId);
  assert.equal(await claim([host('gf-1'), host('gf-2')]), null, 'no third task: both browsers have one');

  const running = (await store.listActiveTasksBySession()).get('pool-session');
  assert.deepEqual(running.map((task) => task.taskId).sort(), ['long-1', 'long-2']);
  assert.deepEqual(running.map((task) => task.browserProfileId).sort(), ['gf-1', 'gf-2']);

  // a browser that finishes takes the next task while the other keeps running
  await store.start(credentials(first));
  await store.sync(credentials(first));
  await store.finish(credentials(first), { result: { count: 1 } });
  const third = await claim([host('gf-1'), host('gf-2')]);
  assert.equal(third.task.taskId, 'long-3');
  assert.equal(third.browserProfileId, first.browserProfileId);

  // a worker that does not report browsers keeps one task at a time
  for (const id of ['old-1', 'old-2']) await store.submit(envelope(id, id));
  const older = worker('older-session');
  assert.equal((await store.claim(older)).task.taskId, 'old-1');
  assert.equal(await store.claim(older), null);
});

test('a restarted worker session immediately releases orphaned running leases without burning retries', async (t) => {
  const env = setup(t);
  const store = await env.open();
  await store.submit(envelope('interrupted'), { maxAttempts: 1 });
  const first = await store.claim(worker('restarted-session'));
  await store.start(credentials(first));
  // Without releaseOrphaned, the session is still blocked by its own dead lease.
  assert.equal(await store.claim(worker('restarted-session')), null);
  // On fresh startup, the worker releases orphaned leases and claims immediately.
  const released = await store.releaseSessionLeases('restarted-session');
  assert.equal(released, 1);
  const view = await store.get('interrupted');
  assert.equal(view.status, 'queued');
  const next = await store.claim(worker('restarted-session'));
  assert.equal(next.task.taskId, 'interrupted');
  await store.start(credentials(next));
  await store.sync(credentials(next));
  // A task already in syncing is NOT requeued by releaseSessionLeases so its finish can still commit.
  assert.equal(await store.releaseSessionLeases('restarted-session'), 0);
  assert.equal((await store.finish(credentials(next), { result: { count: 1 } })).status, 'succeeded');
});

test('worker time rules support both multiple blackout windows and working-hours-only windows', () => {
  // Multiple blackout windows (e.g. overnight 23:00-07:00 + midday 12:00-13:30 in PST, UTC-8).
  const multiBlackout = {
    mode: 'blackout',
    utcOffsetMinutes: -480,
    windows: [{ start: '23:00', end: '07:00' }, { start: '12:00', end: '13:30' }],
  };
  assert.equal(isBlockedByTimeRule(Date.parse('2026-12-06T07:30:00Z'), multiBlackout), true);  // 23:30 PST
  assert.equal(isBlockedByTimeRule(Date.parse('2026-12-06T10:00:00Z'), multiBlackout), true);  // 02:00 PST
  assert.equal(isBlockedByTimeRule(Date.parse('2026-12-06T16:00:00Z'), multiBlackout), false); // 08:00 PST
  assert.equal(isBlockedByTimeRule(Date.parse('2026-12-06T20:30:00Z'), multiBlackout), true);  // 12:30 PST
  assert.equal(isBlockedByTimeRule(Date.parse('2026-12-06T22:00:00Z'), multiBlackout), false); // 14:00 PST

  // Working hours mode (only run during 09:00-12:00 and 14:00-18:00 PST; paused outside).
  const workingHours = {
    mode: 'working',
    utcOffsetMinutes: -480,
    windows: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }],
  };
  assert.equal(isBlockedByTimeRule(Date.parse('2026-12-06T16:30:00Z'), workingHours), true);  // 08:30 PST (outside)
  assert.equal(isBlockedByTimeRule(Date.parse('2026-12-06T18:00:00Z'), workingHours), false); // 10:00 PST (inside)
  assert.equal(isBlockedByTimeRule(Date.parse('2026-12-06T21:00:00Z'), workingHours), true);  // 13:00 PST (lunch gap)
  assert.equal(isBlockedByTimeRule(Date.parse('2026-12-06T23:00:00Z'), workingHours), false); // 15:00 PST (inside)
  assert.equal(isBlockedByTimeRule(Date.parse('2026-12-07T03:00:00Z'), workingHours), true);  // 19:00 PST (outside)
});

test('worker-level cooldown and blackout pace scheduled runs per worker while keeping tasks reusable across workers and manual work immediate', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-task-store-policy-'));
  let now = Date.parse('2026-12-04T18:00:00Z'); // 10:00 PST
  const store = await openMarketplaceTaskStore({
    dbPath: path.join(dir, 'tasks.db'),
    clock: () => now,
    retryMs: 20,
    rng: () => 0.5, // midpoint of [60s, 120s] -> 90s
  });
  t.after(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Configure worker-a with a 60-120s cooldown.
  const policyA = await store.setWorkerPolicy('worker-a', { cooldownMinSeconds: 60, cooldownMaxSeconds: 120, blackout: null });
  assert.equal(policyA.cooldownMinSeconds, 60);
  assert.equal(policyA.cooldownMaxSeconds, 120);
  assert.equal(policyA.activeCooldown, false);

  // Create two scheduled blueprints with no worker pinning (materialized JIT on claim).
  await store.createSchedule({ id: 'sched-1', task: envelope('sched-1', 'Leica M6'), intervalMs: 3_600_000, firstRunAt: new Date(now).toISOString() });
  await store.createSchedule({ id: 'sched-2', task: envelope('sched-2', 'Contax G2'), intervalMs: 3_600_000, firstRunAt: new Date(now).toISOString() });

  const hostA = (readiness = 'ready') => ({
    sessionId: 'sess-a',
    worker: { id: 'worker-a' },
    hosts: [{
      profileId: 'prof-a', site: 'goofish', readiness,
      capabilities: [capability, { workerType: 'resolver', strategy: 'goofish_detail' }],
      publicCapabilities: [], resolving: true,
    }],
  });
  const hostB = () => ({
    sessionId: 'sess-b',
    worker: { id: 'worker-b' },
    hosts: [{
      profileId: 'prof-b', site: 'goofish', readiness: 'ready',
      capabilities: [capability], publicCapabilities: [], resolving: false,
    }],
  });

  // Worker A claims and finishes one of the two blueprints -> enters 90s cooldown.
  const first = await store.claim(hostA());
  assert.ok(['sched-1', 'sched-2'].includes(first.scheduleId));
  const otherScheduleId = first.scheduleId === 'sched-1' ? 'sched-2' : 'sched-1';
  await store.start(credentials(first));
  await store.sync(credentials(first));
  await store.finish(credentials(first), { result: { count: 5 }, worker: { worker_id: 'worker-a' } });

  const afterFinish = await store.getWorkerPolicy('worker-a');
  assert.equal(afterFinish.activeCooldown, true);
  assert.equal(afterFinish.cooldownUntil, new Date(now + 90_000).toISOString());

  // During cooldown, Worker A skips sched-2, but manual Resolve is still claimed immediately by Worker A.
  assert.equal(await store.claim(hostA()), null, 'worker-a is in cooldown for scheduled collector work');
  await store.submit({
    taskId: 'manual-resolve', taskSource: 'operator', taskType: 'resolve_backlog_listing',
    workerType: 'resolver', strategy: 'goofish_detail', payload: { listingId: '123' },
  });
  const resolved = await store.claim(hostA());
  assert.equal(resolved.task.taskId, 'manual-resolve', 'manual resolve bypasses worker cooldown');
  await store.cancel('manual-resolve');

  // Meanwhile, Worker B (not in cooldown) can claim the other blueprint immediately.
  const claimedByB = await store.claim(hostB());
  assert.equal(claimedByB.scheduleId, otherScheduleId);
  await store.cancel(claimedByB.task.taskId);

  // Advance 90s: Worker A cooldown expires; set blackout covering current time (10:01:30 PST).
  now += 90_000;
  const expired = await store.getWorkerPolicy('worker-a');
  assert.equal(expired.activeCooldown, false);

  await store.setWorkerPolicy('worker-a', {
    cooldownMinSeconds: 0, cooldownMaxSeconds: 0,
    blackout: { start: '09:00', end: '12:00', utcOffsetMinutes: -480 },
  });
  // Create a third due schedule: Worker A skips it during blackout, but manual Run now still runs.
  await store.createSchedule({ id: 'sched-3', task: envelope('sched-3', 'Hasselblad'), intervalMs: 3_600_000, firstRunAt: new Date(now).toISOString() });
  assert.equal(await store.claim(hostA()), null, 'worker-a skips scheduled work during its blackout');

  // Trigger Run now: manual trigger bypasses worker blackout.
  await store.runScheduleNow('sched-3');
  const manualRun = await store.claim(hostA());
  assert.equal(manualRun.scheduleId, 'sched-3', 'manual Run now bypasses worker blackout');
  await store.cancel(manualRun.task.taskId);

  // Per-site policy: Goofish blackout/cooldown does NOT block Facebook scheduled work on the same worker.
  await store.setWorkerPolicy('worker-a', { site: 'all', cooldownMinSeconds: 0, cooldownMaxSeconds: 0, blackout: null });
  await store.setWorkerPolicy('worker-a', {
    site: 'goofish',
    cooldownMinSeconds: 120,
    cooldownMaxSeconds: 120,
    blackout: { start: '09:00', end: '12:00', utcOffsetMinutes: -480 },
  });
  const fbCap = { workerType: 'collector', strategy: 'facebook_search' };
  const fbEnvelope = {
    taskId: 'sched-fb', taskSource: 'operator', taskType: 'collect_search_results',
    ...fbCap, payload: { query: 'Nikon F3' },
  };
  await store.createSchedule({ id: 'sched-gf-site', task: envelope('sched-gf-site', 'Pentax'), intervalMs: 3_600_000, firstRunAt: new Date(now).toISOString() });
  await store.createSchedule({ id: 'sched-fb-site', task: fbEnvelope, intervalMs: 3_600_000, firstRunAt: new Date(now).toISOString() });

  const dualHostA = {
    sessionId: 'sess-a',
    worker: { id: 'worker-a' },
    hosts: [
      { profileId: 'prof-a-gf', site: 'goofish', readiness: 'ready', capabilities: [capability], publicCapabilities: [], resolving: false },
      { profileId: 'prof-a-fb', site: 'facebook', readiness: 'ready', capabilities: [fbCap], publicCapabilities: [], resolving: false },
    ],
  };
  const claimedFb = await store.claim(dualHostA);
  assert.equal(claimedFb.scheduleId, 'sched-fb-site', 'facebook runs even while goofish is in blackout on the same worker');
  await store.cancel(claimedFb.task.taskId);
  assert.equal(await store.claim(dualHostA), null, 'goofish scheduled run remains blocked by goofish blackout');
});

test('the task history can be searched, filtered, sorted and paged', async (t) => {
  const env = setup(t);
  const store = await env.open();
  const facebook = (taskId, query) => ({ taskId, taskSource: 'operator', taskType: 'collect_search_results', workerType: 'collector', strategy: 'facebook_search', payload: { query } });
  for (let index = 0; index < 7; index += 1) {
    await store.submit(envelope(`g${index}`, index % 2 ? 'Leica M6' : 'Pentax 67'));
    env.advance(1000);
  }
  await store.submit(facebook('f1', 'Hasselblad 500C/M'));
  await store.cancel('g0');

  const first = await store.queryTasks({ size: 3 });
  assert.equal(first.total, 8);
  assert.equal(first.lastPage, 3);
  assert.deepEqual(first.tasks.map((task) => task.task.taskId), ['f1', 'g6', 'g5'], 'newest first');
  const last = await store.queryTasks({ size: 3, page: 3 });
  assert.deepEqual(last.tasks.map((task) => task.task.taskId), ['g1', 'g0']);
  const oldest = await store.queryTasks({ size: 2, sort: 'createdAt', dir: 'asc' });
  assert.deepEqual(oldest.tasks.map((task) => task.task.taskId), ['g0', 'g1']);

  assert.equal((await store.queryTasks({ text: 'leica' })).total, 3, 'search words, any case');
  assert.equal((await store.queryTasks({ text: '500C/' })).total, 1);
  assert.equal((await store.queryTasks({ text: '100%' })).total, 0, 'LIKE wildcards are literal');
  assert.equal((await store.queryTasks({ site: 'facebook' })).total, 1);
  assert.equal((await store.queryTasks({ site: 'goofish', kind: 'search' })).total, 7);
  assert.equal((await store.queryTasks({ kind: 'homepage' })).total, 0);
  assert.equal((await store.queryTasks({ status: 'cancelled' })).tasks[0].task.taskId, 'g0');
  assert.equal((await store.queryTasks({ status: 'active' })).total, 7);
  const { ref } = await store.get('g3');
  const byRef = await store.queryTasks({ text: ref.toLowerCase() });
  assert.deepEqual(byRef.tasks.map((task) => task.task.taskId), ['g3'], 'the short reference finds its task');
  assert.equal((await store.queryTasks({ sort: 'nonsense; DROP TABLE x' })).total, 8, 'unknown sorts fall back');
});

test('Phase 1 JIT blueprint claiming materializes most-overdue blueprint on claim with jitter and reports explicit wait reasons', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-task-store-jit-'));
  let now = Date.parse('2026-12-04T15:00:00Z'); // 07:00 PST
  const store = await openMarketplaceTaskStore({
    dbPath: path.join(dir, 'tasks.db'),
    clock: () => now,
    retryMs: 20,
    rng: () => 1, // +15% jitter
    scheduleJitterRatio: 0.15,
  });
  t.after(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Worker has working hours 09:00-17:00 PST (currently 07:00 PST -> outside hours).
  await store.setWorkerPolicy('jit-worker', {
    site: 'all', cooldownMinSeconds: 0, cooldownMaxSeconds: 0,
    timeRule: { mode: 'working', utcOffsetMinutes: -480, windows: [{ start: '09:00', end: '17:00' }] },
  });
  await store.reportHosts({
    sessionId: 'jit-sess',
    workerId: 'jit-worker',
    hosts: [{ profileId: 'jit-gf', site: 'goofish', readiness: 'ready', capabilities: [capability], publicCapabilities: [], resolving: false }],
  });

  // Two overdue blueprints: sched-older is older than sched-newer.
  await store.createSchedule({ id: 'sched-newer', task: envelope('sched-newer', 'Newer'), intervalMs: 3_600_000, firstRunAt: new Date(now - 60_000).toISOString() });
  await store.createSchedule({ id: 'sched-older', task: envelope('sched-older', 'Older'), intervalMs: 3_600_000, firstRunAt: new Date(now - 600_000).toISOString() });

  const claimArgs = {
    sessionId: 'jit-sess',
    worker: { id: 'jit-worker' },
    hosts: [{ profileId: 'jit-gf', site: 'goofish', readiness: 'ready', capabilities: [capability], publicCapabilities: [], resolving: false }],
  };

  // Outside working hours: claim returns null AND zero tasks are materialized into the queue.
  assert.equal(await store.claim(claimArgs), null);
  const blockedList = await store.list();
  assert.equal(blockedList.tasks.length, 0, 'no stale queued tasks pile up during quiet hours');
  assert.equal(blockedList.schedules[0].waitReason.code, 'outside_hours');

  // Advance 2 hours to 09:00 PST (inside working hours): claims most-overdue blueprint (sched-older) JIT.
  now += 2 * 3_600_000;
  const leased = await store.claim(claimArgs);
  assert.equal(leased.scheduleId, 'sched-older', 'picks most-overdue blueprint first');
  assert.equal(leased.status, 'leased');

  // Only sched-older was materialized; sched-newer remains an unmaterialized blueprint.
  const activeList = await store.list();
  assert.equal(activeList.tasks.length, 1);
  const olderSched = activeList.schedules.find((s) => s.id === 'sched-older');
  assert.equal(olderSched.nextRunAt, new Date(now + Math.round(3_600_000 * 1.15)).toISOString(), 'nextRunAt includes +15% jitter');
});

// A worker cut off from the host past its lease hands its result in late; it is kept.
async function lateFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-task-late-'));
  let now = Date.parse('2026-12-08T12:00:00Z');
  const projected = [];
  const store = await openMarketplaceTaskStore({
    dbPath: path.join(dir, 'tasks.db'), clock: () => now, retryMs: 20,
    projectTaskResults: async (_client, task, _worker, observations) => {
      projected.push({ taskId: task.task.taskId, count: observations.length });
      return { projected: observations.length };
    },
  });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, projected, advance: (ms) => { now += ms; } };
}

test('a late result finishes its task when nobody has taken it since the lease ran out', async (t) => {
  const { store, projected, advance } = await lateFixture(t);
  await store.submit(envelope('task-late'), { maxAttempts: 1 });
  const lease = credentials(await store.claim(worker('one')));
  await store.start(lease);
  advance(150);
  assert.equal(await store.claim(worker('two')), null, 'the expiry is reaped; one attempt allowed, so nothing to claim');
  assert.equal((await store.get('task-late')).status, 'failed');
  await assert.rejects(store.finish(lease, { observations: [{ id: 'a' }] }), { code: 'stale_task_lease' });

  const late = await store.finishLate(lease, { result: { count: 2 }, observations: [{ id: 'a' }, { id: 'b' }] });
  assert.equal(late.late, 'finished');
  assert.equal(late.task.status, 'succeeded');
  assert.equal(late.task.result.lateResult, true);
  assert.equal(late.task.result.projected, 2);
  assert.deepEqual(projected, [{ taskId: 'task-late', count: 2 }]);
  assert.equal((await store.finishLate(lease, { observations: [{ id: 'a' }] })).late, 'duplicate', 'a resend changes nothing');
  assert.equal(projected.length, 1);
});

test('a late result for a task another attempt took records its listings and leaves the task be', async (t) => {
  const { store, projected, advance } = await lateFixture(t);
  await store.submit(envelope('task-moved'), { maxAttempts: 3 });
  const first = credentials(await store.claim(worker('one')));
  await store.start(first);
  advance(150);
  assert.equal(await store.claim(worker('two')), null, 'the expiry is reaped, the retry waits a moment');
  advance(30);
  const second = credentials(await store.claim(worker('two')));
  assert.notEqual(second.leaseId, first.leaseId);

  const late = await store.finishLate(first, { observations: [{ id: 'a' }] });
  assert.equal(late.late, 'recorded');
  assert.equal((await store.get('task-moved')).status, 'leased', 'the other attempt still owns it');
  assert.deepEqual(projected, [{ taskId: 'task-moved', count: 1 }]);
  assert.equal((await store.finishLate(first, { error: 'boom' })).late, 'duplicate');
});

test('a late failure changes nothing, and a lease this worker never held is refused', async (t) => {
  const { store, projected, advance } = await lateFixture(t);
  await store.submit(envelope('task-fail'), { maxAttempts: 3 });
  const lease = credentials(await store.claim(worker('one')));
  advance(150);
  await store.claim(worker('nobody-eligible')).catch(() => null);
  const late = await store.finishLate(lease, { error: 'browser crashed' });
  assert.equal(late.late, 'ignored');
  assert.deepEqual(projected, []);
  await assert.rejects(store.finishLate({ ...lease, sessionId: 'stranger' }, { observations: [{ id: 'x' }] }), { code: 'unknown_task_lease' });
});

test('queryTasks supports grouped RG- batches, presets (collections/sold_checks/attention), since, and groupId', async (t) => {
  const { store } = await lateFixture(t);
  await store.submit(envelope('collect-1'));
  await store.submit({
    ...envelope('resolve-g1'),
    taskType: 'resolve_backlog_listing',
    workerType: 'resolver',
    strategy: 'facebook_detail',
    entityType: 'listing',
    entityId: '101',
    payload: { groupId: 'RG-SOLD01', groupLabel: 'Sold check (absent): pentax 67', listingTitle: 'Pentax 67' },
  }, { groupId: 'RG-SOLD01' });
  await store.submit({
    ...envelope('resolve-g2'),
    taskType: 'resolve_backlog_listing',
    workerType: 'resolver',
    strategy: 'facebook_detail',
    entityType: 'listing',
    entityId: '102',
    payload: { groupId: 'RG-SOLD01', groupLabel: 'Sold check (absent): pentax 67', listingTitle: 'Pentax 67II' },
  }, { groupId: 'RG-SOLD01' });

  const grouped = await store.queryTasks({ grouped: true });
  assert.equal(grouped.grouped, true);
  assert.equal(grouped.total, 2, '1 collect task + 1 collapsed RG-SOLD01 group');
  const groupItem = grouped.tasks.find((item) => item.isGroup);
  assert.equal(groupItem.groupId, 'RG-SOLD01');
  assert.equal(groupItem.groupSummary.total, 2);

  const soldChecks = await store.queryTasks({ grouped: true, preset: 'sold_checks' });
  assert.equal(soldChecks.total, 1);
  assert.equal(soldChecks.tasks[0].groupId, 'RG-SOLD01');

  const collections = await store.queryTasks({ grouped: true, preset: 'collections' });
  assert.equal(collections.total, 1);
  assert.equal(collections.tasks[0].task.taskId, 'collect-1');

  const children = await store.queryTasks({ groupId: 'RG-SOLD01' });
  assert.equal(children.total, 2);
});

test('resolve_query schedule can queue multiple active tasks sharing scheduleId and groupId', async (t) => {
  const { store } = await lateFixture(t);
  await store.createSchedule({
    id: 'sched-rq-1',
    intervalMs: 14_400_000,
    task: {
      ...envelope('sched-rq-1'),
      taskType: 'resolve_backlog_listing',
      workerType: 'resolver',
      strategy: 'resolve_query',
      payload: { kind: 'resolve_query', query: 'listings | take 100', scope: 'unresolved', maxItems: 100 },
    },
  });
  for (const idx of [1, 2, 3]) {
    await store.submit({
      ...envelope(`rq-child-${idx}`),
      taskType: 'resolve_backlog_listing',
      workerType: 'resolver',
      strategy: 'facebook_detail',
      entityType: 'listing',
      entityId: String(9000 + idx),
      payload: { groupId: 'RG-BATCH1', groupLabel: 'Scheduled 100', listingTitle: `Item ${idx}` },
    }, { scheduleId: 'sched-rq-1' });
  }
  const children = await store.queryTasks({ groupId: 'RG-BATCH1' });
  assert.equal(children.total, 3);
});

test('a task says where it came from: stamped when created, worked out for older tasks', async (t) => {
  // older tasks, from what they kept
  const resolve = (payload) => ({ taskType: 'resolve_backlog_listing', payload });
  assert.deepEqual(taskOrigin(envelope('a'), 'leica'), { kind: 'schedule', scheduleId: 'leica', scheduleRef: taskOrigin({}, 'leica').scheduleRef, derived: true });
  assert.match(taskOrigin({}, 'leica').scheduleRef, /^S-[0-9A-Z]{6}$/);
  assert.equal(taskOrigin({ payload: { manualTrigger: true } }, 'leica').kind, 'schedule_run_now');
  assert.equal(taskOrigin(resolve({ groupId: 'RG-ABC123', groupLabel: 'Pentax lenses' })).kind, 'resolve_batch');
  assert.equal(taskOrigin(resolve({ groupId: 'RG-ABC123', groupLabel: 'Pentax lenses' })).groupLabel, 'Pentax lenses');
  assert.deepEqual(taskOrigin(resolve({ groupId: 'RG-1', groupLabel: 'Sold check (absent): pentax 67' })).hook, 'sold-tracker');
  assert.equal(taskOrigin(resolve({ batch: 'Added 2026-12-09 08:00' })).kind, 'add_links');
  assert.equal(taskOrigin(resolve({})).kind, 'resolve');
  assert.equal(taskOrigin({ payload: { requestedBy: 'web-ui' } }).kind, 'tasks_page');
  assert.equal(taskOrigin({ payload: {} }).kind, 'unknown');
  // a stamped origin wins, and still gets its schedule and group links
  const stamped = taskOrigin({ payload: { origin: { kind: 'hook', hook: 'sold-tracker' }, groupId: 'RG-9' } }, null);
  assert.deepEqual(stamped, { kind: 'hook', hook: 'sold-tracker', groupId: 'RG-9', groupLabel: 'RG-9' });
  assert.equal(taskOrigin({ payload: { origin: { kind: 'made-up' } } }).kind, 'unknown', 'an unknown stamp is ignored');

  // a schedule's runs are stamped: on its own, then by Run now, with the schedule's name
  const env = setup(t);
  const store = await env.open();
  await store.createSchedule({ id: 'leica', task: envelope('leica', 'Leica M3'), intervalMs: 3_600_000 });
  const first = await store.claim(worker('one'));
  assert.equal(first.origin.kind, 'schedule');
  assert.equal(first.origin.label, 'Leica M3');
  assert.equal(first.origin.scheduleId, 'leica');
  assert.equal(first.origin.derived, undefined, 'stamped, not worked out');
  await store.cancel(first.task.taskId);
  const now = await store.runScheduleNow('leica');
  assert.equal(now.origin.kind, 'schedule_run_now');
  assert.equal((await store.get(now.task.taskId)).origin.kind, 'schedule_run_now');
  const listed = (await store.list()).tasks.find((entry) => entry.task.taskId === now.task.taskId);
  assert.equal(listed?.origin?.kind, 'schedule_run_now', 'the task list carries it too');
});

test('a task for one browser waits for that browser, and every attempt records the browser it ran in', async (t) => {
  const env = setup(t);
  const store = await env.open();
  const resolveCap = { workerType: 'resolver', strategy: 'goofish_detail' };
  const searchCap = { workerType: 'collector', strategy: 'goofish_search' };
  const host = (profileId, capabilities, readiness = 'ready') => ({ profileId, site: 'goofish', readiness, capabilities, publicCapabilities: [], resolving: true });
  await store.submit({ ...envelope('only-gf-2'), workerType: 'resolver', strategy: 'goofish_detail', taskType: 'resolve_backlog_listing' }, { requiredProfile: 'gf-2' });

  // another worker's browser, or this worker's other browser, never takes it
  assert.equal(await store.claim({ sessionId: 'other', worker: { id: 'other-worker' }, hosts: [host('gf-1', [resolveCap])] }), null);
  // its browser cannot run this kind of task: not taken, and not in the way of other work
  await store.submit({ ...envelope('anyone') , workerType: 'collector', strategy: 'goofish_search' });
  const other = await store.claim({ sessionId: 'two', worker: { id: 'dual' }, hosts: [host('gf-2', [searchCap])] });
  assert.equal(other.task.taskId, 'anyone');
  assert.equal(other.browserProfileId, 'gf-2');
  await store.cancel('anyone');

  const claimed = await store.claim({ sessionId: 'three', worker: { id: 'dual' }, hosts: [host('gf-1', [resolveCap]), host('gf-2', [resolveCap])] });
  assert.equal(claimed.task.taskId, 'only-gf-2');
  assert.equal(claimed.browserProfileId, 'gf-2');
  const lease = { taskId: claimed.task.taskId, sessionId: claimed.sessionId, leaseId: claimed.leaseId };
  await store.start(lease);
  await store.finish(lease, { error: 'Goofish (闲鱼) collect stopped: no_results_signed_out' });

  const { hosts, attempts } = await store.healthInputs();
  assert.deepEqual(hosts.map((entry) => `${entry.workerId}/${entry.profileId}`).sort(), ['dual/gf-1', 'dual/gf-2', 'other-worker/gf-1'], 'the latest report of each browser on each worker');
  const [attempt] = attempts.filter((entry) => entry.taskId === 'only-gf-2');
  assert.equal(attempt.profileId, 'gf-2');
  assert.equal(attempt.workerId, 'dual');
  assert.equal(attempt.errorCode, 'signed_out');
  assert.equal((await store.latestSucceeded('goofish_detail')), null);
});
