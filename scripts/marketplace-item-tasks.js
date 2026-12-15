'use strict';

// Tasks started from one listing (the listing pane's "Search similar" / "Explore from this"),
// as Resolve is: a search for the same item, or an explore that starts from it.
// Facebook first; the other sites come later through the same request.
//
// buildItemTaskRequest turns the listing and the pane's choices into the body the Tasks page
// would send (buildMarketplaceTask reads it) plus the origin the task records, so the task
// shows where it came from and leads back to the listing.

const ITEM_TASK_KINDS = Object.freeze({
  facebook_search: { site: 'facebook', operation: 'search' },
  facebook_explore: { site: 'facebook', operation: 'explore' },
});

// Which site a stored listing is from: eBay and Goofish ids carry their site, Facebook's are
// bare numbers.
function listingSite(listing = {}) {
  const id = String(listing.listing_id || listing.listingId || '');
  const href = String(listing.href || '');
  if (id.startsWith('ebay:') || /\/\/(?:www\.)?ebay\./i.test(href)) return 'ebay';
  if (id.startsWith('goofish:') || /goofish\.com|xianyu|2\.taobao/i.test(href)) return 'goofish';
  if (/^\d{6,25}$/.test(id) || /facebook\.com\/marketplace/i.test(href)) return 'facebook';
  return '';
}

function listingTitle(listing = {}) {
  return String(listing.detail_title || listing.card_title || listing.title || '').replace(/\s+/g, ' ').trim();
}

// A listing title as a search: no grading tags ("[MINT]", "(CLA)"), no selling talk
// ("for sale", "like new", "from Japan"), the first four words. "Leica M3 SS 35mm Film
// Camera (CLA)" -> "Leica M3 SS 35mm". A title in one script with no spaces (Chinese,
// Japanese) is kept whole, up to 30 characters.
const NOISE = /(?<![\p{L}\p{N}])(?:mint|near|exc\+*\d*|excellent|top|almost|n\s*mint|from|japan|jp|free|shipping|fast|tested|working|rare|look|wow|l@@k|nice|good|very|for\s+sale|selling|sale|like\s+new|brand\s+new|new|used|obo|firm|great|condition|clean|with|w\/|incl|includes?)(?![\p{L}\p{N}])/giu;
function itemSearchKeyword(title) {
  const cleaned = String(title || '')
    .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)|\{[^}]*\}|（[^）]*）/g, ' ')
    .replace(/[^\p{L}\p{N}\s./+-]/gu, ' ')
    .replace(NOISE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').filter((word) => word.length > 1 || /[\p{N}\p{Lu}]/u.test(word));
  const keyword = (words.length === 1 ? words[0].slice(0, 30) : words.slice(0, 4).join(' ')).trim();
  return keyword.length >= 2 ? keyword : '';
}

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

// listing: the stored row; body: { kind, query?, maxItems?, area?, radiusKm?, randomWalksBetweenSeeds? }
// -> { taskBody, origin }
function buildItemTaskRequest(listing, body = {}) {
  const kind = String(body.kind || '').trim();
  const spec = ITEM_TASK_KINDS[kind];
  if (!spec) throw badRequest('A task from a listing is a Facebook search or explore.');
  const site = listingSite(listing);
  if (site !== spec.site) throw badRequest(`Search and explore from a listing work on Facebook listings for now; this one is from ${site || 'an unknown site'}.`);
  const title = listingTitle(listing);
  const query = String(body.query ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || itemSearchKeyword(title);
  if (!query) throw badRequest('No keywords: this listing has no title to search for. Type the keywords.');
  const taskBody = {
    kind,
    marketplace: spec.site,
    operation: spec.operation,
    query,
    ...(body.maxItems != null && body.maxItems !== '' ? { maxItems: body.maxItems } : {}),
    ...(body.area ? { area: body.area } : {}),
    ...(body.radiusKm != null && body.radiusKm !== '' ? { radiusKm: body.radiusKm } : {}),
    ...(spec.operation === 'explore' && body.randomWalksBetweenSeeds != null && body.randomWalksBetweenSeeds !== ''
      ? { randomWalksBetweenSeeds: body.randomWalksBetweenSeeds }
      : {}),
    requestedBy: 'web-ui',
  };
  const listingId = String(listing.listing_id || listing.listingId || '');
  const origin = { kind: 'listing', listingId, label: title.slice(0, 120), operation: spec.operation };
  return { taskBody, origin };
}

module.exports = {
  ITEM_TASK_KINDS,
  listingSite,
  listingTitle,
  itemSearchKeyword,
  buildItemTaskRequest,
};
