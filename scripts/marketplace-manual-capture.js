'use strict';

// Collect the page a person is looking at in the Live browser view, using the same
// readers and DB writes as the workers:
//   - homepage feed  -> listing cards upserted with source 'homepage'
//   - search results -> listing cards upserted with source 'search' + the search words
//   - listing detail -> listing upserted, then its details stored as a resolved listing
//                       (or sold / pending sale), with a screenshot
// The page is never navigated: what is collected is exactly what is on screen (detail
// pages may have "See more" expanded first, as the resolver does).

const fs = require('node:fs');
const path = require('node:path');

const {
  canonicalizeListingUrl,
  extractListingId,
  getHomepageListing,
  markHomepageListingInactive,
  markHomepageListingProcessed,
  upsertHomepageListingWithStatus,
  upsertListingSearchKeyword,
} = require('./marketplace-homepage-db');
const {
  cleanText,
  detectListingUnavailablePage,
  expandMarketplaceListingDetails,
  extractListingContent,
  readListingDetailPanelText,
  readListingTitle,
} = require('./marketplace-utils');

const FACEBOOK_HOST = /(^|\.)facebook\.com$/i;

// Works out what kind of Marketplace page a URL is. Pure, so it is easy to test.
function classifyMarketplaceUrl(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl || '')); } catch { return { type: 'other', reason: 'not a URL' }; }
  if (!FACEBOOK_HOST.test(url.hostname)) return { type: 'other', reason: 'not Facebook' };
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'marketplace') return { type: 'other', reason: 'not Marketplace' };
  if (parts[1] === 'item' && /^\d+$/.test(parts[2] || '')) {
    return { type: 'detail', listingId: parts[2], href: `https://www.facebook.com/marketplace/item/${parts[2]}/` };
  }
  const searchIndex = parts.indexOf('search');
  const query = (url.searchParams.get('query') || '').trim();
  if (searchIndex >= 1 && searchIndex <= 2) {
    if (!query) return { type: 'other', reason: 'search page without search words' };
    return { type: 'search', query, area: searchIndex === 2 ? parts[1] : '' };
  }
  // /marketplace/, /marketplace/<area>/, /marketplace/category/<x>, /marketplace/<area>/<category>
  const reserved = new Set(['you', 'inbox', 'notifications', 'create', 'selling', 'buying', 'saved', 'profile']);
  if (parts.length <= 3 && !reserved.has(parts[1] || '')) {
    return { type: 'homepage', area: parts[1] && parts[1] !== 'category' ? parts[1] : '', category: parts.length === 3 || parts[1] === 'category' ? parts[parts.length - 1] : '' };
  }
  return { type: 'other', reason: 'Marketplace page that holds no listings' };
}

function summarizeOutcomes(results) {
  const counts = {};
  for (const r of results) counts[r.outcome || 'stored'] = (counts[r.outcome || 'stored'] || 0) + 1;
  return counts;
}

async function captureCards(page, db, kind) {
  let items;
  if (kind.type === 'search') {
    const { readSearchResultItems, pickSearchCardTitle } = require('./collect-marketplace-search-explorer');
    items = (await readSearchResultItems(page)).map((item) => ({
      listingId: item.listingId,
      href: canonicalizeListingUrl(item.href),
      title: cleanText(pickSearchCardTitle(item.lines || [])),
      text: cleanText(item.text),
      photos: item.photos || [],
    }));
  } else {
    const { readHomepageItems } = require('./collect-marketplace-homepage');
    items = (await readHomepageItems(page)).map((item) => ({ ...item, href: canonicalizeListingUrl(item.href) }));
  }
  const seenAt = new Date().toISOString();
  const results = items.map((item, rank) => {
    const listing = { ...item, listingId: item.listingId || extractListingId(item.href), rank };
    const result = kind.type === 'search'
      ? upsertHomepageListingWithStatus(db, listing, { seenAt, source: 'search', sourceKeyword: kind.query })
      : upsertHomepageListingWithStatus(db, listing, { seenAt, source: 'homepage' });
    if (kind.type === 'search') upsertListingSearchKeyword(db, result.row.listing_id, kind.query, { seenAt });
    return result;
  });
  return { cards: items.length, outcomes: summarizeOutcomes(results), listingIds: results.map((r) => r.row.listing_id) };
}

async function captureDetail(page, db, kind, options) {
  const pageText = cleanText(await page.locator('body').innerText().catch(() => ''));
  const existing = getHomepageListing(db, kind.listingId);
  if (!existing) {
    upsertHomepageListingWithStatus(db, { listingId: kind.listingId, href: kind.href, title: '', text: '' }, { source: 'manual' });
  }
  const unavailable = await detectListingUnavailablePage(page, pageText);
  await expandMarketplaceListingDetails(page, { logger: () => {} }).catch(() => {});
  let listingContent;
  try {
    const panel = await readListingDetailPanelText(page);
    listingContent = extractListingContent(panel.text, panel.title || '');
    listingContent.extractionSource = 'listing_detail_panel';
  } catch {
    listingContent = extractListingContent(pageText, '');
    listingContent.extractionSource = 'body_text_fallback';
  }
  const title = await readListingTitle(page, listingContent.rawText || pageText, listingContent.title || existing?.card_title || '');
  fs.mkdirSync(options.captureDir, { recursive: true });
  const screenshotPath = path.join(options.captureDir, `${kind.listingId}-${Date.now()}.jpg`);
  await page.screenshot({ path: screenshotPath, type: 'jpeg', quality: 70 }).catch(() => {});
  const detailRecord = {
    title,
    listingContent,
    thumbnails: [],
    screenshotPath: fs.existsSync(screenshotPath) ? path.relative(options.rootDir, screenshotPath) : '',
    snapshotPath: '',
    capturedBy: 'operator',
    capturedFrom: 'live_view',
  };
  const status = unavailable ? 'unavailable' : listingContent.availabilityStatus || 'available';
  let row;
  if (['sold', 'pending_sale'].includes(status)) row = markHomepageListingInactive(db, kind.listingId, status, detailRecord, listingContent.availabilityReason || status);
  else row = markHomepageListingProcessed(db, kind.listingId, detailRecord);
  return {
    listingId: kind.listingId,
    status: row?.detail_status || status,
    title: row?.detail_title || title,
    price: row?.detail_price || listingContent.price || '',
    location: row?.detail_location || listingContent.location || '',
    unavailable: unavailable ? unavailable.reason || true : false,
    screenshotPath: detailRecord.screenshotPath,
  };
}

// page: a Playwright Page for the tab on screen. db: the server's SQLite handle.
async function captureMarketplacePage(page, db, options = {}) {
  const kind = classifyMarketplaceUrl(page.url());
  const startedAt = Date.now();
  const base = { url: page.url(), type: kind.type, query: kind.query || '', area: kind.area || '' };
  if (kind.type === 'other') return { ...base, stored: false, reason: kind.reason };
  const rootDir = options.rootDir || process.cwd();
  const result = kind.type === 'detail'
    ? await captureDetail(page, db, kind, { rootDir, captureDir: options.captureDir || path.join(rootDir, 'artifacts', 'manual-captures') })
    : await captureCards(page, db, kind);
  return { ...base, stored: true, ms: Date.now() - startedAt, ...result };
}

module.exports = { captureMarketplacePage, classifyMarketplaceUrl };
