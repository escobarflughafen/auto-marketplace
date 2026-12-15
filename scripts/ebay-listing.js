'use strict';

// eBay Browse API item summaries -> this app's listing rows.
//
// ebayListingFromSummary(summary, { marketplaceId, rank }) gives what
// upsertHomepageListingWithStatus takes (listingId, href, title, text, price, rank) plus
// `ebay`, the eBay-only facts kept in raw_card_json: buying options, bids, end time,
// shipping, seller feedback (never the seller's username), item location. ebayListingContent(summary) fills the shared
// listing fields every site hands over (marketplace-sites.js).
//
// Listing ids are `ebay:<item number>`: eBay item numbers are the same on every eBay
// site, and the prefix keeps them apart from Facebook's numeric ids.

const SITE_HOSTS = Object.freeze({
  EBAY_CA: 'www.ebay.ca',
  EBAY_US: 'www.ebay.com',
  EBAY_GB: 'www.ebay.co.uk',
  EBAY_AU: 'www.ebay.com.au',
  EBAY_DE: 'www.ebay.de',
});
const CURRENCY_MARKS = Object.freeze({ CAD: 'CA$', USD: 'US$', GBP: '£', EUR: '€', AUD: 'AU$' });

function ebayItemNumber(summary = {}) {
  const legacy = String(summary.legacyItemId || '').trim();
  if (/^\d{6,}$/.test(legacy)) return legacy;
  // RESTful ids look like v1|<item number>|<variation id>
  const match = /^v1\|(\d{6,})\|/.exec(String(summary.itemId || ''));
  if (match) return match[1];
  const fromUrl = /\/itm\/(?:[^/?#]+\/)?(\d{6,})/.exec(String(summary.itemWebUrl || ''));
  return fromUrl ? fromUrl[1] : '';
}

function moneyAmount(money) {
  const value = Number(money?.value);
  return Number.isFinite(value) ? value : null;
}

function moneyText(money) {
  const value = moneyAmount(money);
  if (value == null) return '';
  const currency = String(money.currency || '').toUpperCase();
  const mark = CURRENCY_MARKS[currency] || (currency ? `${currency} ` : '');
  const amount = Number.isInteger(value) ? value.toLocaleString('en-US') : value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${mark}${mark.endsWith(' ') ? '' : ' '}${amount}`.replace(/\s+/, ' ').trim();
}

// The cheapest shipping eBay quotes for the buyer's location (when a postal code is set).
function shippingFor(summary) {
  const options = Array.isArray(summary.shippingOptions) ? summary.shippingOptions : [];
  let best = null;
  for (const option of options) {
    const cost = moneyAmount(option.shippingCost);
    const free = option.shippingCostType === 'FREE' || cost === 0;
    const amount = free ? 0 : cost;
    if (amount == null) continue;
    if (!best || amount < best.amount) best = { amount, currency: option.shippingCost?.currency || '', type: option.shippingCostType || '' };
  }
  return best;
}

function locationText(location = {}) {
  return [location.city, location.stateOrProvince, location.postalCode, location.country]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(', ');
}

function buyingFacts(summary) {
  const options = Array.isArray(summary.buyingOptions) ? summary.buyingOptions : [];
  const auction = options.includes('AUCTION');
  return {
    buyingOptions: options,
    auction,
    buyItNow: options.includes('FIXED_PRICE'),
    bestOffer: options.includes('BEST_OFFER'),
    currentBid: auction ? moneyAmount(summary.currentBidPrice) : null,
    bidCount: Number.isFinite(Number(summary.bidCount)) ? Number(summary.bidCount) : null,
    endsAt: summary.itemEndDate || '',
  };
}

// The asking price a buyer sees now: the current bid for an auction with bids, else the price.
function askingMoney(summary) {
  const buying = buyingFacts(summary);
  if (buying.auction && !buying.buyItNow && summary.currentBidPrice) return summary.currentBidPrice;
  return summary.price || summary.currentBidPrice || null;
}

function ebayListingFromSummary(summary = {}, { marketplaceId = 'EBAY_CA', rank = null } = {}) {
  const itemNumber = ebayItemNumber(summary);
  if (!itemNumber) return null;
  const host = SITE_HOSTS[String(marketplaceId).toUpperCase()] || SITE_HOSTS.EBAY_US;
  const money = askingMoney(summary);
  const buying = buyingFacts(summary);
  const shipping = shippingFor(summary);
  const location = locationText(summary.itemLocation);
  const title = String(summary.title || '').replace(/\s+/g, ' ').trim();
  const priceText = moneyText(money);
  const sellingLabel = buying.auction
    ? `Auction${buying.bidCount != null ? ` · ${buying.bidCount} bid${buying.bidCount === 1 ? '' : 's'}` : ''}${buying.buyItNow ? ' · Buy It Now' : ''}`
    : `Buy It Now${buying.bestOffer ? ' · Best Offer' : ''}`;
  const shippingText = shipping ? (shipping.amount === 0 ? 'Free shipping' : `+${moneyText({ value: shipping.amount, currency: shipping.currency })} shipping`) : '';
  // the same "price | title | place" shape as the other sites' cards, then eBay's own facts
  const text = [priceText, title, location, sellingLabel, shippingText, summary.condition || ''].filter(Boolean).join(' | ');
  return {
    listingId: `ebay:${itemNumber}`,
    itemNumber,
    href: `https://${host}/itm/${itemNumber}`,
    title,
    text,
    price: priceText,
    rank: Number.isFinite(rank) ? rank : null,
    imageUrl: summary.image?.imageUrl || summary.thumbnailImages?.[0]?.imageUrl || '',
    ebay: {
      marketplaceId: String(marketplaceId).toUpperCase(),
      itemId: summary.itemId || '',
      price: moneyAmount(money),
      currency: String(money?.currency || '').toUpperCase(),
      ...buying,
      shippingCost: shipping ? shipping.amount : null,
      shippingCurrency: shipping ? String(shipping.currency || '').toUpperCase() : '',
      condition: summary.condition || '',
      conditionId: summary.conditionId || '',
      // the seller's username is not kept: the app runs under eBay's "does not persist
      // eBay user data" exemption from account-deletion notifications. Feedback is not personal.
      sellerFeedbackPercent: summary.seller?.feedbackPercentage != null ? Number(summary.seller.feedbackPercentage) : null,
      sellerFeedbackScore: summary.seller?.feedbackScore != null ? Number(summary.seller.feedbackScore) : null,
      location,
      country: summary.itemLocation?.country || '',
      postalCode: summary.itemLocation?.postalCode || '',
      categories: (summary.categories || []).map((category) => ({ id: category.categoryId, name: category.categoryName })),
      listedAt: summary.itemCreationDate || '',
      originalPrice: moneyAmount(summary.marketingPrice?.originalPrice),
    },
  };
}

// The shared listing fields (marketplace-sites.js) from a summary; a later item-detail
// call can fill description, attributes and all photos.
function ebayListingContent(summary = {}, { marketplaceId = 'EBAY_CA' } = {}) {
  const listing = ebayListingFromSummary(summary, { marketplaceId });
  if (!listing) return null;
  const { ebay } = listing;
  const photos = [summary.image, ...(summary.additionalImages || [])]
    .filter((image) => image?.imageUrl)
    .map((image, position) => ({ url: image.imageUrl, width: image.width || null, height: image.height || null, position, major: position === 0, source: 'ebay_api' }));
  return {
    site: 'ebay',
    itemId: listing.itemNumber,
    title: listing.title,
    description: summary.shortDescription || '',
    price: listing.price,
    previousPrice: ebay.originalPrice != null ? moneyText({ value: ebay.originalPrice, currency: ebay.currency }) : '',
    currency: ebay.currency,
    shippingFee: ebay.shippingCost == null ? '' : moneyText({ value: ebay.shippingCost, currency: ebay.shippingCurrency || ebay.currency }),
    location: ebay.location,
    condition: ebay.condition,
    listedAgo: '',
    listedAt: ebay.listedAt,
    sellerName: '',
    sellerId: '',
    sellerRating: ebay.sellerFeedbackPercent != null ? `${ebay.sellerFeedbackPercent}% (${ebay.sellerFeedbackScore ?? 0})` : '',
    sellerJoined: '',
    availabilityStatus: 'available',
    availabilityReason: 'ebay_api_active_listing',
    attributes: [
      { name: 'Buying format', value: ebay.auction ? 'Auction' : 'Buy It Now' },
      ...(ebay.bestOffer ? [{ name: 'Best Offer', value: 'Yes' }] : []),
      ...(ebay.bidCount != null ? [{ name: 'Bids', value: String(ebay.bidCount) }] : []),
      ...(ebay.endsAt ? [{ name: 'Ends', value: ebay.endsAt }] : []),
    ],
    tags: ebay.categories.map((category) => category.name).filter(Boolean),
    stats: { wants: null, favourites: null, views: null },
    photos,
    rawText: listing.text,
    extractionSource: 'ebay_browse_api',
  };
}

module.exports = {
  ebayItemNumber,
  ebayListingContent,
  ebayListingFromSummary,
  moneyText,
};
