'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const goofish = require('../scripts/marketplace-site-goofish');
const {
  classifyGoofishMtopFailure,
  goofishAvailability,
  goofishListingContent,
  normalizeGoofishDetail,
  stripGoofishViewerData,
} = goofish;
const { SHARED_LISTING_FIELDS, siteForListing, stopsRun } = require('../scripts/marketplace-sites');
const { captureMarketplacePage, classifyMarketplaceUrl } = require('../scripts/marketplace-manual-capture');
const {
  closeMarketplaceHomepageDatabase,
  getHomepageListing,
  listListingMedia,
  listRunListings,
  openMarketplaceHomepageDatabase,
} = require('../scripts/marketplace-homepage-db');
const { buildLiteListingsQuery } = require('../scripts/lite-kql-sqlite');

// A real mtop.taobao.idle.pc.detail response (from a live-view recording), trimmed, with
// the item text and seller identity replaced and a viewer block (buyerDO, buyer*) kept in.
const SAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'goofish', 'detail-sample.json'), 'utf8'));
// The home page feed and the 为你推荐 list under an item, trimmed to two cards each with
// sample text (plus a non-item card, and the item itself in its own recommendations).
const HOME_FEED = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'goofish', 'home-feed-sample.json'), 'utf8'));
const RECOMMEND = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'goofish', 'item-recommend-sample.json'), 'utf8'));
const HOME_FEED_URL = 'https://h5api.m.goofish.com/h5/mtop.taobao.idlehome.home.webpc.feed/1.0/?jsv=2.7.2';
const RECOMMEND_URL = 'https://h5api.m.goofish.com/h5/mtop.taobao.idle.item.web.recommend.list/1.0/?jsv=2.7.2';
const clone = (value) => JSON.parse(JSON.stringify(value));

test('the detail response becomes the item, its photos and its seller', () => {
  const detail = normalizeGoofishDetail(SAMPLE);
  assert.equal(detail.itemId, '900000000001');
  assert.equal(detail.title, '样例 胶片相机 T4');
  assert.match(detail.description, /附带电池一节/);
  assert.equal(detail.price, '¥950');
  assert.equal(detail.originalPrice, '', 'an original price of 0 means none');
  assert.equal(detail.shippingFee, '¥0.00');
  assert.equal(detail.status, 'available');
  assert.equal(detail.statusText, '在线');
  assert.equal(detail.listedAt, new Date(1780558727000).toISOString());
  assert.deepEqual([detail.wants, detail.favourites, detail.views], [3, 8, 845]);
  assert.equal(detail.condition, '轻微使用痕迹');
  assert.equal(detail.category.name, '胶卷相机');
  assert.deepEqual(detail.attributes.filter((a) => a.source === 'cpv').map((a) => `${a.name}:${a.value}`), ['品牌:雅西卡', '成色:轻微使用痕迹', '电源方式:其他', '胶卷类型:彩色', '功能状态:功能完好无维修']);
  assert.ok(detail.attributes.some((a) => a.name === '分类' && a.source === 'label'), 'labels add what the attributes lack');
  assert.equal(detail.attributes.filter((a) => a.name === '品牌').length, 1, 'no duplicate attributes');
  assert.deepEqual(detail.tags, ['包邮']);
  assert.equal(detail.photos.length, 3);
  assert.ok(detail.photos.every((p) => p.url.startsWith('https://')), 'photo links use https');
  assert.equal(detail.photos[0].major, true);
  assert.equal(detail.seller.nick, '样例卖家');
  assert.equal(detail.seller.city, '重庆');
  assert.equal(detail.seller.creditLevel, '4');
});

test('a running promotion is the price; the list price becomes the previous price', () => {
  const promoted = clone(SAMPLE);
  promoted.data.itemDO.soldPrice = '24500';
  promoted.data.itemDO.promotionPriceDO = { promotionName: '活动价', reserved: false, minDiscountFeeStr: '980.00', promotionPriceMin: '23520.00' };
  const detail = normalizeGoofishDetail(promoted);
  assert.equal(detail.price, '¥23520.00', 'the price the item page shows');
  assert.equal(detail.originalPrice, '¥24500');
  assert.equal(detail.listPrice, '¥24500');
  assert.deepEqual(detail.promotion, { name: '活动价', price: '¥23520.00', discount: '¥980.00' });
  assert.equal(detail.tags[0], '活动价');
  const content = goofishListingContent(detail);
  assert.equal(content.price, '¥23520.00');
  assert.equal(content.previousPrice, '¥24500');

  promoted.data.itemDO.promotionPriceDO.reserved = true;
  assert.equal(normalizeGoofishDetail(promoted).price, '¥24500', 'a promotion that has not started is not the price');
  promoted.data.itemDO.promotionPriceDO = { reserved: false, promotionPriceMin: '0' };
  assert.equal(normalizeGoofishDetail(promoted).price, '¥24500');
  assert.equal(normalizeGoofishDetail(promoted).promotion, null);
});

test('nothing about the signed-in viewer is kept', () => {
  const kept = stripGoofishViewerData(SAMPLE.data);
  assert.equal(kept.buyerDO, undefined);
  assert.equal(kept.b2cBuyerDO, undefined);
  assert.deepEqual(kept.trackParams, { itemId: '900000000001', sellerId: '123456789' });
  assert.ok(!JSON.stringify(normalizeGoofishDetail(SAMPLE)).includes('"111"'), 'viewer id not in the detail');
});

test('the item fills the shared listing fields every site fills', () => {
  const content = goofishListingContent(normalizeGoofishDetail(SAMPLE));
  for (const field of SHARED_LISTING_FIELDS) assert.ok(field in content, `has ${field}`);
  assert.equal(content.site, 'goofish');
  assert.equal(content.itemId, '900000000001');
  assert.equal(content.title, '样例 胶片相机 T4');
  assert.equal(content.price, '¥950');
  assert.equal(content.currency, 'CNY');
  assert.equal(content.shippingFee, '¥0.00');
  assert.equal(content.location, '重庆');
  assert.equal(content.condition, '轻微使用痕迹');
  assert.equal(content.sellerName, '样例卖家');
  assert.equal(content.sellerId, '123456789');
  assert.equal(content.listedAgo, '', 'Goofish gives no relative wording');
  assert.equal(content.listedAt, new Date(1780558727000).toISOString(), 'exact time, which the listed-time normalizer reads as exact');
  assert.equal(content.availabilityStatus, 'available');
  assert.ok(content.attributes.some((a) => a.name === '品牌' && a.value === '雅西卡'));
  assert.ok(content.attributes.every((a) => Object.keys(a).join() === 'name,value'));
  assert.equal(typeof content.stats.wants, 'number');
  assert.equal(content.photos.length, 3);
  assert.ok(content.photos.every((p) => p.source === 'goofish_detail_photo'));
  assert.equal(content.extractionSource, 'goofish_detail_api');
});

test('item status text decides availability', () => {
  assert.equal(goofishAvailability({ itemStatusStr: '在线', itemStatus: 0 }).status, 'available');
  assert.equal(goofishAvailability({ itemStatus: 0 }).status, 'available');
  assert.equal(goofishAvailability({ itemStatusStr: '卖掉了' }).status, 'sold');
  assert.equal(goofishAvailability({ itemStatusStr: '已卖出' }).status, 'sold');
  assert.equal(goofishAvailability({ itemStatusStr: '交易中' }).status, 'pending_sale');
  assert.equal(goofishAvailability({ itemStatusStr: '已下架' }).status, 'removed');
  assert.equal(goofishAvailability({ itemStatusStr: '奇怪', itemStatus: 9 }).status, 'unknown');
});

test('API failures are told apart: login, check page, missing item', () => {
  assert.equal(classifyGoofishMtopFailure('FAIL_SYS_SESSION_EXPIRED::Session过期'), 'GOOFISH_LOGIN_REQUIRED');
  assert.equal(classifyGoofishMtopFailure('FAIL_SYS_USER_VALIDATE::哎哟喂,被挤爆啦'), 'GOOFISH_CHALLENGE');
  assert.equal(classifyGoofishMtopFailure('FAIL_BIZ_ITEM_DEL_NOT_FOUND::您要看的宝贝不存在或已被删除啦!'), 'LISTING_UNAVAILABLE');
  assert.equal(classifyGoofishMtopFailure('FAIL_SYS_SERVICE_TIMEOUT'), 'GOOFISH_API_FAILED');
});

test('Goofish rows are recognised by source, id or address', () => {
  assert.equal(siteForListing({ source: 'goofish' }).id, 'goofish');
  assert.equal(siteForListing({ listing_id: 'goofish:123' }).id, 'goofish');
  assert.equal(siteForListing({ href: 'https://www.goofish.com/item?id=123' }).id, 'goofish');
  assert.equal(siteForListing({ listing_id: '123', source: 'search', href: 'https://www.facebook.com/marketplace/item/123/' }).id, 'facebook');
});

// A page whose context delivers `responses` (url -> body) after the page is opened.
function fakeGoofishPage(url, responses, { text = '' } = {}) {
  const listeners = new Set();
  const context = {
    on: (event, fn) => { if (event === 'response') listeners.add(fn); },
    off: (event, fn) => listeners.delete(fn),
  };
  let reloads = 0;
  const deliver = () => setImmediate(() => {
    for (const [responseUrl, body] of Object.entries(responses)) {
      for (const fn of listeners) fn({ url: () => responseUrl, status: () => 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
    }
  });
  const page = {
    url: () => url,
    context: () => context,
    reload: async () => { reloads += 1; deliver(); },
    screenshot: async ({ path: file }) => fs.writeFileSync(file, 'JPEG'),
    evaluate: async () => ({ url, title: '', hasItemLink: false, hasLoginInput: false, text }),
    get reloads() { return reloads; },
  };
  return { page, context, deliver };
}

const DETAIL_URL = 'https://h5api.m.goofish.com/h5/mtop.taobao.idle.pc.detail/1.0/?jsv=2.7.2';

test('the resolver capture reads the detail response, saves it without the viewer, and screenshots the page', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goofish-detail-'));
  const { page, context, deliver } = fakeGoofishPage('https://www.goofish.com/item?id=900000000001', { [DETAIL_URL]: `mtopjsonp2(${JSON.stringify(SAMPLE)})` });
  const shots = [];
  const capture = await goofish.captureDetail(context, page, { listing_id: 'goofish:900000000001', href: 'https://www.goofish.com/item?id=900000000001' }, { captureDir: dir }, {
    safeGoto: async () => { deliver(); return page; },
    captureScreenshot: async (p, file) => { shots.push(file); return { bytes: 1 }; },
    writeSnapshot: async ({ baseName }) => path.join(dir, `${baseName}.md`),
  });
  const record = capture.detailRecord;
  assert.equal(record.title, '样例 胶片相机 T4');
  assert.equal(record.listingContent.price, '¥950');
  assert.equal(record.listingContent.photos.length, 3);
  assert.equal(record.siteDetail.seller.nick, '样例卖家', 'the full Goofish detail is kept beside the shared fields');
  assert.equal(shots.length, 1);
  const saved = fs.readFileSync(record.detailJsonPath, 'utf8');
  assert.ok(saved.includes('"itemDO"'));
  assert.ok(!/"(b2c)?buyer/i.test(saved), 'saved response has no viewer fields');
});

test('the resolver capture fails clearly: no login, a check page, a deleted item', async () => {
  const run = async (body, opts = {}) => {
    const href = 'https://www.goofish.com/item?id=900000000001';
    const { page, context, deliver } = fakeGoofishPage(href, body ? { [DETAIL_URL]: body } : {}, opts);
    return goofish.captureDetail(context, page, { listing_id: 'goofish:900000000001', href }, { goofishDetailTimeoutMs: 200 }, {
      safeGoto: async () => { deliver(); return page; },
    }).then(() => null, (error) => error);
  };
  const loggedOut = await run({ ret: ['FAIL_SYS_SESSION_EXPIRED::Session过期'], data: {} });
  assert.equal(loggedOut.code, 'GOOFISH_LOGIN_REQUIRED', 'logged out');
  assert.ok(stopsRun(loggedOut), 'no login stops the run');
  assert.equal((await run({ ret: ['FAIL_BIZ_ITEM_DEL_NOT_FOUND::不存在'], data: {} })).code, 'LISTING_UNAVAILABLE', 'deleted, said by the API');
  const checkPage = await run(null, { text: '非法访问 请使用正常浏览器访问闲鱼' });
  assert.equal(checkPage.code, 'GOOFISH_CHALLENGE', 'check page');
  assert.ok(stopsRun(checkPage), 'a check page stops the run');
  assert.equal((await run(null, { text: '糟糕！宝贝被删掉了 看看下面“为你推荐”' })).code, 'LISTING_UNAVAILABLE', 'the page Goofish shows for a deleted item');
  const removed = clone(SAMPLE);
  removed.data.itemDO.itemStatusStr = '已下架';
  assert.equal((await run(removed)).code, 'LISTING_UNAVAILABLE', 'taken down, said by the item status');
  const other = clone(SAMPLE);
  other.data.itemDO.itemId = 900000000002;
  const missing = await run(other);
  assert.equal(missing.code, 'GOOFISH_DETAIL_MISSING', 'a response for another item (a recommendation) is not taken');
  assert.ok(!stopsRun(missing), 'one missing item does not stop the run');
});

test('manual capture knows Goofish item and search pages', () => {
  assert.deepEqual(classifyMarketplaceUrl('https://www.goofish.com/item?spm=a.b&id=1057808556740&categoryId=126864790'), {
    type: 'detail', site: 'goofish', itemId: '1057808556740', listingId: 'goofish:1057808556740',
    href: 'https://www.goofish.com/item?id=1057808556740&categoryId=126864790',
  });
  assert.deepEqual(classifyMarketplaceUrl('https://www.goofish.com/search?q=LEICA%20M3&spm=x'), { type: 'search', site: 'goofish', query: 'LEICA M3', area: '' });
  assert.deepEqual(classifyMarketplaceUrl('https://www.goofish.com/?spm=a21ybx.item.logo.1'), { type: 'homepage', site: 'goofish', area: '', category: '' });
  assert.equal(classifyMarketplaceUrl('https://www.goofish.com/personal?userId=1').type, 'other');
  assert.equal(classifyMarketplaceUrl('https://www.goofish.com/search').type, 'other');
});

test('manually collecting a Goofish item reloads it once and stores it as resolved, with photos', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goofish-manual-'));
  const { db } = openMarketplaceHomepageDatabase(path.join(dir, 'm.db'));
  t.after(() => { closeMarketplaceHomepageDatabase(db); fs.rmSync(dir, { recursive: true, force: true }); });
  const { page } = fakeGoofishPage('https://www.goofish.com/item?id=900000000001', { [DETAIL_URL]: SAMPLE, [RECOMMEND_URL]: RECOMMEND });
  const r = await captureMarketplacePage(page, db, { rootDir: dir, runId: 'live-test-1', workerId: 'live-view:test', browserId: 'test' });
  assert.equal(page.reloads, 1);
  assert.deepEqual([r.site, r.type, r.stored, r.status], ['goofish', 'detail', true, 'done']);
  assert.equal(r.relatedCards, 2, 'the 为你推荐 cards under the item are kept, without the item itself');
  assert.equal(getHomepageListing(db, 'goofish:900000000201').detail_status, 'pending', 'recommended items wait for the resolver');
  const row = getHomepageListing(db, 'goofish:900000000001');
  assert.equal(row.source, 'goofish');
  assert.equal(row.detail_title, '样例 胶片相机 T4');
  assert.equal(row.detail_price, '¥950');
  assert.equal(row.detail_location, '重庆');
  assert.equal(row.detail_condition, '轻微使用痕迹');
  assert.equal(row.detail_seller_name, '样例卖家');
  assert.ok(!/"(b2c)?buyer/i.test(row.detail_json), 'no viewer data in the stored details');
  assert.equal(listListingMedia(db, 'goofish:900000000001').filter((m) => m.source === 'goofish_detail_photo').length, 3);
  assert.ok(!path.isAbsolute(JSON.parse(row.detail_json).screenshotPath), 'paths are stored relative to the project');
});

test('manually collecting a Goofish search stores its result cards with the search words', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goofish-manual-'));
  const { db } = openMarketplaceHomepageDatabase(path.join(dir, 'm.db'));
  t.after(() => { closeMarketplaceHomepageDatabase(db); fs.rmSync(dir, { recursive: true, force: true }); });
  const card = (id, title, price) => ({ data: { item: { main: {
    exContent: { itemId: id, title, price: [{ text: price }], area: '上海', userNickName: '卖家', picUrl: `https://img.example/${id}.jpg` },
    clickParam: { args: { item_id: id, cCatId: '126864790' } },
  } } } });
  const search = { ret: ['SUCCESS::调用成功'], data: { resultList: [card('100000001001', '徕卡 M3', '7800'), card('100000001002', '徕卡 M3 双拨', '8199')] } };
  const { page } = fakeGoofishPage('https://www.goofish.com/search?q=LEICA%20M3', {
    'https://h5api.m.goofish.com/h5/mtop.taobao.idlemtopsearch.pc.search/1.0/?jsv=1': search,
  });
  const r = await captureMarketplacePage(page, db, { rootDir: dir });
  assert.deepEqual([r.site, r.type, r.cards, page.reloads], ['goofish', 'search', 2, 1]);
  const row = getHomepageListing(db, 'goofish:100000001001');
  assert.equal(row.source, 'goofish');
  assert.equal(row.source_keyword, 'LEICA M3');
  assert.equal(row.detail_status, 'pending', 'cards wait for the resolver');

  const refused = fakeGoofishPage('https://www.goofish.com/search?q=x', {
    'https://h5api.m.goofish.com/h5/mtop.taobao.idlemtopsearch.pc.search/1.0/': { ret: ['FAIL_SYS_SESSION_EXPIRED::Session过期'] },
  });
  await assert.rejects(captureMarketplacePage(refused.page, db, { rootDir: dir }), /logged in to Goofish/);
});

test('the home page feed and the recommendations under an item become item cards', () => {
  const home = goofish.extractGoofishHomeFeedCards(HOME_FEED);
  assert.deepEqual(home.map((c) => c.listingId), ['goofish:900000000101', 'goofish:900000000102'], 'a card that is not an item is skipped');
  assert.equal(home[0].href, 'https://www.goofish.com/item?id=900000000101&categoryId=126864790');
  assert.deepEqual([home[0].title, home[0].price, home[0].location, home[0].wants, home[0].origin], ['样例 胶片相机 机身有使用痕迹', '¥199', '重庆', '1人想要', 'goofish_home_feed']);
  assert.ok(home[0].photos[0].sourceUrl.startsWith('https://'));
  const rec = goofish.extractGoofishItemRecommendCards(RECOMMEND);
  assert.deepEqual(rec.map((c) => c.listingId), ['goofish:900000000201', 'goofish:900000000202', 'goofish:900000000001'], 'the 为你推荐 header card is skipped');
  assert.deepEqual([rec[1].seller, rec[1].price, rec[1].wants, rec[1].origin], ['样例卖家二', '¥12800', '11人想要', 'goofish_item_recommend']);
  assert.equal(rec[1].publishTime, new Date(1787432283000).toISOString());
});

test('collecting the Goofish home page stores its feed as one session of listing events', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goofish-manual-'));
  const { db } = openMarketplaceHomepageDatabase(path.join(dir, 'm.db'));
  t.after(() => { closeMarketplaceHomepageDatabase(db); fs.rmSync(dir, { recursive: true, force: true }); });
  const session = { rootDir: dir, runId: 'live-test-20261204T000000Z', workerId: 'live-view:test', browserId: 'test' };

  const home = fakeGoofishPage('https://www.goofish.com/', { [HOME_FEED_URL]: HOME_FEED });
  const r = await captureMarketplacePage(home.page, db, session);
  assert.deepEqual([r.site, r.type, r.cards, r.runId], ['goofish', 'homepage', 2, session.runId]);
  assert.equal(getHomepageListing(db, 'goofish:900000000101').source, 'goofish');

  const item = fakeGoofishPage('https://www.goofish.com/item?id=900000000001', { [DETAIL_URL]: SAMPLE, [RECOMMEND_URL]: RECOMMEND });
  await captureMarketplacePage(item.page, db, session);

  const listed = listRunListings(db, session.runId);
  assert.equal(listed.length, 5, 'two from the feed, the item, two recommended under it');
  const byId = Object.fromEntries(listed.map((row) => [row.listing_id, row]));
  assert.deepEqual(byId['goofish:900000000001'].event_types, ['detail_capture_succeeded']);
  assert.equal(byId['goofish:900000000001'].detail_title, '样例 胶片相机 T4');
  assert.deepEqual(byId['goofish:900000000101'].event_types, ['listing_observed']);
  assert.equal(byId['goofish:900000000101'].origin, 'goofish_home_feed');
  assert.equal(byId['goofish:900000000201'].origin, 'goofish_item_recommend');

  const events = db.prepare('SELECT event_type, worker_id, workflow_run_id, content_json FROM listing_events WHERE listing_id = ?').all('goofish:900000000001');
  assert.deepEqual(events.map((e) => [e.event_type, e.worker_id, e.workflow_run_id]), [['detail_capture_succeeded', 'live-view:test', session.runId]]);
  const content = JSON.parse(events[0].content_json);
  assert.equal(content.detail.site, 'goofish', 'the same detail content the resolver writes');
  assert.deepEqual([content.capture.by, content.capture.workerType, content.capture.strategy], ['operator', 'operator', 'live_view']);

  const query = (q) => { const built = buildLiteListingsQuery({ query: q, limit: 50 }); return db.prepare(built.sql).all(...built.params); };
  assert.equal(query(`listings | where collected_in == "${session.runId}"`).length, 5, 'the dashboard filter finds the session');
  assert.equal(query('listings | where collected_in == "live-test-other"').length, 0);
  assert.equal(query(`listings | where collected_in == "${session.runId}" and status == "done"`).length, 1);
});


test('collecting reads the responses the tab already loaded instead of reloading it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goofish-tapped-'));
  const { db } = openMarketplaceHomepageDatabase(path.join(dir, 'm.db'));
  t.after(() => { closeMarketplaceHomepageDatabase(db); fs.rmSync(dir, { recursive: true, force: true }); });
  const session = { rootDir: dir, runId: 'live-test-20261204T010000Z', workerId: 'live-view:test', browserId: 'test' };
  const tappedResponse = (url, body, at) => ({ url, status: 200, body: typeof body === 'string' ? body : JSON.stringify(body), at });

  // two scrolled feed pages: the second repeats one card and adds one
  const second = JSON.parse(JSON.stringify(HOME_FEED));
  second.data.cardList = [second.data.cardList[0], { ...second.data.cardList[1], cardData: { ...second.data.cardList[1].cardData, itemId: '900000000109' } }];
  const home = fakeGoofishPage('https://www.goofish.com/', {});
  const r = await captureMarketplacePage(home.page, db, { ...session, tapped: [tappedResponse(HOME_FEED_URL, HOME_FEED, 1), tappedResponse(HOME_FEED_URL, second, 2)] });
  assert.equal(home.page.reloads, 0, 'the page on screen is left alone');
  assert.equal(r.reloaded, false);
  assert.equal(r.feedPages, 2);
  assert.equal(r.cards, 3, 'every scrolled page, without repeats');

  const item = fakeGoofishPage('https://www.goofish.com/item?id=900000000001', {});
  const d = await captureMarketplacePage(item.page, db, { ...session, tapped: [tappedResponse(DETAIL_URL, `mtopjsonp3(${JSON.stringify(SAMPLE)})`, 3), tappedResponse(RECOMMEND_URL, RECOMMEND, 4)] });
  assert.equal(item.page.reloads, 0);
  assert.deepEqual([d.reloaded, d.status, d.relatedCards], [false, 'done', 2]);
  assert.ok(d.screenshotPath, 'the page on screen is still photographed');

  // a detail response for another item (or a refused one) does not count: reload once
  const refused = { ...SAMPLE, ret: ['FAIL_SYS_SESSION_EXPIRED::Session过期'] };
  assert.equal(goofish.detailFromTapped([tappedResponse(DETAIL_URL, SAMPLE, 1)], '900000000002'), null);
  assert.equal(goofish.detailFromTapped([tappedResponse(DETAIL_URL, refused, 1)], '900000000001'), null);
  const again = fakeGoofishPage('https://www.goofish.com/item?id=900000000001', { [DETAIL_URL]: SAMPLE });
  const fallback = await captureMarketplacePage(again.page, db, { ...session, tapped: [tappedResponse(DETAIL_URL, refused, 5)] });
  assert.deepEqual([again.page.reloads, fallback.reloaded, fallback.status], [1, true, 'done']);
});

test('only Goofish item and card-feed responses are tapped', () => {
  assert.equal(goofish.tapsResponse(DETAIL_URL), true);
  assert.equal(goofish.tapsResponse(HOME_FEED_URL), true);
  assert.equal(goofish.tapsResponse(RECOMMEND_URL), true);
  assert.equal(goofish.tapsResponse('https://h5api.m.goofish.com/h5/mtop.idle.web.user.page.nav/1.0/'), false);
  assert.equal(require('../scripts/marketplace-sites').tapsResponse('https://www.facebook.com/api/graphql/'), false);
});
