const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { buildFilter, buildSearchUrl, createEbayBrowseClient, EbayApiError } = require('../scripts/ebay-browse-client');
const { ebayListingContent, ebayListingFromSummary, ebayItemNumber, moneyText } = require('../scripts/ebay-listing');

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ebay-browse-search-rz67.json'), 'utf8'));

function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
  };
}

// A fake eBay: answers the token endpoint and search, records every request.
function fakeEbay({ searchReplies = [jsonResponse(200, fixture)], tokenReplies } = {}) {
  const calls = [];
  const tokens = tokenReplies || [jsonResponse(200, { access_token: 'token-1', expires_in: 7200 }), jsonResponse(200, { access_token: 'token-2', expires_in: 7200 })];
  const searches = [...searchReplies];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/identity/v1/oauth2/token')) return tokens.shift() || jsonResponse(500, {});
    return searches.shift() || jsonResponse(200, { total: 0, itemSummaries: [] });
  };
  return { calls, fetchImpl };
}

test('search filters become the Browse API filter parameter', () => {
  assert.equal(
    buildFilter({ minPrice: 100, maxPrice: 1500, conditions: ['used', 'open_box'], buyingOptions: ['fixed_price', 'AUCTION'], itemLocationCountry: 'ca', deliveryCountry: 'CA' }),
    'price:[100..1500],priceCurrency:CAD,conditionIds:{3000|1500},buyingOptions:{FIXED_PRICE|AUCTION},itemLocationCountry:CA,deliveryCountry:CA',
  );
  assert.equal(buildFilter({ maxPrice: 900, currency: 'usd' }), 'price:[..900],priceCurrency:USD');
  assert.equal(buildFilter({}), '');
  assert.throws(() => buildFilter({ conditions: ['mint'] }), /Unknown condition/);
  assert.throws(() => buildFilter({ minPrice: 500, maxPrice: 100 }), /above maxPrice/);
  assert.throws(() => buildFilter({ buyingOptions: ['RAFFLE'] }), /Unknown buying option/);

  const url = buildSearchUrl('https://api.ebay.com', { query: 'mamiya rz67', categoryIds: ['15230'], sort: 'newlyListed', limit: 500, offset: 50 });
  assert.equal(url.pathname, '/buy/browse/v1/item_summary/search');
  assert.equal(url.searchParams.get('q'), 'mamiya rz67');
  assert.equal(url.searchParams.get('category_ids'), '15230');
  assert.equal(url.searchParams.get('sort'), 'newlyListed');
  assert.equal(url.searchParams.get('limit'), '200', 'a page is at most 200');
  assert.equal(url.searchParams.get('offset'), '50');
  assert.throws(() => buildSearchUrl('https://api.ebay.com', {}), /query or a category/);
  assert.throws(() => buildSearchUrl('https://api.ebay.com', { query: 'x', sort: 'cheapest' }), /Unknown sort/);
});

test('the client gets an application token once, then searches with the marketplace and buyer location', async () => {
  const ebay = fakeEbay({ searchReplies: [jsonResponse(200, fixture), jsonResponse(200, fixture)] });
  const client = createEbayBrowseClient({ clientId: 'app-id', clientSecret: 'cert-id', marketplaceId: 'EBAY_CA', postalCode: 'V5V1A1', fetchImpl: ebay.fetchImpl, env: {} });
  const first = await client.search({ query: 'mamiya rz67', limit: 3 });
  await client.search({ query: 'mamiya rz67', limit: 3, offset: 3 });

  const tokenCalls = ebay.calls.filter((call) => call.url.includes('oauth2/token'));
  assert.equal(tokenCalls.length, 1, 'the token is reused until it nears expiry');
  assert.equal(tokenCalls[0].init.headers.authorization, `Basic ${Buffer.from('app-id:cert-id').toString('base64')}`);
  assert.match(tokenCalls[0].init.body, /grant_type=client_credentials/);
  assert.match(tokenCalls[0].init.body, /scope=https%3A%2F%2Fapi\.ebay\.com%2Foauth%2Fapi_scope/);

  const search = ebay.calls.find((call) => call.url.includes('item_summary/search'));
  assert.equal(search.init.headers.authorization, 'Bearer token-1');
  assert.equal(search.init.headers['x-ebay-c-marketplace-id'], 'EBAY_CA');
  assert.equal(search.init.headers['x-ebay-c-enduserctx'], 'contextualLocation=country%3DCA%2Czip%3DV5V1A1');
  assert.equal(first.total, 5);
  assert.equal(first.items.length, 3);
  assert.equal(first.next, fixture.next);
});

test('the client refreshes a rejected token once, retries rate limits, and reports errors without secrets', async () => {
  const sleeps = [];
  const ebay = fakeEbay({
    searchReplies: [
      jsonResponse(401, { errors: [{ message: 'Invalid access token' }] }),
      jsonResponse(429, { errors: [{ message: 'Too many requests' }] }, { 'retry-after': '2' }),
      jsonResponse(200, fixture),
    ],
  });
  const client = createEbayBrowseClient({ clientId: 'app-id', clientSecret: 'cert-id', fetchImpl: ebay.fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, env: {} });
  const page = await client.search({ query: 'rz67' });
  assert.equal(page.items.length, 3);
  assert.deepEqual(sleeps, [2000], 'waits as long as eBay asks');
  const searchAuth = ebay.calls.filter((call) => call.url.includes('item_summary')).map((call) => call.init.headers.authorization);
  assert.deepEqual(searchAuth, ['Bearer token-1', 'Bearer token-2', 'Bearer token-2']);

  const failing = fakeEbay({ searchReplies: [jsonResponse(400, { errors: [{ longMessage: 'The filter value is invalid.' }] })] });
  const strict = createEbayBrowseClient({ clientId: 'app-id', clientSecret: 'cert-id', fetchImpl: failing.fetchImpl, env: {} });
  await assert.rejects(strict.search({ query: 'x' }), (error) => {
    assert.ok(error instanceof EbayApiError);
    assert.equal(error.status, 400);
    assert.match(error.message, /The filter value is invalid/);
    assert.doesNotMatch(error.message, /cert-id|app-id|token-/);
    return true;
  });

  const noKeys = createEbayBrowseClient({ fetchImpl: failing.fetchImpl, env: {} });
  assert.equal(noKeys.hasCredentials(), false);
  await assert.rejects(noKeys.search({ query: 'x' }), /EBAY_CLIENT_ID and EBAY_CLIENT_SECRET/);
});

test('searchAll follows pages up to the requested number of items', async () => {
  const page = (offset, count, next) => jsonResponse(200, {
    total: 5,
    next: next ? 'more' : undefined,
    itemSummaries: Array.from({ length: count }, (_, index) => ({ itemId: `v1|9000000000${offset + index}|0`, title: `item ${offset + index}`, price: { value: '1', currency: 'CAD' } })),
  });
  const ebay = fakeEbay({ searchReplies: [page(0, 3, true), page(3, 2, false)] });
  const client = createEbayBrowseClient({ clientId: 'a', clientSecret: 'b', fetchImpl: ebay.fetchImpl, env: {} });
  const all = await client.searchAll({ query: 'x', maxItems: 4 });
  assert.equal(all.items.length, 4);
  const urls = ebay.calls.filter((call) => call.url.includes('item_summary')).map((call) => new URL(call.url));
  assert.deepEqual(urls.map((url) => [url.searchParams.get('limit'), url.searchParams.get('offset')]), [['4', null], ['1', '3']]);
});

test('item summaries become listing rows: ids, links, card text and eBay facts', () => {
  const [buyNow, auction, usItem] = fixture.itemSummaries;

  const listing = ebayListingFromSummary(buyNow, { marketplaceId: 'EBAY_CA', rank: 1 });
  assert.equal(listing.listingId, 'ebay:146123456789');
  assert.equal(listing.href, 'https://www.ebay.ca/itm/146123456789');
  assert.equal(listing.title, 'Mamiya RZ67 Pro II body + 120 back + WLF');
  assert.equal(listing.price, 'CA$ 1,150');
  assert.equal(listing.text, 'CA$ 1,150 | Mamiya RZ67 Pro II body + 120 back + WLF | Toronto, Ontario, M5V***, CA | Buy It Now · Best Offer | +CA$ 25 shipping | Used');
  assert.equal(listing.ebay.shippingCost, 25, 'the cheapest shipping option');
  assert.equal(listing.ebay.bestOffer, true);
  assert.equal(listing.ebay.originalPrice, 1300);
  assert.equal(listing.ebay.sellerFeedbackPercent, 99.6);

  const bid = ebayListingFromSummary(auction, { marketplaceId: 'EBAY_CA', rank: 2 });
  assert.equal(bid.listingId, 'ebay:256987654321', 'the item number comes from the RESTful id when there is no legacy id');
  assert.equal(bid.price, 'CA$ 410', 'an auction shows its current bid');
  assert.match(bid.text, /Auction · 7 bids \| Free shipping/);
  assert.equal(bid.ebay.endsAt, '2026-12-10T03:15:00.000Z');
  assert.equal(bid.ebay.shippingCost, 0);

  const us = ebayListingFromSummary(usItem, { marketplaceId: 'EBAY_US' });
  assert.equal(us.href, 'https://www.ebay.com/itm/334455667788');
  assert.equal(us.price, 'US$ 89.99');
  assert.equal(us.ebay.shippingCost, null, 'no quote without shipping options');

  assert.equal(ebayListingFromSummary({ title: 'no id' }), null);
  assert.equal(ebayItemNumber({ itemWebUrl: 'https://www.ebay.ca/itm/some-title/123456789012' }), '123456789012');
  assert.equal(moneyText({ value: '12.5', currency: 'GBP' }), '£ 12.50');
});

test('item summaries fill the shared listing fields', () => {
  const content = ebayListingContent(fixture.itemSummaries[0], { marketplaceId: 'EBAY_CA' });
  assert.equal(content.site, 'ebay');
  assert.equal(content.itemId, '146123456789');
  assert.equal(content.price, 'CA$ 1,150');
  assert.equal(content.previousPrice, 'CA$ 1,300');
  assert.equal(content.currency, 'CAD');
  assert.equal(content.shippingFee, 'CA$ 25');
  assert.equal(content.sellerRating, '99.6% (2412)');
  assert.equal(content.availabilityStatus, 'available');
  assert.equal(content.photos.length, 2);
  assert.equal(content.photos[0].major, true);
  assert.deepEqual(content.tags, ['Film Cameras']);
  assert.ok(content.attributes.some((attribute) => attribute.name === 'Best Offer'));
});
