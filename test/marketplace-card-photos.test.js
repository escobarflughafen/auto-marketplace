const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  closeMarketplaceHomepageDatabase,
  listListingMedia,
  openMarketplaceHomepageDatabase,
  upsertListingMediaForListing,
} = require('../scripts/marketplace-homepage-db');
const { createServer, projectTaskResults } = require('../scripts/serve-marketplace-homepage');

const ADMIN = 'test-admin-token-123456';
const cdn = (signature) => `https://scontent.example.test/v/t45/123456_n.jpg?stp=c0&oh=${signature}`;

test('a collect task saves the card photo once per listing, and the pane prefers resolved photos', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-card-photos-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'marketplace.db');
  const { db } = openMarketplaceHomepageDatabase(dbPath);
  const worker = { worker_id: 'local-worker-02', capabilities_json: '{}' };
  const sighting = (leaseId, photos) => projectTaskResults(db, {
    leaseId,
    task: { taskId: `task-${leaseId}`, taskType: 'collect_search_results', strategy: 'facebook_search' },
  }, worker, [{ listingId: '9990001', query: 'lens', title: 'Pentax 67 lens', text: 'CA$900 | Pentax 67 lens', rank: 1, photos }], null, null);

  // the same picture, re-signed at each page load
  await sighting('lease-1', [{ sourceUrl: cdn('aaa'), altText: 'Pentax 67 lens', width: 260, height: 260 }]);
  await sighting('lease-2', [{ sourceUrl: cdn('bbb'), altText: 'Pentax 67 lens', width: 260, height: 260 }]);
  await sighting('lease-3', [{ sourceUrl: 'http://insecure.example.test/x.jpg' }, { sourceUrl: 'data:image/png;base64,AAAA' }]);
  let media = listListingMedia(db, '9990001');
  assert.equal(media.length, 1, 'one card photo, not one per sighting');
  assert.equal(media[0].source_url, cdn('bbb'), 'the newest signed URL');
  assert.equal(media[0].media_key, 'search_card:0');
  assert.equal(media[0].source, 'search_card');
  closeMarketplaceHomepageDatabase(db);

  const server = createServer({ port: 0, dbPath, adminToken: ADMIN, readOnlyToken: 'test-ro-token-1234567' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const photos = async () => (await (await fetch(`${base}/api/listings/media?listingId=9990001`, { headers: { authorization: `Bearer ${ADMIN}` } })).json()).items;
  assert.deepEqual((await photos()).map((item) => [item.url, item.card]), [[cdn('bbb'), true]], 'unresolved: the card photo shows');

  const { db: again } = openMarketplaceHomepageDatabase(dbPath);
  upsertListingMediaForListing(again, '9990001', [{ sourceUrl: 'https://scontent.example.test/v/t45/full_1.jpg', source: 'facebook_detail_photo', position: 0 }], { seenAt: '2026-12-08T05:00:00.000Z' });
  closeMarketplaceHomepageDatabase(again);
  assert.deepEqual((await photos()).map((item) => item.url), ['https://scontent.example.test/v/t45/full_1.jpg'], 'resolved: only its own photos');
});

test('the worker hands in the card main photo, not an icon', async () => {
  const runtime = require('../scripts/remote-worker-runtime');
  const pick = runtime.cardPhotos;
  assert.equal(typeof pick, 'function');
  assert.deepEqual(pick([
    { sourceUrl: 'https://static.example.test/icon.png', width: 16, height: 16 },
    { sourceUrl: cdn('ccc'), altText: 'Lens', width: 260, height: 195, source: 'search_card' },
  ]), [{ sourceUrl: cdn('ccc'), altText: 'Lens', width: 260, height: 195, position: 0, source: 'search_card' }]);
  assert.deepEqual(pick([{ sourceUrl: 'blob:x' }]), []);
  assert.deepEqual(pick(undefined), []);
});
