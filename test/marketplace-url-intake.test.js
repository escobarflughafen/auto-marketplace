const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const { planUrlIntake } = require('../scripts/marketplace-url-intake');
const { createServer } = require('../scripts/serve-marketplace-homepage');

const FB_ITEM = 'https://www.facebook.com/marketplace/item/2149531935914104/';

test('pasted URLs are sorted into resolves, collects and refusals with a reason', () => {
  const { entries, counts } = planUrlIntake(`
    ${FB_ITEM}?ref=search&tracking=abc
    ${FB_ITEM}
    https://www.goofish.com/item?id=987654321012&spm=a21ybx
    https://www.facebook.com/marketplace/search/?query=pentax%2067
    https://www.facebook.com/marketplace/vancouver/search/?query=leica&minPrice=100
    https://www.facebook.com/marketplace/
    https://www.facebook.com/marketplace/category/vehicles
    https://www.goofish.com/search?q=hasselblad
    https://www.goofish.com/
    http://10.0.0.1/admin
    https://example.com/
    not-a-url
  `);
  assert.deepEqual(entries.map((entry) => entry.action), [
    'resolve', 'duplicate', 'resolve', 'collect', 'rejected', 'collect', 'rejected', 'collect', 'rejected', 'rejected', 'rejected', 'rejected',
  ]);
  assert.equal(entries[0].listingId, '2149531935914104');
  assert.equal(entries[0].href, FB_ITEM, 'tracking parameters are dropped from the listing address');
  assert.equal(entries[2].listingId, 'goofish:987654321012');
  assert.deepEqual([entries[3].strategy, entries[3].query], ['facebook_search', 'pentax 67']);
  assert.match(entries[4].reason, /filters \(minPrice\)/, 'the area is kept now; only the price filter is lost');
  assert.equal(entries[5].strategy, 'facebook_homepage');
  assert.deepEqual([entries[7].strategy, entries[7].query], ['goofish_search', 'hasselblad']);
  assert.match(entries[9].reason, /public/, 'private addresses are never opened');
  assert.deepEqual(counts, { resolve: 2, duplicate: 1, collect: 3, rejected: 6 });

  const many = planUrlIntake(Array.from({ length: 205 }, (_, n) => `https://www.facebook.com/marketplace/item/${1000 + n}/`));
  assert.equal(many.entries.length, 200);
  assert.equal(many.truncated, 5);
});

test('Add URLs, the resolve queue and batch resolves all create tasks, never a resolver process', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'url-intake-'));
  const server = createServer({ dbPath: path.join(dir, 'marketplace.db'), adminToken: 'admin', readOnlyToken: 'reader' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (route, token, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(base + route, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const tasks = async () => (await call('/api/task-runs?size=200', 'admin')).body.tasks;

  assert.equal((await call('/api/url-intake', 'reader', { urls: FB_ITEM })).status, 403);
  assert.equal((await call('/api/url-intake', 'admin', { urls: '  ' })).status, 400);

  const added = await call('/api/url-intake', 'admin', {
    urls: [FB_ITEM, 'https://www.facebook.com/marketplace/search/?query=mamiya', 'https://www.goofish.com/', 'https://www.facebook.com/marketplace/item/555/'].join('\n'),
  });
  assert.equal(added.status, 202);
  assert.deepEqual(added.body.counts, { resolve: 2, collect: 1, rejected: 1 });
  const byStrategy = Object.fromEntries((await tasks()).map((task) => [task.task.strategy + ':' + (task.task.taskType === 'resolve_backlog_listing' ? task.task.entityId : task.task.payload.query), task]));
  assert.ok(byStrategy['facebook_detail:2149531935914104'], 'the listing is resolved');
  assert.ok(byStrategy['facebook_search:mamiya'], 'the search is collected');
  assert.match(byStrategy['facebook_detail:555'].task.payload.batch, /^Added /);
  // the pasted listing now has a row in Listings
  const listing = (await call('/api/listings?q=' + encodeURIComponent('listings | where id == "2149531935914104"'), 'admin')).body;
  assert.equal(listing.rows?.length ?? listing.total, 1);

  // pasting it again while its resolve is active does not queue a second one
  const again = await call('/api/url-intake', 'admin', { urls: FB_ITEM });
  assert.equal(again.body.results[0].task.taskId, byStrategy['facebook_detail:2149531935914104'].task.taskId);

  // the resolve queue hands its listings to the workers as tasks and empties
  const manual = await call('/api/listings/manual', 'admin', { url: 'https://www.facebook.com/marketplace/item/777/' });
  assert.equal(manual.status, 201);
  assert.equal(manual.body.manualListing.fetch, null);
  // adding to the resolve queue hands the listing to the workers at once
  const queued = await call('/api/resolve-queue', 'admin', { listingIds: ['777'] });
  assert.equal(queued.status, 201);
  assert.equal(queued.body.addedCount, 1);
  assert.equal(queued.body.tasks[0].task.entityId, '777');
  assert.equal(queued.body.counts.queued, 0, 'nothing waits in the old queue');
  assert.ok((await tasks()).some((task) => task.task.entityId === '777' && task.task.payload.batch === 'Resolve queue'));
  // listings left in the old queue (from before) go to the workers with one call
  assert.equal((await call('/api/resolve-queue/run', 'admin', {})).status, 400, 'the old queue is empty');
  const { openMarketplaceHomepageDatabase, addResolveQueueItems, closeMarketplaceHomepageDatabase } = require('../scripts/marketplace-homepage-db');
  const direct = openMarketplaceHomepageDatabase({ dbPath: path.join(dir, 'marketplace.db') });
  addResolveQueueItems(direct.db, ['555', '777'], { actor: 'viewer' });
  closeMarketplaceHomepageDatabase(direct.db);
  assert.equal((await call('/api/resolve-queue', 'admin')).body.counts.queued, 2);
  const ran = await call('/api/resolve-queue/run', 'admin', {});
  assert.equal(ran.status, 202);
  assert.equal(ran.body.process, undefined, 'no resolver process is started');
  assert.equal(ran.body.queue.counts.queued, 0);
  assert.equal(ran.body.tasks.length + ran.body.skipped.length, 2);

  // selected rows: one task each (an active one is reused), and "Fetch now" on a manual add
  const selected = await call('/api/listings/resolve', 'admin', { mode: 'selected', listingIds: ['777', '555'] });
  assert.equal(selected.status, 202);
  assert.equal(selected.body.tasks.length, 2);
  const fetched = await call('/api/listings/manual', 'admin', { url: 'https://www.facebook.com/marketplace/item/888/', fetchNow: true });
  assert.equal(fetched.body.manualListing.fetch.tasks[0].task.entityId, '888');

  // the Backlog tab pages through the listings still to resolve
  const first = await call('/api/backlog?statusFilter=all&limit=2&offset=0', 'admin');
  const second = await call('/api/backlog?statusFilter=all&limit=2&offset=2', 'admin');
  assert.equal(first.status, 200);
  assert.ok(first.body.total >= 4, `total ${first.body.total}`);
  assert.equal(first.body.rows.length, 2);
  assert.equal(second.body.total, first.body.total);
  assert.ok(second.body.rows.every((row) => !first.body.rows.some((other) => other.listing_id === row.listing_id)), 'pages do not overlap');
});
