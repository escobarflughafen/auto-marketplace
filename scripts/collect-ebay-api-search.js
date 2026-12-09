#!/usr/bin/env node
'use strict';

// eBay search through eBay's Browse API: one or more queries -> listing rows (source
// 'ebay', ids `ebay:<item number>`), the same rows and listing events the other
// collectors write, then the purchase-history match scan. No browser.
//
//   npm run marketplace:ebay:api:search -- --query "mamiya rz67" --max-price 1500 --condition used
//   npm run marketplace:ebay:api:search -- --query "pentax 67,pentax 6x7" --dry-run
//
// Needs EBAY_CLIENT_ID and EBAY_CLIENT_SECRET (an eBay developer application keyset).

const { createLogger } = require('./marketplace-utils');
const {
  DEFAULT_DB_PATH,
  openMarketplaceHomepageDatabase,
  closeMarketplaceHomepageDatabase,
  upsertHomepageListingWithStatus,
  scanPurchaseHistoryMatchesForListings,
} = require('./marketplace-homepage-db');
const { appendRegulatedListingEvent, appendRegulatedWorkflowEvent } = require('./marketplace-worker-event-writer');
const { createEbayBrowseClient, EbayApiError } = require('./ebay-browse-client');
const { ebayListingFromSummary } = require('./ebay-listing');

const EBAY_SOURCE = 'ebay';

function usage() {
  return `Usage: node scripts/collect-ebay-api-search.js --query TEXT [options]

Searches active eBay listings through eBay's Browse API and stores them as listings.

Options:
  --query TEXT             search words; several queries comma-separated (repeatable)
  --category ID            eBay category id(s), comma-separated
  --min-price N            lowest price
  --max-price N            highest price
  --currency CODE          currency of the price range (default CAD)
  --condition LIST         new, open_box, refurbished, used, for_parts (comma-separated)
  --buying LIST            FIXED_PRICE, AUCTION, BEST_OFFER (comma-separated)
  --location-country CC    only items located in this country (e.g. CA)
  --delivery-country CC    only items that ship to this country (default CA)
  --postal-code CODE       buyer postal code, for shipping quotes (or EBAY_POSTAL_CODE)
  --sort ORDER             newlyListed (default), endingSoonest, price, -price, best
  --max-items N            per query (default 100, max 10000)
  --marketplace ID         EBAY_CA (default), EBAY_US, ...
  --sandbox                use eBay's sandbox
  --db-path PATH           SQLite database (default ${DEFAULT_DB_PATH})
  --worker-id ID           run id for the listing events
  --dry-run                print what would be stored; write nothing
  --help

Environment: EBAY_CLIENT_ID, EBAY_CLIENT_SECRET (required), EBAY_MARKETPLACE_ID,
EBAY_POSTAL_CODE, EBAY_ENVIRONMENT=sandbox.`;
}

function parseArgs(argv) {
  const options = {
    queries: [],
    categoryIds: [],
    minPrice: null,
    maxPrice: null,
    currency: 'CAD',
    conditions: [],
    buyingOptions: [],
    itemLocationCountry: '',
    deliveryCountry: 'CA',
    postalCode: '',
    sort: 'newlyListed',
    maxItems: 100,
    marketplaceId: '',
    environment: '',
    dbPath: DEFAULT_DB_PATH,
    workerId: '',
    dryRun: false,
    help: false,
  };
  const value = (index, name) => {
    const next = argv[index + 1];
    if (next == null || next.startsWith('--')) throw new Error(`${name} needs a value`);
    return next;
  };
  const list = (text) => String(text).split(',').map((part) => part.trim()).filter(Boolean);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--query': options.queries.push(...list(value(index, arg))); index += 1; break;
      case '--category': options.categoryIds.push(...list(value(index, arg))); index += 1; break;
      case '--min-price': options.minPrice = Number(value(index, arg)); index += 1; break;
      case '--max-price': options.maxPrice = Number(value(index, arg)); index += 1; break;
      case '--currency': options.currency = value(index, arg).toUpperCase(); index += 1; break;
      case '--condition': options.conditions.push(...list(value(index, arg))); index += 1; break;
      case '--buying': options.buyingOptions.push(...list(value(index, arg)).map((part) => part.toUpperCase())); index += 1; break;
      case '--location-country': options.itemLocationCountry = value(index, arg).toUpperCase(); index += 1; break;
      case '--delivery-country': options.deliveryCountry = value(index, arg).toUpperCase(); index += 1; break;
      case '--postal-code': options.postalCode = value(index, arg).replace(/\s+/g, '').toUpperCase(); index += 1; break;
      case '--sort': {
        const sort = value(index, arg);
        options.sort = sort === 'best' ? '' : sort;
        index += 1;
        break;
      }
      case '--max-items': options.maxItems = Number(value(index, arg)); index += 1; break;
      case '--marketplace': options.marketplaceId = value(index, arg).toUpperCase(); index += 1; break;
      case '--sandbox': options.environment = 'sandbox'; break;
      case '--db-path': options.dbPath = value(index, arg); index += 1; break;
      case '--worker-id': options.workerId = value(index, arg); index += 1; break;
      case '--dry-run': options.dryRun = true; break;
      case '--help': case '-h': options.help = true; break;
      default: throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!options.help && !options.queries.length && !options.categoryIds.length) throw new Error('Give at least one --query or --category');
  if (!Number.isInteger(options.maxItems) || options.maxItems < 1 || options.maxItems > 10_000) throw new Error('--max-items must be a whole number from 1 to 10000');
  options.workerId ||= `ebay-api-search-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
  return options;
}

function eventBase(options) {
  return { workflowRunId: options.workerId, workerId: options.workerId, workerType: 'collector', strategy: 'search' };
}

function recordWorkflowEvent(db, options, eventType, status, payload, log) {
  try {
    appendRegulatedWorkflowEvent(db, { ...eventBase(options), eventType, status, payload });
  } catch (error) {
    log(`ebay_api_workflow_event_failed type=${eventType} error=${error.message}`);
  }
}

function recordListingEvent(db, options, row, outcome, log) {
  try {
    appendRegulatedListingEvent(db, {
      ...eventBase(options),
      eventType: 'listing_observed',
      listingId: row.listing_id,
      sourceUrl: row.href,
      status: outcome,
      payload: {
        listingId: row.listing_id,
        href: row.href,
        source: EBAY_SOURCE,
        sourceKeyword: row.source_keyword || '',
        outcome,
        rank: row.last_seen_rank,
        cardTitle: row.card_title || '',
        cardText: row.card_text || '',
      },
    });
  } catch (error) {
    log(`ebay_api_listing_event_failed listing_id=${row.listing_id} error=${error.message}`);
  }
}

// One query: search, turn each item into a listing (in result order), store it.
async function collectQuery({ client, db, options, query, log, seenAt }) {
  const filters = {
    query,
    categoryIds: options.categoryIds,
    minPrice: options.minPrice,
    maxPrice: options.maxPrice,
    currency: options.currency,
    conditions: options.conditions,
    buyingOptions: options.buyingOptions,
    itemLocationCountry: options.itemLocationCountry,
    deliveryCountry: options.deliveryCountry,
    sort: options.sort,
    maxItems: options.maxItems,
  };
  const { total, items, warnings } = await client.searchAll(filters);
  for (const warning of warnings) log(`ebay_api_warning query=${JSON.stringify(query)} message=${JSON.stringify(warning.message || warning.longMessage || '')}`);
  const listings = items
    .map((summary, index) => ebayListingFromSummary(summary, { marketplaceId: client.marketplaceId, rank: index + 1 }))
    .filter(Boolean);
  const outcomes = {};
  const stored = [];
  if (!options.dryRun) {
    for (const listing of listings) {
      const result = upsertHomepageListingWithStatus(db, listing, { seenAt, source: EBAY_SOURCE, sourceKeyword: query });
      outcomes[result.outcome] = (outcomes[result.outcome] || 0) + 1;
      recordListingEvent(db, options, result.row, result.outcome, log);
      stored.push(result.row.listing_id);
    }
  }
  log(`ebay_api_query_done query=${JSON.stringify(query)} total=${total} fetched=${items.length} listings=${listings.length}${options.dryRun ? ' dry_run=true' : ` outcomes=${JSON.stringify(outcomes)}`}`);
  return { query, total, fetched: items.length, listings, stored, outcomes };
}

async function runEbayApiSearch(options, { client, db, log = createLogger('ebay-api-search'), now = () => new Date() } = {}) {
  const ownDb = !db && !options.dryRun;
  const database = db || (options.dryRun ? null : openMarketplaceHomepageDatabase({ dbPath: options.dbPath, dialect: 'sqlite' }).db);
  const api = client || createEbayBrowseClient({
    marketplaceId: options.marketplaceId || undefined,
    environment: options.environment || undefined,
    postalCode: options.postalCode || undefined,
    log,
  });
  const seenAt = now().toISOString();
  const queries = options.queries.length ? options.queries : [''];
  if (database) recordWorkflowEvent(database, options, 'worker_started', 'running', { source: EBAY_SOURCE, queries, marketplaceId: api.marketplaceId }, log);
  const results = [];
  try {
    for (const query of queries) results.push(await collectQuery({ client: api, db: database, options, query, log, seenAt }));
    const storedIds = results.flatMap((result) => result.stored);
    const matches = database && storedIds.length
      ? scanPurchaseHistoryMatchesForListings(database, storedIds, { actor: 'ebay-api-search', matchedAt: seenAt })
      : null;
    const summary = {
      source: EBAY_SOURCE,
      marketplaceId: api.marketplaceId,
      seenAt,
      dryRun: options.dryRun,
      queries: results.map(({ query, total, fetched, listings, outcomes }) => ({ query, total, fetched, listings: listings.length, outcomes })),
      stored: storedIds.length,
      purchaseHistoryMatches: matches ? { matched: matches.matched, queued: matches.queued } : null,
    };
    if (database) recordWorkflowEvent(database, options, 'worker_completed', 'completed', summary, log);
    return { summary, results };
  } catch (error) {
    if (database) recordWorkflowEvent(database, options, 'worker_failed', 'failed', { source: EBAY_SOURCE, error: error.message, code: error.code || '' }, log);
    throw error;
  } finally {
    if (ownDb) closeMarketplaceHomepageDatabase(database);
  }
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${usage()}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  try {
    const { summary, results } = await runEbayApiSearch(options);
    if (options.dryRun) {
      for (const result of results) {
        for (const listing of result.listings) process.stdout.write(`${listing.listingId}\t${listing.text}\n`);
      }
    }
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof EbayApiError ? `[${error.code}] ` : ''}${error.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = { EBAY_SOURCE, collectQuery, main, parseArgs, runEbayApiSearch, usage };
