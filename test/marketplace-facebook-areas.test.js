const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');

const {
  FACEBOOK_DEFAULT_AREA,
  VERIFIED_FACEBOOK_AREAS,
  buildFacebookFeedUrl,
  checkFacebookArea,
  facebookAreaFromUrl,
  normalizeFacebookArea,
  normalizeRadiusKm,
  parseFacebookLocationLabel,
  withFacebookRadius,
} = require('../scripts/marketplace-facebook-areas');
const { buildMarketplaceKeywordSearchUrl, parseArgs } = require('../scripts/collect-marketplace-homepage');
const { buildFacebookExploreAdapterArgs } = require('../scripts/marketplace-facebook-explorer');
const { getKnownMarketplaceAreaFromLocation } = require('../scripts/marketplace-utils');
const { createServer } = require('../scripts/serve-marketplace-homepage');

// a page as checkFacebookArea sees it: its URL and the "Location: …" label
function fakePage(url, label) {
  return { url: () => url, evaluate: async () => label };
}

test('city names, area tokens, place numbers and pasted URLs all become Facebook areas', () => {
  // names Facebook does not spell the way we would
  assert.equal(normalizeFacebookArea('Los Angeles'), 'la');
  assert.equal(normalizeFacebookArea('Philadelphia, Pennsylvania'), 'philly');
  assert.equal(normalizeFacebookArea('San Antonio'), 'sanantonio');
  assert.equal(normalizeFacebookArea('Sacramento'), 'sac');
  assert.equal(normalizeFacebookArea('Las Vegas, Nevada'), 'vegas');
  assert.equal(normalizeFacebookArea('Quebec City'), 'quebec');
  assert.equal(normalizeFacebookArea('Montréal'), 'montreal');
  // a place with only a number
  assert.equal(normalizeFacebookArea('Bellingham, Washington'), '107946072559714');
  // tokens and numbers pass through
  assert.equal(normalizeFacebookArea('la'), 'la');
  assert.equal(normalizeFacebookArea('123456789012345'), '123456789012345');
  // a URL copied from the Live browser after choosing the place
  assert.equal(normalizeFacebookArea('https://www.facebook.com/marketplace/107946072559714/?radius_in_km=65'), '107946072559714');
  assert.deepEqual(facebookAreaFromUrl('https://www.facebook.com/marketplace/la/search?query=x&radius=40'), { area: 'la', radiusKm: 40 });
  assert.equal(facebookAreaFromUrl('https://www.facebook.com/marketplace/search?query=x'), null, 'a plain search has no area');
  assert.equal(normalizeFacebookArea(''), '');
  assert.throws(() => normalizeFacebookArea('https://example.com/marketplace/la/'), (error) => error.statusCode === 400);
  assert.throws(() => normalizeFacebookArea('San Francisco; DROP'), (error) => error.statusCode === 400);
});

test('the city table gives Facebook\'s own areas, not hyphenated guesses', () => {
  for (const [city, area] of [
    ['los angeles', 'la'], ['philadelphia', 'philly'], ['san antonio', 'sanantonio'], ['san diego', 'sandiego'],
    ['san jose', 'sanjose'], ['las vegas', 'vegas'], ['salt lake city', 'saltlakecity'], ['sacramento', 'sac'],
    ['san francisco', 'sanfrancisco'], ['bellingham', '107946072559714'], ['quebec city', 'quebec'],
    ['vancouver', 'vancouver'], ['new york', 'nyc'], ['washington', 'washington-dc'],
  ]) {
    assert.equal(getKnownMarketplaceAreaFromLocation(city), area, city);
  }
  // cities Facebook has only a place number for, or reads as somewhere else
  for (const city of ['Burnaby', 'North Vancouver', 'Richmond', 'London']) {
    assert.equal(getKnownMarketplaceAreaFromLocation(city), '', city);
    assert.throws(() => normalizeFacebookArea(city), /no area name for .*paste the Marketplace URL/, city);
  }
  assert.equal(getKnownMarketplaceAreaFromLocation('Gold Coast'), 'goldcoast');
  for (const entry of VERIFIED_FACEBOOK_AREAS) {
    assert.equal(normalizeFacebookArea(entry.label), entry.area, entry.label);
  }
});

test('the radius goes in both parameters: feed pages read radius_in_km, search pages radius', () => {
  assert.equal(normalizeRadiusKm(''), null);
  assert.equal(normalizeRadiusKm('40'), 40);
  for (const bad of [0, 501, 2.5, 'far']) assert.throws(() => normalizeRadiusKm(bad), (error) => error.statusCode === 400, String(bad));
  const url = new URL(withFacebookRadius('https://www.facebook.com/marketplace/la/search?query=leica', 40));
  assert.equal(url.searchParams.get('radius'), '40');
  assert.equal(url.searchParams.get('radius_in_km'), '40');
  assert.equal(url.searchParams.get('query'), 'leica');
  assert.equal(buildFacebookFeedUrl('la'), 'https://www.facebook.com/marketplace/la/');
  assert.equal(buildFacebookFeedUrl(), `https://www.facebook.com/marketplace/${FACEBOOK_DEFAULT_AREA}/`);
});

test('the collector always names an area in search URLs and starts the feed in its area', () => {
  const plain = new URL(buildMarketplaceKeywordSearchUrl({ keyword: 'leica' }, {}));
  assert.equal(plain.pathname, '/marketplace/vancouver/search', 'never a plain search, which shows San Francisco');
  assert.equal(plain.searchParams.has('radius'), false, 'no radius unless one is chosen');

  const sized = new URL(buildMarketplaceKeywordSearchUrl({ keyword: 'leica', area: 'Los Angeles', radiusKm: 40 }, {}));
  assert.equal(sized.pathname, '/marketplace/la/search');
  assert.deepEqual([sized.searchParams.get('radius'), sized.searchParams.get('radius_in_km')], ['40', '40']);

  const byOptions = new URL(buildMarketplaceKeywordSearchUrl({ keyword: 'leica' }, { area: 'sanjose', radiusKm: 20 }));
  assert.equal(byOptions.pathname, '/marketplace/sanjose/search');
  assert.equal(byOptions.searchParams.get('radius'), '20');

  const options = parseArgs(['--area', 'Bellingham', '--radius-km', '30']);
  assert.equal(options.area, '107946072559714');
  assert.equal(options.radiusKm, 30);
  assert.equal(options.startUrl, 'https://www.facebook.com/marketplace/107946072559714/?radius_in_km=30&radius=30');

  const explore = JSON.parse(buildFacebookExploreAdapterArgs({ query: 'leica' })[1]);
  assert.deepEqual(explore, [{ keyword: 'leica', area: 'vancouver' }]);
});

test('a page in another area than the one asked for is caught', async () => {
  // Facebook sends an unknown area to its default city without an error
  const wrong = await checkFacebookArea(
    fakePage('https://www.facebook.com/marketplace/', 'Location: Vancouver, British Columbia'),
    { area: 'bellingham' },
  );
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason, /Facebook showed Vancouver, British Columbia instead of bellingham/);

  const right = await checkFacebookArea(
    fakePage('https://www.facebook.com/marketplace/la/search/?query=leica&radius=40', 'Location: Los Angeles, California, Within 40 km'),
    { area: 'la', radiusKm: 40 },
  );
  assert.deepEqual([right.ok, right.shownLabel, right.shownRadiusKm], [true, 'Los Angeles, California', 40]);

  const radius = await checkFacebookArea(
    fakePage('https://www.facebook.com/marketplace/la/search/?query=leica', 'Location: Los Angeles, California, Within 65 km'),
    { area: 'la', radiusKm: 40 },
  );
  assert.equal(radius.ok, false);
  assert.match(radius.reason, /within 65 km instead of 40 km/);

  assert.equal((await checkFacebookArea(fakePage('https://www.facebook.com/marketplace/', ''), {})).ok, true, 'nothing to check without an area');
  assert.deepEqual(parseFacebookLocationLabel('Location: Washington D.C., Within 10 mi'), { label: 'Washington D.C.', radiusKm: 16 });
});

test('Facebook tasks carry their area and radius from the form or a pasted URL', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-areas-'));
  const server = createServer({ dbPath: path.join(dir, 'marketplace.db'), adminToken: 'admin', readOnlyToken: 'reader' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (route, body) => {
    const response = await fetch(base + route, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer admin', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const argsOf = (created) => created.body.task.task.payload.adapterArgs;

  const feed = await call('/api/tasks', { marketplace: 'facebook', operation: 'homepage', area: 'Los Angeles', radiusKm: 40 });
  assert.equal(feed.status, 201);
  assert.deepEqual(argsOf(feed).slice(0, 4), ['--area', 'la', '--radius-km', '40']);
  assert.deepEqual([feed.body.task.task.payload.area, feed.body.task.task.payload.radiusKm], ['la', 40]);

  const search = await call('/api/tasks', { marketplace: 'facebook', operation: 'search', query: 'leica', area: 'https://www.facebook.com/marketplace/107946072559714/?radius_in_km=25' });
  assert.deepEqual(JSON.parse(argsOf(search)[1]), [{ keyword: 'leica', area: '107946072559714', radiusKm: 25 }]);

  const plain = await call('/api/tasks', { marketplace: 'facebook', operation: 'search', query: 'nikon' });
  assert.deepEqual(JSON.parse(argsOf(plain)[1]), [{ keyword: 'nikon', area: 'vancouver' }]);

  const bad = await call('/api/tasks', { marketplace: 'facebook', operation: 'homepage', radiusKm: 9000 });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /Radius/);

  const pasted = await call('/api/url-intake', { urls: 'https://www.facebook.com/marketplace/la/search?query=pentax&radius=40' });
  const collect = pasted.body.results?.find((entry) => entry.action === 'collect');
  assert.ok(collect, JSON.stringify(pasted.body));
  assert.deepEqual([collect.area, collect.radiusKm], ['la', 40]);

  const areas = await call('/api/facebook-areas');
  assert.equal(areas.body.defaultArea, 'vancouver');
  assert.ok(areas.body.areas.some((entry) => entry.area === 'la' && /Los Angeles/.test(entry.label)));
});
