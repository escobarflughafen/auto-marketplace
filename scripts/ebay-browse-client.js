'use strict';

// eBay Browse API client: search active listings through eBay's official API instead of a
// browser (no profile, no challenge pages, within eBay's terms).
//
//   const client = createEbayBrowseClient({ clientId, clientSecret, marketplaceId: 'EBAY_CA' });
//   const { total, items } = await client.search({ query: 'mamiya rz67', maxPrice: 1200 });
//
// Credentials are an eBay developer application keyset (App ID = client id, Cert ID =
// client secret), read from EBAY_CLIENT_ID / EBAY_CLIENT_SECRET by default. They are used
// only to get an application token (OAuth client credentials) and are never logged.
//
// Search filters (all optional):
//   query, categoryIds [id], minPrice, maxPrice, currency ('CAD'),
//   conditions ['new'|'open_box'|'refurbished'|'used'|'for_parts'],
//   buyingOptions ['FIXED_PRICE'|'AUCTION'|'BEST_OFFER'],
//   itemLocationCountry ('CA'), deliveryCountry ('CA'),
//   sort ('newlyListed'|'endingSoonest'|'price'|'-price'|'distance'|'' = best match),
//   limit (1-200, per page), offset
// searchAll({ ...filters, maxItems }) follows pages up to maxItems (eBay caps a search at 10,000).

const ENVIRONMENTS = Object.freeze({
  production: { api: 'https://api.ebay.com' },
  sandbox: { api: 'https://api.sandbox.ebay.com' },
});
const BROWSE_SCOPE = 'https://api.ebay.com/oauth/api_scope';
const MAX_PAGE = 200;
const MAX_RESULTS = 10_000;
// eBay condition ids for the condition words this app uses
const CONDITION_IDS = Object.freeze({
  new: [1000],
  open_box: [1500],
  refurbished: [2000, 2010, 2020, 2030, 2500],
  used: [3000],
  for_parts: [7000],
});
const BUYING_OPTIONS = new Set(['FIXED_PRICE', 'AUCTION', 'BEST_OFFER']);
const SORTS = new Set(['', 'newlyListed', 'endingSoonest', 'price', '-price', 'distance']);

class EbayApiError extends Error {
  constructor(message, { status = 0, code = 'ebay_api_error', errors = [], retryable = false } = {}) {
    super(message);
    this.name = 'EbayApiError';
    this.status = status;
    this.code = code;
    this.errors = errors;
    this.retryable = retryable;
  }
}

function cleanList(values) {
  return [...new Set((Array.isArray(values) ? values : String(values || '').split(','))
    .map((value) => String(value).trim())
    .filter(Boolean))];
}

function priceNumber(value, name) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new EbayApiError(`${name} must be a positive number`, { code: 'invalid_filter' });
  return number;
}

// The Browse API's filter parameter: comma-separated name:value pairs; sets in {a|b}.
function buildFilter(options = {}) {
  const parts = [];
  const min = priceNumber(options.minPrice, 'minPrice');
  const max = priceNumber(options.maxPrice, 'maxPrice');
  if (min != null || max != null) {
    if (min != null && max != null && min > max) throw new EbayApiError('minPrice is above maxPrice', { code: 'invalid_filter' });
    parts.push(`price:[${min ?? ''}..${max ?? ''}]`);
    parts.push(`priceCurrency:${String(options.currency || 'CAD').toUpperCase()}`);
  }
  const conditionIds = [];
  for (const condition of cleanList(options.conditions)) {
    const ids = CONDITION_IDS[condition.toLowerCase()];
    if (!ids) throw new EbayApiError(`Unknown condition "${condition}" (use ${Object.keys(CONDITION_IDS).join(', ')})`, { code: 'invalid_filter' });
    conditionIds.push(...ids);
  }
  if (conditionIds.length) parts.push(`conditionIds:{${[...new Set(conditionIds)].join('|')}}`);
  const buying = cleanList(options.buyingOptions).map((value) => value.toUpperCase());
  for (const value of buying) {
    if (!BUYING_OPTIONS.has(value)) throw new EbayApiError(`Unknown buying option "${value}"`, { code: 'invalid_filter' });
  }
  if (buying.length) parts.push(`buyingOptions:{${buying.join('|')}}`);
  if (options.itemLocationCountry) parts.push(`itemLocationCountry:${String(options.itemLocationCountry).toUpperCase()}`);
  if (options.deliveryCountry) parts.push(`deliveryCountry:${String(options.deliveryCountry).toUpperCase()}`);
  return parts.join(',');
}

function buildSearchUrl(baseUrl, options = {}) {
  const query = String(options.query || '').trim();
  const categoryIds = cleanList(options.categoryIds);
  if (!query && !categoryIds.length) throw new EbayApiError('A search needs a query or a category', { code: 'invalid_filter' });
  const sort = options.sort == null ? '' : String(options.sort);
  if (!SORTS.has(sort)) throw new EbayApiError(`Unknown sort "${sort}"`, { code: 'invalid_filter' });
  const limit = Math.min(MAX_PAGE, Math.max(1, Math.trunc(Number(options.limit) || 50)));
  const offset = Math.max(0, Math.trunc(Number(options.offset) || 0));
  const url = new URL('/buy/browse/v1/item_summary/search', baseUrl);
  if (query) url.searchParams.set('q', query);
  if (categoryIds.length) url.searchParams.set('category_ids', categoryIds.join(','));
  const filter = buildFilter(options);
  if (filter) url.searchParams.set('filter', filter);
  if (sort) url.searchParams.set('sort', sort);
  url.searchParams.set('limit', String(limit));
  if (offset) url.searchParams.set('offset', String(offset));
  return url;
}

function retryAfterMs(response, attempt) {
  const header = Number(response?.headers?.get?.('retry-after'));
  if (Number.isFinite(header) && header > 0) return Math.min(header, 60) * 1000;
  return Math.min(30_000, 1000 * 2 ** attempt);
}

async function readErrors(response) {
  const body = await response.json().catch(() => ({}));
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const message = errors.map((error) => error.longMessage || error.message).filter(Boolean).join('; ')
    || body?.error_description || body?.error || `HTTP ${response.status}`;
  return { errors, message };
}

function createEbayBrowseClient(options = {}) {
  const env = options.env || process.env;
  const clientId = String(options.clientId ?? env.EBAY_CLIENT_ID ?? '').trim();
  const clientSecret = String(options.clientSecret ?? env.EBAY_CLIENT_SECRET ?? '').trim();
  const environment = String(options.environment || env.EBAY_ENVIRONMENT || 'production').toLowerCase();
  if (!ENVIRONMENTS[environment]) throw new EbayApiError(`Unknown eBay environment "${environment}"`, { code: 'invalid_config' });
  const marketplaceId = String(options.marketplaceId || env.EBAY_MARKETPLACE_ID || 'EBAY_CA').toUpperCase();
  const postalCode = String(options.postalCode ?? env.EBAY_POSTAL_CODE ?? '').trim();
  const contextCountry = String(options.contextCountry || marketplaceId.replace(/^EBAY_/, '') || 'CA').toUpperCase();
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const now = options.now || Date.now;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const maxRetries = Number.isInteger(options.maxRetries) ? options.maxRetries : 3;
  const log = options.log || (() => {});
  const baseUrl = ENVIRONMENTS[environment].api;
  let token = null; // { value, expiresAt }

  function requireCredentials() {
    if (!clientId || !clientSecret) {
      throw new EbayApiError('eBay API credentials are missing: set EBAY_CLIENT_ID and EBAY_CLIENT_SECRET', { code: 'missing_credentials' });
    }
  }

  async function accessToken({ refresh = false } = {}) {
    requireCredentials();
    // refresh a minute early so a token never expires mid-request
    if (!refresh && token && token.expiresAt - 60_000 > now()) return token.value;
    const response = await fetchImpl(`${baseUrl}/identity/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: BROWSE_SCOPE }).toString(),
    });
    if (!response.ok) {
      const { errors, message } = await readErrors(response);
      throw new EbayApiError(`eBay token request failed: ${message}`, { status: response.status, code: 'auth_failed', errors });
    }
    const body = await response.json();
    if (!body?.access_token) throw new EbayApiError('eBay token response had no access_token', { code: 'auth_failed' });
    token = { value: body.access_token, expiresAt: now() + Math.max(60, Number(body.expires_in) || 7200) * 1000 };
    log(`ebay_api_token_acquired environment=${environment} expires_in=${Number(body.expires_in) || 7200}`);
    return token.value;
  }

  function requestHeaders(value) {
    const headers = {
      authorization: `Bearer ${value}`,
      'x-ebay-c-marketplace-id': marketplaceId,
      accept: 'application/json',
    };
    // where the buyer is: shipping costs and delivery estimates are worked out for it
    if (postalCode) headers['x-ebay-c-enduserctx'] = `contextualLocation=${encodeURIComponent(`country=${contextCountry},zip=${postalCode}`)}`;
    return headers;
  }

  async function getJson(url) {
    let refreshed = false;
    for (let attempt = 0; ; attempt += 1) {
      const value = await accessToken();
      const response = await fetchImpl(url.toString(), { headers: requestHeaders(value) });
      if (response.ok) return response.json();
      if (response.status === 401 && !refreshed) {
        // a token revoked or expired early: get a new one once
        refreshed = true;
        await accessToken({ refresh: true });
        continue;
      }
      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < maxRetries) {
        const wait = retryAfterMs(response, attempt);
        log(`ebay_api_retry status=${response.status} attempt=${attempt + 1} wait_ms=${wait}`);
        await sleep(wait);
        continue;
      }
      const { errors, message } = await readErrors(response);
      throw new EbayApiError(`eBay search failed: ${message}`, {
        status: response.status,
        code: response.status === 429 ? 'rate_limited' : response.status === 401 ? 'auth_failed' : 'ebay_api_error',
        errors,
        retryable,
      });
    }
  }

  async function search(filters = {}) {
    const url = buildSearchUrl(baseUrl, filters);
    const body = await getJson(url);
    return {
      total: Number(body.total) || 0,
      limit: Number(body.limit) || 0,
      offset: Number(body.offset) || 0,
      next: body.next || '',
      items: Array.isArray(body.itemSummaries) ? body.itemSummaries : [],
      warnings: Array.isArray(body.warnings) ? body.warnings : [],
    };
  }

  async function searchAll({ maxItems = 100, ...filters } = {}) {
    const wanted = Math.min(MAX_RESULTS, Math.max(1, Math.trunc(Number(maxItems) || 100)));
    const items = [];
    const warnings = [];
    let offset = Math.max(0, Math.trunc(Number(filters.offset) || 0));
    let total = 0;
    while (items.length < wanted) {
      const limit = Math.min(MAX_PAGE, wanted - items.length);
      const page = await search({ ...filters, limit, offset });
      total = page.total;
      items.push(...page.items);
      warnings.push(...page.warnings);
      offset += page.items.length;
      if (!page.next || !page.items.length || offset >= Math.min(total, MAX_RESULTS)) break;
    }
    return { total, items: items.slice(0, wanted), warnings };
  }

  return {
    marketplaceId,
    environment,
    hasCredentials: () => Boolean(clientId && clientSecret),
    accessToken,
    search,
    searchAll,
  };
}

module.exports = {
  CONDITION_IDS,
  EbayApiError,
  buildFilter,
  buildSearchUrl,
  createEbayBrowseClient,
};
