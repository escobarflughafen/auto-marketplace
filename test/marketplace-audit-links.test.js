const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  appendListingEvent,
  appendResolveQueueEvent,
  closeMarketplaceHomepageDatabase,
  countEventRegistry,
  getEventRegistryEvent,
  listEventRegistry,
  openMarketplaceHomepageDatabase,
  upsertHomepageListing,
} = require('../scripts/marketplace-homepage-db');
const { createMarketplaceEventRegistryPostgresStore } = require('../scripts/marketplace-event-registry-postgres-store');
const { createServer } = require('../scripts/serve-marketplace-homepage');

const ADMIN = 'test-admin-token-123456';

function seed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-audit-links-'));
  const dbPath = path.join(dir, 'marketplace.db');
  const { db } = openMarketplaceHomepageDatabase(dbPath);
  for (const id of ['7001', '7002']) {
    upsertHomepageListing(db, { listingId: id, href: `https://www.facebook.com/marketplace/item/${id}/`, title: `Item ${id}`, text: `Item ${id}` }, {});
  }
  const observe = (eventId, listingId, taskId, at) => appendListingEvent(db, {
    eventId, workflowRunId: taskId, listingId, eventType: 'listing_observed', eventAt: at,
    workerId: 'local-worker-02', status: 'observed', content: { strategy: 'facebook_explore', rank: 3 },
  });
  observe('seen-a1', '7001', 'task-1', '2026-12-08T01:00:00.000Z');
  observe('seen-a2', '7001', 'task-2', '2026-12-08T02:00:00.000Z');
  observe('seen-b1', '7002', 'task-1', '2026-12-08T01:30:00.000Z');
  appendListingEvent(db, {
    eventId: 'done-a', workflowRunId: 'task-3', listingId: '7001', eventType: 'detail_capture_succeeded',
    eventAt: '2026-12-08T03:00:00.000Z', workerId: 'local-worker-03', status: 'done', content: { detail: { price: 'CA$ 10' } },
  });
  appendResolveQueueEvent(db, {
    listingId: '7001', eventType: 'resolve_queue_added', eventAt: '2026-12-08T02:30:00.000Z', actor: 'viewer', status: 'queued',
  });
  return { db, dbPath, dir };
}

test('the audit log narrows to one item, one event type or one task, in SQLite', (t) => {
  const { db, dir } = seed();
  t.after(() => { closeMarketplaceHomepageDatabase(db); fs.rmSync(dir, { recursive: true, force: true }); });

  const ofItem = listEventRegistry(db, { source: 'all', subject: '7001' });
  assert.deepEqual(ofItem.map((event) => [event.source, event.event_type]), [
    ['listing', 'detail_capture_succeeded'], ['resolve', 'resolve_queue_added'], ['listing', 'listing_observed'], ['listing', 'listing_observed'],
  ]);
  assert.equal(countEventRegistry(db, { source: 'all', subject: '7001' }), 4);
  assert.deepEqual(listEventRegistry(db, { source: 'listing', subject: '7001', eventType: 'listing_observed' }).map((e) => e.event_id), ['seen-a2', 'seen-a1']);
  assert.equal(countEventRegistry(db, { source: 'listing', subject: '7001', eventType: 'listing_observed' }), 2);
  assert.deepEqual(listEventRegistry(db, { source: 'all', taskId: 'task-1' }).map((e) => e.event_id), ['seen-b1', 'seen-a1']);
  assert.equal(countEventRegistry(db, { source: 'inventory', taskId: 'task-1' }), 0, 'a source without tasks matches no task');

  const event = getEventRegistryEvent(db, 'listing', 'seen-a1');
  assert.equal(event.subject_id, '7001');
  assert.equal(event.data.workflow_run_id, 'task-1', 'a listing event names its task');
  assert.equal(event.data.worker_id, 'local-worker-02');
  assert.equal(event.data.rank, 3);
  assert.equal(getEventRegistryEvent(db, 'listing', 'nope'), null);
  assert.equal(getEventRegistryEvent(db, 'all', 'seen-a1'), null);
});

test('GET /api/events/:source/:eventId returns one event, and /api/events takes the filters', async (t) => {
  const { db, dbPath, dir } = seed();
  closeMarketplaceHomepageDatabase(db);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = createServer({ port: 0, dbPath, adminToken: ADMIN, readOnlyToken: 'test-ro-token-1234567' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (pathname) => {
    const response = await fetch(`${base}${pathname}`, { headers: { authorization: `Bearer ${ADMIN}` } });
    return { status: response.status, body: await response.json() };
  };

  const one = await get('/api/events/listing/seen-a2');
  assert.equal(one.status, 200);
  assert.equal(one.body.event.event_id, 'seen-a2');
  assert.equal(one.body.event.data.workflow_run_id, 'task-2');
  assert.equal((await get('/api/events/listing/missing')).status, 404);
  assert.equal((await get(`/api/events/resolve/${encodeURIComponent('no/such:event')}`)).status, 404);

  const narrowed = await get('/api/events?source=listing&subject=7001&type=listing_observed');
  assert.equal(narrowed.status, 200);
  assert.equal(narrowed.body.total, 2);
  assert.deepEqual(narrowed.body.events.map((e) => e.event_id), ['seen-a2', 'seen-a1']);
  const byTask = await get('/api/events?source=all&task=task-1');
  assert.equal(byTask.body.total, 2);
});

test('PostgreSQL filters become parameters after the limit and offset', async () => {
  const calls = [];
  const pool = { async query(sql, params) { calls.push({ sql, params }); return { rows: /COUNT/.test(sql) ? [{ total: '2' }] : [] }; } };
  const store = createMarketplaceEventRegistryPostgresStore({ pool });
  await store.listEventRegistry({ source: 'listing', subject: '7001', eventType: 'listing_observed', limit: 20 });
  assert.match(calls[0].sql, /WHERE events\.listing_id = \$3 AND events\.event_type = \$4/);
  assert.match(calls[0].sql, /ORDER BY events\.event_at DESC\s+LIMIT \$1\s+OFFSET \$2/);
  assert.deepEqual(calls[0].params, [20, 0, '7001', 'listing_observed']);

  calls.length = 0;
  assert.equal(await store.countEventRegistry({ source: 'workflow', taskId: 'run-1' }), 2);
  assert.match(calls[0].sql, /FROM workflow_events events WHERE events\.workflow_run_id <> 'server' AND events\.workflow_run_id = \$1/);
  assert.deepEqual(calls[0].params, ['run-1']);

  calls.length = 0;
  await store.listEventRegistry({ source: 'all', taskId: 'task-1', limit: 5 });
  const tables = calls.map((call) => call.sql.match(/FROM (\w+) events/)[1]);
  assert.deepEqual(tables.sort(), ['listing_events', 'resolve_queue_events', 'workflow_events'], 'only sources with tasks are asked');

  calls.length = 0;
  await store.getEventRegistryEvent('resolve', 'evt-1');
  assert.match(calls[0].sql, /WHERE events\.event_id = \$3/);
  assert.deepEqual(calls[0].params, [1, 0, 'evt-1']);
});

test('audit addresses round-trip, and Activity lines link to one event or to the narrowed log', async () => {
  const { auditFilterLabel, auditListParams, auditRouteHash, parseAuditRoute } = await import('../frontend/marketplace-monitor/audit-route.js');
  const { timelineAuditLink } = await import('../frontend/marketplace-monitor/listing-timeline.js');
  const hash = auditRouteHash({ source: 'listing', subject: '7001', type: 'listing_observed', event: 'lease-1:7001' });
  assert.equal(hash, '#/review?source=listing&subject=7001&type=listing_observed&event=lease-1%3A7001');
  assert.deepEqual(parseAuditRoute(hash), { source: 'listing', subject: '7001', type: 'listing_observed', event: 'lease-1:7001' });
  assert.equal(auditListParams(parseAuditRoute(hash)), 'subject=7001&type=listing_observed');
  assert.equal(auditFilterLabel({ subject: '7001', task: 't-1' }), 'subject 7001 · task t-1');
  assert.equal(auditRouteHash({}), '#/review');

  assert.deepEqual(timelineAuditLink({ source: 'listing', eventType: 'listing_observed', eventId: 'e1', count: 1 }, '7001'),
    { href: '#/review?source=listing&event=e1', text: 'details' });
  assert.deepEqual(timelineAuditLink({ source: 'listing', eventType: 'listing_observed', eventId: 'e2', count: 5 }, '7001'),
    { href: '#/review?source=listing&subject=7001&type=listing_observed', text: '5 events' });
  assert.deepEqual(timelineAuditLink({ source: 'resolve_queue', eventType: 'resolve_queue_added', eventId: 'q1', count: 1 }, '7001'),
    { href: '#/review?source=resolve&event=q1', text: 'details' });
});
