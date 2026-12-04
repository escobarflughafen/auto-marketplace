'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sites = require('../scripts/marketplace-sites');
const facebook = require('../scripts/marketplace-site-facebook');
const goofish = require('../scripts/marketplace-site-goofish');
const {
  closeMarketplaceHomepageDatabase,
  getHomepageListing,
  listListingMedia,
  openMarketplaceHomepageDatabase,
  upsertHomepageListingWithStatus,
} = require('../scripts/marketplace-homepage-db');

const SAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'goofish', 'detail-sample.json'), 'utf8'));

function tempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-sites-'));
  const { db } = openMarketplaceHomepageDatabase(path.join(dir, 'm.db'));
  t.after(() => { closeMarketplaceHomepageDatabase(db); fs.rmSync(dir, { recursive: true, force: true }); });
  return db;
}

test('every adapter offers the same interface', () => {
  for (const site of sites.siteAdapters()) {
    assert.equal(typeof site.id, 'string');
    assert.equal(typeof site.label, 'string');
    assert.ok(Array.isArray(site.sources) && site.sources.length, `${site.id} sources`);
    assert.ok(site.sources.includes(site.manualSource), `${site.id} manual source is one of its sources`);
    for (const fn of ['ownsUrl', 'ownsListing', 'classifyUrl', 'prepareSession', 'captureDetail', 'collectDetailOnScreen', 'collectCardsOnScreen']) {
      assert.equal(typeof site[fn], 'function', `${site.id}.${fn}`);
    }
  }
});

test('listings, pages and source filters find their site', () => {
  assert.equal(sites.siteForListing({ source: 'homepage', listing_id: '1' }).id, 'facebook');
  assert.equal(sites.siteForListing({ source: 'manual', listing_id: '1' }).id, 'facebook');
  assert.equal(sites.siteForListing({}).id, 'facebook', 'rows without a site are Facebook rows');
  assert.equal(sites.siteForListing({ source: 'goofish', listing_id: 'goofish:1' }).id, 'goofish');
  assert.equal(sites.siteForUrl('https://www.goofish.com/item?id=1').id, 'goofish');
  assert.equal(sites.siteForUrl('https://www.facebook.com/marketplace/').id, 'facebook');
  assert.equal(sites.siteForUrl('https://www.example.com/'), null);
  assert.equal(sites.siteForSource('goofish').id, 'goofish');
  assert.equal(sites.siteForSource('search').id, 'facebook');
  assert.equal(sites.siteForSource(''), null, 'no filter: every source');
  assert.equal(sites.classifyListingUrl('https://www.facebook.com/marketplace/item/42/').site, 'facebook');
  assert.equal(sites.classifyListingUrl('https://www.goofish.com/search?q=leica').site, 'goofish');
  assert.match(sites.classifyListingUrl('https://www.example.com/').reason, /not a marketplace site .*Goofish.*Facebook Marketplace/);
});

test('Facebook and Goofish hand over the same listing fields', () => {
  const fb = facebook.facebookListingContent({
    title: 'Pentax 67', price: 'CA$900', location: 'Vancouver, BC', listedAgo: 'Listed 2 days ago',
    sellerName: 'Sam', availabilityStatus: 'available', description: 'Works', rawText: 'Pentax 67', extractionSource: 'listing_detail_panel',
  }, '111', [{ src: 'https://scontent.example/1.jpg', width: 400, height: 300, screenshotPath: '/tmp/t0.jpg', alt: 'front' }]);
  const gf = goofish.goofishListingContent(goofish.normalizeGoofishDetail(SAMPLE));
  for (const field of sites.SHARED_LISTING_FIELDS) {
    assert.ok(field in fb, `facebook has ${field}`);
    assert.ok(field in gf, `goofish has ${field}`);
    assert.equal(Array.isArray(fb[field]), Array.isArray(gf[field]), `${field} has the same kind on both`);
  }
  assert.equal(fb.site, 'facebook');
  assert.equal(fb.itemId, '111');
  assert.equal(fb.listedAgo, 'Listed 2 days ago');
  assert.deepEqual(fb.stats, { wants: null, favourites: null, views: null });
  assert.equal(fb.photos[0].source, 'detail_thumbnail');
  assert.equal(fb.photos[0].artifactPath, '/tmp/t0.jpg');
  assert.equal(gf.site, 'goofish');
});

test('stored details: resolved or out of the backlog, photos as media, exact listed time kept', (t) => {
  const db = tempDb(t);
  upsertHomepageListingWithStatus(db, { listingId: 'goofish:900000000001', href: 'https://www.goofish.com/item?id=900000000001', title: '', text: '' }, { source: 'goofish' });
  const content = goofish.goofishListingContent(goofish.normalizeGoofishDetail(SAMPLE));
  const row = sites.storeListingDetail(db, 'goofish:900000000001', { title: content.title, listingContent: content, thumbnails: [] });
  assert.equal(row.detail_status, 'done');
  assert.equal(row.detail_price, '¥950');
  assert.equal(getHomepageListing(db, 'goofish:900000000001').detail_listed_ago, content.listedAt, 'the exact time stands in for the relative wording');
  const media = listListingMedia(db, 'goofish:900000000001');
  assert.equal(media.filter((m) => m.source === 'goofish_detail_photo').length, 3);

  upsertHomepageListingWithStatus(db, { listingId: '222', href: 'https://www.facebook.com/marketplace/item/222/', title: '', text: '' }, { source: 'homepage' });
  const sold = facebook.facebookListingContent({ title: 'Sold lens', availabilityStatus: 'sold', availabilityReason: 'sold_badge' }, '222', [
    { src: 'https://scontent.example/2.jpg', width: 10, height: 10, screenshotPath: '' },
  ]);
  const soldRow = sites.storeListingDetail(db, '222', { title: 'Sold lens', listingContent: sold, thumbnails: [] });
  assert.equal(soldRow.detail_status, 'sold');
  const fbMedia = listListingMedia(db, '222');
  assert.equal(fbMedia.length, 1);
  assert.equal(fbMedia[0].source, 'detail_thumbnail');
});

test('site errors say whether the run should stop', () => {
  const gone = sites.listingUnavailableError('deleted', { source: 'goofish' });
  assert.equal(gone.code, 'LISTING_UNAVAILABLE');
  assert.equal(gone.unavailable.source, 'goofish');
  assert.equal(sites.stopsRun(gone), false);
  const blocked = sites.siteBlockedError('goofish', 'GOOFISH_CHALLENGE', 'check page');
  assert.equal(sites.stopsRun(blocked), true);
  assert.equal(blocked.site, 'goofish');
});
