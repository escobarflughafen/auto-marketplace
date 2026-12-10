const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseArgs, runEbayApiSearch } = require('../scripts/collect-ebay-api-search');
const { openMarketplaceHomepageDatabase, closeMarketplaceHomepageDatabase } = require('../scripts/marketplace-homepage-db');

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ebay-browse-search-rz67.json'), 'utf8'));

// stands in for the Browse API client: same surface, canned results
function fakeClient(items = fixture.itemSummaries) {
  const searches = [];
  return {
    marketplaceId: 'EBAY_CA',
    searches,
    async searchAll(filters) {
      searches.push(filters);
      return { total: items.length, items, warnings: [] };
    },
  };
}

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebay-api-search-'));
  const dbPath = path.join(dir, 'listings.db');
  const { db } = openMarketplaceHomepageDatabase({ dbPath, dialect: 'sqlite' });
  return { db, dir };
}

const quiet = () => {};

test('arguments: queries, filters and limits', () => {
  const options = parseArgs(['--query', 'mamiya rz67, rz67 pro', '--max-price', '1500', '--condition', 'used', '--buying', 'fixed_price,auction', '--sort', 'best', '--postal-code', 'v5v 1a1', '--max-items', '50']);
  assert.deepEqual(options.queries, ['mamiya rz67', 'rz67 pro']);
  assert.equal(options.maxPrice, 1500);
  assert.deepEqual(options.conditions, ['used']);
  assert.deepEqual(options.buyingOptions, ['FIXED_PRICE', 'AUCTION']);
  assert.equal(options.sort, '', '"best" is eBay\'s best match');
  assert.equal(options.postalCode, 'V5V1A1');
  assert.equal(options.deliveryCountry, 'CA');
  assert.match(options.workerId, /^ebay-api-search-\d{14}$/);
  assert.throws(() => parseArgs([]), /--query or --category/);
  assert.throws(() => parseArgs(['--query', 'x', '--max-items', '0']), /--max-items/);
  assert.throws(() => parseArgs(['--query']), /needs a value/);
  assert.throws(() => parseArgs(['--query', 'x', '--bogus']), /Unknown argument/);
});

test('a search stores eBay listings with their card text, records events, and sees them again unchanged', async () => {
  const { db, dir } = tempDb();
  try {
    const client = fakeClient();
    const options = parseArgs(['--query', 'mamiya rz67', '--max-price', '1500', '--worker-id', 'ebay-test-run']);
    const now = () => new Date('2026-12-09T08:00:00.000Z');
    const first = await runEbayApiSearch(options, { client, db, log: quiet, now });

    assert.equal(client.searches[0].query, 'mamiya rz67');
    assert.equal(client.searches[0].maxPrice, 1500);
    assert.equal(first.summary.stored, 3);
    assert.deepEqual(first.summary.queries[0].outcomes, { new: 3 });

    const rows = db.prepare("SELECT listing_id, href, source, source_keyword, card_title, card_text, last_seen_rank FROM homepage_listings WHERE source = 'ebay' ORDER BY last_seen_rank").all();
    assert.deepEqual(rows.map((row) => row.listing_id), ['ebay:146123456789', 'ebay:256987654321', 'ebay:334455667788']);
    assert.equal(rows[0].href, 'https://www.ebay.ca/itm/146123456789');
    assert.equal(rows[0].source_keyword, 'mamiya rz67');
    assert.match(rows[0].card_text, /^CA\$ 1,150 \| Mamiya RZ67 Pro II/);
    assert.match(rows[1].card_text, /Auction · 7 bids/);

    const events = db.prepare("SELECT event_type, status FROM listing_events WHERE workflow_run_id = 'ebay-test-run'").all();
    assert.equal(events.filter((event) => event.event_type === 'listing_observed').length, 3);

    const second = await runEbayApiSearch({ ...options, workerId: 'ebay-test-run-2' }, { client, db, log: quiet, now });
    assert.equal(second.summary.stored, 3);
    assert.equal(db.prepare("SELECT count(*) AS n FROM homepage_listings WHERE source = 'ebay'").get().n, 3, 'no duplicates');
    assert.ok(!Object.keys(second.summary.queries[0].outcomes).includes('new'), `seen again, not new: ${JSON.stringify(second.summary.queries[0].outcomes)}`);
  } finally {
    closeMarketplaceHomepageDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a dry run lists what it would store and writes nothing', async () => {
  const client = fakeClient();
  const options = parseArgs(['--query', 'rz67', '--dry-run']);
  const { summary, results } = await runEbayApiSearch(options, { client, log: quiet });
  assert.equal(summary.dryRun, true);
  assert.equal(summary.stored, 0);
  assert.equal(results[0].listings.length, 3);
  assert.equal(summary.purchaseHistoryMatches, null);
});

test('a failed search is recorded and reported', async () => {
  const { db, dir } = tempDb();
  try {
    const client = { marketplaceId: 'EBAY_CA', async searchAll() { const error = new Error('eBay search failed: rate limited'); error.code = 'rate_limited'; throw error; } };
    const options = parseArgs(['--query', 'rz67', '--worker-id', 'ebay-fail-run']);
    await assert.rejects(runEbayApiSearch(options, { client, db, log: quiet }), /rate limited/);
    const types = db.prepare("SELECT event_type FROM workflow_events WHERE workflow_run_id = 'ebay-fail-run' ORDER BY event_at").all().map((row) => row.event_type);
    assert.deepEqual(types, ['worker_started', 'worker_failed']);
  } finally {
    closeMarketplaceHomepageDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
