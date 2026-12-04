'use strict';

// The content of the listing events every collector writes, whoever collects: a worker
// (collector / resolver) or a person in the Live browser view. Same event types, same
// content shape, so the dashboard, audits and change detection treat them alike.
//   listing_observed           a listing card seen in a feed or search page
//   detail_capture_succeeded   a listing's details captured and stored as resolved
//   detail_capture_bypassed    captured, but sold / pending sale (out of the backlog)
//   listing_unavailable        the listing is gone

const { hashContent } = require('./marketplace-homepage-db');

function buildDetailEventContent(listing, detailRecord, workerId) {
  const listingContent = detailRecord.listingContent || {};
  const capturedAt = new Date().toISOString();
  // The shared listing fields (marketplace-sites.js), whichever site the listing is on.
  const detail = {
    site: listingContent.site || '',
    itemId: listingContent.itemId || '',
    title: detailRecord.title || listingContent.title || '',
    price: listingContent.price || '',
    previousPrice: listingContent.previousPrice || '',
    currency: listingContent.currency || '',
    shippingFee: listingContent.shippingFee || '',
    location: listingContent.location || '',
    condition: listingContent.condition || '',
    listedAgo: listingContent.listedAgo || '',
    listedAt: listingContent.listedAt || '',
    sellerName: listingContent.sellerName || '',
    sellerId: listingContent.sellerId || '',
    sellerRating: listingContent.sellerRating || '',
    sellerJoined: listingContent.sellerJoined || '',
    availabilityStatus: listingContent.availabilityStatus || '',
    availabilityReason: listingContent.availabilityReason || '',
    description: listingContent.description || '',
    attributes: Array.isArray(listingContent.attributes) ? listingContent.attributes : [],
    tags: Array.isArray(listingContent.tags) ? listingContent.tags : [],
    stats: listingContent.stats || null,
    rawText: listingContent.rawText || '',
  };
  const comparableDetail = {
    title: detail.title,
    price: detail.price,
    previousPrice: detail.previousPrice,
    location: detail.location,
    condition: detail.condition,
    sellerName: detail.sellerName,
    sellerRating: detail.sellerRating,
    sellerJoined: detail.sellerJoined,
    availabilityStatus: detail.availabilityStatus,
    availabilityReason: detail.availabilityReason,
    description: detail.description,
  };
  const thumbnailCount = Array.isArray(detailRecord.thumbnails) ? detailRecord.thumbnails.length : 0;
  const photoCount = Array.isArray(listingContent.photos) ? listingContent.photos.length : 0;
  const extractedFields = {
    title: Boolean(detail.title),
    price: Boolean(detail.price),
    location: Boolean(detail.location),
    condition: Boolean(detail.condition),
    sellerName: Boolean(detail.sellerName),
    description: Boolean(detail.description),
    availability: Boolean(detail.availabilityStatus && detail.availabilityStatus !== 'unknown'),
    screenshot: Boolean(detailRecord.screenshotPath),
    snapshot: Boolean(detailRecord.snapshotPath),
    detailHtml: Boolean(detailRecord.detailHtmlPath),
    detailFullHtml: Boolean(detailRecord.detailFullHtmlPath),
    thumbnails: thumbnailCount > 0,
    photos: photoCount > 0,
  };
  const extractedCount = Object.values(extractedFields).filter(Boolean).length;
  return {
    listingId: listing.listing_id,
    href: listing.href,
    card: {
      title: listing.card_title || '',
      text: listing.card_text || '',
      source: listing.source || '',
      sourceKeyword: listing.source_keyword || '',
      firstSeenAt: listing.first_seen_at || '',
      lastSeenAt: listing.last_seen_at || '',
      lastSeenRank: listing.last_seen_rank ?? null,
      detailStatusBeforeCapture: listing.detail_status || '',
      attemptsBeforeCapture: listing.detail_attempts ?? null,
    },
    detail,
    comparable: {
      detail: comparableDetail,
    },
    freshness: {
      sourceFirstSeenAt: listing.first_seen_at || '',
      sourceLastSeenAt: listing.last_seen_at || '',
      sourceLastSeenRank: listing.last_seen_rank ?? null,
      listedAgo: detail.listedAgo,
      listedAt: detail.listedAt,
      capturedAt,
      sourceAgeSeconds: listing.last_seen_at
        ? Math.max(0, Math.round((Date.parse(capturedAt) - Date.parse(listing.last_seen_at)) / 1000))
        : null,
    },
    availability: {
      status: detail.availabilityStatus || 'unknown',
      reason: detail.availabilityReason || 'no_signal',
      isInactive: ['sold', 'pending_sale'].includes(detail.availabilityStatus || ''),
      isAvailable: detail.availabilityStatus === 'available',
    },
    extraction: {
      extractedFields,
      extractedCount,
      totalFields: Object.keys(extractedFields).length,
      rawTextLength: detail.rawText.length,
      descriptionLength: detail.description.length,
      thumbnailCount,
      photoCount,
    },
    artifacts: {
      detailJsonPath: detailRecord.detailJsonPath || '',
      screenshotPath: detailRecord.screenshotPath || '',
      snapshotPath: detailRecord.snapshotPath || '',
      detailHtmlPath: detailRecord.detailHtmlPath || '',
      detailFullHtmlPath: detailRecord.detailFullHtmlPath || '',
      thumbnails: detailRecord.thumbnails || [],
      screenshot: detailRecord.screenshot || null,
      detailHtml: detailRecord.detailHtml || null,
      detailFullHtml: detailRecord.detailFullHtml || null,
    },
    runtime: {
      workerId,
      attempt: listing.detail_attempts,
      capturedAt,
      contentHashStrategy: 'comparable.detail.v1',
    },
  };
}

function contentHashForDetailEvent(content) {
  return hashContent(content.comparable?.detail || content.detail || {});
}

// listing_observed: a card seen on a page. `row` is the stored homepage_listings row.
function buildObservedEventContent(row, observed = {}) {
  return {
    listingId: row.listing_id,
    href: row.href,
    source: row.source || observed.source || '',
    sourceKeyword: row.source_keyword || observed.sourceKeyword || '',
    outcome: observed.outcome || '',
    rank: observed.rank ?? row.last_seen_rank ?? null,
    cardTitle: row.card_title || '',
    cardText: row.card_text || '',
    site: observed.site || '',
    origin: observed.origin || '',
    pageUrl: observed.pageUrl || '',
    capture: observed.capture || null,
  };
}

module.exports = {
  buildDetailEventContent,
  buildObservedEventContent,
  contentHashForDetailEvent,
};
