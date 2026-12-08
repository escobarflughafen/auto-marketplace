const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { RemoteWorkerRuntime } = require('../scripts/remote-worker-runtime');

// A worker whose host answers lease calls from a script: lets a test cut the host off.
function runtime(t, answer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-late-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const worker = new RemoteWorkerRuntime({ hostUrl: 'http://127.0.0.1:9', workerToken: 'x', localDbPath: path.join(dir, 'worker.db'), workerId: 'w-1' });
  t.after(() => { try { worker.db.close(); } catch {} });
  const calls = [];
  worker.sessionId = 's-1';
  worker.api.taskLease = async (_session, body, taskId, action) => {
    calls.push(action);
    return answer(action, body, taskId);
  };
  return { worker, calls };
}
const stale = () => Object.assign(new Error('Attempt no longer owns this task'), { status: 409, body: { error: { code: 'stale_task_lease' } } });
const down = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
const attempt = { leaseId: 'lease-1', task: { taskId: 'task-1' } };

test('a finished result whose lease ran out is handed in late, not dropped', async (t) => {
  const { worker, calls } = runtime(t, (action) => {
    if (action === 'late') return { attempt: { status: 'succeeded' }, late: 'finished' };
    throw stale();
  });
  const completion = { attempt, output: { observations: [{ id: 'a' }], result: { count: 1 } } };
  worker.saveTaskCompletion(completion);
  const result = await worker.publishTaskCompletion(completion);
  assert.deepEqual(calls, ['sync', 'late']);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(worker.pendingTaskCompletions(), [], 'handed in, so no longer kept');
});

test('while the host stays down the late result is kept on disk for the next try', async (t) => {
  let hostUp = false;
  const { worker, calls } = runtime(t, (action) => {
    if (!hostUp) throw down();
    if (action === 'late') return { attempt: { status: 'leased' }, late: 'recorded' };
    throw stale();
  });
  const completion = { attempt, output: { observations: [{ id: 'a' }] }, late: true };
  worker.saveTaskCompletion(completion);
  await assert.rejects(worker.publishTaskCompletion(completion), { code: 'ECONNREFUSED' });
  assert.equal(worker.pendingTaskCompletions().length, 1);
  assert.equal(worker.pendingTaskCompletions()[0].late, true);

  hostUp = true;
  await worker.publishTaskCompletion(worker.pendingTaskCompletions()[0]);
  assert.deepEqual(calls, ['late', 'late']);
  assert.deepEqual(worker.pendingTaskCompletions(), []);
});

test('a result the host can never take (unknown lease) is let go', async (t) => {
  const { worker } = runtime(t, () => {
    throw Object.assign(new Error('never held'), { status: 409, body: { error: { code: 'unknown_task_lease' } } });
  });
  const completion = { attempt, output: { observations: [] }, late: true };
  worker.saveTaskCompletion(completion);
  assert.equal((await worker.publishTaskCompletion(completion)).status, 'lease_lost');
  assert.deepEqual(worker.pendingTaskCompletions(), []);
});
