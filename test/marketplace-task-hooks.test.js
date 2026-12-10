'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTaskHookRegistry } = require('../scripts/marketplace-task-hooks');
const {
  computeNextRecheckAt,
  extractSoldTransition,
  detectAbsentListingIds,
  selectDueRecheckListingIds,
  resolveFailureOutcome,
  createSoldTrackerHook,
} = require('../scripts/marketplace-sold-tracker-hook');
const {
  openMarketplaceHomepageDatabase,
  closeMarketplaceHomepageDatabase,
  upsertHomepageListing,
  getHomepageListing,
} = require('../scripts/marketplace-homepage-db');
const { storeListingDetail } = require('../scripts/marketplace-sites');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function tempDbPath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-hooks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'test.db');
}

test('createTaskHookRegistry isolates hook errors, composes pipe, and supports unregister', async () => {
  const warnings = [];
  const registry = createTaskHookRegistry({ logger: { warn: (msg) => warnings.push(msg) } });
  const calls = [];

  const unregisterBad = registry.register({
    name: 'bad-hook',
    afterListingResolved() {
      throw new Error('boom');
    },
    beforeResolveQuerySchedule() {
      throw new Error('pipe-boom');
    },
  });
  registry.register({
    name: 'good-hook',
    afterListingResolved(ctx) {
      calls.push(ctx.listingId);
      return 'ok';
    },
    beforeResolveQuerySchedule({ state }) {
      return { candidateIds: state.candidateIds.slice(0, 1), force: true };
    },
  });

  assert.throws(() => registry.register({ name: 'good-hook' }), /Duplicate task hook/);
  assert.deepEqual(registry.list().map((h) => h.name), ['bad-hook', 'good-hook']);

  const results = await registry.run('afterListingResolved', { listingId: '123' });
  assert.equal(results.length, 2);
  assert.equal(results[0].ok, false);
  assert.equal(results[1].ok, true);
  assert.deepEqual(calls, ['123']);
  assert.equal(warnings.length, 1);

  const piped = await registry.pipe('beforeResolveQuerySchedule', { candidateIds: ['a', 'b'], force: false }, {});
  assert.deepEqual(piped, { candidateIds: ['a'], force: true });

  unregisterBad();
  assert.deepEqual(registry.list().map((h) => h.name), ['good-hook']);
});

test('computeNextRecheckAt applies decaying cadence and stops on terminal or >45d listings', () => {
  const now = Date.parse('2026-12-09T00:00:00.000Z');
  assert.equal(computeNextRecheckAt({ status: 'sold', firstSeenAt: '2026-12-08T00:00:00.000Z', now }), '');
  assert.equal(computeNextRecheckAt({ status: 'removed', firstSeenAt: '2026-12-08T00:00:00.000Z', now }), '');
  assert.equal(
    computeNextRecheckAt({ status: 'pending_sale', firstSeenAt: '2026-12-08T00:00:00.000Z', now }),
    new Date(now + 12 * HOUR).toISOString(),
  );
  // 2 days old -> +24h
  assert.equal(
    computeNextRecheckAt({ status: 'done', firstSeenAt: new Date(now - 2 * DAY).toISOString(), now }),
    new Date(now + DAY).toISOString(),
  );
  // 10 days old -> +3d
  assert.equal(
    computeNextRecheckAt({ status: 'done', firstSeenAt: new Date(now - 10 * DAY).toISOString(), now }),
    new Date(now + 3 * DAY).toISOString(),
  );
  // 30 days old -> +7d
  assert.equal(
    computeNextRecheckAt({ status: 'done', firstSeenAt: new Date(now - 30 * DAY).toISOString(), now }),
    new Date(now + 7 * DAY).toISOString(),
  );
  // 50 days old -> stop
  assert.equal(
    computeNextRecheckAt({ status: 'done', firstSeenAt: new Date(now - 50 * DAY).toISOString(), now }),
    '',
  );
});

test('extractSoldTransition preserves lastActivePrice and computes daysOnMarket', () => {
  const now = Date.parse('2026-12-09T12:00:00.000Z');
  const transition = extractSoldTransition({
    previousListing: {
      detail_status: 'done',
      detail_price: 'CA$ 1,300',
      first_seen_at: '2026-12-04T00:00:00.000Z',
    },
    nextStatus: 'sold',
    content: { price: '' },
    now,
  });
  assert.equal(transition.changedToInactive, true);
  assert.equal(transition.lastActivePrice, 'CA$ 1,300');
  assert.equal(transition.soldDetectedAt, '2026-12-09T12:00:00.000Z');
  assert.equal(transition.daysOnMarket, 5.5);
});

test('detectAbsentListingIds and selectDueRecheckListingIds respect cooldowns, grace periods, and ordering', () => {
  const now = Date.parse('2026-12-09T00:00:00.000Z');
  const activeRows = [
    { listing_id: 'still-here', detail_status: 'done', first_seen_at: new Date(now - 2 * DAY).toISOString(), last_seen_at: new Date(now - 5 * HOUR).toISOString(), detail_completed_at: new Date(now - 20 * HOUR).toISOString() },
    { listing_id: 'absent-valid', detail_status: 'done', first_seen_at: new Date(now - 2 * DAY).toISOString(), last_seen_at: new Date(now - 5 * HOUR).toISOString(), detail_completed_at: new Date(now - 20 * HOUR).toISOString() },
    { listing_id: 'too-fresh', detail_status: 'done', first_seen_at: new Date(now - 2 * DAY).toISOString(), last_seen_at: new Date(now - 10 * 60_000).toISOString(), detail_completed_at: new Date(now - 20 * HOUR).toISOString() },
    { listing_id: 'checked-recently', detail_status: 'done', first_seen_at: new Date(now - 2 * DAY).toISOString(), last_seen_at: new Date(now - 5 * HOUR).toISOString(), detail_completed_at: new Date(now - 2 * HOUR).toISOString() },
    { listing_id: 'too-old', detail_status: 'done', first_seen_at: new Date(now - 60 * DAY).toISOString(), last_seen_at: new Date(now - 5 * HOUR).toISOString(), detail_completed_at: new Date(now - 20 * HOUR).toISOString() },
  ];
  assert.deepEqual(
    detectAbsentListingIds({ activeRows, observedIds: ['still-here'], now }),
    ['absent-valid'],
  );

  const due = selectDueRecheckListingIds({
    now,
    limit: 2,
    rows: [
      { listing_id: 'future', detail_status: 'done', first_seen_at: new Date(now - DAY).toISOString(), next_recheck_at: new Date(now + HOUR).toISOString() },
      { listing_id: 'overdue-older', detail_status: 'done', first_seen_at: new Date(now - 2 * DAY).toISOString(), next_recheck_at: new Date(now - 6 * HOUR).toISOString() },
      { listing_id: 'overdue-newer', detail_status: 'pending_sale', first_seen_at: new Date(now - 2 * DAY).toISOString(), next_recheck_at: new Date(now - HOUR).toISOString() },
      { listing_id: 'already-sold', detail_status: 'sold', first_seen_at: new Date(now - 2 * DAY).toISOString(), next_recheck_at: new Date(now - 10 * HOUR).toISOString() },
    ],
  });
  assert.deepEqual(due, ['overdue-older', 'overdue-newer']);
});

test('sold-tracker hook integrates end-to-end with SQLite DB, removed status, absence budget, and RQ recheck', async (t) => {
  const dbPath = tempDbPath(t);
  const { db } = openMarketplaceHomepageDatabase({ dbPath, dialect: 'sqlite' });
  t.after(() => closeMarketplaceHomepageDatabase(db));

  const now = Date.parse('2026-12-09T00:00:00.000Z');
  const firstSeen = new Date(now - 2 * DAY).toISOString();
  const oldSeen = new Date(now - 6 * HOUR).toISOString();
  const oldCompleted = new Date(now - 20 * HOUR).toISOString();

  for (const id of ['100001', '100002', '100003']) {
    upsertHomepageListing(db, {
      listingId: id,
      href: `https://www.facebook.com/marketplace/item/${id}/`,
      title: `Pentax 67 #${id}`,
      text: `CA$ 1,200 | Pentax 67 #${id} | Vancouver, BC`,
      source: 'search',
      sourceKeyword: 'pentax 67',
      observedAt: firstSeen,
    });
    db.prepare(`
      UPDATE homepage_listings
      SET detail_status = 'done', detail_price = 'CA$ 1,200',
          first_seen_at = ?, last_seen_at = ?, detail_completed_at = ?
      WHERE listing_id = ?
    `).run(firstSeen, oldSeen, oldCompleted, id);
  }

  // Verify storeListingDetail preserves 'removed' status (e.g. Goofish 已下架)
  storeListingDetail(db, '100003', {
    title: 'Pentax 67 #100003',
    listingContent: { availabilityStatus: 'removed', availabilityReason: 'goofish_status:已下架', price: '' },
  });
  assert.equal(getHomepageListing(db, '100003').detail_status, 'removed');

  const registry = createTaskHookRegistry();
  const submitted = [];
  registry.register(createSoldTrackerHook({
    clock: () => now,
    dailyRecheckBudget: 2,
    minObservedForAbsence: 2,
  }));

  // 1. afterListingResolved -> transitions 100001 to sold and logs transition event
  const prev1 = getHomepageListing(db, '100001');
  await registry.run('afterListingResolved', {
    db,
    postgres: false,
    task: { taskId: 'task-1' },
    attempt: { leaseId: 'lease-1' },
    worker: { worker_id: 'w1' },
    listingId: '100001',
    previousListing: prev1,
    nextStatus: 'sold',
    content: { price: '', availabilityReason: 'sold_badge' },
  });
  const after1 = getHomepageListing(db, '100001');
  assert.equal(after1.next_recheck_at, '');
  assert.equal(after1.sold_detected_at, '2026-12-09T00:00:00.000Z');
  assert.equal(after1.last_active_price, 'CA$ 1,200');
  const events1 = db.prepare("SELECT * FROM listing_events WHERE listing_id = ? AND event_type = 'listing_status_transition'").all('100001');
  assert.equal(events1.length, 1);

  // Mark 100001 as sold in DB as storeListingDetail would
  db.prepare("UPDATE homepage_listings SET detail_status = 'sold' WHERE listing_id = '100001'").run();

  // 2. afterCollectBatch -> detects 100002 is absent from fresh search for 'pentax 67' and queues it
  const [batchRes] = await registry.run('afterCollectBatch', {
    db,
    postgres: false,
    strategy: 'facebook_search',
    source: 'search',
    query: 'pentax 67',
    observedIds: ['999001', '999002'],
    submitResolveTasks: async (ids, opts) => {
      submitted.push({ ids, opts });
      return { groupId: 'RG-ABSENT', listingCount: ids.length };
    },
  });
  assert.deepEqual(batchRes.value.absentIds, ['100002']);
  assert.equal(batchRes.value.queued, 1);
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0].ids, ['100002']);
  assert.equal(getHomepageListing(db, '100002').next_recheck_at, '2026-12-09T00:00:00.000Z');

  // 3. beforeResolveQuerySchedule -> scope: 'recheck' selects 100002 (now due) and respects remaining budget (1)
  const piped = await registry.pipe(
    'beforeResolveQuerySchedule',
    { candidateIds: ['100001', '100002', '100003'], force: false, groupLabel: 'Default' },
    { db, postgres: false, payload: { scope: 'recheck', query: 'pentax 67' }, limit: 10 },
  );
  assert.deepEqual(piped.candidateIds, ['100002']);
  assert.equal(piped.force, true);
  assert.match(piped.groupLabel, /Sold recheck: pentax 67/);

  // 4. afterListingResolveFailed with LISTING_UNAVAILABLE clears next_recheck_at without setting sold_detected_at
  await registry.run('afterListingResolveFailed', {
    db,
    postgres: false,
    task: { taskId: 'task-2' },
    attempt: { leaseId: 'lease-2' },
    worker: { worker_id: 'w1' },
    listingId: '100002',
    previousListing: getHomepageListing(db, '100002'),
    errorCode: 'LISTING_UNAVAILABLE',
    willRetry: false,
  });
  const after2 = getHomepageListing(db, '100002');
  assert.equal(after2.next_recheck_at, '');
  assert.equal(after2.sold_detected_at, '');
  assert.equal(after2.last_active_price, 'CA$ 1,200');
  const removed = db.prepare("SELECT content_json FROM listing_events WHERE listing_id = '100002' AND event_type = 'listing_status_transition'").all();
  assert.equal(removed.length, 1, 'the code is matched whatever its case');

  // 5. a listing the site did not show: the recorded outcome decides, and says how long it was listed
  const gonePrev = { ...getHomepageListing(db, '100003'), detail_status: 'pending' };   // as it was before the failure was recorded
  await registry.run('afterListingResolveFailed', {
    db, postgres: false, task: { taskId: 'task-3' }, attempt: { leaseId: 'lease-3' }, worker: { worker_id: 'w1' },
    listingId: '100003', previousListing: gonePrev, errorCode: 'detail_inaccessible', willRetry: false,
    outcome: { kind: 'gone', reason: 'The site did not show this listing, and no search has shown it for 20 days', listedDays: 2.5, lastSeenAt: '2026-11-18T00:00:00.000Z' },
  });
  const [goneEvent] = db.prepare("SELECT content_json FROM listing_events WHERE listing_id = '100003' AND event_type = 'listing_status_transition'").all();
  const goneContent = JSON.parse(goneEvent.content_json);
  assert.equal(goneContent.nextStatus, 'removed');
  assert.equal(goneContent.listedDays, 2.5);
  assert.match(goneContent.reason, /20 days/);
  // one to be tried again is left alone
  const [retried] = await registry.run('afterListingResolveFailed', {
    db, postgres: false, task: { taskId: 'task-4' }, attempt: { leaseId: 'lease-4' }, worker: { worker_id: 'w1' },
    listingId: '100001', previousListing: getHomepageListing(db, '100001'), errorCode: 'detail_inaccessible', willRetry: false,
    outcome: { kind: 'retry' },
  });
  assert.equal(retried.value.handled, false);
});

test('resolveFailureOutcome: gone, try again, or a failed attempt', () => {
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const listing = (lastSeenDaysAgo, extra = {}) => ({
    detail_status: 'pending',
    first_seen_at: new Date(now - (lastSeenDaysAgo + 3) * DAY).toISOString(),
    last_seen_at: new Date(now - lastSeenDaysAgo * DAY).toISOString(),
    ...extra,
  });
  const gone = resolveFailureOutcome({ errorCode: 'detail_inaccessible', listing: listing(40), now });
  assert.equal(gone.kind, 'gone');
  assert.equal(gone.daysOutOfSearch, 40);
  assert.equal(gone.listedDays, 3);
  assert.match(gone.reason, /no search has shown it for 40 days/);
  assert.equal(resolveFailureOutcome({ errorCode: 'detail_inaccessible', listing: listing(14), now }).kind, 'gone', 'two weeks is enough');
  assert.equal(resolveFailureOutcome({ errorCode: 'detail_inaccessible', listing: listing(13.9), now }).kind, 'retry');
  assert.equal(resolveFailureOutcome({ errorCode: 'detail_inaccessible', listing: listing(0.01), now, isRetry: true }).kind, 'error');
  assert.equal(resolveFailureOutcome({ errorCode: 'listing_unavailable', listing: listing(0.01), now }).kind, 'gone', 'the site said so');
  assert.equal(resolveFailureOutcome({ errorCode: 'LISTING_UNAVAILABLE', listing: listing(0.01), now }).kind, 'gone');
  // nothing to decide
  assert.equal(resolveFailureOutcome({ errorCode: 'detail_inaccessible', listing: listing(40), now, willRetry: true }).kind, 'none');
  assert.equal(resolveFailureOutcome({ errorCode: 'timeout', listing: listing(40), now }).kind, 'none');
  assert.equal(resolveFailureOutcome({ errorCode: 'detail_inaccessible', listing: null, now }).kind, 'none');
  assert.equal(resolveFailureOutcome({ errorCode: 'detail_inaccessible', listing: listing(40, { detail_status: 'sold' }), now }).kind, 'none', 'a sold listing stays sold');
});
