const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  closeMarketplaceHomepageDatabase,
  getHomepageListingDescription,
  openMarketplaceHomepageDatabase,
  upsertHomepageListing,
} = require('../scripts/marketplace-homepage-db');
const { createMarketplaceHomepageListingsPostgresStore } = require('../scripts/marketplace-homepage-listings-postgres-store');
const { createServer } = require('../scripts/serve-marketplace-homepage');

function openTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-listing-description-'));
  const dbPath = path.join(dir, 'marketplace.db');
  const { db } = openMarketplaceHomepageDatabase(dbPath);
  return { db, dbPath, dir };
}

function seed(db, listingId, detailJson) {
  upsertHomepageListing(db, {
    listingId,
    href: `https://www.facebook.com/marketplace/item/${listingId}/`,
    title: `Listing ${listingId}`,
    text: 'card text',
  }, {});
  if (detailJson !== undefined) {
    db.prepare("UPDATE homepage_listings SET detail_json = ?, detail_status = 'done', detail_completed_at = '2026-12-08T00:00:00.000Z' WHERE listing_id = ?")
      .run(typeof detailJson === 'string' ? detailJson : JSON.stringify(detailJson), listingId);
  }
}

test('getHomepageListingDescription reads the resolved description without the rest of detail_json', () => {
  const { db } = openTempDb();
  try {
    seed(db, '1001', { listingContent: { description: 'Line one\nLine two' }, detailFullHtml: '<html>big</html>' });
    seed(db, '1002', { description: 'older shape' });
    seed(db, '1003');
    seed(db, '1004', 'not json');
    assert.deepEqual(getHomepageListingDescription(db, '1001'), { listingId: '1001', completedAt: '2026-12-08T00:00:00.000Z', description: 'Line one\nLine two' });
    assert.equal(getHomepageListingDescription(db, '1002').description, 'older shape');
    assert.equal(getHomepageListingDescription(db, '1003').description, '');
    assert.equal(getHomepageListingDescription(db, '1004').description, '');
    assert.equal(getHomepageListingDescription(db, 'missing'), null);
  } finally {
    closeMarketplaceHomepageDatabase(db);
  }
});

test('PostgreSQL getHomepageListingDescription selects only the description', async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: params[0] === '2001' ? [{ listing_id: '2001', detail_completed_at: '2026-12-08T00:00:00.000Z', description: 'From PG' }] : [] };
    },
  };
  const store = createMarketplaceHomepageListingsPostgresStore({ pool });
  assert.deepEqual(await store.getHomepageListingDescription('2001'), { listingId: '2001', completedAt: '2026-12-08T00:00:00.000Z', description: 'From PG' });
  assert.equal(await store.getHomepageListingDescription('missing'), null);
  assert.match(calls[0].sql, /#>> '\{listingContent,description\}'/);
  assert.doesNotMatch(calls[0].sql, /SELECT \*/);
});

test('GET /api/listings/:id/description returns the description or 404', async () => {
  const { db, dbPath } = openTempDb();
  seed(db, '3001', { listingContent: { description: 'Comes with a lens cap.' } });
  closeMarketplaceHomepageDatabase(db);
  const token = 'test-admin-token-123456';
  const server = createServer({ port: 0, dbPath, adminToken: token, readOnlyToken: 'test-ro-token-1234567' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (pathname) => {
    const response = await fetch(`${base}${pathname}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() };
  };
  try {
    const found = await get('/api/listings/3001/description');
    assert.equal(found.status, 200);
    assert.equal(found.body.description, 'Comes with a lens cap.');
    assert.equal(found.body.listingId, '3001');
    assert.equal((await get('/api/listings/nope/description')).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('modal arrow navigation steps through tables and lists', async () => {
  const { stepListItem, stepTableRow } = await import('../frontend/marketplace-monitor/modal-nav.js');
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.equal(stepListItem(items, (item) => item.id === 'b', 1).id, 'c');
  assert.equal(stepListItem(items, (item) => item.id === 'b', -1).id, 'a');
  assert.equal(stepListItem(items, (item) => item.id === 'c', 1), null);
  assert.equal(stepListItem(items, (item) => item.id === 'x', 1), null);

  // a remotely paged table: stepping off the end of page 1 loads page 2
  const pages = { 1: [{ id: 'a' }, { id: 'b' }], 2: [{ id: 'c' }, { id: 'd' }] };
  let page = 1;
  const scrolled = [];
  const table = {
    options: { pagination: true, paginationMode: 'remote' },
    getRows: () => pages[page].map((data) => ({ getData: () => data })),
    getPage: () => page,
    getPageMax: () => 2,
    setPage: async (next) => { page = next; },
    scrollToRow: async (row) => { scrolled.push(row.getData().id); },
  };
  assert.equal((await stepTableRow(table, (data) => data.id === 'a', 1)).id, 'b');
  assert.equal((await stepTableRow(table, (data) => data.id === 'b', 1)).id, 'c');
  assert.equal(page, 2);
  assert.equal((await stepTableRow(table, (data) => data.id === 'c', -1)).id, 'b');
  assert.equal(page, 1);
  assert.equal(await stepTableRow(table, (data) => data.id === 'a', -1), null);
  assert.deepEqual(scrolled, ['b', 'c', 'b']);
});
