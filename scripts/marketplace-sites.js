'use strict';

// Marketplace sites behind one interface. The resolver, manual capture (Live browser
// "Collect this page") and the recorder ask this registry which site a listing or page
// belongs to, then talk only to that site's adapter. Adding a site means adding an
// adapter here, not editing the callers.
//
// Adapter interface (see marketplace-site-facebook.js / marketplace-site-goofish.js):
//   id, label, locale            'facebook' | 'goofish'; browser locale for its workers
//   sources                      homepage_listings.source values that belong to the site
//   manualSource                 source of a listing first seen through manual capture
//   ownsUrl(url) / ownsListing(row)
//   classifyUrl(url)             { type: 'homepage'|'search'|'detail'|'other', site, ... }
//   prepareSession(context, opts)  resolver start-up: { page, ready: { status, content, logLine }, error }
//   captureDetail(context, page, listing, options, deps)
//                                resolver: open the listing, return { page, detailRecord }
//   collectDetailOnScreen(page, kind, options)   manual capture of a listing on screen
//   collectCardsOnScreen(page, kind, options)    manual capture of a feed/search page:
//                                { cards: [listing...], source, sourceKeyword }
//                                options.tapped: API responses the tab already loaded
//                                ([{ url, status, body, at }], see marketplace-live-network-tap.js)
//   tapsResponse(url)            optional: keep this response for options.tapped
//   quickPages                   [{ label, url }] pages worth a bookmark; {query} in url asks for search words
//
// Shared listing fields (detailRecord.listingContent), filled by every site as far as
// it can; '' / null / [] when the site does not show it:
//   site, itemId, title, description, price, previousPrice, currency, shippingFee,
//   location, condition, listedAgo (as the site words it), listedAt (exact ISO time),
//   sellerName, sellerId, sellerRating, sellerJoined,
//   availabilityStatus ('available'|'sold'|'pending_sale'|'unknown'), availabilityReason,
//   attributes [{ name, value }], tags [text], stats { wants, favourites, views },
//   photos [{ url, width, height, position, major, artifactPath, source }],
//   rawText, extractionSource
// Site-only extras go in detailRecord.siteDetail.
//
// Errors adapters throw: code 'LISTING_UNAVAILABLE' (gone; the row is failed), or
// stopsRun: true for blocks that would hit every listing (a check page, no login), so a
// resolver stops instead of failing the whole backlog.

const {
  markHomepageListingInactive,
  markHomepageListingProcessed,
  upsertListingMediaForListing,
} = require('./marketplace-homepage-db');

const SHARED_LISTING_FIELDS = Object.freeze([
  'site', 'itemId', 'title', 'description', 'price', 'previousPrice', 'currency', 'shippingFee',
  'location', 'condition', 'listedAgo', 'listedAt', 'sellerName', 'sellerId', 'sellerRating', 'sellerJoined',
  'availabilityStatus', 'availabilityReason', 'attributes', 'tags', 'stats', 'photos', 'rawText', 'extractionSource',
]);

const INACTIVE_STATUSES = new Set(['sold', 'pending_sale', 'removed']);

// Fills every shared field, so all sites hand over the same shape.
function sharedListingContent(content = {}) {
  const out = {};
  for (const field of SHARED_LISTING_FIELDS) {
    if (['attributes', 'tags', 'photos'].includes(field)) out[field] = Array.isArray(content[field]) ? content[field] : [];
    else if (field === 'stats') out[field] = { wants: null, favourites: null, views: null, ...(content.stats || {}) };
    else out[field] = content[field] === undefined || content[field] === null ? '' : content[field];
  }
  return { ...content, ...out };
}

function listingUnavailableError(reason, extra = {}) {
  const error = new Error(`Listing page appears unavailable: ${reason}`);
  error.code = 'LISTING_UNAVAILABLE';
  error.reason = reason;
  error.unavailable = { reason, ...extra };
  return error;
}

// A block that hits every listing of the site: the run should stop, not fail each row.
function siteBlockedError(site, code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  error.site = site;
  error.stopsRun = true;
  Object.assign(error, extra);
  return error;
}

function stopsRun(error) {
  return Boolean(error && error.stopsRun);
}

let adapters = null;
function siteAdapters() {
  if (!adapters) {
    adapters = [
      require('./marketplace-site-goofish'),
      require('./marketplace-site-facebook'),   // last: it also takes rows without a site
    ];
  }
  return adapters;
}

function siteById(id) {
  return siteAdapters().find((site) => site.id === id) || null;
}

function siteForUrl(url) {
  return siteAdapters().find((site) => site.ownsUrl(url)) || null;
}

// Whether any site wants this API response kept by the Live view's network tap
// (adapter.tapsResponse), so a collect can read what the tab already loaded.
function tapsResponse(url) {
  return siteAdapters().some((site) => typeof site.tapsResponse === 'function' && site.tapsResponse(url));
}

function siteForListing(listing = {}) {
  return siteAdapters().find((site) => site.ownsListing(listing)) || siteById('facebook');
}

// The site a --source-filter value belongs to (null for "all sources").
function siteForSource(source) {
  const value = String(source || '').trim();
  if (!value) return null;
  return siteAdapters().find((site) => site.sources.includes(value)) || null;
}

function classifyListingUrl(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl || '')); } catch { return { type: 'other', reason: 'not a URL' }; }
  const site = siteForUrl(url);
  if (!site) return { type: 'other', reason: `not a marketplace site (${siteAdapters().map((s) => s.label).join(', ')})` };
  return site.classifyUrl(url);
}

// Media rows for a detail record's photos (each photo names its media source).
function detailMediaItems(detailRecord = {}) {
  const photos = detailRecord.listingContent?.photos || [];
  return photos.filter((photo) => photo && (photo.url || photo.artifactPath)).map((photo, index) => ({
    source: photo.source || `${detailRecord.listingContent?.site || 'site'}_detail_photo`,
    sourceUrl: photo.url || '',
    artifactPath: photo.artifactPath || '',
    altText: photo.altText || detailRecord.title || '',
    width: photo.width,
    height: photo.height,
    position: Number.isInteger(photo.position) ? photo.position : index,
    metadata: { major: Boolean(photo.major), ...(photo.metadata || {}), captureSource: detailRecord.capturedFrom || 'detail_resolver' },
  }));
}

function persistDetailMedia(db, listingId, detailRecord) {
  const items = detailMediaItems(detailRecord);
  if (!items.length) return [];
  const bySource = new Map();
  for (const item of items) bySource.set(item.source, [...(bySource.get(item.source) || []), item]);
  const stored = [];
  for (const [source, group] of bySource) stored.push(...upsertListingMediaForListing(db, listingId, group, { source }));
  return stored;
}

// Stores a captured detail record: sold / pending sale leave the backlog, anything else
// is resolved. Used by every site and by both the resolver and manual capture.
function storeListingDetail(db, listingId, detailRecord) {
  const content = detailRecord.listingContent || {};
  const status = content.availabilityStatus || 'unknown';
  const row = INACTIVE_STATUSES.has(status)
    ? markHomepageListingInactive(db, listingId, status, detailRecord, content.availabilityReason || status)
    : markHomepageListingProcessed(db, listingId, detailRecord);
  persistDetailMedia(db, listingId, detailRecord);
  return row;
}

module.exports = {
  INACTIVE_STATUSES,
  SHARED_LISTING_FIELDS,
  classifyListingUrl,
  detailMediaItems,
  listingUnavailableError,
  persistDetailMedia,
  sharedListingContent,
  siteAdapters,
  siteBlockedError,
  siteById,
  siteForListing,
  siteForSource,
  siteForUrl,
  stopsRun,
  storeListingDetail,
  tapsResponse,
};
