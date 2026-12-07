const fs = require('fs');
const path = require('path');
const { applyBrowserBootArg, isBrowserBootArg, launchWorkerBrowser } = require('./marketplace-browser-boot');
const {
  getKnownMarketplaceAreaFromLocation,
  createLogger,
  ensureDir,
  safeGoto,
  setMarketplaceLocation,
  setMarketplaceRadius,
  waitForMarketplaceResults,
  scrollMarketplaceResults,
  cleanText,
} = require('./marketplace-utils');
const {
  DEFAULT_DB_PATH,
  canonicalizeListingUrl,
  extractListingId,
  normalizeKeyword,
  openMarketplaceHomepageDatabase,
  closeMarketplaceHomepageDatabase,
  upsertHomepageListingWithStatus,
  scanPurchaseHistoryMatchesForListings,
  getHomepageListingCounts,
  upsertListingSearchKeyword,
  upsertSearchTitleBagKeyword,
  pickRandomSearchTitleBagKeyword,
  getSearchTitleBagCounts,
} = require('./marketplace-homepage-db');
const {
  appendRegulatedListingEvent,
  appendRegulatedWorkflowEvent,
} = require('./marketplace-worker-event-writer');
const {
  DEFAULT_CREDENTIALS_PATH,
  DEFAULT_CREDENTIALS_PROFILE,
  DEFAULT_LOGIN_TIMEOUT_MS,
  ensureFacebookMarketplaceLogin,
  describeFacebookMarketplaceSession,
  normalizeAuthMode,
} = require('./marketplace-profile-auth');
const {
  applyWorkerScreenshotDefaults,
  normalizeWorkerScreenshotOptions,
  startWorkerScreenshotMonitor,
} = require('./marketplace-worker-screenshots');

const DEFAULT_AREA = 'vancouver';
const DEFAULT_SEARCH_URL_TEMPLATE = 'https://www.facebook.com/marketplace/%AREA%/search/?query=%QUERY%';
const RANDOM_WALK_FILTER_PARAMS = Object.freeze([
  'minPrice',
  'maxPrice',
]);
const log = createLogger('collect-marketplace-search-explorer');

function readFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`Missing value for ${flagName}`);
  }

  return value;
}

function parseIntegerFlag(value, flagName, minimum = 0) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < minimum) {
    throw new Error(`Expected ${flagName} to be an integer >= ${minimum}`);
  }

  return parsed;
}

function parseOptionalIntegerFlag(value, flagName, minimum = 0) {
  const text = String(value ?? '').trim();
  if (!text) {
    return null;
  }
  return parseIntegerFlag(text, flagName, minimum);
}

function parseKeywordList(value) {
  return String(value || '')
    .split(/[\r\n,;]+/g)
    .map((item) => normalizeKeyword(item))
    .filter(Boolean);
}

function uniqueKeywords(keywords) {
  const seen = new Set();
  const result = [];
  for (const keyword of keywords.map((item) => normalizeKeyword(item)).filter(Boolean)) {
    const key = keyword.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(keyword);
  }
  return result;
}

function cleanBagKeyword(value) {
  let keyword = normalizeKeyword(value);
  if (!keyword) {
    return '';
  }

  keyword = keyword
    .replace(/^未读\s*/i, '')
    .replace(/\s+上架了[，,].*$/i, '')
    .replace(/\s+[·•]\s*(?:附近|降价|.*项收藏).*$/i, '')
    .replace(/\s+\d+\s*(?:项收藏|人收藏).*$/i, '')
    .trim();

  if (!keyword || isPriceLine(keyword) || isFreshnessLine(keyword)) {
    return '';
  }
  if (keyword.includes('|')) {
    keyword = normalizeKeyword(pickSearchCardTitle(keyword.split('|').map((item) => item.trim()).filter(Boolean)));
  }
  if (/上架了|价格[:：]|附近|降价|项收藏|人收藏/.test(keyword)) {
    return '';
  }
  if ((keyword.match(/[，。]/g) || []).length > 1) {
    return '';
  }
  return keyword;
}

function parseSearchQueryTargets(value, flagName = '--query-targets') {
  const text = String(value || '').trim();
  if (!text) {
    return [];
  }

  let rows;
  try {
    rows = JSON.parse(text);
  } catch (error) {
    throw new Error(`Expected ${flagName} to be JSON: ${error.message}`);
  }

  if (!Array.isArray(rows)) {
    throw new Error(`Expected ${flagName} to be a JSON array`);
  }

  const seen = new Set();
  const targets = [];
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`Expected ${flagName} row ${index + 1} to be an object`);
    }
    const keyword = normalizeKeyword(row.keyword || row.query || '');
    if (!keyword) {
      throw new Error(`Expected ${flagName} row ${index + 1} to include keyword`);
    }
    const minPrice = parseOptionalIntegerFlag(row.minPrice ?? row.min_price ?? '', `${flagName} row ${index + 1} minPrice`, 0);
    const maxPrice = parseOptionalIntegerFlag(row.maxPrice ?? row.max_price ?? '', `${flagName} row ${index + 1} maxPrice`, 0);
    if (minPrice !== null && maxPrice !== null && maxPrice < minPrice) {
      throw new Error(`Expected ${flagName} row ${index + 1} maxPrice to be >= minPrice`);
    }
    const key = keyword.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    targets.push({ keyword, minPrice, maxPrice });
  }

  return targets;
}

function queryTargetsFromKeywords(keywords) {
  return uniqueKeywords(keywords).map((keyword) => ({
    keyword,
    minPrice: null,
    maxPrice: null,
  }));
}

function parseArgs(argv) {
  const options = applyWorkerScreenshotDefaults({
    query: '',
    queryInputs: [],
    queriesRaw: '',
    queryTargetsRaw: '',
    seedQueries: [],
    seedQueryTargets: [],
    keywordListProvided: false,
    randomWalksBetweenSeedsMin: 0,
    randomWalksBetweenSeedsMax: 0,
    area: DEFAULT_AREA,
    areaExplicit: false,
    location: '',
    radiusMiles: 0,
    minPrice: null,
    maxPrice: null,
    daysSinceListed: null,
    itemCondition: '',
    searchUrlTemplate: DEFAULT_SEARCH_URL_TEMPLATE,
    userDataDir: path.join(process.cwd(), 'profiles', 'facebook-marketplace'),
    dbPath: DEFAULT_DB_PATH,
    logFile: path.join(process.cwd(), 'artifacts', 'marketplace-homepage', 'search-explorer.log'),
    snapshotFile: path.join(process.cwd(), 'artifacts', 'marketplace-homepage', 'search-explorer-latest-cycle.json'),
    maxItems: 250,
    collectAll: true,
    firstLoadOnly: false,
    initialLoadWaitMs: 5000,
    maxRuntimeSeconds: 180,
    stablePasses: 3,
    refreshSeconds: 5 * 60,
    refreshJitterMin: 0.25,
    refreshJitterMax: 1.5,
    once: false,
    headless: true,
    useCredentials: false,
    authMode: '',
    credentialsPath: DEFAULT_CREDENTIALS_PATH,
    credentialsProfile: DEFAULT_CREDENTIALS_PROFILE,
    loginTimeoutMs: DEFAULT_LOGIN_TIMEOUT_MS,
    reseedRoundMin: 10,
    reseedRoundMax: 20,
    bagMinKeywordLength: 5,
    bagMaxKeywordLength: 160,
    bagMinTimesSeen: 1,
    includeSeedInBag: true,
    workerId: `pid-${process.pid}`,
  });

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--query':
        options.query = readFlagValue(argv, index, arg);
        options.queryInputs.push(options.query);
        index += 1;
        break;
      case '--queries':
      case '--seed-queries':
        options.queriesRaw = readFlagValue(argv, index, arg);
        options.keywordListProvided = true;
        index += 1;
        break;
      case '--query-targets':
      case '--seed-query-targets':
        options.queryTargetsRaw = readFlagValue(argv, index, arg);
        options.keywordListProvided = true;
        index += 1;
        break;
      case '--random-walks-between-seeds':
        options.randomWalksBetweenSeedsMin = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 0);
        options.randomWalksBetweenSeedsMax = options.randomWalksBetweenSeedsMin;
        index += 1;
        break;
      case '--random-walks-between-seeds-min':
        options.randomWalksBetweenSeedsMin = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 0);
        index += 1;
        break;
      case '--random-walks-between-seeds-max':
        options.randomWalksBetweenSeedsMax = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 0);
        index += 1;
        break;
      case '--area':
        options.area = readFlagValue(argv, index, arg);
        options.areaExplicit = true;
        index += 1;
        break;
      case '--location':
        options.location = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--radius-miles':
        options.radiusMiles = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--min-price':
      case '--minPrice':
        options.minPrice = parseOptionalIntegerFlag(readFlagValue(argv, index, arg), arg, 0);
        index += 1;
        break;
      case '--max-price':
      case '--maxPrice':
        options.maxPrice = parseOptionalIntegerFlag(readFlagValue(argv, index, arg), arg, 0);
        index += 1;
        break;
      case '--days-since-listed':
      case '--daysSinceListed':
        options.daysSinceListed = parseOptionalIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--item-condition':
      case '--itemCondition':
        options.itemCondition = readFlagValue(argv, index, arg).trim();
        index += 1;
        break;
      case '--search-url-template':
        options.searchUrlTemplate = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--user-data-dir':
        options.userDataDir = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--db-path':
        options.dbPath = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--log-file':
        options.logFile = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--snapshot-file':
        options.snapshotFile = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--max-items':
        options.maxItems = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        options.collectAll = false;
        index += 1;
        break;
      case '--collect-all':
        options.collectAll = true;
        break;
      case '--no-collect-all':
        options.collectAll = false;
        break;
      case '--first-load-only':
      case '--no-scroll':
        options.firstLoadOnly = true;
        break;
      case '--initial-load-wait-ms':
        options.initialLoadWaitMs = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 0);
        index += 1;
        break;
      case '--max-runtime-seconds':
        options.maxRuntimeSeconds = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--stable-passes':
        options.stablePasses = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--refresh-seconds':
        options.refreshSeconds = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--refresh-jitter-min':
        options.refreshJitterMin = Number.parseFloat(readFlagValue(argv, index, arg));
        if (!Number.isFinite(options.refreshJitterMin) || options.refreshJitterMin < 0) {
          throw new Error(`Expected ${arg} to be a number >= 0`);
        }
        index += 1;
        break;
      case '--refresh-jitter-max':
        options.refreshJitterMax = Number.parseFloat(readFlagValue(argv, index, arg));
        if (!Number.isFinite(options.refreshJitterMax) || options.refreshJitterMax < 0) {
          throw new Error(`Expected ${arg} to be a number >= 0`);
        }
        index += 1;
        break;
      case '--once':
        options.once = true;
        break;
      case '--use-credentials':
        options.useCredentials = true;
        break;
      case '--auth-mode':
        options.authMode = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--unauthenticated':
      case '--no-auth':
        options.authMode = 'none';
        break;
      case '--credentials-path':
        options.credentialsPath = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--credentials-profile':
        options.credentialsProfile = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--login-timeout-seconds':
        options.loginTimeoutMs = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1) * 1000;
        index += 1;
        break;
      case '--worker-id':
        options.workerId = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--worker-screenshot-dir':
        options.workerScreenshotDir = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--worker-screenshot-interval-seconds':
        options.workerScreenshotIntervalSeconds = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 0);
        index += 1;
        break;
      case '--worker-screenshot-history-limit':
        options.workerScreenshotHistoryLimit = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 0);
        index += 1;
        break;
      case '--worker-screenshot-format':
        options.workerScreenshotFormat = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--worker-screenshot-quality':
        options.workerScreenshotQuality = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--reseed-round-min':
        options.reseedRoundMin = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--reseed-round-max':
        options.reseedRoundMax = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--bag-min-keyword-length':
        options.bagMinKeywordLength = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--bag-max-keyword-length':
        options.bagMaxKeywordLength = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--bag-min-times-seen':
        options.bagMinTimesSeen = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--exclude-seed-from-bag':
        options.includeSeedInBag = false;
        break;
      default:
        if (isBrowserBootArg(arg)) {
          index += applyBrowserBootArg(options, argv, index) - 1;
          break;
        }
        if (!arg.startsWith('--') && !options.query) {
          options.query = arg;
          options.queryInputs.push(options.query);
          break;
        }

        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const explicitSeedTargets = parseSearchQueryTargets(options.queryTargetsRaw);
  const explicitSeedQueries = parseKeywordList(options.queriesRaw);
  const queryInputSeeds = uniqueKeywords(options.queryInputs);
  const seedTargets = explicitSeedTargets.length
    ? explicitSeedTargets
    : queryTargetsFromKeywords(explicitSeedQueries.length ? explicitSeedQueries : queryInputSeeds);
  options.seedQueryTargets = seedTargets;
  options.seedQueries = seedTargets.map((target) => target.keyword);
  options.query = normalizeKeyword(options.seedQueries[0] || options.query);
  if (!options.query) {
    throw new Error('Missing required search keyword. Pass --query "<keyword>", --queries "<keyword1>,<keyword2>", or --query-targets JSON.');
  }
  if (!options.seedQueries.length) {
    options.seedQueries = [options.query];
    options.seedQueryTargets = [{
      keyword: options.query,
      minPrice: options.minPrice,
      maxPrice: options.maxPrice,
    }];
  } else if (!explicitSeedTargets.length && !explicitSeedQueries.length) {
    options.seedQueryTargets = [{
      keyword: options.query,
      minPrice: options.minPrice,
      maxPrice: options.maxPrice,
    }];
  }

  options.location = cleanText(options.location);
  if (!options.areaExplicit && options.location) {
    options.area = getKnownMarketplaceAreaFromLocation(options.location) || DEFAULT_AREA;
  }

  if (options.refreshJitterMax < options.refreshJitterMin) {
    throw new Error('Expected --refresh-jitter-max to be >= --refresh-jitter-min');
  }
  options.authMode = normalizeAuthMode(options.authMode, options.useCredentials);
  normalizeWorkerScreenshotOptions(options);

  if (options.reseedRoundMax < options.reseedRoundMin) {
    throw new Error('Expected --reseed-round-max to be >= --reseed-round-min');
  }
  if (options.randomWalksBetweenSeedsMax < options.randomWalksBetweenSeedsMin) {
    throw new Error('Expected --random-walks-between-seeds-max to be >= --random-walks-between-seeds-min');
  }
  if (options.minPrice !== null && options.maxPrice !== null && options.maxPrice < options.minPrice) {
    throw new Error('Expected --max-price to be >= --min-price');
  }

  if (options.bagMaxKeywordLength < options.bagMinKeywordLength) {
    throw new Error('Expected --bag-max-keyword-length to be >= --bag-min-keyword-length');
  }

  return options;
}

async function appendLog(logFile, message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  process.stdout.write(line);
  await ensureDir(path.dirname(logFile));
  await fs.promises.appendFile(logFile, line, 'utf8');
}

function collectorEventBase(options) {
  return {
    workflowRunId: options.workerId,
    workerId: options.workerId,
    workerType: 'collector',
    strategy: 'explorer',
  };
}

function appendCollectorWorkflowEvent(db, options, eventType, event = {}) {
  try {
    return appendRegulatedWorkflowEvent(db, {
      ...collectorEventBase(options),
      eventType,
      status: event.status || '',
      payload: event.payload || {},
      error: event.error instanceof Error ? event.error.message : String(event.error || ''),
    });
  } catch (error) {
    log(`search_explorer_workflow_event_append_failed type=${eventType} error=${error.message}`);
    return null;
  }
}

function appendCollectorListingEvent(db, options, listing, event = {}) {
  try {
    return appendRegulatedListingEvent(db, {
      ...collectorEventBase(options),
      eventType: 'listing_observed',
      listingId: listing.listing_id,
      sourceUrl: listing.href,
      status: event.status || '',
      payload: {
        listingId: listing.listing_id,
        href: listing.href,
        source: listing.source || 'search',
        sourceKeyword: listing.source_keyword || '',
        outcome: event.outcome || event.status || '',
        rank: listing.last_seen_rank,
        cardTitle: listing.card_title || '',
        cardText: listing.card_text || '',
      },
    });
  } catch (error) {
    log(`search_explorer_listing_event_append_failed listing_id=${listing.listing_id || ''} error=${error.message}`);
    return null;
  }
}

function stripSearchFilterParams(urlText) {
  try {
    const url = new URL(urlText);
    for (const param of RANDOM_WALK_FILTER_PARAMS) {
      url.searchParams.delete(param);
    }
    return url.toString();
  } catch (_error) {
    let result = urlText;
    for (const param of RANDOM_WALK_FILTER_PARAMS) {
      result = result
        .replace(new RegExp(`([?&])${param}=[^&#]*&`, 'gi'), '$1')
        .replace(new RegExp(`([?&])${param}=[^&#]*($|#)`, 'gi'), '$2');
    }
    return result.replace(/\?&/g, '?').replace(/\?($|#)/g, '$1');
  }
}

function addSearchFilterParams(urlText, filters = {}) {
  try {
    const url = new URL(urlText);
    if (filters.minPrice !== null && filters.minPrice !== undefined) {
      url.searchParams.set('minPrice', String(filters.minPrice));
    }
    if (filters.maxPrice !== null && filters.maxPrice !== undefined) {
      url.searchParams.set('maxPrice', String(filters.maxPrice));
    }
    if (filters.daysSinceListed !== null && filters.daysSinceListed !== undefined) {
      url.searchParams.set('daysSinceListed', String(filters.daysSinceListed));
    }
    if (filters.itemCondition) {
      url.searchParams.set('itemCondition', String(filters.itemCondition));
    }
    return url.toString();
  } catch (_error) {
    return urlText;
  }
}

function randomWalkShouldIgnoreFilters(querySource) {
  return String(querySource || '').startsWith('round_random_walk');
}

function buildSearchUrl(area, query, template = DEFAULT_SEARCH_URL_TEMPLATE, options = {}) {
  const baseUrl = String(template)
    .replace('%AREA%', encodeURIComponent(String(area || DEFAULT_AREA)))
    .replace('%QUERY%', encodeURIComponent(String(query || '')));
  const url = addSearchFilterParams(baseUrl, options.filters || {});
  return options.stripFilters ? stripSearchFilterParams(url) : url;
}

function isPriceLine(line) {
  // Any currency: CA$ and $ signed in, US$ (or the visitor's own) when signed out.
  return /^(?:[A-Z]{1,3}\s?)?[$€£¥₩]\s?[\d,]+(?:\.\d{2})?$/.test(line) || /^(?:free|免费)$/i.test(line);
}

function isFreshnessLine(line) {
  return /^(?:just listed|new listing|today|yesterday|刚刚上架|刚刚发布|listed .* ago)$/i.test(line);
}

function pickSearchCardTitle(lines) {
  const preferred = lines.find((line) => !isPriceLine(line) && !isFreshnessLine(line));
  return preferred || lines[0] || '';
}

async function readSearchResultItems(page) {
  return page.evaluate(() => {
    const seenListingIds = new Set();
    const readPhotos = (anchor) => {
      const roots = [anchor, anchor.parentElement, anchor.closest('[role="article"]')].filter(Boolean);
      const seenSources = new Set();
      return roots.flatMap((root) => Array.from(root.querySelectorAll('img')))
        .map((image, index) => ({
          sourceUrl: image.currentSrc || image.src || '',
          altText: image.alt || '',
          width: image.naturalWidth || image.clientWidth || 0,
          height: image.naturalHeight || image.clientHeight || 0,
          position: index,
          source: 'search_card',
        }))
        .filter((photo) => {
          if (!photo.sourceUrl || seenSources.has(photo.sourceUrl)) return false;
          seenSources.add(photo.sourceUrl);
          return true;
        })
        .slice(0, 4);
    };
    return Array.from(document.querySelectorAll('a[href*="/marketplace/item/"]'))
      .map((anchor) => {
        const href = anchor.href || '';
        const idMatch = href.match(/\/marketplace\/item\/(\d+)/);
        const listingId = idMatch ? idMatch[1] : href;
        if (!listingId || seenListingIds.has(listingId)) {
          return null;
        }

        const rawText = anchor.innerText || anchor.parentElement?.innerText || '';
        const lines = rawText
          .split('\n')
          .map((line) => line.replace(/\s+/g, ' ').trim())
          .filter(Boolean);

        seenListingIds.add(listingId);
        return {
          listingId,
          href,
          lines,
          text: lines.join(' | '),
          photos: readPhotos(anchor),
        };
      })
      .filter(Boolean);
  });
}

async function collectSearchItems(page, options) {
  const startedAt = Date.now();
  const itemsByListingId = new Map();
  let stableCount = 0;
  let firstPass = true;
  let scrollPasses = 0;
  let readPasses = 0;
  const targetLabel = options.collectAll ? 'all' : String(options.maxItems);
  let stopReason = 'unknown';

  while (
    (options.collectAll || itemsByListingId.size < options.maxItems)
    && (Date.now() - startedAt) < (options.maxRuntimeSeconds * 1000)
  ) {
    readPasses += 1;
    const visibleItems = await readSearchResultItems(page);
    for (const item of visibleItems) {
      const href = canonicalizeListingUrl(item.href);
      const listingId = item.listingId || extractListingId(href) || href;
      if (!itemsByListingId.has(listingId)) {
        itemsByListingId.set(listingId, {
          listingId,
          href,
          title: cleanText(pickSearchCardTitle(item.lines || [])),
          text: cleanText(item.text),
          photos: item.photos || [],
        });
      }
    }

    log(`collect_progress items=${itemsByListingId.size}/${targetLabel} stable_passes=${stableCount}/${options.stablePasses} collect_all=${options.collectAll} first_load_only=${options.firstLoadOnly}`);
    if (!options.collectAll && itemsByListingId.size >= options.maxItems) {
      stopReason = 'max_items';
      break;
    }

    if (options.firstLoadOnly) {
      if (firstPass && options.initialLoadWaitMs > 0) {
        log(`collect_wait_initial_load ms=${options.initialLoadWaitMs}`);
        await page.waitForTimeout(options.initialLoadWaitMs);
        firstPass = false;
        continue;
      }

      log('collect_stop reason=first_load_only');
      stopReason = 'first_load_only';
      break;
    }

    const beforeCount = itemsByListingId.size;
    scrollPasses += 1;
    await scrollMarketplaceResults(page, {
      scrolls: 1,
      wheelDelta: 1600,
      timeoutMs: 5000,
      settleTimeMs: 900,
      maxStableIterations: 1,
      logger: log,
    });

    const afterScrollItems = await readSearchResultItems(page);
    for (const item of afterScrollItems) {
      const href = canonicalizeListingUrl(item.href);
      const listingId = item.listingId || extractListingId(href) || href;
      if (!itemsByListingId.has(listingId)) {
        itemsByListingId.set(listingId, {
          listingId,
          href,
          title: cleanText(pickSearchCardTitle(item.lines || [])),
          text: cleanText(item.text),
          photos: item.photos || [],
        });
      }
    }

    stableCount = itemsByListingId.size > beforeCount ? 0 : stableCount + 1;
    if (stableCount >= options.stablePasses) {
      log(`collect_stop reason=stable_results stable_passes=${stableCount}`);
      stopReason = 'stable_results';
      break;
    }
  }

  const elapsedMs = Date.now() - startedAt;
  if (stopReason === 'unknown') {
    stopReason = elapsedMs >= (options.maxRuntimeSeconds * 1000)
      ? 'max_runtime'
      : 'loop_complete';
  }

  const collectedItems = Array.from(itemsByListingId.values());
  const limitedItems = options.collectAll
    ? collectedItems
    : collectedItems.slice(0, options.maxItems);

  return {
    items: limitedItems.map((item, index) => ({
      ...item,
      rank: index + 1,
    })),
    stats: {
      stopReason,
      elapsedMs,
      elapsedSeconds: Number((elapsedMs / 1000).toFixed(3)),
      readPasses,
      scrollPasses,
      stablePassesReached: stableCount,
      stablePassesTarget: options.stablePasses,
      runtimeLimitSeconds: options.maxRuntimeSeconds,
      runtimeLimitReached: stopReason === 'max_runtime',
      itemLimitReached: stopReason === 'max_items',
      firstLoadOnly: options.firstLoadOnly,
      collectAll: options.collectAll,
      maxItemsTarget: options.collectAll ? null : options.maxItems,
      totalUniqueItems: limitedItems.length,
    },
  };
}

function summarizeUpsertOutcomes(results) {
  return results.reduce((summary, result) => {
    summary[result.outcome] += 1;
    return summary;
  }, {
    new: 0,
    existing_same: 0,
    existing_updated: 0,
  });
}

function filterBagKeywordsFromItems(items, options) {
  const maxKeywordLength = Math.min(options.bagMaxKeywordLength, 80);
  return items
    .map((item) => cleanBagKeyword(item.title))
    .filter((title) => title.length >= options.bagMinKeywordLength)
    .filter((title) => title.length <= maxKeywordLength);
}

function randomIntegerBetween(minimum, maximum) {
  if (maximum <= minimum) {
    return minimum;
  }

  return minimum + Math.floor(Math.random() * ((maximum - minimum) + 1));
}

function randomItem(items) {
  if (!items.length) {
    return null;
  }
  return items[Math.floor(Math.random() * items.length)];
}

function computeNextSeedRound(currentRound, reseedRoundMin, reseedRoundMax) {
  return currentRound + randomIntegerBetween(reseedRoundMin, reseedRoundMax);
}

function roundRobinSearchEnabled(options) {
  return Boolean(
    options.keywordListProvided
    || (options.seedQueries || []).length > 1
    || options.randomWalksBetweenSeedsMin > 0
    || options.randomWalksBetweenSeedsMax > 0,
  );
}

function computeRandomWalkCount(options) {
  return randomIntegerBetween(
    options.randomWalksBetweenSeedsMin || 0,
    options.randomWalksBetweenSeedsMax || 0,
  );
}

function computeJitteredRefreshMs(refreshSeconds, jitterMin, jitterMax) {
  const baseMs = refreshSeconds * 1000;
  const multiplier = jitterMin + (Math.random() * (jitterMax - jitterMin));
  return {
    multiplier,
    refreshMs: Math.max(0, Math.round(baseMs * multiplier)),
  };
}

function priceTargetForSeed(options, seedIndex, query = '') {
  const targets = Array.isArray(options.seedQueryTargets) ? options.seedQueryTargets : [];
  if (Number.isFinite(seedIndex) && targets[seedIndex]) {
    return targets[seedIndex];
  }
  const normalizedQuery = normalizeKeyword(query);
  return targets.find((target) => normalizeKeyword(target.keyword).toLowerCase() === normalizedQuery.toLowerCase()) || null;
}

async function writeCycleSnapshot(snapshotFile, cycleSummary) {
  const resolvedPath = path.isAbsolute(snapshotFile)
    ? snapshotFile
    : path.join(process.cwd(), snapshotFile);
  await ensureDir(path.dirname(resolvedPath));
  await fs.promises.writeFile(resolvedPath, JSON.stringify(cycleSummary, null, 2), 'utf8');
  return resolvedPath;
}

function truncateText(value, maxLength = 180) {
  const text = String(value || '').trim();
  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
}

function renderCycleSummaryForConsole(cycleSummary) {
  const stats = cycleSummary.collectionStats || {};
  const lines = [
    '',
    `Search round ${cycleSummary.roundNumber} | query="${cycleSummary.sourceKeyword}" | query_source=${cycleSummary.querySource}`,
    `Stats: collected=${cycleSummary.totalCollected} stop_reason=${stats.stopReason || 'n/a'} elapsed_seconds=${stats.elapsedSeconds ?? 'n/a'} scroll_passes=${stats.scrollPasses ?? 'n/a'} stable_passes=${stats.stablePassesReached ?? 'n/a'}/${stats.stablePassesTarget ?? 'n/a'} new=${cycleSummary.outcomeCounts?.new ?? 0} existing_same=${cycleSummary.outcomeCounts?.existing_same ?? 0} existing_updated=${cycleSummary.outcomeCounts?.existing_updated ?? 0}`,
    'Card Text:',
  ];

  for (const [index, item] of (cycleSummary.items || []).entries()) {
    lines.push(`${index + 1}. ${truncateText(item.cardText || item.cardTitle || item.href || '')}`);
  }

  if ((cycleSummary.items || []).length === 0) {
    lines.push('(no items)');
  }

  return `${lines.join('\n')}\n`;
}

async function chooseRoundQuery(db, state, options) {
  if (roundRobinSearchEnabled(options)) {
    const seedQueries = (options.seedQueries && options.seedQueries.length)
      ? options.seedQueries
      : [options.query];
    const randomWalksRemaining = Number.isFinite(state.randomWalksRemaining)
      ? state.randomWalksRemaining
      : 0;

    if (randomWalksRemaining > 0) {
      const candidate = randomItem(uniqueKeywords(state.randomWalkCandidates || []));
      if (candidate) {
        state.randomWalksRemaining = randomWalksRemaining - 1;
        return {
          query: candidate,
          querySource: 'round_random_walk',
          nextSeedRound: state.nextSeedRound,
          bagKeyword: null,
          queryTarget: null,
          seedIndex: state.seedIndex || 0,
          randomWalksRemaining: state.randomWalksRemaining,
          randomWalkCandidateSource: 'previous_round_collected_titles',
        };
      }

      const bagKeyword = pickRandomSearchTitleBagKeyword(db, {
        minTimesSeen: options.bagMinTimesSeen,
      });
      if (bagKeyword) {
        state.randomWalksRemaining = randomWalksRemaining - 1;
        return {
          query: bagKeyword.keyword,
          querySource: 'round_random_walk_bag_fallback',
          nextSeedRound: state.nextSeedRound,
          bagKeyword,
          queryTarget: null,
          seedIndex: state.seedIndex || 0,
          randomWalksRemaining: state.randomWalksRemaining,
          randomWalkCandidateSource: 'title_bag_fallback',
        };
      }

      state.randomWalksRemaining = 0;
    }

    const seedIndex = Number.isFinite(state.seedIndex) ? state.seedIndex : 0;
    const normalizedSeedIndex = seedIndex % seedQueries.length;
    const query = seedQueries[normalizedSeedIndex];
    const nextSeedIndex = (normalizedSeedIndex + 1) % seedQueries.length;
    const nextRandomWalks = computeRandomWalkCount(options);
    state.seedIndex = nextSeedIndex;
    state.randomWalksRemaining = nextRandomWalks;
    state.currentSeedQuery = query;
    return {
      query,
      querySource: 'seed_round_robin',
      nextSeedRound: state.nextSeedRound,
      bagKeyword: null,
      queryTarget: priceTargetForSeed(options, normalizedSeedIndex, query),
      seedIndex: normalizedSeedIndex,
      nextSeedIndex,
      randomWalksRemaining: nextRandomWalks,
      randomWalkCandidateSource: 'seed_list',
    };
  }

  if (state.roundNumber === 1 || state.roundNumber >= state.nextSeedRound) {
    const reseedRound = computeNextSeedRound(
      state.roundNumber,
      options.reseedRoundMin,
      options.reseedRoundMax,
    );
    return {
      query: options.query,
      querySource: 'seed',
      nextSeedRound: reseedRound,
      bagKeyword: null,
      queryTarget: priceTargetForSeed(options, 0, options.query),
    };
  }

  const bagKeyword = pickRandomSearchTitleBagKeyword(db, {
    minTimesSeen: options.bagMinTimesSeen,
  });

  if (!bagKeyword) {
    return {
      query: options.query,
      querySource: 'seed_fallback',
      nextSeedRound: state.nextSeedRound,
      bagKeyword: null,
      queryTarget: priceTargetForSeed(options, 0, options.query),
    };
  }

  return {
    query: bagKeyword.keyword,
    querySource: 'bag',
    nextSeedRound: state.nextSeedRound,
    bagKeyword,
    queryTarget: null,
  };
}

async function runRound(page, db, options, state, lifecycle = null) {
  const countsBefore = getHomepageListingCounts(db);
  const bagCountsBefore = getSearchTitleBagCounts(db);
  const sessionSummary = await describeFacebookMarketplaceSession(page.context(), page, {
    credentialsPath: options.credentialsPath,
    credentialsProfile: options.credentialsProfile,
  });
  const queryPlan = await chooseRoundQuery(db, state, options);
  const stripSearchFilters = randomWalkShouldIgnoreFilters(queryPlan.querySource);
  const queryTarget = queryPlan.queryTarget || {};
  const activeSearchFilters = {
    minPrice: stripSearchFilters ? null : queryTarget.minPrice,
    maxPrice: stripSearchFilters ? null : queryTarget.maxPrice,
    daysSinceListed: options.daysSinceListed,
    itemCondition: options.itemCondition,
  };
  const searchUrl = buildSearchUrl(options.area, queryPlan.query, options.searchUrlTemplate, {
    filters: activeSearchFilters,
    stripFilters: stripSearchFilters,
  });
  const targetLabel = options.collectAll ? 'all' : String(options.maxItems);

  appendCollectorWorkflowEvent(db, options, 'collector_query_selected', {
    status: 'selected',
    payload: {
      query: queryPlan.query,
      querySource: queryPlan.querySource,
      roundNumber: state.roundNumber,
      searchFiltersApplied: !stripSearchFilters,
      searchFilters: activeSearchFilters,
      queryPriceTarget: {
        minPrice: queryTarget.minPrice ?? null,
        maxPrice: queryTarget.maxPrice ?? null,
      },
      nextSeedRound: queryPlan.nextSeedRound,
      seedIndex: queryPlan.seedIndex,
      nextSeedIndex: queryPlan.nextSeedIndex,
      randomWalksRemaining: queryPlan.randomWalksRemaining,
      randomWalkCandidateSource: queryPlan.randomWalkCandidateSource || '',
    },
  });
  appendCollectorWorkflowEvent(db, options, 'collector_cycle_started', {
    status: 'running',
    payload: {
      startUrl: searchUrl,
      query: queryPlan.query,
      area: options.area,
      searchFiltersApplied: !stripSearchFilters,
      searchFilters: activeSearchFilters,
      queryPriceTarget: {
        minPrice: queryTarget.minPrice ?? null,
        maxPrice: queryTarget.maxPrice ?? null,
      },
      maxItems: targetLabel,
      collectAll: options.collectAll,
      dbCountsBefore: countsBefore,
    },
  });
  await appendLog(
    options.logFile,
    `round_start round=${state.roundNumber} query_source=${queryPlan.querySource} query="${queryPlan.query}" search_filters_applied=${!stripSearchFilters} next_seed_round=${queryPlan.nextSeedRound} seed_index=${queryPlan.seedIndex ?? ''} next_seed_index=${queryPlan.nextSeedIndex ?? ''} random_walks_remaining=${queryPlan.randomWalksRemaining ?? ''} random_walk_candidate_source=${queryPlan.randomWalkCandidateSource || ''} area=${options.area} max_items=${targetLabel} collect_all=${options.collectAll} loaded_email=${sessionSummary.loadedEmail || 'n/a'} signed_in_user_id=${sessionSummary.signedInUserId || 'n/a'} logged_in=${sessionSummary.loggedIn} bag_keywords=${bagCountsBefore.totalKeywords} db_pending=${countsBefore.pending} db_processing=${countsBefore.processing} db_done=${countsBefore.done} db_error=${countsBefore.error}`,
  );

  const activePage = await safeGoto(page.context(), page, searchUrl);
  if (lifecycle) {
    lifecycle.currentPage = activePage;
  }
  await waitForMarketplaceResults(activePage, {
    timeoutMs: 20000,
    settleTimeMs: 1200,
  });

  const collection = await collectSearchItems(activePage, options);
  const { items, stats: collectionStats } = collection;
  const seenAt = new Date().toISOString();
  const storedResults = items.map((item) => {
    const result = upsertHomepageListingWithStatus(db, item, {
      seenAt,
      source: 'search',
      sourceKeyword: queryPlan.query,
    });
    upsertListingSearchKeyword(db, result.row.listing_id, queryPlan.query, { seenAt });
    return result;
  });
  for (const result of storedResults) {
    appendCollectorListingEvent(db, options, result.row, {
      status: result.outcome,
      outcome: result.outcome,
    });
  }
  scanPurchaseHistoryMatchesForListings(db, storedResults.map((result) => result.row.listing_id), {
    actor: 'search-explorer',
    matchedAt: seenAt,
  });

  const collectedTitleKeywords = filterBagKeywordsFromItems(items, options);
  state.randomWalkCandidates = uniqueKeywords(collectedTitleKeywords);
  const bagKeywords = [...collectedTitleKeywords];
  if (options.includeSeedInBag) {
    bagKeywords.push(queryPlan.query);
  }
  for (const keyword of bagKeywords) {
    upsertSearchTitleBagKeyword(db, keyword, {
      seenAt,
      sourceKeyword: queryPlan.query,
    });
  }

  const outcomeCounts = summarizeUpsertOutcomes(storedResults);
  const counts = getHomepageListingCounts(db);
  const bagCounts = getSearchTitleBagCounts(db);
  const cycleSummary = {
    capturedAt: seenAt,
    source: 'search',
    sourceKeyword: queryPlan.query,
    querySource: queryPlan.querySource,
    seedQueries: options.seedQueries,
    roundNumber: state.roundNumber,
    nextSeedRound: queryPlan.nextSeedRound,
    seedIndex: queryPlan.seedIndex,
    nextSeedIndex: queryPlan.nextSeedIndex,
    randomWalksRemaining: queryPlan.randomWalksRemaining,
    randomWalkCandidateSource: queryPlan.randomWalkCandidateSource || '',
    randomWalkCandidateCount: state.randomWalkCandidates.length,
    searchFiltersApplied: !stripSearchFilters,
    area: options.area,
    collectAll: options.collectAll,
    session: sessionSummary,
    dbCountsBefore: countsBefore,
    dbCountsAfter: counts,
    titleBagCountsBefore: bagCountsBefore,
    titleBagCountsAfter: bagCounts,
    totalCollected: items.length,
    collectionStats,
    maxItemsTarget: targetLabel,
    outcomeCounts,
    items: storedResults.map((result) => ({
      outcome: result.outcome,
      listingId: result.row.listing_id,
      href: result.row.href,
      source: result.row.source,
      sourceKeyword: result.row.source_keyword,
      cardTitle: result.row.card_title,
      cardText: result.row.card_text,
      detailStatus: result.row.detail_status,
      lastSeenRank: result.row.last_seen_rank,
    })),
  };

  const snapshotPath = await writeCycleSnapshot(options.snapshotFile, cycleSummary);
  await appendLog(
    options.logFile,
    `round_done round=${state.roundNumber} query_source=${queryPlan.querySource} query="${queryPlan.query}" collected=${items.length} random_walk_candidates=${state.randomWalkCandidates.length} random_walks_remaining=${state.randomWalksRemaining ?? ''} stop_reason=${collectionStats.stopReason} elapsed_seconds=${collectionStats.elapsedSeconds} scroll_passes=${collectionStats.scrollPasses} stable_passes=${collectionStats.stablePassesReached}/${collectionStats.stablePassesTarget} runtime_limit_reached=${collectionStats.runtimeLimitReached} bag_added=${bagKeywords.length} new=${outcomeCounts.new} existing_same=${outcomeCounts.existing_same} existing_updated=${outcomeCounts.existing_updated} bag_keywords=${bagCounts.totalKeywords} db_pending=${counts.pending} db_processing=${counts.processing} db_done=${counts.done} db_error=${counts.error} snapshot=${snapshotPath}`,
  );
  appendCollectorWorkflowEvent(db, options, 'collector_cycle_completed', {
    status: 'completed',
    payload: {
      observedCount: items.length,
      newCount: outcomeCounts.new,
      existingSameCount: outcomeCounts.existing_same,
      existingUpdatedCount: outcomeCounts.existing_updated,
      snapshotPath,
      stopReason: collectionStats.stopReason,
      elapsedSeconds: collectionStats.elapsedSeconds,
      query: queryPlan.query,
      querySource: queryPlan.querySource,
      searchFiltersApplied: !stripSearchFilters,
      roundNumber: state.roundNumber,
      seedIndex: queryPlan.seedIndex,
      nextSeedIndex: queryPlan.nextSeedIndex,
      randomWalksRemaining: state.randomWalksRemaining,
      randomWalkCandidateCount: state.randomWalkCandidates.length,
      dbCountsAfter: counts,
    },
  });

  state.nextSeedRound = queryPlan.nextSeedRound;
  state.lastQuery = queryPlan.query;

  return {
    page: activePage,
    cycleSummary,
  };
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  await ensureDir(path.dirname(options.logFile));
  await ensureDir(options.workerScreenshotDir);
  await appendLog(
    options.logFile,
    `search_explorer_start db_path=${options.dbPath} seed_query="${options.query}" seed_queries=${JSON.stringify(options.seedQueries)} keyword_rotation=${roundRobinSearchEnabled(options) ? 'round_robin' : 'legacy'} random_walks_between_seeds_min=${options.randomWalksBetweenSeedsMin} random_walks_between_seeds_max=${options.randomWalksBetweenSeedsMax} area=${options.area} location="${options.location || ''}" radius_miles=${options.radiusMiles} min_price=${options.minPrice ?? ''} max_price=${options.maxPrice ?? ''} days_since_listed=${options.daysSinceListed ?? ''} item_condition="${options.itemCondition || ''}" refresh_seconds=${options.refreshSeconds} refresh_jitter_min=${options.refreshJitterMin} refresh_jitter_max=${options.refreshJitterMax} reseed_round_min=${options.reseedRoundMin} reseed_round_max=${options.reseedRoundMax} max_items=${options.collectAll ? 'all' : options.maxItems} collect_all=${options.collectAll} first_load_only=${options.firstLoadOnly} initial_load_wait_ms=${options.initialLoadWaitMs} headless=${options.headless} auth_mode=${options.authMode} use_credentials=${options.useCredentials} worker_id=${options.workerId} worker_screenshot_interval_seconds=${options.workerScreenshotIntervalSeconds} worker_screenshot_history_limit=${options.workerScreenshotHistoryLimit} worker_screenshot_format=${options.workerScreenshotFormat} worker_screenshot_quality=${options.workerScreenshotQuality}`,
  );

  const { db } = openMarketplaceHomepageDatabase({ dbPath: options.dbPath, dialect: 'sqlite' });
  const resolvedUserDataDir = path.isAbsolute(options.userDataDir)
    ? options.userDataDir
    : path.join(process.cwd(), options.userDataDir);
  appendCollectorWorkflowEvent(db, options, 'worker_started', {
    status: 'running',
    payload: {
      mode: options.once ? 'once' : 'continuous',
      refreshSeconds: options.refreshSeconds,
      maxItems: options.collectAll ? 'all' : options.maxItems,
      collectAll: options.collectAll,
      query: options.query,
      seedQueries: options.seedQueries,
      keywordRotation: roundRobinSearchEnabled(options) ? 'round_robin' : 'legacy',
      randomWalksBetweenSeedsMin: options.randomWalksBetweenSeedsMin,
      randomWalksBetweenSeedsMax: options.randomWalksBetweenSeedsMax,
      searchFilters: {
        minPrice: options.minPrice,
        maxPrice: options.maxPrice,
        daysSinceListed: options.daysSinceListed,
        itemCondition: options.itemCondition,
      },
      area: options.area,
    },
  });
  appendCollectorWorkflowEvent(db, options, 'browser_context_launch_started', {
    status: 'starting',
    payload: {
      userDataDir: resolvedUserDataDir,
      headless: options.headless,
    },
  });
  const browser = await launchWorkerBrowser({
    userDataDir: resolvedUserDataDir,
    browserMode: options.browserMode,
    headless: options.headless,
    xvfbScreen: options.xvfbScreen,
    log: (message) => appendLog(options.logFile, message),
  });
  const { context } = browser;
  appendCollectorWorkflowEvent(db, options, 'browser_context_ready', {
    status: 'running',
    payload: browser.describe(),
  });

  const lifecycle = {
    shutdownRequested: false,
    currentPage: null,
  };
  let stopScreenshotMonitor = () => {};
  try {
    let page = await ensureFacebookMarketplaceLogin(context, {
      startUrl: buildSearchUrl(options.area, options.query, options.searchUrlTemplate),
      useCredentials: options.useCredentials,
      authMode: options.authMode,
      credentialsPath: options.credentialsPath,
      credentialsProfile: options.credentialsProfile,
      loginTimeoutMs: options.loginTimeoutMs,
      logger: log,
    });
    lifecycle.currentPage = page;
    stopScreenshotMonitor = startWorkerScreenshotMonitor(options, lifecycle, {
      log: (message) => appendLog(options.logFile, message),
    });
    const knownLocationArea = getKnownMarketplaceAreaFromLocation(options.location);
    if (knownLocationArea) {
      log(`location_change_skip reason=known_route location="${options.location}" area=${knownLocationArea} url=${page.url()}`);
    } else {
      page = await setMarketplaceLocation(page, {
        location: options.location,
        fallbackArea: options.areaExplicit ? options.area : '',
        allowMissingControl: true,
        logger: log,
      });
    }
    lifecycle.currentPage = page;
    page = await setMarketplaceRadius(page, {
      radiusMiles: options.radiusMiles,
      logger: log,
    });
    lifecycle.currentPage = page;
    const initialSessionSummary = await describeFacebookMarketplaceSession(context, page, {
      credentialsPath: options.credentialsPath,
      credentialsProfile: options.credentialsProfile,
    });
    const initialCounts = getHomepageListingCounts(db);
    const initialBagCounts = getSearchTitleBagCounts(db);
    appendCollectorWorkflowEvent(db, options, 'session_ready', {
      status: initialSessionSummary.loggedIn && initialSessionSummary.signedInUserId ? 'authenticated' : 'unauthenticated',
      payload: {
        loggedIn: initialSessionSummary.loggedIn,
        signedInUserId: initialSessionSummary.signedInUserId || '',
        currentUrl: initialSessionSummary.currentUrl || '',
        loadedEmail: initialSessionSummary.loadedEmail || '',
      },
    });
    await appendLog(
      options.logFile,
      `search_explorer_session_ready loaded_email=${initialSessionSummary.loadedEmail || 'n/a'} signed_in_user_id=${initialSessionSummary.signedInUserId || 'n/a'} logged_in=${initialSessionSummary.loggedIn} current_url=${initialSessionSummary.currentUrl || 'n/a'} bag_keywords=${initialBagCounts.totalKeywords} db_pending=${initialCounts.pending} db_processing=${initialCounts.processing} db_done=${initialCounts.done} db_error=${initialCounts.error}`,
    );

    const state = {
      roundNumber: 1,
      nextSeedRound: 1,
      lastQuery: '',
      seedIndex: 0,
      randomWalksRemaining: 0,
      randomWalkCandidates: [],
    };

    do {
      const roundStartedAt = Date.now();
      const result = await runRound(page, db, options, state, lifecycle);
      page = result.page;
      lifecycle.currentPage = page;
      process.stdout.write(renderCycleSummaryForConsole(result.cycleSummary));

      if (options.once) {
        await appendLog(options.logFile, 'search_explorer_exit mode=once');
        appendCollectorWorkflowEvent(db, options, 'worker_completed', {
          status: 'completed',
          payload: {
            reason: 'once',
            observedCount: result.cycleSummary.totalCollected,
          },
        });
        break;
      }

      state.roundNumber += 1;
      const { multiplier, refreshMs } = computeJitteredRefreshMs(
        options.refreshSeconds,
        options.refreshJitterMin,
        options.refreshJitterMax,
      );
      const waitMs = Math.max(0, refreshMs - (Date.now() - roundStartedAt));
      appendCollectorWorkflowEvent(db, options, 'worker_sleeping', {
        status: 'sleeping',
        payload: {
          seconds: Math.ceil(waitMs / 1000),
          reason: 'refresh_interval',
          jitterMultiplier: Number(multiplier.toFixed(3)),
        },
      });
      await appendLog(
        options.logFile,
        `search_explorer_sleep seconds=${Math.ceil(waitMs / 1000)} base_refresh_seconds=${options.refreshSeconds} jitter_multiplier=${multiplier.toFixed(3)} next_round=${state.roundNumber} next_seed_round=${state.nextSeedRound}`,
      );
      await sleep(waitMs);
    } while (true);
  } catch (error) {
    appendCollectorWorkflowEvent(db, options, 'worker_failed', {
      status: 'error',
      error,
      payload: {
        reason: error instanceof Error ? error.message : String(error),
      },
    });
    throw error;
  } finally {
    lifecycle.shutdownRequested = true;
    stopScreenshotMonitor();
    appendCollectorWorkflowEvent(db, options, 'browser_context_closing', {
      status: 'stopping',
      payload: {
        reason: 'worker_exit',
      },
    });
    await browser.close();
    appendCollectorWorkflowEvent(db, options, 'browser_context_closed', {
      status: 'stopped',
      payload: {
        reason: 'worker_exit',
      },
    });
    closeMarketplaceHomepageDatabase(db);
  }
}

if (require.main === module) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[${new Date().toISOString()}] collect_marketplace_search_explorer_error ${message}\n`);
    console.error(message);
    process.exit(1);
  });
}

module.exports = {
  readSearchResultItems,
  parseArgs,
  parseKeywordList,
  parseSearchQueryTargets,
  buildSearchUrl,
  pickSearchCardTitle,
  filterBagKeywordsFromItems,
  computeNextSeedRound,
  chooseRoundQuery,
  runRound,
};
