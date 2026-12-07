'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { classifyMarketplaceUrl, captureMarketplacePage } = require('../scripts/marketplace-manual-capture');
const { openMarketplaceHomepageDatabase, getHomepageListing, closeMarketplaceHomepageDatabase } = require('../scripts/marketplace-homepage-db');

test('classifyMarketplaceUrl recognises feed, search, listing and everything else', () => {
  const c = (u) => classifyMarketplaceUrl(u);
  assert.equal(c('https://www.facebook.com/marketplace/').type, 'homepage');
  assert.deepEqual(c('https://www.facebook.com/marketplace/vancouver/'), { type: 'homepage', site: 'facebook', area: 'vancouver', category: '' });
  assert.equal(c('https://www.facebook.com/marketplace/category/electronics').category, 'electronics');
  assert.deepEqual(c('https://www.facebook.com/marketplace/vancouver/search?query=pentax%2067&exact=false'), { type: 'search', site: 'facebook', query: 'pentax 67', area: 'vancouver' });
  assert.equal(c('https://m.facebook.com/marketplace/search/?query=leica').query, 'leica');
  assert.deepEqual(c('https://www.facebook.com/marketplace/item/1234567890/?ref=feed'), { type: 'detail', site: 'facebook', itemId: '1234567890', listingId: '1234567890', href: 'https://www.facebook.com/marketplace/item/1234567890/' });
  assert.equal(c('https://www.facebook.com/marketplace/search/').type, 'other', 'search without words has nothing to record');
  assert.equal(c('https://www.facebook.com/marketplace/you/selling').type, 'other');
  assert.equal(c('https://www.facebook.com/groups/123').type, 'other');
  assert.equal(c('https://www.google.com/search?q=marketplace').type, 'other');
  assert.equal(c('https://evil.example/facebook.com/marketplace/item/1/').type, 'other');
  assert.equal(c('not a url').type, 'other');
});

function fakePage(url, cards) {
  return { url: () => url, evaluate: async () => cards };
}

test('collecting a search page stores its cards as search results with the search words', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-capture-'));
  const { db } = openMarketplaceHomepageDatabase(path.join(dir, 'm.db'));
  t.after(() => { closeMarketplaceHomepageDatabase(db); fs.rmSync(dir, { recursive: true, force: true }); });
  const cards = [
    { listingId: '111', href: 'https://www.facebook.com/marketplace/item/111/?ref=search', lines: ['CA$900', 'Pentax 67 body', 'Vancouver, BC'], text: 'CA$900 | Pentax 67 body | Vancouver, BC', photos: [] },
    { listingId: '222', href: 'https://www.facebook.com/marketplace/item/222/', lines: ['CA$1,200', 'Pentax 67II', 'Burnaby, BC'], text: 'CA$1,200 | Pentax 67II | Burnaby, BC', photos: [] },
  ];
  const r = await captureMarketplacePage(fakePage('https://www.facebook.com/marketplace/vancouver/search?query=pentax%2067', cards), db, { rootDir: dir });
  assert.equal(r.type, 'search');
  assert.equal(r.stored, true);
  assert.equal(r.cards, 2);
  const row = getHomepageListing(db, '111');
  assert.equal(row.source, 'search');
  assert.equal(row.source_keyword, 'pentax 67');
  assert.equal(row.detail_status, 'pending', 'cards wait for the resolver like any collected listing');
  assert.equal(row.href, 'https://www.facebook.com/marketplace/item/111/');

  const again = await captureMarketplacePage(fakePage('https://www.facebook.com/marketplace/vancouver/search?query=pentax%2067', cards), db, { rootDir: dir, runId: 'live-fb-2', workerId: 'live-view:fb' });
  assert.equal(Object.values(again.outcomes).reduce((a, b) => a + b, 0), 2);
  assert.ok(!again.outcomes.inserted && !again.outcomes.new, 'collecting the same page twice does not duplicate listings');

  // each collect is recorded as the events a collector writes, under the session's run id
  const events = db.prepare("SELECT event_type, workflow_run_id, worker_id, content_json FROM listing_events WHERE listing_id = '111' ORDER BY event_at").all();
  assert.deepEqual(events.map((e) => [e.event_type, e.workflow_run_id]), [['listing_observed', ''], ['listing_observed', 'live-fb-2']]);
  const content = JSON.parse(events[1].content_json);
  assert.deepEqual([content.listingId, content.source, content.sourceKeyword, content.site, content.origin, content.capture.by], ['111', 'search', 'pentax 67', 'facebook', 'facebook_search', 'operator']);
  assert.equal(events[1].worker_id, 'live-view:fb');
  const { listListingEventRuns, listRunEvents, listRunListings } = require('../scripts/marketplace-homepage-db');
  assert.deepEqual(listListingEventRuns(db, { prefix: 'live-fb-' }).map((run) => [run.run_id, run.listings]), [['live-fb-2', 2]]);
  assert.deepEqual(listListingEventRuns(db, { prefix: 'live-f_-' }), [], 'the prefix is matched literally');
  assert.deepEqual(listRunListings(db, 'live-fb-2').map((row) => row.origin), ['facebook_search', 'facebook_search']);
  const feed = listRunEvents(db, 'live-fb-2');
  assert.equal(feed.length, 2, 'the events feed: one event per stored card');
  assert.equal(new Set(feed.map((e) => e.event_at)).size, 1, 'cards of one collect share a time, so they group back together');
  assert.deepEqual(feed.map((e) => [e.event_type, e.origin, e.page_url]).sort()[0], ['listing_observed', 'facebook_search', 'https://www.facebook.com/marketplace/vancouver/search?query=pentax%2067']);
  assert.deepEqual(feed.map((e) => e.rank).sort(), [0, 1]);
  assert.deepEqual(listRunEvents(db, ''), []);
});

test('collecting the feed stores cards as homepage listings; other pages store nothing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-capture-'));
  const { db } = openMarketplaceHomepageDatabase(path.join(dir, 'm.db'));
  t.after(() => { closeMarketplaceHomepageDatabase(db); fs.rmSync(dir, { recursive: true, force: true }); });
  const r = await captureMarketplacePage(fakePage('https://www.facebook.com/marketplace/', [
    { listingId: '333', href: 'https://www.facebook.com/marketplace/item/333/', title: 'Canon AE-1', text: 'CA$150 | Canon AE-1', photos: [] },
  ]), db, { rootDir: dir });
  assert.equal(r.type, 'homepage');
  assert.equal(getHomepageListing(db, '333').source, 'homepage');
  const other = await captureMarketplacePage(fakePage('https://www.google.com/', []), db, { rootDir: dir });
  assert.deepEqual([other.type, other.stored], ['other', false]);
});

test('readListingTitle reads headings without waiting for missing elements', async () => {
  const { readListingTitle } = require('../scripts/marketplace-utils');
  let locatorCalls = 0;
  const page = {
    evaluate: async () => ['', '', 'Pentax 67ii + 75mm lens'],   // no div[role=main] h1 on this layout
    locator: () => { locatorCalls += 1; return { first: () => ({ innerText: () => new Promise(() => {}) }) }; },
  };
  const started = Date.now();
  assert.equal(await readListingTitle(page, '', 'fallback'), 'Pentax 67ii + 75mm lens');
  assert.ok(Date.now() - started < 1000, 'returns at once');
  assert.equal(locatorCalls, 0, 'no waiting locators');
  assert.equal(await readListingTitle({ evaluate: async () => ['Marketplace', '', ''] }, '', 'Canon AE-1'), 'Canon AE-1', 'generic headings fall through');
});

test('session queries read one run through the run index, not the whole event table', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-plan-'));
  const { db } = openMarketplaceHomepageDatabase(path.join(dir, 'm.db'));
  t.after(() => { closeMarketplaceHomepageDatabase(db); fs.rmSync(dir, { recursive: true, force: true }); });
  const prepare = db.prepare.bind(db);
  const plans = [];
  db.prepare = (sql) => { if (/listing_events/.test(sql) && /workflow_run_id/.test(sql)) plans.push(prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.match(/\?/g) || []).map(() => 'x')).map((r) => r.detail).join(' | ')); return prepare(sql); };
  const { listListingEventRuns, listRunEvents, listRunListings } = require('../scripts/marketplace-homepage-db');
  listRunListings(db, 'live-a-1'); listRunEvents(db, 'live-a-1'); listListingEventRuns(db, { prefix: 'live-a-' });
  db.prepare = prepare;
  assert.equal(plans.length, 3);
  for (const plan of plans) {
    assert.match(plan, /idx_listing_events_workflow_time/, plan);
    assert.doesNotMatch(plan, /SCAN listing_events(?! USING)/, plan);
  }
});

test('on PostgreSQL a collect writes through the stores in one transaction', async () => {
  const statements = [];
  let released = 0;
  const client = { query: async (sql) => { statements.push(sql); return { rows: [] }; }, release: () => { released += 1; } };
  const db = { dialect: 'postgres', pool: { connect: async () => client }, stores: {} };
  const calls = [];
  const listings = new Map();
  const storeFor = (bound) => {
    assert.equal(bound, client, 'the stores use the transaction client, not the pool');
    return {
      upsertListing: async (card, options) => {
        calls.push(['upsert', card.listingId, options.source, options.sourceKeyword]);
        const row = { listing_id: card.listingId, href: `https://www.facebook.com/marketplace/item/${card.listingId}/` };
        const outcome = listings.has(card.listingId) ? 'existing_same' : 'new';
        listings.set(card.listingId, row);
        return { row, outcome };
      },
      upsertSearchKeyword: async (listingId, keyword) => { calls.push(['keyword', listingId, keyword]); },
      appendEvent: async (event) => { calls.push(['event', event.listingId, event.eventType, event.workflowRunId]); },
    };
  };
  const cards = [
    { listingId: '111', href: 'https://www.facebook.com/marketplace/item/111/', lines: ['US$ 900', 'Pentax 67 body'], text: 'US$ 900 | Pentax 67 body', photos: [] },
  ];
  const page = fakePage('https://www.facebook.com/marketplace/sanfrancisco/search?query=pentax%2067', cards);
  const r = await captureMarketplacePage(page, db, { rootDir: os.tmpdir(), runId: 'live-fb-1', storeFor });
  assert.equal(r.stored, true);
  assert.deepEqual(r.outcomes, { new: 1 });
  assert.deepEqual(calls, [
    ['upsert', '111', 'search', 'pentax 67'],
    ['keyword', '111', 'pentax 67'],
    ['event', '111', 'listing_observed', 'live-fb-1'],
  ]);
  assert.deepEqual(statements, ['BEGIN', 'COMMIT']);
  assert.equal(released, 1);

  // a failed write rolls the collect back and still returns the connection
  const failing = () => ({ upsertListing: async () => { throw new Error('database went away'); } });
  await assert.rejects(captureMarketplacePage(page, db, { rootDir: os.tmpdir(), storeFor: failing }), /database went away/);
  assert.deepEqual(statements.slice(2), ['BEGIN', 'ROLLBACK']);
  assert.equal(released, 2);
});
