const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');

const {
  priceAmount,
  diffCheck,
  planNextCheck,
  createWatchlistStore,
  createWatchlistHook,
} = require('../scripts/marketplace-watchlist-store');
const { createTaskHookRegistry } = require('../scripts/marketplace-task-hooks');
const { createSoldTrackerHook } = require('../scripts/marketplace-sold-tracker-hook');
const { parseSchedulesYaml } = require('../scripts/marketplace-schedules-yaml');
const {
  openMarketplaceHomepageDatabase,
  closeMarketplaceHomepageDatabase,
  upsertHomepageListing,
  markHomepageListingProcessed,
  markHomepageListingInactive,
} = require('../scripts/marketplace-homepage-db');
const { createServer } = require('../scripts/serve-marketplace-homepage');

const HOUR = 3_600_000;

test('a price is read from its text, and a listing with no number has none', () => {
  assert.equal(priceAmount('CA$ 1,234'), 1234);
  assert.equal(priceAmount('CA$1,899.50'), 1899.5);
  assert.equal(priceAmount('刚刚上架'), null);
  assert.equal(priceAmount(''), null);
});

test('a check is compared with the last: price moves, the target, pending sale, sold, back on sale', () => {
  const was = { status: 'done', price: 'CA$ 2,000', amount: 2000 };
  assert.deepEqual(diffCheck(was, { status: 'done', price: 'CA$ 2,000', amount: 2000 }), [], 'nothing changed');
  assert.deepEqual(diffCheck(was, { status: 'done', price: 'CA$ 1,700', amount: 1700 }),
    [{ kind: 'price_drop', from: 'CA$ 2,000', to: 'CA$ 1,700', detail: '-15%' }]);
  assert.equal(diffCheck(was, { status: 'done', price: 'CA$ 2,100', amount: 2100 })[0].kind, 'price_up');
  assert.deepEqual(diffCheck(was, { status: 'done', price: 'CA$ 1,700', amount: 1700 }, { targetPrice: 1800 }).map((e) => e.kind),
    ['price_drop', 'at_target']);
  assert.deepEqual(diffCheck({ ...was, price: 'CA$ 1,700', amount: 1700 }, { status: 'done', price: 'CA$ 1,650', amount: 1650 }, { targetPrice: 1800 }).map((e) => e.kind),
    ['price_drop'], 'already under the target: no second at_target');
  assert.deepEqual(diffCheck(was, { status: 'pending_sale', price: 'CA$ 2,000', amount: 2000 }).map((e) => e.kind), ['pending_sale']);
  assert.deepEqual(diffCheck({ ...was, status: 'pending_sale' }, { status: 'done', price: 'CA$ 2,000', amount: 2000 }).map((e) => e.kind), ['back_on_sale']);
  assert.deepEqual(diffCheck(was, { status: 'sold', price: 'CA$ 1', amount: 1 }).map((e) => e.kind), ['sold'], 'a sold page\'s price is not a drop');
  assert.deepEqual(diffCheck(was, { status: 'removed', price: '', amount: null }).map((e) => e.kind), ['removed']);
  // from free there is no percentage (not "+Infinity%")
  assert.deepEqual(diffCheck({ status: 'done', price: 'Free', amount: 0 }, { status: 'done', price: 'CA$ 50', amount: 50 }),
    [{ kind: 'price_up', from: 'Free', to: 'CA$ 50', detail: '' }]);
});

test('checks come sooner after a change and further apart while quiet, and stop when it is over', () => {
  const now = Date.parse('2026-12-17T00:00:00Z');
  const at = (plan) => (Date.parse(plan.nextCheckAt) - now) / HOUR;
  assert.equal(at(planNextCheck({ now, listingStatus: 'done', intervalS: 6 * 3600 })), 12, 'quiet: doubles');
  assert.equal(at(planNextCheck({ now, listingStatus: 'done', intervalS: 48 * 3600 })), 48, 'up to two days');
  assert.equal(at(planNextCheck({ now, listingStatus: 'done', intervalS: 0 })), 6, 'from six hours');
  assert.equal(at(planNextCheck({ now, listingStatus: 'done', intervalS: 24 * 3600, changed: true })), 2, 'a change: soon');
  assert.equal(at(planNextCheck({ now, listingStatus: 'pending_sale', intervalS: 24 * 3600 })), 3, 'pending sale: watchful');
  assert.equal(at(planNextCheck({ now, listingStatus: 'done', intervalS: 24 * 3600, amount: 1900, targetPrice: 1800 })), 3, 'near the target');
  assert.equal(at(planNextCheck({ now, listingStatus: 'done', intervalS: 24 * 3600, amount: 2500, targetPrice: 1800 })), 48);
  for (const ended of [{ listingStatus: 'sold' }, { listingStatus: 'removed' }, { listingStatus: 'done', userStatus: 'bought' }, { listingStatus: 'done', userStatus: 'passed' }]) {
    assert.deepEqual(planNextCheck({ now, ...ended }).nextCheckAt, '', JSON.stringify(ended));
  }
});

function tempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-watchlist-'));
  const dbPath = path.join(dir, 'marketplace.db');
  const { db } = openMarketplaceHomepageDatabase(dbPath);
  t.after(() => {
    try { closeMarketplaceHomepageDatabase(db); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, dbPath };
}

function addListing(db, listingId, price, title = 'Nikon Z7 II body') {
  upsertHomepageListing(db, { listingId, href: `https://www.facebook.com/marketplace/item/${listingId}/`, title, text: `${price} | ${title} | Vancouver, BC`, rank: 1, source: 'search' }, { source: 'search' });
}
const resolveAt = (db, listingId, price) => markHomepageListingProcessed(db, listingId, { title: 'Nikon Z7 II body', listingContent: { price, location: 'Vancouver, BC' } });

test('a watched listing is checked on its schedule, and each check records what changed', async (t) => {
  const { db } = tempDb(t);
  let now = Date.parse('2026-12-17T10:00:00Z');
  const store = createWatchlistStore(db, { clock: () => now });
  const hook = createWatchlistHook({ store, logger: null });
  addListing(db, '1001', 'CA$ 2,000');
  addListing(db, '1002', 'CA$ 900', 'Ricoh GR III');

  const item = await store.add({ listingId: '1001', note: 'ask about shutter count', targetPrice: 1800 });
  assert.equal(item.price, 'CA$ 2,000');
  assert.equal(item.amount, 2000);
  assert.equal(item.nextCheckAt, new Date(now).toISOString(), 'never resolved: checked at the next round');
  assert.equal((await store.add({ listingId: '1001' })).note, 'ask about shutter count', 'adding twice keeps the first');
  await assert.rejects(store.add({ listingId: 'nope' }), /Unknown listing/);
  assert.deepEqual(await store.listDue(), ['1001']);

  // the timer queues it: not due again while the check is on its way
  await store.markQueued(['1001']);
  assert.deepEqual(await store.listDue(), []);

  // the check lands: nothing changed -> a quiet check, the next one in 12h
  resolveAt(db, '1001', 'CA$ 2,000');
  assert.deepEqual((await hook.afterListingResolved({ listingId: '1001', nextStatus: 'done' })).events, []);
  let watched = await store.get('1001');
  assert.equal(watched.unseen, 0);
  assert.equal(Date.parse(watched.nextCheckAt) - now, 12 * HOUR);

  // a price drop under the target: recorded, unseen, and checked again in 2h
  now += 12 * HOUR;
  resolveAt(db, '1001', 'CA$ 1,700');
  const events = (await hook.afterListingResolved({ listingId: '1001', nextStatus: 'done' })).events;
  assert.deepEqual(events.map((e) => e.kind), ['price_drop', 'at_target']);
  watched = await store.get('1001');
  assert.equal(watched.price, 'CA$ 1,700');
  assert.equal(watched.baselinePrice, 'CA$ 2,000', 'what it was when added stays');
  assert.equal(watched.unseen, 1);
  assert.equal(Date.parse(watched.nextCheckAt) - now, 2 * HOUR);
  assert.deepEqual(await store.counts(), { total: 1, changed: 1 });
  assert.deepEqual((await store.listEvents('1001')).map((e) => e.kind).sort(), ['added', 'at_target', 'price_drop']);
  await store.markSeen('1001');
  assert.equal((await store.get('1001')).unseen, 0);

  // pending sale, then sold: the checking ends
  now += 2 * HOUR;
  markHomepageListingInactive(db, '1001', 'pending_sale', { listingContent: { price: 'CA$ 1,700' } });
  assert.deepEqual((await hook.afterListingResolved({ listingId: '1001', nextStatus: 'pending_sale' })).events.map((e) => e.kind), ['pending_sale']);
  assert.equal(Date.parse((await store.get('1001')).nextCheckAt) - now, 2 * HOUR, 'a change and pending: 2h');
  now += 2 * HOUR;
  markHomepageListingInactive(db, '1001', 'sold', { listingContent: { price: 'CA$ 1,700' } });
  assert.deepEqual((await hook.afterListingResolved({ listingId: '1001', nextStatus: 'sold' })).events.map((e) => e.kind), ['sold']);
  watched = await store.get('1001');
  assert.equal(watched.nextCheckAt, '');
  assert.ok(watched.endedAt);

  // a listing the site says is gone is recorded as removed; an unwatched one is left alone
  await store.add({ listingId: '1002' });
  assert.equal((await hook.afterListingResolveFailed({ listingId: '1002', outcome: { kind: 'retry' } })).handled, false);
  assert.deepEqual((await hook.afterListingResolveFailed({ listingId: '1002', outcome: { kind: 'gone' } })).events.map((e) => e.kind), ['removed']);
  // it reads as removed (the listing row keeps its own last status), and following it again
  // after passing does not check a listing that is gone
  assert.equal((await store.get('1002')).listingStatus, 'removed');
  await store.update('1002', { status: 'passed' });
  assert.equal((await store.update('1002', { status: 'watching' })).nextCheckAt, '');
  assert.equal((await hook.afterListingResolved({ listingId: '9999', nextStatus: 'done' })).events, null);

  // the person's own status: bought ends the checking, watching again checks now
  addListing(db, '1003', 'CA$ 500', 'Contax G2');
  await store.add({ listingId: '1003' });
  assert.equal((await store.update('1003', { status: 'bought' })).nextCheckAt, '');
  assert.equal((await store.update('1003', { status: 'watching' })).nextCheckAt, new Date(now).toISOString());
  // passed: a later resolve keeps it current but raises nothing
  await store.update('1003', { status: 'passed' });
  resolveAt(db, '1003', 'CA$ 400');
  assert.deepEqual((await hook.afterListingResolved({ listingId: '1003', nextStatus: 'done' })).events, []);
  const passed = await store.get('1003');
  assert.equal(passed.price, 'CA$ 400');
  assert.equal(passed.unseen, 0);
  assert.equal(passed.nextCheckAt, '');
  assert.equal((await store.listEvents('1003')).some((e) => e.kind === 'price_drop'), false);
  await store.update('1003', { status: 'watching' });
  await assert.rejects(store.update('1003', { status: 'maybe' }), /one of: watching/);
  await assert.rejects(store.update('1003', { targetPrice: 'cheap' }), /number/);
  assert.equal((await store.remove('1003')).listingId, '1003');
  assert.equal(await store.get('1003'), null);
  assert.deepEqual(await store.listEvents('1003'), []);
});

test('a watchlist schedule round takes the due listings, forced, and holds them; other rounds are left alone', async (t) => {
  const { db } = tempDb(t);
  const store = createWatchlistStore(db);
  addListing(db, '2001', 'CA$ 300');
  addListing(db, '2002', 'CA$ 400');
  await store.add({ listingId: '2001' });
  await store.add({ listingId: '2002' });
  const hooks = createTaskHookRegistry({ logger: null });
  hooks.register(createSoldTrackerHook());
  hooks.register(createWatchlistHook({ store, logger: null }));

  const round = (scope, candidateIds = []) => hooks.pipe('beforeResolveQuerySchedule',
    { candidateIds, force: false, groupLabel: 'Scheduled' },
    { db, postgres: false, payload: { scope, query: '' }, limit: 20 });

  const first = await round('watchlist');
  assert.deepEqual(first.candidateIds.sort(), ['2001', '2002']);
  assert.equal(first.force, true, 'a check is always forced (past the 24h rule)');
  assert.equal(first.groupLabel, 'Watchlist check');
  assert.deepEqual((await round('watchlist')).candidateIds, [], 'held until their checks land');

  const unresolved = await round('unresolved', ['9001']);
  assert.deepEqual(unresolved.candidateIds, ['9001'], 'a query round keeps its own listings');
  assert.equal(unresolved.force, false);

  // a schedule of the watchlist scope needs no query in the Schedules YAML
  const parsed = parseSchedulesYaml('version: 1\nschedules:\n  - key: wl\n    kind: resolve_query\n    every: 15m\n    scope: watchlist\n    maxItems: 20\n');
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.schedules[0].scope, 'watchlist');
  assert.match(parseSchedulesYaml('version: 1\nschedules:\n  - key: q\n    kind: resolve_query\n    every: 15m\n    scope: unresolved\n').errors[0], /non-empty "query"/);
});

test('the watchlist API: follow, list, change, check soon, mark seen, stop; read-only can only look', async (t) => {
  const { db, dbPath } = tempDb(t);
  addListing(db, '3001', 'CA$ 1,900');
  closeMarketplaceHomepageDatabase(db);
  const server = createServer({ dbPath, adminToken: 'admin', readOnlyToken: 'reader', workerToken: 'worker', ebayTaskWorker: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, token = 'admin', body) => {
    const response = await fetch(base + route, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };

  assert.equal((await call('POST', '/api/watchlist', 'reader', { listingId: '3001' })).status, 403);
  const added = await call('POST', '/api/watchlist', 'admin', { listingId: '3001', targetPrice: 1700, note: 'Burnaby?' });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.item.price, 'CA$ 1,900');
  assert.equal(added.body.item.title, 'Nikon Z7 II body');
  // the first watched listing makes the checking schedule: a resolve query of scope watchlist
  assert.equal(added.body.scheduleCreated, true);
  assert.equal(added.body.checks.enabled, true);
  assert.equal(added.body.checks.intervalMs, 15 * 60_000);
  assert.equal(added.body.checks.maxItems, 20);
  const schedules = (await call('GET', '/api/task-schedules', 'reader')).body.schedules || [];
  const watching = schedules.filter((schedule) => schedule.task?.payload?.scope === 'watchlist');
  assert.equal(watching.length, 1);
  assert.equal(watching[0].task.strategy, 'resolve_query');
  assert.equal(watching[0].task.payload.query, '', 'no query: the hook names the listings');
  assert.equal((await call('POST', '/api/watchlist', 'admin', { listingId: 'missing' })).status, 404);

  const listed = await call('GET', '/api/watchlist', 'reader');
  assert.deepEqual(listed.body.items.map((item) => [item.listingId, item.targetPrice, item.note]), [['3001', 1700, 'Burnaby?']]);
  assert.deepEqual((await call('GET', '/api/watchlist/ids', 'reader')).body.ids, ['3001']);
  assert.equal(listed.body.checks.ref, added.body.checks.ref, 'the page names the schedule');
  const again = await call('POST', '/api/watchlist/schedule', 'admin', {});
  assert.equal(again.status, 200);
  assert.equal(again.body.scheduleCreated, false, 'one schedule: an existing one is kept as it is');

  assert.equal((await call('PATCH', '/api/watchlist/3001', 'admin', { status: 'contacted' })).body.item.status, 'contacted');
  assert.equal((await call('PATCH', '/api/watchlist/3001', 'admin', { status: 'maybe' })).status, 400);
  assert.equal((await call('POST', '/api/watchlist/3001/check', 'admin')).status, 200);
  assert.equal((await call('POST', '/api/watchlist/seen', 'admin', {})).body.counts.changed, 0);
  assert.deepEqual((await call('GET', '/api/watchlist/3001/events', 'reader')).body.events.map((e) => e.kind).sort(), ['added', 'status']);
  assert.equal((await call('DELETE', '/api/watchlist/3001', 'admin')).status, 200);
  assert.equal((await call('DELETE', '/api/watchlist/3001', 'admin')).status, 404);
  assert.deepEqual((await call('GET', '/api/watchlist', 'reader')).body.items, []);
});

test('two first watches at once make one checking schedule', async (t) => {
  const { db, dbPath } = tempDb(t);
  addListing(db, '4001', 'CA$ 1,900');
  addListing(db, '4002', 'CA$ 2,200', 'Ricoh GR IV');
  closeMarketplaceHomepageDatabase(db);
  const server = createServer({ dbPath, adminToken: 'admin', readOnlyToken: 'reader', workerToken: 'worker', ebayTaskWorker: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const watch = (listingId) => fetch(`${base}/api/watchlist`, { method: 'POST', headers: { authorization: 'Bearer admin', 'content-type': 'application/json' }, body: JSON.stringify({ listingId }) });
  const responses = await Promise.all([watch('4001'), watch('4002')]);
  assert.deepEqual(responses.map((response) => response.status), [201, 201]);
  const { schedules = [] } = await (await fetch(`${base}/api/task-schedules`, { headers: { authorization: 'Bearer admin' } })).json();
  assert.equal(schedules.filter((schedule) => schedule.task?.payload?.scope === 'watchlist').length, 1);
});
