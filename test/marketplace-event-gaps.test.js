const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { classifyErrorCode } = require('../scripts/marketplace-error-codes');
const { createServerErrorRecorder, routeKey } = require('../scripts/marketplace-server-errors');
const { openMarketplaceTaskStore } = require('../scripts/marketplace-task-store');
const {
  closeMarketplaceHomepageDatabase,
  getListingEvents,
  openMarketplaceHomepageDatabase,
  upsertHomepageListing,
} = require('../scripts/marketplace-homepage-db');
const { createServer, projectTaskFailure } = require('../scripts/serve-marketplace-homepage');

const ADMIN = 'test-admin-token-123456';
const READ_ONLY = 'test-ro-token-1234567';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}
async function getJson(base, pathname) {
  const response = await fetch(`${base}${pathname}`, { headers: { authorization: `Bearer ${ADMIN}` } });
  return { status: response.status, body: await response.json() };
}

test('failure reasons seen on staging get short codes', () => {
  const cases = {
    'db.prepare is not a function': 'server_error',
    'Goofish (闲鱼) collect stopped: no_results_signed_out': 'signed_out',
    'Listing details are not accessible: Facebook showed /login/ instead of the listing': 'login_wall',
    'frame.waitForSelector: Timeout 15000ms exceeded.': 'timeout',
    "Listing details are not accessible: Facebook did not show this listing's details": 'listing_unavailable',
    'Lease expired': 'lease_expired',
    'Worker restarted before finishing': 'worker_restarted',
    'net::ERR_CONNECTION_RESET at https://example.test': 'network',
    'Target page, context or browser has been closed': 'browser_closed',
    'something new': 'unknown',
    '': '',
  };
  for (const [message, code] of Object.entries(cases)) assert.equal(classifyErrorCode(message), code, message);
});

test('server errors are recorded once per window, path only, with how often they happened', async () => {
  let now = Date.parse('2026-12-08T00:00:00Z');
  const written = [];
  const recorder = createServerErrorRecorder({ write: async (event) => written.push(event), now: () => now, windowMs: 60_000 });
  assert.equal(routeKey('/api/listings/1234567890/description'), '/api/listings/:id/description');
  assert.equal(routeKey('/api/listings/goofish:123456789/events'), '/api/listings/:id/events');

  assert.equal(await recorder.record({ method: 'GET', path: '/api/events?token=secret', status: 200, message: 'fine' }), null);
  const first = await recorder.record({ method: 'GET', path: '/api/events?token=secret', status: 500, message: 'db.prepare is not a function' });
  assert.equal(first.workflowRunId, 'server');
  assert.equal(first.eventType, 'server_error');
  assert.equal(first.content.path, '/api/events');
  assert.equal(first.content.errorCode, 'server_error');
  assert.equal(first.content.occurrences, 1);
  assert.doesNotMatch(JSON.stringify(first), /secret/);

  now += 3_000;
  assert.equal(await recorder.record({ method: 'GET', path: '/api/events', status: 500, message: 'db.prepare is not a function' }), null);
  now += 3_000;
  assert.equal(await recorder.record({ method: 'GET', path: '/api/events', status: 500, message: 'db.prepare is not a function' }), null);
  now += 60_000;
  const next = await recorder.record({ method: 'GET', path: '/api/events', status: 500, message: 'db.prepare is not a function' });
  assert.equal(next.content.occurrences, 3);
  assert.equal(written.length, 2);

  const failing = createServerErrorRecorder({ write: async () => { throw new Error('db down'); }, log: () => {} });
  assert.ok(await failing.record({ path: '/x', status: 503, message: 'upstream' }), 'a failed write never throws');
});

test('a failed task attempt keeps a code and is handed to the failure projection', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-event-gaps-'));
  const failures = [];
  const store = await openMarketplaceTaskStore({
    dbPath: path.join(dir, 'tasks.db'),
    retryMs: 10,
    projectTaskFailure: async (_client, attempt, _worker, failure) => failures.push({ attempt, failure }),
  });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const capability = { workerType: 'resolver', strategy: 'goofish_detail' };
  await store.submit({
    taskId: 'resolve-1', taskSource: 'operator', taskType: 'resolve_backlog_listing', ...capability,
    entityId: 'goofish:123456789', payload: { query: '' },
  }, { maxAttempts: 2 });
  const attempt = await store.claim({ sessionId: 'session-1', capabilities: [capability], leaseMs: 60_000 });
  const lease = { taskId: attempt.task.taskId, sessionId: attempt.sessionId, leaseId: attempt.leaseId };
  await store.start(lease);
  const message = 'Listing details are not accessible: Facebook showed /login/ instead of the listing';
  await store.finish(lease, { error: message, retryable: true });

  assert.equal(failures.length, 1);
  assert.equal(failures[0].failure.errorCode, 'login_wall');
  assert.equal(failures[0].failure.willRetry, true);
  assert.equal(failures[0].failure.attempt, 1);
  assert.equal(failures[0].attempt.task.taskType, 'resolve_backlog_listing');
  const [recorded] = await store.attempts('resolve-1');
  assert.equal(recorded.errorCode, 'login_wall');
  assert.equal((await store.get('resolve-1')).lastErrorCode, 'login_wall');
});

test('a failed resolve shows on the listing timeline, with its reason code, through the API', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-event-gaps-api-'));
  const dbPath = path.join(dir, 'marketplace.db');
  const { db } = openMarketplaceHomepageDatabase(dbPath);
  upsertHomepageListing(db, { listingId: '5550001', href: 'https://www.facebook.com/marketplace/item/5550001/', title: 'Lens', text: 'Lens' }, {});
  const attempt = {
    leaseId: 'lease-1',
    task: { taskId: 'task-1', taskType: 'resolve_backlog_listing', entityId: '5550001', strategy: 'facebook_detail', payload: { listing: { href: 'https://www.facebook.com/marketplace/item/5550001/' } } },
  };
  await projectTaskFailure(db, attempt, { worker_id: 'local-worker-02' }, { error: 'Goofish collect stopped: no_results_signed_out', errorCode: 'signed_out', attempt: 2, willRetry: false }, false);
  await projectTaskFailure(db, { ...attempt, task: { ...attempt.task, taskType: 'collect_search_results' } }, {}, { error: 'x' }, false);
  const [event] = getListingEvents(db, '5550001');
  assert.equal(event.event_type, 'detail_capture_failed');
  assert.equal(event.workflow_run_id, 'task-1');
  assert.equal(event.status, 'failed');
  assert.equal(getListingEvents(db, '5550001').length, 1, 'only resolve tasks write to the listing');
  closeMarketplaceHomepageDatabase(db);

  const server = createServer({ port: 0, dbPath, adminToken: ADMIN, readOnlyToken: READ_ONLY });
  const base = await listen(server);
  try {
    const { status, body } = await getJson(base, '/api/listings/5550001/events');
    assert.equal(status, 200);
    assert.equal(body.events[0].eventType, 'detail_capture_failed');
    assert.equal(body.events[0].errorCode, 'signed_out');
    assert.equal(body.events[0].taskId, 'task-1');
    assert.equal(body.events[0].attempt, 2);
    const audit = await getJson(base, '/api/events?source=server');
    assert.equal(audit.status, 200);
    assert.deepEqual(audit.body.events, []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('on PostgreSQL the audit log reads its store, and a failing route is recorded as a server error', async () => {
  const sql = [];
  const pool = {
    async query(text, params = []) {
      sql.push({ text: String(text), params });
      if (/FROM listing_events/.test(text) && /WHERE e\.listing_id/.test(text)) throw new Error('relation is broken');
      if (/COUNT\(\*\)/.test(text)) return { rows: [{ total: '0' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    async connect() { return { query: pool.query, release() {} }; },
    async end() {},
  };
  const server = createServer({ port: 0, dbDialect: 'postgres', postgresPool: pool, adminToken: ADMIN, readOnlyToken: READ_ONLY });
  const base = await listen(server);
  try {
    const audit = await getJson(base, '/api/events?source=all&limit=5');
    assert.equal(audit.status, 200, audit.body.error);
    assert.equal(audit.body.total, 0);

    const failing = await getJson(base, '/api/listings/5550001/events');
    assert.equal(failing.status, 500);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const insert = sql.find((entry) => /INSERT INTO workflow_events/.test(entry.text));
    assert.ok(insert, 'the 500 was written to workflow_events');
    assert.ok(insert.params.includes('server'));
    assert.ok(insert.params.includes('server_error'));
    assert.ok(insert.params.some((param) => typeof param === 'string' && param.includes('/api/listings/:id/events')));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
