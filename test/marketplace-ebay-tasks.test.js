const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');

const {
  buildEbayTask, ebayWalkKeyword, ebayWalkCandidates, runEbayTask, ebayDetailRecord,
} = require('../scripts/marketplace-ebay-tasks');
const { ebayListingContent } = require('../scripts/ebay-listing');
const { createServer } = require('../scripts/serve-marketplace-homepage');
const { openMarketplaceHomepageDatabase, closeMarketplaceHomepageDatabase, getHomepageListing } = require('../scripts/marketplace-homepage-db');

// an item as eBay's Browse API search returns it
function summary(n, title, { price = '1087.95', seller = 'camera_seller_jp' } = {}) {
  return {
    itemId: `v1|1380004${String(n).padStart(5, '0')}|0`,
    legacyItemId: `1380004${String(n).padStart(5, '0')}`,
    title,
    price: { value: price, currency: 'CAD' },
    condition: 'Used',
    conditionId: '3000',
    image: { imageUrl: `https://i.ebayimg.com/images/g/${n}/s-l225.jpg` },
    additionalImages: [{ imageUrl: `https://i.ebayimg.com/images/g/${n}b/s-l225.jpg` }],
    seller: { username: seller, feedbackPercentage: '99.8', feedbackScore: 658 },
    itemLocation: { country: 'JP' },
    buyingOptions: ['FIXED_PRICE'],
    shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value: '0.00', currency: 'CAD' } }],
    categories: [{ categoryId: '15230', categoryName: 'Film Cameras' }],
    itemWebUrl: `https://www.ebay.ca/itm/1380004${String(n).padStart(5, '0')}?hash=abc`,
    itemCreationDate: '2026-12-11T12:29:35.000Z',
  };
}

function fakeClient(byQuery) {
  const calls = [];
  return {
    calls,
    marketplaceId: 'EBAY_CA',
    async searchAll(filters) {
      calls.push(filters);
      const items = (byQuery[filters.query] || []).slice(0, filters.maxItems);
      return { total: items.length, items, warnings: [] };
    },
  };
}

test('eBay tasks are built from the Tasks page form, with their limits', () => {
  const search = buildEbayTask('t1', { kind: 'ebay_search', query: ' mamiya rz67 ', maxItems: 20, maxPrice: '1500' });
  assert.equal(search.strategy, 'ebay_search');
  assert.equal(search.taskType, 'collect_search_results');
  assert.equal(search.workerType, 'collector');
  assert.equal(search.payload.query, 'mamiya rz67');
  assert.equal(search.payload.maxItems, 20);
  assert.equal(search.payload.maxPrice, 1500);
  assert.equal(search.payload.marketplaceId, 'EBAY_CA');
  assert.equal(search.payload.workflowLabel, 'eBay search');
  assert.equal(buildEbayTask('t2', { kind: 'ebay_search', query: 'mamiya rz67', maxItems: 20, maxPrice: '1500' }).dedupeKey, search.dedupeKey, 'same search, same key');

  const explore = buildEbayTask('t3', { kind: 'ebay_explore', query: 'pentax 67, mamiya 7', randomWalksBetweenSeeds: 2 });
  assert.deepEqual(explore.payload.seedQueries, ['pentax 67', 'mamiya 7']);
  assert.equal(explore.payload.randomWalksBetweenSeeds, 2);
  assert.equal(explore.payload.maxItems, 50, 'default per search');

  assert.throws(() => buildEbayTask('x', { kind: 'ebay_search' }), /needs keywords/);
  assert.throws(() => buildEbayTask('x', { kind: 'ebay_search', query: 'a', maxItems: 201 }), /between 1 and 200/);
  assert.throws(() => buildEbayTask('x', { kind: 'ebay_search', query: 'a', maxPrice: -1 }), /price/);
  assert.throws(() => buildEbayTask('x', { kind: 'ebay_explore', query: ' , ' }), /seed keyword/);
});

test('a walk searches a shortened eBay title, without grading tags or shipping talk', () => {
  assert.equal(ebayWalkKeyword('[Almost MINT] Mamiya RZ67 Pro Medium Format w/ 120 Film Back Winder From JAPAN'), 'Mamiya RZ67 Pro Medium');
  assert.equal(ebayWalkKeyword('【EXC+5】Mamiya RZ67 Pro Medium Format Film Camera Sekor Z 65mm f/4 Lens JAPAN'), 'Mamiya RZ67 Pro Medium');
  assert.equal(ebayWalkKeyword('▶️[MINT] Mamiya Sekor Z 360mm F6 W Lens for RZ67'), 'Mamiya Sekor 360mm F6');
  assert.equal(ebayWalkKeyword('[MINT] from JAPAN'), '', 'nothing left to search');
  assert.deepEqual(ebayWalkCandidates([{ title: '[MINT] Pentax 67 105mm f2.4' }, { title: '[EXC] Pentax 67 105mm f2.4 lens' }]), ['Pentax 67 105mm f2.4']);
});

test('the resolved row of an eBay result keeps its facts but never the seller', () => {
  const content = ebayListingContent(summary(1, 'Mamiya RZ67 Pro'), { marketplaceId: 'EBAY_CA' });
  const record = ebayDetailRecord({ listingId: 'ebay:138000400001', title: 'Mamiya RZ67 Pro', content });
  assert.equal(record.title, 'Mamiya RZ67 Pro');
  assert.equal(record.listingContent.site, 'ebay');
  assert.equal(record.listingContent.price, 'CA$ 1,087.95');
  assert.equal(record.listingContent.condition, 'Used');
  assert.equal(record.listingContent.availabilityStatus, 'available');
  assert.equal(record.listingContent.sellerName, '');
  assert.equal(record.listingContent.sellerId, '');
  assert.match(record.listingContent.sellerRating, /99\.8%/);
  assert.equal(record.listingContent.photos.length, 2);
  assert.doesNotMatch(JSON.stringify(record), /camera_seller_jp/);
  assert.equal(ebayDetailRecord({ listingId: 'ebay:999999999', content }), null, 'the content must be this listing');
});

test('an eBay explore searches each seed, then walks over shortened result titles', async () => {
  const client = fakeClient({
    'pentax 67': [summary(1, '[MINT] Pentax 67 105mm f2.4 Lens From JAPAN'), summary(2, 'Pentax 6x7 body')],
    'Pentax 67 105mm f2.4': [summary(1, '[MINT] Pentax 67 105mm f2.4 Lens From JAPAN'), summary(3, 'Pentax 67 105mm f2.4 late model')],
  });
  const task = buildEbayTask('e1', { kind: 'ebay_explore', query: 'pentax 67', randomWalksBetweenSeeds: 1, maxItems: 10 });
  const { observations, result } = await runEbayTask(task, { client });
  assert.equal(result.rounds.length, 2);
  assert.equal(result.rounds[0].query, 'pentax 67');
  assert.equal(result.rounds[1].querySource, 'round_random_walk');
  assert.ok(['Pentax 67 105mm f2.4', 'Pentax 6x7 body'].includes(result.rounds[1].query));
  assert.ok(observations.length >= 2);
  assert.equal(new Set(observations.map((o) => o.listingId)).size, observations.length, 'each listing once');
  assert.equal(observations[0].href, 'https://www.ebay.ca/itm/138000400001');
  assert.equal(client.calls[0].maxItems, 10);
  assert.equal(client.calls[0].deliveryCountry, 'CA');
});

test('the dashboard runs a queued eBay search through the API and stores its listings resolved', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-ebay-tasks-'));
  const dbPath = path.join(dir, 'marketplace.db');
  const client = fakeClient({
    'mamiya rz67': [summary(1, 'Mamiya RZ67 Pro 110mm'), summary(2, 'Mamiya RZ67 film back', { price: '269.77' })],
  });
  const server = createServer({ dbPath, adminToken: 'admin', readOnlyToken: 'reader', workerToken: 'worker', ebayClient: client });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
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

  const queued = await request('/api/tasks', 'admin', { kind: 'ebay_search', marketplace: 'ebay', operation: 'search', query: 'mamiya rz67', maxItems: 10 });
  assert.equal(queued.status, 201);
  const taskId = queued.body.task.task.taskId;
  assert.match(queued.body.task.ref, /^ES-/);

  let details;
  for (let i = 0; i < 100; i += 1) {
    details = (await request(`/api/tasks/${taskId}?details=1`, 'reader')).body;
    if (['succeeded', 'failed'].includes(details.task.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(details.task.status, 'succeeded', JSON.stringify(details.task.lastError || ''));
  assert.equal(details.task.result.count, 2);
  assert.equal(details.task.result.newCount, 2);
  assert.equal(details.attempts[0].workerId, 'ebay-api');
  assert.equal(client.calls[0].query, 'mamiya rz67');

  // read the stored rows once the server is closed
  await new Promise((resolve) => server.close(resolve));
  const { db } = openMarketplaceHomepageDatabase(dbPath);
  try {
    const row = getHomepageListing(db, 'ebay:138000400002');
    assert.equal(row.source, 'ebay');
    assert.equal(row.href, 'https://www.ebay.ca/itm/138000400002');
    assert.equal(row.detail_status, 'done', 'stored resolved');
    assert.equal(row.detail_title, 'Mamiya RZ67 film back');
    assert.match(row.detail_price || '', /269\.77/);
    assert.doesNotMatch(JSON.stringify(row), /camera_seller_jp/, 'no seller username anywhere');
  } finally {
    closeMarketplaceHomepageDatabase(db);
  }
});
