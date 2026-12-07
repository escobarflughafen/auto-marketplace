'use strict';

// Facebook Marketplace behind the site interface (see marketplace-sites.js). The page
// readers are the long-standing ones in marketplace-utils.js and the collectors; this
// module only arranges them into the shared shape.

const fs = require('node:fs');
const path = require('node:path');

const {
  captureListingThumbnails,
  cleanText,
  detectListingUnavailablePage,
  expandMarketplaceListingDetails,
  extractListingContent,
  readListingDetailPanelText,
  readListingTitle,
  slugify,
  waitForListingPage,
  waitForListingReadable,
  writeListingDetailHtmlArtifact,
} = require('./marketplace-utils');
const { canonicalizeListingUrl, extractListingId } = require('./marketplace-homepage-db');
const { listingUnavailableError, sharedListingContent, siteBlockedError } = require('./marketplace-sites');

const id = 'facebook';
const FACEBOOK_HOST = /(^|\.)facebook\.com$/i;

function toUrl(value) {
  if (value instanceof URL) return value;
  try { return new URL(String(value || '')); } catch { return null; }
}

function ownsUrl(value) {
  const url = toUrl(value);
  return Boolean(url && FACEBOOK_HOST.test(url.hostname));
}

function ownsListing(listing = {}) {
  return ['homepage', 'search', 'manual', ''].includes(String(listing.source || ''))
    && !/^[a-z]+:/i.test(String(listing.listing_id || ''));
}

// Works out what kind of Marketplace page a URL is. Pure, so it is easy to test.
function classifyUrl(value) {
  const url = toUrl(value);
  if (!url) return { type: 'other', site: id, reason: 'not a URL' };
  if (!FACEBOOK_HOST.test(url.hostname)) return { type: 'other', site: id, reason: 'not Facebook' };
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'marketplace') return { type: 'other', site: id, reason: 'not Marketplace' };
  if (parts[1] === 'item' && /^\d+$/.test(parts[2] || '')) {
    return { type: 'detail', site: id, itemId: parts[2], listingId: parts[2], href: `https://www.facebook.com/marketplace/item/${parts[2]}/` };
  }
  const searchIndex = parts.indexOf('search');
  const query = (url.searchParams.get('query') || '').trim();
  if (searchIndex >= 1 && searchIndex <= 2) {
    if (!query) return { type: 'other', site: id, reason: 'search page without search words' };
    return { type: 'search', site: id, query, area: searchIndex === 2 ? parts[1] : '' };
  }
  // /marketplace/, /marketplace/<area>/, /marketplace/category/<x>, /marketplace/<area>/<category>
  const reserved = new Set(['you', 'inbox', 'notifications', 'create', 'selling', 'buying', 'saved', 'profile']);
  if (parts.length <= 3 && !reserved.has(parts[1] || '')) {
    return { type: 'homepage', site: id, area: parts[1] && parts[1] !== 'category' ? parts[1] : '', category: parts.length === 3 || parts[1] === 'category' ? parts[parts.length - 1] : '' };
  }
  return { type: 'other', site: id, reason: 'Marketplace page that holds no listings' };
}

// Facebook's reader fields plus the shared ones it can fill.
function facebookListingContent(content, listingId, thumbnails = []) {
  return sharedListingContent({
    ...content,
    site: id,
    itemId: String(listingId || ''),
    listedAt: '',
    photos: thumbnails.map((thumb, index) => ({
      url: thumb.src || '',
      width: thumb.width,
      height: thumb.height,
      position: index,
      major: index === 0,
      artifactPath: thumb.screenshotPath || '',
      altText: thumb.alt || '',
      source: 'detail_thumbnail',
      metadata: { thumbnailIndex: index },
    })),
  });
}

async function readDetailContent(page, fallbackTitle, log) {
  const pageText = cleanText(await page.locator('body').innerText().catch(() => ''));
  let listingContent;
  let detailPanel = null;
  try {
    detailPanel = await readListingDetailPanelText(page);
    listingContent = extractListingContent(detailPanel.text, detailPanel.title || fallbackTitle);
    listingContent.extractionSource = 'listing_detail_panel';
    listingContent.extractionSelector = detailPanel.selector;
    listingContent.extractionScore = detailPanel.score;
  } catch (error) {
    log(`listing_detail_panel_extract_failed fallback=body_text error=${error.message}`);
    listingContent = extractListingContent(pageText, fallbackTitle);
    listingContent.extractionSource = 'body_text_fallback';
  }
  const title = await readListingTitle(page, listingContent.rawText || pageText, listingContent.title || fallbackTitle);
  return { pageText, listingContent, detailPanel, title };
}

// The listing's own photos: the gallery's large main image (it has no alt text) and the
// thumbnails, whose alt text names the listing ("Product photo of X", "X的商品照片").
// Avatars, icons and other listings' cards are left out.
async function readListingPhotos(page, title) {
  return page.evaluate((name) => {
    const root = document.querySelector('div[role="main"]') || document.body;
    const sourceOf = (img) => img.currentSrc || img.src || '';
    const images = Array.from(root.querySelectorAll('img'))
      .filter((img) => /^https:\/\/[^/]*fbcdn\.net\//.test(sourceOf(img)));
    const label = String(name || '').trim().slice(0, 40);
    const own = label ? images.filter((img) => (img.alt || '').includes(label)) : [];
    const hero = images
      .filter((img) => !img.alt && img.clientWidth >= 240 && img.clientHeight >= 240)
      .sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0];
    const seen = new Set();
    const photos = [];
    for (const img of [hero, ...own]) {
      if (!img) continue;
      const src = sourceOf(img);
      let key = src;
      try { key = new URL(src).pathname; } catch (_) { /* keep the whole URL */ }
      if (seen.has(key)) continue;
      seen.add(key);
      photos.push({ src, alt: img.alt || name || '', width: img.naturalWidth || img.clientWidth, height: img.naturalHeight || img.clientHeight });
    }
    return photos.slice(0, 32);
  }, title).catch(() => []);
}

// The listing could not be read from this browser (login wall, no details shown). The
// task fails without a retry and the worker carries on with other work.
function detailInaccessibleError(reason) {
  return Object.assign(new Error(`Listing details are not accessible: ${reason}`), { code: 'DETAIL_INACCESSIBLE' });
}

// Resolver: open the listing and capture it. deps: { safeGoto, captureScreenshot, writeSnapshot, log }.
async function captureDetail(context, page, listing, options = {}, deps = {}) {
  const log = deps.log || (() => {});
  const captureDir = options.captureDir;
  // Task captures read the listing as soon as its title and price are on screen, instead
  // of waiting for the whole page to load and then pausing: about 1.5s rather than 5-10s.
  const activePage = await deps.safeGoto(context, page, listing.href, options.taskCapture
    ? { waitUntil: 'commit', loadState: null, readySelectors: [], settleTimeMs: 0 }
    : undefined);
  if (options.taskCapture) {
    await (deps.waitForListingReadable || waitForListingReadable)(activePage);
    // No sign-in needed: a listing is a public page. A verification wall on a signed-in
    // profile blocks the whole profile; a page that is not this listing (a login page,
    // say) only fails this task.
    const { isFacebookAdditionalVerificationPage } = require('./marketplace-profile-auth');
    if (await isFacebookAdditionalVerificationPage(activePage)) {
      throw siteBlockedError(id, 'FACEBOOK_VERIFICATION_REQUIRED', 'Facebook needs verification on this profile.');
    }
    if (classifyUrl(activePage.url()).listingId !== String(listing.listing_id)) {
      throw detailInaccessibleError(`Facebook showed ${new URL(activePage.url()).pathname} instead of the listing`);
    }
  } else {
    await waitForListingPage(activePage);
  }
  // "See more" opens in place: a short pause is enough for a task capture.
  await expandMarketplaceListingDetails(activePage, { logger: log, ...(options.taskCapture && { settleTimeMs: 250 }) });

  const bodyText = cleanText(await activePage.locator('body').innerText().catch(() => ''));
  const unavailable = await detectListingUnavailablePage(activePage, bodyText);
  if (unavailable) throw listingUnavailableError(unavailable.reason, unavailable);

  const fallbackTitle = listing.card_title || listing.card_text || listing.listing_id;
  const { listingContent, detailPanel, title } = await readDetailContent(activePage, fallbackTitle, log);
  if (options.taskCapture) {
    // Signed out, Facebook may show the page frame but not the listing: give up rather
    // than store an empty record.
    if (listingContent.extractionSource !== 'listing_detail_panel' && !listingContent.price) {
      throw detailInaccessibleError('Facebook did not show this listing\'s details');
    }
    const photos = await readListingPhotos(activePage, title);
    return {
      page: activePage,
      detailRecord: { title, listingContent: facebookListingContent(listingContent, listing.listing_id, photos) },
    };
  }
  const baseName = `${listing.listing_id}-${slugify(title)}`;
  const screenshotPath = path.join(captureDir, `${baseName}.${options.screenshotFormat === 'png' ? 'png' : 'jpg'}`);

  const screenshot = await deps.captureScreenshot(activePage, screenshotPath, options);
  const thumbnails = options.captureThumbnails
    ? await captureListingThumbnails(activePage, captureDir, baseName, { logger: log })
    : [];
  const detailHtmlPath = await writeListingDetailHtmlArtifact({ captureDir, baseName, html: detailPanel?.html || '' });
  const detailFullHtmlPath = await writeListingDetailHtmlArtifact({ captureDir, baseName: `${baseName}-full`, html: detailPanel?.fullHtml || '' });
  const content = facebookListingContent(listingContent, listing.listing_id, thumbnails);
  const snapshotPath = await deps.writeSnapshot({
    captureDir,
    baseName,
    url: listing.href,
    screenshotPath,
    detailHtmlPath,
    detailFullHtmlPath,
    listingContent: content,
    thumbnails,
  });

  return {
    page: activePage,
    detailRecord: {
      title,
      listingContent: content,
      thumbnails,
      screenshotPath,
      snapshotPath,
      screenshot,
      detailHtmlPath,
      detailFullHtmlPath,
      detailHtml: detailHtmlPath
        ? {
          path: detailHtmlPath,
          selector: detailPanel?.htmlSelector || detailPanel?.selector || '',
          xpath: detailPanel?.htmlXPath || '',
          textLength: detailPanel?.htmlText?.length || 0,
          htmlLength: detailPanel?.htmlLength || 0,
          score: detailPanel?.htmlScore || detailPanel?.score || 0,
          rect: detailPanel?.htmlRect || detailPanel?.rect || null,
        }
        : null,
      detailFullHtml: detailFullHtmlPath
        ? {
          path: detailFullHtmlPath,
          selector: detailPanel?.fullHtmlSelector || detailPanel?.selector || '',
          xpath: detailPanel?.fullHtmlXPath || '',
          textLength: detailPanel?.fullHtmlText?.length || 0,
          htmlLength: detailPanel?.fullHtmlLength || 0,
          score: detailPanel?.fullHtmlScore || detailPanel?.score || 0,
          rect: detailPanel?.fullHtmlRect || detailPanel?.rect || null,
        }
        : null,
    },
  };
}

// Manual capture: the listing on screen, never navigated ("See more" may be expanded).
async function collectDetailOnScreen(page, kind, options = {}) {
  const bodyText = cleanText(await page.locator('body').innerText().catch(() => ''));
  const unavailable = await detectListingUnavailablePage(page, bodyText);
  await expandMarketplaceListingDetails(page, { logger: () => {} }).catch(() => {});
  const { listingContent, title } = await readDetailContent(page, options.fallbackTitle || '', () => {});
  fs.mkdirSync(options.captureDir, { recursive: true });
  const screenshotPath = path.join(options.captureDir, `${kind.listingId}-${Date.now()}.jpg`);
  await page.screenshot({ path: screenshotPath, type: 'jpeg', quality: 70 }).catch(() => {});
  const content = facebookListingContent(listingContent, kind.listingId);
  if (unavailable) {
    content.availabilityStatus = content.availabilityStatus || 'unknown';
  }
  return {
    detailRecord: {
      title,
      listingContent: content,
      thumbnails: [],
      screenshotPath: fs.existsSync(screenshotPath) ? screenshotPath : '',
      snapshotPath: '',
    },
    unavailable: unavailable ? unavailable.reason || true : false,
  };
}

// Manual capture: the cards of the feed or search page on screen.
async function collectCardsOnScreen(page, kind) {
  let cards;
  if (kind.type === 'search') {
    const { readSearchResultItems, pickSearchCardTitle } = require('./collect-marketplace-search-explorer');
    cards = (await readSearchResultItems(page)).map((item) => ({
      listingId: item.listingId,
      href: canonicalizeListingUrl(item.href),
      title: cleanText(pickSearchCardTitle(item.lines || [])),
      text: cleanText(item.text),
      photos: item.photos || [],
    }));
  } else {
    const { readHomepageItems } = require('./collect-marketplace-homepage');
    cards = (await readHomepageItems(page)).map((item) => ({ ...item, href: canonicalizeListingUrl(item.href) }));
  }
  cards = cards.map((card) => ({ ...card, listingId: card.listingId || extractListingId(card.href) }));
  return kind.type === 'search'
    ? { cards, source: 'search', sourceKeyword: kind.query }
    : { cards, source: 'homepage', sourceKeyword: '' };
}

// Resolver start-up: reuse or establish the Facebook session. Returns { page, ready, error }.
async function prepareSession(context, options = {}) {
  const {
    describeFacebookMarketplaceSession,
    ensureFacebookMarketplaceLogin,
  } = require('./marketplace-profile-auth');
  const page = await ensureFacebookMarketplaceLogin(context, {
    useCredentials: options.useCredentials,
    authMode: options.authMode,
    credentialsPath: options.credentialsPath,
    credentialsProfile: options.credentialsProfile,
    loginTimeoutMs: options.loginTimeoutMs,
    failOnAdditionalVerification: options.headless,
    logger: options.log,
  });
  const session = await describeFacebookMarketplaceSession(context, page, {
    credentialsPath: options.credentialsPath,
    credentialsProfile: options.credentialsProfile,
  });
  const authenticated = Boolean(session.loggedIn && session.signedInUserId);
  // Returned, not thrown, so the caller records session_ready before stopping.
  const error = !['none', 'optional'].includes(options.authMode) && !authenticated
    ? new Error('Facebook session is not fully authenticated; refresh the signed-in persistent profile or run a headed worker and complete Facebook verification before processing backlog.')
    : null;
  return {
    page,
    error,
    ready: {
      status: authenticated ? 'authenticated' : 'unauthenticated',
      content: { site: id, loggedIn: session.loggedIn, signedInUserId: session.signedInUserId || '', currentUrl: session.currentUrl || '' },
      logLine: `worker_session_ready site=facebook signed_in_user_id=${session.signedInUserId || 'n/a'} logged_in=${session.loggedIn} current_url=${session.currentUrl || 'n/a'}`,
    },
  };
}

module.exports = {
  id,
  label: 'Facebook Marketplace',
  locale: undefined,
  sources: ['homepage', 'search', 'manual'],
  manualSource: 'manual',
  quickPages: Object.freeze([
    { label: 'Marketplace feed', url: 'https://www.facebook.com/marketplace/' },
    { label: 'Marketplace search', url: 'https://www.facebook.com/marketplace/search?query={query}' },
  ]),
  captureDetail,
  classifyUrl,
  collectCardsOnScreen,
  collectDetailOnScreen,
  facebookListingContent,
  ownsListing,
  ownsUrl,
  prepareSession,
};
