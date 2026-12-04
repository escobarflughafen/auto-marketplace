'use strict';

// Collect the page a person is looking at in the Live browser view, using the same
// readers, DB writes and listing events as the workers. Which site the page is on, and
// how its listings are read, is the site adapter's business (marketplace-sites.js); this
// module stores what the adapter returns and records it as events:
//   - feed / search results -> listing cards upserted with the adapter's source (and the
//                              search words); a listing_observed event per card
//   - listing detail        -> listing upserted, then its details stored as a resolved
//                              listing (or sold / pending sale), with a screenshot; a
//                              detail_capture_succeeded / _bypassed or listing_unavailable
//                              event, plus content_changed when it differs from last time.
//                              Cards the detail page lists (Goofish 为你推荐) are stored
//                              as observed listings too.
// The events carry the Live browser session's run id (options.runId) with worker type
// 'operator', so a session's collected listings are one query away
// (listings | where collected_in == "<run id>").
//
// Facebook pages are never navigated: what is collected is exactly what is on screen
// ("See more" may be expanded first). Goofish keeps its data in the API responses the
// page loads: the Live view taps them as the tab loads them (options.tapped), so the
// collect reads what was already loaded, every feed page scrolled so far included. Only
// when the needed response is missing does the adapter reload the page on screen once.

const fs = require('node:fs');
const path = require('node:path');

const {
  appendListingEvent,
  getHomepageListing,
  getLatestListingEvent,
  markHomepageListingFailed,
  runTransaction,
  upsertHomepageListingWithStatus,
  upsertListingSearchKeyword,
} = require('./marketplace-homepage-db');
const { INACTIVE_STATUSES, classifyListingUrl, siteById, storeListingDetail } = require('./marketplace-sites');
const { buildDetailEventContent, buildObservedEventContent, contentHashForDetailEvent } = require('./marketplace-listing-events');

// Kept under its old name for the live view and recorder.
function classifyMarketplaceUrl(rawUrl) {
  return classifyListingUrl(rawUrl);
}

function summarizeOutcomes(results) {
  const counts = {};
  for (const r of results) counts[r.outcome || 'stored'] = (counts[r.outcome || 'stored'] || 0) + 1;
  return counts;
}

function operatorError(error) {
  return Object.assign(new Error(error.message), { status: 409, code: error.code });
}

// Who collected: the person at a Live browser, in one session (run).
function eventBase(ctx) {
  return { workflowRunId: ctx.runId || '', workerId: ctx.workerId || 'live-view' };
}
function captureInfo(ctx) {
  return { by: 'operator', from: 'live_view', workerType: 'operator', strategy: 'live_view', browserId: ctx.browserId || '', pageUrl: ctx.pageUrl };
}

function storeCards(db, cards, ctx, defaults) {
  const seenAt = new Date().toISOString();
  return cards.map((card, rank) => {
    const sourceKeyword = card.sourceKeyword ?? defaults.sourceKeyword ?? '';
    const result = upsertHomepageListingWithStatus(db, { ...card, rank }, { seenAt, source: card.source || defaults.source, sourceKeyword });
    if (sourceKeyword) upsertListingSearchKeyword(db, result.row.listing_id, sourceKeyword, { seenAt });
    appendListingEvent(db, {
      ...eventBase(ctx),
      listingId: result.row.listing_id,
      eventType: 'listing_observed',
      eventAt: seenAt,
      sourceUrl: result.row.href,
      status: result.outcome || '',
      content: buildObservedEventContent(result.row, {
        outcome: result.outcome || '',
        rank,
        site: ctx.site,
        origin: card.origin || defaults.origin || '',
        pageUrl: ctx.pageUrl,
        capture: captureInfo(ctx),
      }),
    });
    return result;
  });
}

async function captureCards(site, page, db, kind, ctx) {
  let collected;
  try {
    collected = await site.collectCardsOnScreen(page, kind, { tapped: ctx.tapped });
  } catch (error) {
    if (error.code) throw operatorError(error);
    throw error;
  }
  const { cards, source, sourceKeyword } = collected;
  const origin = `${site.id}_${kind.type}`;
  const results = runTransaction(db, () => storeCards(db, cards, ctx, { source, sourceKeyword, origin }));
  return {
    cards: cards.length,
    outcomes: summarizeOutcomes(results),
    listingIds: results.map((r) => r.row.listing_id),
    reloaded: Boolean(collected.reloaded),
    ...(collected.feedPages ? { feedPages: collected.feedPages } : {}),
  };
}

function recordDetailEvents(db, listingId, record, ctx) {
  const listing = getHomepageListing(db, listingId) || { listing_id: listingId };
  const content = { ...buildDetailEventContent(listing, record, ctx.workerId), capture: captureInfo(ctx) };
  const contentHash = contentHashForDetailEvent(content);
  const status = record.listingContent?.availabilityStatus || '';
  const inactive = INACTIVE_STATUSES.has(status);
  const previous = getLatestListingEvent(db, listingId, { eventType: 'detail_capture_succeeded' });
  const base = { ...eventBase(ctx), listingId, sourceUrl: listing.href || '', screenshotPath: record.screenshotPath, snapshotPath: record.snapshotPath || '' };
  appendListingEvent(db, {
    ...base,
    eventType: inactive ? 'detail_capture_bypassed' : 'detail_capture_succeeded',
    status: inactive ? status : 'done',
    content,
    contentHash,
    error: inactive ? record.listingContent?.availabilityReason || status : '',
  });
  if (!inactive && previous && previous.content_hash && previous.content_hash !== contentHash) {
    appendListingEvent(db, {
      ...base,
      eventType: 'content_changed',
      status: 'changed',
      content: {
        previousContentHash: previous.content_hash,
        nextContentHash: contentHash,
        detail: content.detail,
        comparable: content.comparable,
        availability: content.availability,
        capture: content.capture,
      },
      contentHash,
    });
  }
}

async function captureDetail(site, page, db, kind, options, ctx) {
  const existing = getHomepageListing(db, kind.listingId);
  if (!existing) {
    upsertHomepageListingWithStatus(db, { listingId: kind.listingId, href: kind.href, title: '', text: '' }, { source: site.manualSource });
  }
  let collected;
  try {
    collected = await site.collectDetailOnScreen(page, kind, { captureDir: options.captureDir, fallbackTitle: existing?.card_title || '', tapped: ctx.tapped });
  } catch (error) {
    if (error.code === 'LISTING_UNAVAILABLE') {
      runTransaction(db, () => {
        markHomepageListingFailed(db, kind.listingId, error.message);
        appendListingEvent(db, {
          ...eventBase(ctx),
          listingId: kind.listingId,
          eventType: 'listing_unavailable',
          sourceUrl: kind.href,
          status: 'error',
          content: { listingId: kind.listingId, href: kind.href, reason: error.reason || '', unavailable: error.unavailable || null, site: ctx.site, capture: captureInfo(ctx) },
          error: error.message,
        });
      });
      return { listingId: kind.listingId, status: 'unavailable', unavailable: error.reason || true };
    }
    if (error.code) throw operatorError(error);
    throw error;
  }
  const { detailRecord } = collected;
  const relative = (file) => (file && fs.existsSync(file) ? path.relative(options.rootDir, file) : '');
  const record = {
    ...detailRecord,
    screenshotPath: relative(detailRecord.screenshotPath),
    detailJsonPath: relative(detailRecord.detailJsonPath),
    capturedBy: 'operator',
    capturedFrom: 'live_view',
  };
  const content = record.listingContent || {};
  const related = collected.cards || [];
  const { row, relatedResults } = runTransaction(db, () => {
    const stored = storeListingDetail(db, kind.listingId, record);
    recordDetailEvents(db, kind.listingId, record, ctx);
    return { row: stored, relatedResults: storeCards(db, related, ctx, { source: site.manualSource, sourceKeyword: '' }) };
  });
  return {
    listingId: kind.listingId,
    status: row?.detail_status || content.availabilityStatus || 'available',
    title: row?.detail_title || record.title,
    price: row?.detail_price || content.price || '',
    location: row?.detail_location || content.location || '',
    photos: (content.photos || []).length,
    unavailable: collected.unavailable || false,
    screenshotPath: record.screenshotPath,
    ...(related.length ? { relatedCards: related.length, relatedOutcomes: summarizeOutcomes(relatedResults) } : {}),
    reloaded: Boolean(collected.reloaded),
  };
}

// page: a Playwright Page for the tab on screen. db: the server's SQLite handle.
// options: { rootDir, captureDir, runId, workerId, browserId, tapped } (run/worker/browser
// name the Live browser session the events belong to; tapped: API responses the tab
// already loaded).
async function captureMarketplacePage(page, db, options = {}) {
  const kind = classifyListingUrl(page.url());
  const startedAt = Date.now();
  const base = { url: page.url(), site: kind.site || '', type: kind.type, query: kind.query || '', area: kind.area || '', runId: options.runId || '' };
  if (kind.type === 'other') return { ...base, stored: false, reason: kind.reason };
  const site = siteById(kind.site);
  const rootDir = options.rootDir || process.cwd();
  const captureDir = options.captureDir || path.join(rootDir, 'artifacts', 'manual-captures');
  const ctx = { runId: options.runId || '', workerId: options.workerId || 'live-view', browserId: options.browserId || '', site: site.id, pageUrl: page.url(), tapped: options.tapped || [] };
  const result = kind.type === 'detail'
    ? await captureDetail(site, page, db, kind, { rootDir, captureDir }, ctx)
    : await captureCards(site, page, db, kind, ctx);
  return { ...base, stored: true, ms: Date.now() - startedAt, ...result };
}

module.exports = { captureMarketplacePage, classifyMarketplaceUrl };
