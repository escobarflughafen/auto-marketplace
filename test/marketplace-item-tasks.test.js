const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');

const { listingSite, itemSearchKeyword, buildItemTaskRequest } = require('../scripts/marketplace-item-tasks');
const { createServer } = require('../scripts/serve-marketplace-homepage');
const { openMarketplaceHomepageDatabase, closeMarketplaceHomepageDatabase, upsertHomepageListing } = require('../scripts/marketplace-homepage-db');

test('a listing title becomes a short search, without grading tags or selling talk', () => {
  assert.equal(itemSearchKeyword('Leica M3 SS 35mm Film Camera (CLA)'), 'Leica M3 SS 35mm');
  assert.equal(itemSearchKeyword('[MINT] Pentax 67 II w/ 105mm f2.4 From JAPAN'), 'Pentax 67 II 105mm');
  assert.equal(itemSearchKeyword('Like new Ricoh GR IIIx for sale'), 'Ricoh GR IIIx');
  assert.equal(itemSearchKeyword('Nikon 50mm F1.4 D lens'), 'Nikon 50mm F1.4 D');
  assert.equal(itemSearchKeyword('徕卡M6胶片相机'), '徕卡M6胶片相机', 'a title with no spaces stays whole');
  assert.equal(itemSearchKeyword('[MINT]'), '');
});

test('the site of a listing comes from its id or link', () => {
  assert.equal(listingSite({ listing_id: '1409996804518692' }), 'facebook');
  assert.equal(listingSite({ listing_id: 'ebay:206764197812' }), 'ebay');
  assert.equal(listingSite({ listing_id: 'goofish:1000109590493' }), 'goofish');
});

test('a task from a listing is the Tasks page body plus where it came from', () => {
  const listing = { listing_id: '1409996804518692', card_title: 'Mamiya RZ67 medium format camera', href: 'https://www.facebook.com/marketplace/item/1409996804518692/' };
  const { taskBody, origin } = buildItemTaskRequest(listing, { kind: 'facebook_explore', maxItems: 30, randomWalksBetweenSeeds: 2 });
  assert.deepEqual(taskBody, {
    kind: 'facebook_explore', marketplace: 'facebook', operation: 'explore', query: 'Mamiya RZ67 medium format',
    maxItems: 30, randomWalksBetweenSeeds: 2, requestedBy: 'web-ui',
  });
  assert.deepEqual(origin, { kind: 'listing', listingId: '1409996804518692', label: 'Mamiya RZ67 medium format camera', operation: 'explore' });
  assert.equal(buildItemTaskRequest(listing, { kind: 'facebook_search', query: '  rz67 pro ii ' }).taskBody.query, 'rz67 pro ii', 'typed keywords win');
  assert.equal(buildItemTaskRequest(listing, { kind: 'facebook_search' }).taskBody.randomWalksBetweenSeeds, undefined);
  assert.throws(() => buildItemTaskRequest({ listing_id: 'ebay:206764197812', card_title: 'x lens' }, { kind: 'facebook_search' }), /Facebook listings for now/);
  assert.throws(() => buildItemTaskRequest(listing, { kind: 'resolve_query' }), /search or explore/);
  assert.throws(() => buildItemTaskRequest({ listing_id: '1409996804518692', card_title: '' }, { kind: 'facebook_search' }), /no title/);
});

test('the listing pane queues a Facebook search or explore that leads back to the listing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-item-tasks-'));
  const dbPath = path.join(dir, 'marketplace.db');
  const { db } = openMarketplaceHomepageDatabase(dbPath);
  try {
    upsertHomepageListing(db, {
      listingId: '1409996804518692',
      href: 'https://www.facebook.com/marketplace/item/1409996804518692/',
      title: '[MINT] Pentax 67II body with AE finder',
      text: 'CA$2,000 | [MINT] Pentax 67II body with AE finder | Vancouver, BC',
      rank: 1,
      source: 'search',
    }, { source: 'search' });
  } finally {
    closeMarketplaceHomepageDatabase(db);
  }
  const server = createServer({ dbPath, adminToken: 'admin', readOnlyToken: 'reader', workerToken: 'worker', ebayTaskWorker: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = async (route, token, body) => {
    const response = await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  const preview = await request('/api/listings/tasks', 'admin', { listingId: '1409996804518692', kind: 'facebook_search', preview: true });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.query, 'Pentax 67II body AE', 'the keywords the dialog starts with');
  assert.equal(preview.body.task, undefined, 'a preview queues nothing');

  const queued = await request('/api/listings/tasks', 'admin', { listingId: '1409996804518692', kind: 'facebook_explore', query: 'pentax 67ii', area: 'victoria', maxItems: 20 });
  assert.equal(queued.status, 201, JSON.stringify(queued.body));
  assert.match(queued.body.task.ref, /^FE-/);
  const taskId = queued.body.task.task.taskId;
  const read = await request(`/api/tasks/${taskId}`, 'reader');
  assert.deepEqual(read.body.task.task.payload.seedQueries, ['pentax 67ii']);
  assert.equal(read.body.task.task.payload.area, 'victoria');
  assert.equal(read.body.task.task.payload.maxItems, 20);
  assert.equal(read.body.task.origin.kind, 'listing');
  assert.equal(read.body.task.origin.listingId, '1409996804518692');
  assert.equal(read.body.task.origin.operation, 'explore');

  assert.equal((await request('/api/listings/tasks', 'reader', { listingId: '1409996804518692', kind: 'facebook_search' })).status, 403, 'read-only cannot queue');
  assert.equal((await request('/api/listings/tasks', 'admin', { listingId: '999', kind: 'facebook_search' })).status, 404);
  assert.equal((await request('/api/listings/tasks', 'admin', { listingId: '1409996804518692', kind: 'goofish_search' })).status, 400);
});
