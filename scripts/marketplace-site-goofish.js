'use strict';

// Goofish (闲鱼) behind the site interface (see marketplace-sites.js).
//
// An item page loads everything about the item from one API call,
// mtop.taobao.idle.pc.detail. The resolver opens the page as a person would and reads
// that response as it arrives; it never calls the API itself (that needs Goofish's signed
// tokens). The response also describes the viewer (buyerDO and buyer* tracking fields,
// i.e. the signed-in account): that part is removed before anything is kept.

const fs = require('fs');
const path = require('path');
const { cleanText } = require('./marketplace-utils');
const { listingUnavailableError, sharedListingContent, siteBlockedError } = require('./marketplace-sites');

const GOOFISH_SOURCE = 'goofish';
const GOOFISH_DETAIL_API_PATTERN = /\/h5\/mtop\.taobao\.idle\.pc\.detail\//i;
const GOOFISH_SEARCH_API_PATTERN = /\/h5\/mtop\.taobao\.idlemtopsearch\.pc\.search\//i;
const DEFAULT_GOOFISH_DETAIL_TIMEOUT_MS = 25000;
const GOOFISH_HOST = /(^|\.)goofish\.com$/i;
const id = 'goofish';

function detectGoofishChallengeUrl(value) {
  return /_____tmd_____|baxia|mini_login|qrcode|captcha|nocaptcha|passport\.goofish\.com/i.test(String(value || ''));
}

function classifyGoofishAccessStatus(input = {}) {
  const text = cleanText(input.text || input.textSample || '');
  const title = String(input.title || '');
  const url = String(input.url || '');
  const combined = `${url} ${title} ${text}`;
  const hasItemLink = Boolean(input.hasItemLink);
  const hasLoginInput = Boolean(input.hasLoginInput)
    || /立即登录|手机扫码|短信登录|登录后可以更懂你/.test(text);
  const isAccessBlocked = /非法访问|正常浏览器访问闲鱼|为了保障您的体验，请使用正常浏览器访问闲鱼/i.test(combined);
  const isLoadingOnly = /加载中/.test(text) && !hasItemLink;
  const isErrorPage = /error page|哎哟喂|被挤爆啦|网络繁忙|请稍后重试/i.test(combined);
  const isChallenge = isAccessBlocked
    || /captcha|verify.*human|security check|baxia|_____tmd_____|nocaptcha|滑块|安全验证|请完成验证/i.test(combined);
  return {
    url,
    title,
    hasLoginInput,
    hasItemLink,
    isLoadingOnly,
    isErrorPage,
    isChallenge,
    isAccessBlocked,
    textSample: text.slice(0, 240),
  };
}

function decodeMtopJson(raw) {
  const text = String(raw || '').trim();
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(text.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }
}

// Drops everything that describes the viewer rather than the item: buyerDO / b2cBuyerDO
// and every buyer* key (buyerId, buyerOptions, buyerBucketId, ...) at any depth.
function stripGoofishViewerData(value) {
  if (Array.isArray(value)) return value.map(stripGoofishViewerData);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (/^(b2c)?buyer/i.test(key)) continue;
    out[key] = stripGoofishViewerData(child);
  }
  return out;
}

function goofishMtopFailure(payload) {
  const ret = Array.isArray(payload?.ret) ? payload.ret.map(String) : [];
  if (ret.some((value) => value.startsWith('SUCCESS'))) return null;
  return ret.join(' ') || 'no ret';
}

function yuan(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return /^\d/.test(text) ? `¥${text}` : text;
}

function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function goofishAvailability(itemDO = {}) {
  const statusText = cleanText(itemDO.itemStatusStr || '');
  const statusCode = toNumber(itemDO.itemStatus);
  if (/已卖出|卖掉了|已售|售出/.test(statusText)) return { status: 'sold', reason: `goofish_status:${statusText}` };
  if (/交易中|已拍下|已预订|预定中/.test(statusText)) return { status: 'pending_sale', reason: `goofish_status:${statusText}` };
  if (/下架|删除|失效|不存在|已关闭/.test(statusText)) return { status: 'removed', reason: `goofish_status:${statusText}` };
  if (/在线|在售|出售中/.test(statusText) || (!statusText && statusCode === 0)) {
    return { status: 'available', reason: `goofish_status:${statusText || statusCode}` };
  }
  return { status: 'unknown', reason: `goofish_status:${statusText || statusCode || 'missing'}` };
}

function labelPairs(itemDO = {}) {
  const pairs = [];
  for (const label of Array.isArray(itemDO.cpvLabels) ? itemDO.cpvLabels : []) {
    const name = cleanText(label?.propertyName || '');
    const value = cleanText(label?.valueName || '');
    if (name && value) pairs.push({ name, value, source: 'cpv' });
  }
  for (const label of Array.isArray(itemDO.itemLabelExtList) ? itemDO.itemLabelExtList : []) {
    const name = cleanText(label?.propertyText || '');
    const value = cleanText(label?.text || label?.valueText || '');
    if (name && value && !pairs.some((pair) => pair.name === name && pair.value === value)) {
      pairs.push({ name, value, source: 'label' });
    }
  }
  return pairs;
}

function tagTexts(...lists) {
  const seen = new Set();
  for (const list of lists) {
    for (const tag of Array.isArray(list) ? list : []) {
      const text = cleanText(tag?.text || '');
      if (text) seen.add(text);
    }
  }
  return [...seen];
}

// A running promotion (e.g. 活动价) is the price the item page shows and a buyer pays;
// soldPrice is then only the list price. A promotion that is announced but not started
// yet (reserved) does not count.
function goofishPromotion(itemDO) {
  const promo = itemDO.promotionPriceDO;
  const promoPrice = toNumber(promo?.promotionPriceMin);
  const listPrice = toNumber(itemDO.soldPrice);
  if (!promo || promo.reserved === true || !(promoPrice > 0) || (listPrice !== null && promoPrice >= listPrice)) return null;
  return {
    name: cleanText(promo.promotionName || '') || '活动价',
    price: yuan(promo.promotionPriceMin),
    discount: promo.minDiscountFeeStr ? yuan(promo.minDiscountFeeStr) : '',
  };
}

// The item, its photos and its seller, from an mtop.taobao.idle.pc.detail payload.
function normalizeGoofishDetail(payload) {
  const data = stripGoofishViewerData(payload?.data || {});
  const itemDO = data.itemDO || {};
  const sellerDO = data.sellerDO || {};
  const itemId = String(itemDO.itemId || data.trackParams?.itemId || '').trim();
  if (!itemId) return null;

  const attributes = labelPairs(itemDO);
  const conditionPair = attributes.find((pair) => /成色|新旧/.test(pair.name));
  const categoryPair = attributes.find((pair) => pair.name === '分类');
  const availability = goofishAvailability(itemDO);
  const createdMs = toNumber(itemDO.gmtCreate);
  const photos = (Array.isArray(itemDO.imageInfos) ? itemDO.imageInfos : [])
    .filter((image) => image && image.url)
    .map((image, index) => ({
      url: String(image.url).replace(/^http:\/\//i, 'https://'),
      width: toNumber(image.widthSize) || 0,
      height: toNumber(image.heightSize) || 0,
      major: Boolean(image.major),
      position: index,
    }));
  const creditLevel = sellerDO.idleFishCreditTag?.trackParams?.sellerLevel;
  const promotion = goofishPromotion(itemDO);
  const listedOriginal = itemDO.originalPrice && String(itemDO.originalPrice) !== '0' ? yuan(itemDO.originalPrice) : '';

  return {
    itemId,
    title: cleanText(itemDO.title || ''),
    description: String(itemDO.desc || '').trim(),
    price: promotion ? promotion.price : yuan(itemDO.soldPrice),
    // the higher price shown struck through: the seller's original price, or the list price under a promotion
    originalPrice: listedOriginal || (promotion ? yuan(itemDO.soldPrice) : ''),
    listPrice: yuan(itemDO.soldPrice),
    promotion,
    shippingFee: itemDO.transportFee !== undefined && itemDO.transportFee !== '' ? yuan(itemDO.transportFee) : '',
    quantity: toNumber(itemDO.quantity),
    status: availability.status,
    statusText: cleanText(itemDO.itemStatusStr || ''),
    availabilityReason: availability.reason,
    listedAt: createdMs ? new Date(createdMs).toISOString() : '',
    wants: toNumber(itemDO.wantCnt),
    favourites: toNumber(itemDO.collectCnt),
    views: toNumber(itemDO.browseCnt),
    condition: conditionPair ? conditionPair.value : '',
    category: {
      id: String(itemDO.itemCatDTO?.catId || itemDO.categoryId || '').trim(),
      channelId: String(itemDO.itemCatDTO?.channelCatId || '').trim(),
      name: categoryPair ? categoryPair.value : '',
    },
    attributes,
    tags: tagTexts(promotion ? [{ text: promotion.name }] : [], itemDO.priceRelativeTags, itemDO.commonTags, itemDO.descRelativeTags),
    photos,
    seller: {
      id: String(sellerDO.sellerId || '').trim(),
      nick: cleanText(sellerDO.nick || ''),
      city: cleanText(sellerDO.city || sellerDO.publishCity || ''),
      signature: String(sellerDO.signature || '').trim(),
      registeredDays: toNumber(sellerDO.userRegDay),
      soldCount: toNumber(sellerDO.hasSoldNumInteger),
      goodRatingRate: cleanText(sellerDO.newGoodRatioRate || ''),
      creditLevel: creditLevel !== undefined ? String(creditLevel) : '',
    },
  };
}

// The shared listing fields (marketplace-sites.js), so Goofish rows look like any other
// resolved listing to the database, events and dashboard. The full normalized detail is
// kept beside them as detailRecord.siteDetail.
function goofishListingContent(detail) {
  const rawText = [
    detail.title,
    detail.price,
    detail.condition,
    detail.seller.city,
    detail.description,
    ...detail.attributes.map((pair) => `${pair.name}: ${pair.value}`),
    ...detail.tags,
  ].filter(Boolean).join('\n');
  return sharedListingContent({
    site: id,
    itemId: detail.itemId,
    title: detail.title,
    description: detail.description,
    price: detail.price,
    previousPrice: detail.originalPrice,
    currency: 'CNY',
    shippingFee: detail.shippingFee,
    location: detail.seller.city,
    condition: detail.condition,
    listedAgo: '',
    listedAt: detail.listedAt,
    sellerName: detail.seller.nick,
    sellerId: detail.seller.id,
    sellerRating: detail.seller.goodRatingRate,
    sellerJoined: detail.seller.registeredDays !== null ? `${detail.seller.registeredDays}天` : '',
    availabilityStatus: detail.status,
    availabilityReason: detail.availabilityReason,
    attributes: detail.attributes.map(({ name, value }) => ({ name, value })),
    tags: detail.tags,
    stats: { wants: detail.wants, favourites: detail.favourites, views: detail.views },
    photos: detail.photos.map((photo) => ({ ...photo, artifactPath: '', source: 'goofish_detail_photo' })),
    rawText,
    extractionSource: 'goofish_detail_api',
  });
}

function goofishUnavailableError(reason, extra = {}) {
  return listingUnavailableError(reason, { source: id, ...extra });
}

function goofishBlockedError(code, message, access) {
  return siteBlockedError(id, code, message, { access: access || null });
}

// A failure of this one item; the run goes on with the next.
function itemError(code, message, access) {
  const error = new Error(message);
  error.code = code;
  error.access = access || null;
  return error;
}

// Waits for the first response whose URL matches `pattern` (on any page of the context)
// and whose decoded body passes `accept`. Resolves to { payload, status, bytes } or null.
function watchGoofishApiResponse(context, pattern, timeoutMs, accept = () => true) {
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  const onResponse = async (response) => {
    if (!pattern.test(response.url())) return;
    let raw = '';
    try { raw = await response.text(); } catch { return; }
    const payload = decodeMtopJson(raw);
    if (!accept(payload)) return;
    settle({ payload, status: response.status(), bytes: raw.length });
  };
  context.on('response', onResponse);
  const timer = setTimeout(() => settle(null), timeoutMs);
  return {
    result: done,
    stop() {
      clearTimeout(timer);
      context.off('response', onResponse);
    },
  };
}

function detailPayloadIsFor(payload, itemId) {
  const payloadItemId = String(payload?.data?.itemDO?.itemId || payload?.data?.trackParams?.itemId || '');
  return !itemId || !payloadItemId || payloadItemId === String(itemId);
}

function watchGoofishDetailResponse(context, itemId, timeoutMs) {
  return watchGoofishApiResponse(context, GOOFISH_DETAIL_API_PATTERN, timeoutMs, (payload) => detailPayloadIsFor(payload, itemId));
}

// What an mtop failure means for us.
function classifyGoofishMtopFailure(failure) {
  if (/SESSION_EXPIRED|SESSION|LOGIN|TOKEN_EXOIRED|TOKEN_EXPIRED|TOKEN_EMPTY/i.test(failure)) return 'GOOFISH_LOGIN_REQUIRED';
  if (/USER_VALIDATE|RGV587|BAXIA|哎哟喂|被挤爆/i.test(failure)) return 'GOOFISH_CHALLENGE';
  if (/NOT_?EXIST|NOT_?FOUND|ITEM_DEL|DELETE|不存在|已删除/i.test(failure)) return 'LISTING_UNAVAILABLE';
  return 'GOOFISH_API_FAILED';
}

async function readGoofishPageAccess(page) {
  try {
    const status = await page.evaluate(() => ({
      url: location.href,
      title: document.title || '',
      hasItemLink: Boolean(document.querySelector('a[href*="/item"]')),
      hasLoginInput: Boolean(document.querySelector('input[type="password"], input[name="loginId"], input[name="phone"]')),
      text: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 4000),
    }));
    return classifyGoofishAccessStatus(status);
  } catch (error) {
    return { ...classifyGoofishAccessStatus({ url: page.url() }), isChallenge: detectGoofishChallengeUrl(page.url()), error: String(error?.message || error) };
  }
}

function goofishItemIdFromHref(href) {
  const text = String(href || '');
  return (text.match(/[?&]id=(\d{6,})/i) || text.match(/[?&]itemId=(\d{6,})/i) || [])[1] || '';
}

// Opens the item page and turns its detail response into the resolver's detail record.
// deps: { safeGoto, captureScreenshot, writeSnapshot } from the resolver, so the page
// handling, screenshot budget and snapshot format stay the same as for other sources.
// deps.open(page) replaces the navigation (manual capture reloads the page on screen);
// deps.preloaded ({ payload, status, bytes }) is a detail response the page already
// loaded, so nothing is opened at all.
async function captureDetail(context, page, listing, options = {}, deps = {}) {
  const itemId = goofishItemIdFromHref(listing.href) || String(listing.listing_id || '').replace(/^goofish:/, '');
  const timeoutMs = Number(options.goofishDetailTimeoutMs) || DEFAULT_GOOFISH_DETAIL_TIMEOUT_MS;
  let activePage = page;
  let captured = deps.preloaded || null;
  if (!captured) {
    const watch = watchGoofishDetailResponse(context, itemId, timeoutMs);
    try {
      // No settle pause after the page loads: what we need is the detail response, awaited below.
      activePage = deps.open ? await deps.open(page) : await deps.safeGoto(context, page, listing.href, { settleTimeMs: 0 });
      captured = await watch.result;
    } finally {
      watch.stop();
    }
  }

  if (!captured || !captured.payload) {
    const access = await readGoofishPageAccess(activePage);
    if (access.isChallenge) {
      throw goofishBlockedError('GOOFISH_CHALLENGE', `Goofish showed a check page instead of the item${access.isAccessBlocked ? ' (非法访问)' : ''}`, access);
    }
    if (access.hasLoginInput) {
      throw goofishBlockedError('GOOFISH_LOGIN_REQUIRED', 'Goofish asked to log in before showing the item', access);
    }
    if (/宝贝不存在|商品不存在|被删掉了|已删除|已下架|宝贝已失效/.test(access.textSample)) {
      throw goofishUnavailableError('goofish_page_item_missing', { textSample: access.textSample });
    }
    throw itemError('GOOFISH_DETAIL_MISSING', `No Goofish detail response within ${timeoutMs}ms`, access);
  }

  const failure = goofishMtopFailure(captured.payload);
  if (failure) {
    const code = classifyGoofishMtopFailure(failure);
    if (code === 'LISTING_UNAVAILABLE') throw goofishUnavailableError(`goofish_api:${failure}`);
    if (code === 'GOOFISH_LOGIN_REQUIRED') throw goofishBlockedError(code, `Goofish needs a logged-in session to show item details (${failure})`);
    if (code === 'GOOFISH_CHALLENGE') throw goofishBlockedError(code, `Goofish refused the detail request with a check (${failure})`);
    throw itemError('GOOFISH_DETAIL_FAILED', `Goofish detail request failed: ${failure}`);
  }

  const detail = normalizeGoofishDetail(captured.payload);
  if (!detail) throw itemError('GOOFISH_DETAIL_EMPTY', 'Goofish detail response had no item');
  if (detail.status === 'removed') {
    throw goofishUnavailableError(detail.availabilityReason, { statusText: detail.statusText });
  }

  const listingContent = goofishListingContent(detail);
  const baseName = `goofish-${detail.itemId || itemId}-${Date.now()}`;
  const captureDir = options.captureDir;
  if (captureDir) fs.mkdirSync(captureDir, { recursive: true });

  let detailJsonPath = '';
  if (captureDir) {
    detailJsonPath = path.join(captureDir, `${baseName}-goofish-detail.json`);
    const kept = { ...captured.payload, data: stripGoofishViewerData(captured.payload.data || {}) };
    fs.writeFileSync(detailJsonPath, `${JSON.stringify(kept, null, 2)}\n`);
  }

  let screenshotPath = '';
  let screenshot = null;
  if (captureDir && deps.captureScreenshot) {
    screenshotPath = path.join(captureDir, `${baseName}.${options.screenshotFormat === 'png' ? 'png' : 'jpg'}`);
    screenshot = await deps.captureScreenshot(activePage, screenshotPath, options);
  }
  const snapshotPath = captureDir && deps.writeSnapshot
    ? await deps.writeSnapshot({
      captureDir,
      baseName,
      url: listing.href,
      screenshotPath,
      detailHtmlPath: '',
      detailFullHtmlPath: '',
      listingContent,
      thumbnails: [],
    })
    : '';

  return {
    page: activePage,
    detailRecord: {
      title: detail.title,
      listingContent,
      thumbnails: [],
      siteDetail: detail,
      detailJsonPath,
      screenshotPath,
      snapshotPath,
      screenshot,
      detailHtmlPath: '',
      detailFullHtmlPath: '',
      detailHtml: null,
      detailFullHtml: null,
    },
  };
}

// ---- card feeds: lists of item cards a Goofish page loads from an API. The same item
// card shape comes out of each (as the search collector's cards), tagged with its origin.
const GOOFISH_HOME_FEED_API_PATTERN = /\/h5\/mtop\.taobao\.idlehome\.home\.webpc\.feed\//i;
const GOOFISH_ITEM_RECOMMEND_API_PATTERN = /\/h5\/mtop\.taobao\.idle\.item\.web\.recommend\.list\//i;

function feedCard(fields) {
  const explorer = require('./collect-goofish-search-explorer'); // lazy: it requires this module
  const itemId = String(fields.itemId || '').trim();
  if (!/^\d{6,}$/.test(itemId)) return null;
  const title = cleanText(fields.title || '');
  const price = explorer.goofishPriceText(null, fields.price);
  const area = cleanText(fields.area || '');
  const seller = cleanText(fields.seller || '');
  const wantNum = Number(fields.wants);
  const wants = /人想要/.test(String(fields.wants || '')) ? cleanText(fields.wants) : (wantNum > 0 ? `${wantNum}人想要` : '');
  const tags = (fields.tags || []).filter((tag) => !/人想要/.test(tag));
  const picture = fields.picture || null;
  const publishMs = Number(fields.publishMs || 0);
  return {
    listingId: explorer.goofishListingId(itemId),
    itemId,
    href: explorer.canonicalizeGoofishItemUrl('', { itemId, categoryId: fields.categoryId || '' }),
    title,
    text: [price, title, area, seller, wants, ...tags].filter(Boolean).join(' | '),
    price,
    location: area,
    area,
    seller,
    wants,
    tags,
    publishTime: publishMs ? new Date(publishMs).toISOString() : '',
    categoryId: String(fields.categoryId || ''),
    origin: fields.origin,
    photos: picture && picture.url ? [{
      source: 'goofish_feed_card',
      sourceUrl: String(picture.url).replace(/^http:\/\//i, 'https://'),
      altText: title,
      width: Number(picture.widthSize || 0) || 0,
      height: Number(picture.heightSize || 0) || 0,
      position: 0,
      metadata: { itemId, origin: fields.origin },
    }] : [],
  };
}

// Home page feed (猜你喜欢 on goofish.com/): mtop.taobao.idlehome.home.webpc.feed
function extractGoofishHomeFeedCards(payload) {
  const explorer = require('./collect-goofish-search-explorer');
  const list = Array.isArray(payload?.data?.cardList) ? payload.data.cardList : [];
  return list.map((card) => {
    const data = card?.cardData || {};
    const detail = data.detailParams || {};
    return feedCard({
      origin: 'goofish_home_feed',
      itemId: data.itemId || detail.itemId,
      title: data.titleSummary?.text || detail.title,
      price: data.priceInfo?.price || detail.soldPrice,
      area: data.city,
      seller: detail.userNick,
      wants: data.hotPoint?.text || data.trackParams?.wantNum,
      tags: explorer.collectGoofishTags(data.fishTags),
      categoryId: data.attributeMap?.cCatId || '',
      picture: data.mainPicInfo || (Array.isArray(data.images) ? data.images[0] : null),
    });
  }).filter(Boolean);
}

// "为你推荐" under an item: mtop.taobao.idle.item.web.recommend.list
function extractGoofishItemRecommendCards(payload) {
  const explorer = require('./collect-goofish-search-explorer');
  const list = Array.isArray(payload?.data?.cardList) ? payload.data.cardList : [];
  return list.map((card) => {
    const data = card?.cardData || {};
    const args = data.clickParam?.args || {};
    return feedCard({
      origin: 'goofish_item_recommend',
      itemId: data.itemId || args.item_id || args.id,
      title: data.title,
      price: data.price,
      area: data.area,
      seller: data.user?.userNick,
      wants: args.wantNum,
      tags: explorer.collectGoofishTags(data.fishTags),
      categoryId: args.cCatId || args.catId || '',
      publishMs: args.publishTime,
      picture: data.image,
    });
  }).filter(Boolean);
}

function extractGoofishSearchCards(payload) {
  return require('./collect-goofish-search-explorer').extractGoofishApiItems(payload)
    .map((card) => ({ ...card, origin: 'goofish_search' }));
}

const GOOFISH_CARD_FEEDS = Object.freeze([
  { id: 'search', pattern: GOOFISH_SEARCH_API_PATTERN, extract: extractGoofishSearchCards },
  { id: 'home_feed', pattern: GOOFISH_HOME_FEED_API_PATTERN, extract: extractGoofishHomeFeedCards },
  { id: 'item_recommend', pattern: GOOFISH_ITEM_RECOMMEND_API_PATTERN, extract: extractGoofishItemRecommendCards },
]);

// Listens to every card feed on the context. waitFor(feedIds) resolves once one of those
// feeds has answered and no other feed response came for `quietMs` (more pages of a feed
// often follow), or at `timeoutMs`.
function watchGoofishCardFeeds(context) {
  const responses = [];
  let lastAt = 0;
  const onResponse = async (response) => {
    const feed = GOOFISH_CARD_FEEDS.find((item) => item.pattern.test(response.url()));
    if (!feed) return;
    let raw = '';
    try { raw = await response.text(); } catch { return; }
    const payload = decodeMtopJson(raw);
    const failure = payload ? goofishMtopFailure(payload) : 'unreadable response';
    responses.push({ feed: feed.id, failure, cards: failure ? [] : feed.extract(payload) });
    lastAt = Date.now();
  };
  context.on('response', onResponse);
  return {
    responses,
    async waitFor(feedIds, { timeoutMs = DEFAULT_GOOFISH_DETAIL_TIMEOUT_MS, quietMs = 1500 } = {}) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (responses.some((r) => feedIds.includes(r.feed)) && Date.now() - lastAt >= quietMs) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return responses;
    },
    stop() { context.off('response', onResponse); },
  };
}

// Cards from all feed responses, first seen first, without repeats.
function cardsFromFeedResponses(responses, excludeListingId = '') {
  const seen = new Set(excludeListingId ? [excludeListingId] : []);
  const cards = [];
  for (const response of responses) {
    for (const card of response.cards) {
      if (seen.has(card.listingId)) continue;
      seen.add(card.listingId);
      cards.push({ ...card, source: GOOFISH_SOURCE });
    }
  }
  return cards;
}

// ---- responses the tab already loaded (the Live view's network tap: [{ url, status, body, at }])
function tapsResponse(url) {
  const text = String(url || '');
  return GOOFISH_DETAIL_API_PATTERN.test(text) || GOOFISH_CARD_FEEDS.some((feed) => feed.pattern.test(text));
}

// Tapped responses as card-feed responses, oldest first (as watchGoofishCardFeeds gives them).
function feedResponsesFromTapped(tapped = []) {
  const responses = [];
  for (const response of tapped) {
    const feed = GOOFISH_CARD_FEEDS.find((item) => item.pattern.test(response.url));
    if (!feed) continue;
    const payload = decodeMtopJson(response.body);
    const failure = payload ? goofishMtopFailure(payload) : 'unreadable response';
    responses.push({ feed: feed.id, failure, cards: failure ? [] : feed.extract(payload) });
  }
  return responses;
}

// The newest tapped detail response for this item that Goofish answered; null if none.
function detailFromTapped(tapped = [], itemId = '') {
  for (const response of [...tapped].reverse()) {
    if (!GOOFISH_DETAIL_API_PATTERN.test(response.url)) continue;
    const payload = decodeMtopJson(response.body);
    if (!payload || goofishMtopFailure(payload) || !detailPayloadIsFor(payload, itemId)) continue;
    if (!payload.data?.itemDO) continue;
    return { payload, status: response.status, bytes: response.body.length };
  }
  return null;
}

function toUrl(value) {
  if (value instanceof URL) return value;
  try { return new URL(String(value || '')); } catch { return null; }
}

function ownsUrl(value) {
  const url = toUrl(value);
  return Boolean(url && GOOFISH_HOST.test(url.hostname));
}

function ownsListing(listing = {}) {
  return String(listing.source || '') === GOOFISH_SOURCE
    || String(listing.listing_id || '').startsWith(`${GOOFISH_SOURCE}:`)
    || /^https?:\/\/(?:[\w-]+\.)*goofish\.com\/item\b/i.test(String(listing.href || ''));
}

function classifyUrl(value) {
  const url = toUrl(value);
  if (!url || !GOOFISH_HOST.test(url.hostname)) return { type: 'other', site: id, reason: 'not Goofish' };
  const itemId = url.pathname === '/item' ? (url.searchParams.get('id') || url.searchParams.get('itemId') || '') : '';
  if (/^\d{6,}$/.test(itemId)) {
    const categoryId = url.searchParams.get('categoryId') || '';
    return {
      type: 'detail',
      site: id,
      itemId,
      listingId: `${GOOFISH_SOURCE}:${itemId}`,
      href: `https://www.goofish.com/item?id=${itemId}${categoryId ? `&categoryId=${encodeURIComponent(categoryId)}` : ''}`,
    };
  }
  if (url.pathname === '/search') {
    const query = (url.searchParams.get('q') || '').trim();
    if (!query) return { type: 'other', site: id, reason: 'search page without search words' };
    return { type: 'search', site: id, query, area: '' };
  }
  if (url.pathname === '/' || url.pathname === '/home') return { type: 'homepage', site: id, area: '', category: '' };
  return { type: 'other', site: id, reason: 'Goofish page that holds no listings (open the home page, a search or an item)' };
}

// Goofish's data is in the API responses the page loads, not in the page. Manual capture
// reads the responses the tab already loaded (options.tapped, from the Live view's network
// tap); only when the one it needs is not there (the tap started after the page loaded)
// does it reload the page on screen once (same address) and read the fresh response.
function reloadInPlace(page) {
  return page.reload({ waitUntil: 'domcontentloaded', timeout: DEFAULT_GOOFISH_DETAIL_TIMEOUT_MS }).then(() => page);
}

async function collectDetailOnScreen(page, kind, options = {}) {
  const listing = { listing_id: kind.listingId, href: kind.href, source: GOOFISH_SOURCE };
  const screenshotOnly = async (activePage, screenshotPath) => {
    await activePage.screenshot({ path: screenshotPath, type: 'jpeg', quality: 70 }).catch(() => {});
    return null;
  };
  const preloaded = detailFromTapped(options.tapped, kind.itemId);
  if (preloaded) {
    const capture = await captureDetail(page.context(), page, listing, { captureDir: options.captureDir }, { preloaded, captureScreenshot: screenshotOnly });
    const recommended = feedResponsesFromTapped(options.tapped).filter((r) => r.feed === 'item_recommend');
    return { detailRecord: capture.detailRecord, unavailable: false, reloaded: false, cards: cardsFromFeedResponses(recommended, kind.listingId) };
  }
  const feeds = watchGoofishCardFeeds(page.context());   // the 为你推荐 cards under the item
  try {
    const capture = await captureDetail(page.context(), page, listing, { captureDir: options.captureDir }, {
      open: reloadInPlace,
      captureScreenshot: screenshotOnly,
    });
    const responses = await feeds.waitFor(['item_recommend'], { timeoutMs: 4000, quietMs: 800 });
    return { detailRecord: capture.detailRecord, unavailable: false, reloaded: true, cards: cardsFromFeedResponses(responses, kind.listingId) };
  } finally {
    feeds.stop();
  }
}

async function collectCardsOnScreen(page, kind, options = {}) {
  const wanted = kind.type === 'search' ? ['search'] : ['home_feed'];
  let responses = feedResponsesFromTapped(options.tapped);
  const reloaded = !responses.some((r) => wanted.includes(r.feed) && !r.failure);
  if (reloaded) {
    const feeds = watchGoofishCardFeeds(page.context());
    try {
      await reloadInPlace(page);
      responses = await feeds.waitFor(wanted);
    } finally {
      feeds.stop();
    }
  }
  const main = responses.filter((r) => wanted.includes(r.feed));
  if (!main.some((r) => !r.failure)) {
    const failure = main.map((r) => r.failure).find(Boolean);
    const code = failure ? classifyGoofishMtopFailure(failure) : 'GOOFISH_FEED_MISSING';
    const why = failure
      ? `Goofish refused the ${kind.type === 'search' ? 'search' : 'feed'} (${failure})`
      : `Goofish did not send ${kind.type === 'search' ? 'search results' : 'its feed'}${reloaded ? ' after the reload' : ''}`;
    throw goofishBlockedError(code, `${why}. Is this browser logged in to Goofish?`);
  }
  const cards = cardsFromFeedResponses(responses)
    .map((card) => (kind.type === 'search' && card.origin === 'goofish_search' ? { ...card, sourceKeyword: kind.query } : card));
  return { cards, source: GOOFISH_SOURCE, sourceKeyword: '', reloaded, feedPages: main.length };
}

// Nothing to set up: Goofish's login lives in the profile, and a missing or expired one
// shows up on the first item (GOOFISH_LOGIN_REQUIRED stops the run).
async function prepareSession(context) {
  const page = context.pages()[0] || await context.newPage();
  return {
    page,
    ready: {
      status: 'unchecked',
      content: { site: id },
      logLine: 'worker_session_ready site=goofish login=checked_on_first_item',
    },
  };
}

module.exports = {
  id,
  label: 'Goofish (闲鱼)',
  locale: 'zh-CN',
  sources: [GOOFISH_SOURCE],
  manualSource: GOOFISH_SOURCE,
  quickPages: Object.freeze([
    { label: '闲鱼 home feed', url: 'https://www.goofish.com/' },
    { label: '闲鱼 search', url: 'https://www.goofish.com/search?q={query}' },
  ]),
  captureDetail,
  classifyUrl,
  collectCardsOnScreen,
  collectDetailOnScreen,
  ownsListing,
  ownsUrl,
  prepareSession,
  tapsResponse,
  // Goofish helpers shared with the search collector and tests
  DEFAULT_GOOFISH_DETAIL_TIMEOUT_MS,
  GOOFISH_DETAIL_API_PATTERN,
  GOOFISH_CARD_FEEDS,
  GOOFISH_SEARCH_API_PATTERN,
  GOOFISH_SOURCE,
  classifyGoofishAccessStatus,
  classifyGoofishMtopFailure,
  decodeMtopJson,
  detectGoofishChallengeUrl,
  goofishAvailability,
  goofishItemIdFromHref,
  extractGoofishHomeFeedCards,
  extractGoofishItemRecommendCards,
  detailFromTapped,
  feedResponsesFromTapped,
  goofishListingContent,
  normalizeGoofishDetail,
  readGoofishPageAccess,
  stripGoofishViewerData,
  watchGoofishApiResponse,
  watchGoofishCardFeeds,
};
