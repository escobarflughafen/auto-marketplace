const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  appendListingEvent,
  appendResolveQueueEvent,
  closeMarketplaceHomepageDatabase,
  openMarketplaceHomepageDatabase,
  upsertHomepageListing,
} = require('../scripts/marketplace-homepage-db');
const { createMarketplaceResolveQueuePostgresStore } = require('../scripts/marketplace-resolve-queue-postgres-store');
const { openMarketplaceTaskStore } = require('../scripts/marketplace-task-store');
const { createServer } = require('../scripts/serve-marketplace-homepage');

const ADMIN = 'test-admin-token-123456';

test('a listing timeline joins sightings to the explore round that found them, and the resolve queue', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-listing-timeline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'marketplace.db');

  const tasks = await openMarketplaceTaskStore({ dbPath });
  const walk = await tasks.submit({
    taskId: 'walk-task', taskSource: 'marketplace-workflow', taskType: 'collect_search_results',
    workerType: 'collector', strategy: 'facebook_explore', entityId: 'facebook_explore',
    payload: { query: 'Mamiya 7II and 80mm F4 Lens', querySource: 'round_random_walk', roundNumber: 3 },
  });
  await tasks.close();
  assert.ok(walk);

  const { db } = openMarketplaceHomepageDatabase(dbPath);
  const id = '8880001';
  upsertHomepageListing(db, { listingId: id, href: `https://www.facebook.com/marketplace/item/${id}/`, title: 'Mamiya 7', text: 'Mamiya 7' }, {});
  appendListingEvent(db, {
    eventId: 'seen-1', workflowRunId: 'walk-task', listingId: id, eventType: 'listing_observed',
    eventAt: '2026-12-08T01:00:00.000Z', workerId: 'local-worker-02', status: 'observed',
    content: { strategy: 'facebook_explore', rank: 4, cardText: 'CA$1,900 | Mamiya 7 | Vancouver', outcome: 'new' },
  });
  appendListingEvent(db, {
    eventId: 'seen-2', workflowRunId: 'walk-task', listingId: id, eventType: 'listing_observed',
    eventAt: '2026-12-08T02:00:00.000Z', workerId: 'local-worker-02', status: 'observed',
    content: { strategy: 'facebook_explore', rank: 9, cardText: 'CA$1,750 | Mamiya 7 | Vancouver', outcome: 'existing_updated' },
  });
  appendResolveQueueEvent(db, {
    listingId: id, eventType: 'resolve_queue_added', eventAt: '2026-12-08T03:00:00.000Z',
    actor: 'history-watch-scheduler', status: 'queued', content: { previousStatus: '' },
  });
  appendListingEvent(db, {
    eventId: 'done-1', workflowRunId: 'unknown-task', listingId: id, eventType: 'detail_capture_succeeded',
    eventAt: '2026-12-08T04:00:00.000Z', workerId: 'local-worker-03', status: 'done',
    content: { detail: { price: 'CA$ 1,700', previousPrice: 'CA$ 1,750', detailFullHtml: '<html>big</html>' } },
  });
  closeMarketplaceHomepageDatabase(db);

  const server = createServer({ port: 0, dbPath, adminToken: ADMIN, readOnlyToken: 'test-ro-token-1234567' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${base}/api/listings/${id}/events?limit=40`, { headers: { authorization: `Bearer ${ADMIN}` } });
  assert.equal(response.status, 200);
  const { events, more } = await response.json();
  assert.equal(more, false);
  assert.deepEqual(events.map((event) => event.eventType), [
    'detail_capture_succeeded', 'resolve_queue_added', 'listing_observed', 'listing_observed',
  ]);
  const [resolved, queued, latestSighting] = events;
  assert.deepEqual(resolved.details, { price: 'CA$ 1,700', previousPrice: 'CA$ 1,750' });
  assert.doesNotMatch(JSON.stringify(resolved), /detailFullHtml|<html>/, 'never the page HTML');
  assert.equal(resolved.task, undefined, 'an unknown task leaves the line without one');
  assert.equal(queued.source, 'resolve_queue');
  assert.equal(queued.actor, 'history-watch-scheduler');
  assert.equal(latestSighting.task.querySource, 'round_random_walk');
  assert.equal(latestSighting.task.query, 'Mamiya 7II and 80mm F4 Lens');
  assert.equal(latestSighting.task.roundNumber, 3);
  assert.match(latestSighting.task.ref, /^FE-/);
  assert.equal(latestSighting.details.price, 'CA$1,750');
  assert.equal(latestSighting.details.rank, 9);
});

test('PostgreSQL resolve queue events can be read for one listing', async () => {
  const calls = [];
  const pool = { async query(sql, params) { calls.push({ sql, params }); return { rows: [] }; } };
  const store = createMarketplaceResolveQueuePostgresStore({ pool });
  await store.listResolveQueueEvents({ limit: 20, listingId: '123' });
  await store.listResolveQueueEvents({ limit: 30 });
  assert.match(calls[0].sql, /WHERE listing_id = \$2/);
  assert.deepEqual(calls[0].params, [20, '123']);
  assert.doesNotMatch(calls[1].sql, /WHERE/);
  assert.deepEqual(calls[1].params, [30]);
});

test('sightings fold by kind of task and say which queries found the listing', async () => {
  const { describeTimelineLine, foldTimeline } = await import('../frontend/marketplace-monitor/listing-timeline.js');
  const walkTask = { strategy: 'facebook_explore', query: 'Mamiya 7II', querySource: 'round_random_walk', roundNumber: 3, ref: 'FE-AAAAAA' };
  const seedTask = { strategy: 'facebook_explore', query: 'mamiya 7', querySource: 'seed', roundNumber: 1, ref: 'FE-BBBBBB' };
  const events = [
    { eventType: 'detail_capture_failed', eventAt: '5', attempt: 2, willRetry: true, error: 'showed /login/', errorCode: 'login_wall', workerId: 'w3', task: { strategy: 'facebook_detail', ref: 'FD-CCCCCC', query: '' }, details: {} },
    { eventType: 'listing_observed', eventAt: '4', workerId: 'w2', task: walkTask, details: { rank: 9, price: 'CA$1,750' } },
    { eventType: 'listing_observed', eventAt: '3', workerId: 'w2', task: seedTask, details: { rank: 4, price: 'CA$1,900' }, outcome: 'new' },
    { eventType: 'listing_observed', eventAt: '2', workerId: 'w1', details: { strategy: 'facebook_search', rank: 1 } },
    { source: 'resolve_queue', eventType: 'resolve_queue_cleared', eventAt: '1', actor: 'history-watch-cleanup', details: { previousStatus: 'queued' } },
  ];
  const lines = foldTimeline(events);
  assert.deepEqual(lines.map((line) => [line.eventType, line.count]), [
    ['detail_capture_failed', 1], ['listing_observed', 2], ['listing_observed', 1], ['resolve_queue_cleared', 1],
  ]);

  const failed = describeTimelineLine(lines[0]);
  assert.equal(failed.tone, 'failed');
  assert.deepEqual(failed.extra, ['attempt 2', 'will retry']);
  assert.deepEqual(failed.context, ['Facebook resolve', 'FD-CCCCCC', 'w3']);
  assert.equal(failed.reason, 'Login page shown — showed /login/');

  const explore = describeTimelineLine(lines[1]);
  assert.deepEqual(explore.extra, ['2 times', 'includes first sighting']);
  assert.deepEqual(explore.context, [
    'Facebook explore', 'random walk “Mamiya 7II”, seed “mamiya 7”', 'rank 4–9', 'price CA$1,900 → CA$1,750', 'w2',
  ]);

  const queue = describeTimelineLine(lines[3]);
  assert.equal(queue.label, 'Removed from the resolve queue');
  assert.equal(queue.tone, 'queue');
  assert.deepEqual(queue.extra, ['was queued']);
  assert.deepEqual(queue.context, ['by history-watch-cleanup']);
});
