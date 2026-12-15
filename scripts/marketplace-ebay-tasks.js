'use strict';

// eBay on the Tasks page: "eBay search" (one keyword search) and "eBay explore" (seed
// searches, each followed by random walks over shortened result titles), through eBay's
// Browse API. No browser is needed, so these tasks are run by a small worker inside the
// dashboard (startEbayTaskWorker), which claims them from the task queue like any other
// worker: they get refs (ES-/EE-), attempts, schedules, history and the timeline.
//
// A search result already carries what a resolve would find (price, condition, shipping,
// location, photos, category, seller feedback), so each listing is stored resolved at once
// (ebayDetailRecord, used by the server's projection). The seller's username is never kept
// (see ebay-listing.js).

const crypto = require('node:crypto');
const { normalizeTaskEnvelope } = require('./remote-worker-contracts');
const { ebayListingContent, ebayListingFromSummary } = require('./ebay-listing');
const { parseSeedQueries, parseRandomWalksBetweenSeeds, runExploreCycle, MAX_CYCLE_OBSERVATIONS } = require('./marketplace-facebook-explorer');
const { sharedListingContent } = require('./marketplace-sites');

const EBAY_TASK_KINDS = Object.freeze(['ebay_search', 'ebay_explore']);
const EBAY_DEFAULT_ITEMS = 50;
const EBAY_MAX_ITEMS = 200;
const EBAY_MARKETPLACE = 'EBAY_CA';
const EBAY_LISTING_ID = /^ebay:[0-9]{6,20}$/;
const EBAY_ITEM_URL = /^https:\/\/www\.ebay\.(?:ca|com|co\.uk|com\.au|de)\/itm\/[0-9]{6,20}$/;
const WORKER_ID = 'ebay-api';
const HOST_PROFILE = 'ebay-api';
const CAPABILITIES = Object.freeze(EBAY_TASK_KINDS.map((strategy) => ({ workerType: 'collector', strategy })));

const isEbayStrategy = (strategy) => EBAY_TASK_KINDS.includes(String(strategy || ''));

function sha(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400, code: 'invalid_task_request' });
}

function maxItemsFrom(body) {
  if (body.maxItems == null || body.maxItems === '') return EBAY_DEFAULT_ITEMS;
  const value = Number(body.maxItems);
  if (!Number.isSafeInteger(value) || value < 1 || value > EBAY_MAX_ITEMS) {
    throw badRequest(`Collect between 1 and ${EBAY_MAX_ITEMS} listings per eBay search.`);
  }
  return value;
}

function priceFrom(value, name) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1_000_000) throw badRequest(`Enter a ${name} price of 0 or more.`);
  return Math.round(number * 100) / 100;
}

// The task for the Tasks page (and its schedules) from the form's body.
function buildEbayTask(id, body = {}) {
  const kind = String(body.kind || '');
  if (!isEbayStrategy(kind)) throw badRequest('Unknown kind of eBay task.');
  const maxItems = maxItemsFrom(body);
  const minPrice = priceFrom(body.minPrice, 'lowest');
  const maxPrice = priceFrom(body.maxPrice, 'highest');
  const filters = {
    marketplaceId: EBAY_MARKETPLACE,
    deliveryCountry: 'CA',
    ...(minPrice != null && { minPrice }),
    ...(maxPrice != null && { maxPrice }),
  };
  const explore = kind === 'ebay_explore';
  let input;
  if (explore) {
    const seedQueries = parseSeedQueries(body.seedQueries ?? body.query);
    if (!seedQueries.length) throw badRequest('eBay explore needs at least one seed keyword.');
    input = { seedQueries, randomWalksBetweenSeeds: parseRandomWalksBetweenSeeds(body.randomWalksBetweenSeeds), maxItems, ...filters };
  } else {
    const query = String(body.query || '').trim().slice(0, 300);
    if (!query) throw badRequest('An eBay search needs keywords.');
    input = { query, maxItems, ...filters };
  }
  return normalizeTaskEnvelope({
    exchangeType: 'task',
    schemaVersion: 'remote-worker-task@1',
    taskId: id,
    taskSource: 'marketplace-workflow',
    taskType: 'collect_search_results',
    workerType: 'collector',
    strategy: kind,
    dedupeKey: `${kind}:${sha(input)}`,
    entityType: 'workflow_run',
    entityId: kind,
    lease: { requestedSeconds: 900 },
    payload: {
      kind,
      workflowLabel: explore ? 'eBay explore' : 'eBay search',
      source: 'ebay',
      // the task's label; an explore searches every seed and its random walks
      query: explore ? input.seedQueries.join(', ').slice(0, 300) : input.query,
      ...input,
      workerType: 'collector',
      strategy: kind,
      requestedBy: 'web-ui',
    },
  });
}

// A long eBay title as a search a walk can take: no grading tags ("[MINT]", "【EXC+5】"),
// no shipping talk ("From JAPAN"), the first few words.
const NOISE_WORDS = /\b(?:mint|near|exc\+*\d*|excellent|top|almost|n\s*mint|from|japan|jp|free|shipping|fast|tested|working|rare|look|wow|l@@k|nice|good|very)\b/gi;
function ebayWalkKeyword(title) {
  const cleaned = String(title || '')
    .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)|\{[^}]*\}/g, ' ')
    .replace(/[^\p{L}\p{N}\s./+-]/gu, ' ')
    .replace(NOISE_WORDS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').filter((word) => word.length > 1 || /\d/.test(word)).slice(0, 4);
  const keyword = words.join(' ');
  return keyword.length >= 5 ? keyword : '';
}

function ebayWalkCandidates(observations = []) {
  const seen = new Set();
  const out = [];
  for (const observation of observations) {
    const keyword = ebayWalkKeyword(observation?.title);
    if (!keyword || seen.has(keyword.toLowerCase())) continue;
    seen.add(keyword.toLowerCase());
    out.push(keyword);
    if (out.length >= 100) break;
  }
  return out;
}

// One eBay search -> the observations a search task hands in (listing card fields, the
// item URL, the main photo, and the shared listing content for the resolved row).
async function searchObservations(client, payload, query) {
  const { items } = await client.searchAll({
    query,
    minPrice: payload.minPrice ?? null,
    maxPrice: payload.maxPrice ?? null,
    currency: 'CAD',
    deliveryCountry: payload.deliveryCountry || 'CA',
    sort: 'newlyListed',
    maxItems: Number.isInteger(payload.maxItems) ? payload.maxItems : EBAY_DEFAULT_ITEMS,
  });
  const observations = [];
  items.forEach((summary, index) => {
    const listing = ebayListingFromSummary(summary, { marketplaceId: client.marketplaceId, rank: index + 1 });
    if (!listing) return;
    observations.push({
      listingId: listing.listingId,
      href: listing.href,
      query: String(query).slice(0, 300),
      title: listing.title.slice(0, 500),
      text: listing.text.slice(0, 1200),
      price: listing.price.slice(0, 100),
      rank: listing.rank ?? index + 1,
      photos: listing.imageUrl ? [{ sourceUrl: listing.imageUrl, altText: listing.title.slice(0, 300) }] : [],
      content: ebayListingContent(summary, { marketplaceId: client.marketplaceId }),
    });
  });
  return observations;
}

// Run one claimed eBay task -> { observations, result } (what finish takes).
async function runEbayTask(task, { client, shouldStop = () => false, log = () => {} } = {}) {
  const payload = task.payload || {};
  if (task.strategy === 'ebay_explore') {
    const cycle = await runExploreCycle({
      seedQueries: payload.seedQueries,
      randomWalksBetweenSeeds: Number.isInteger(payload.randomWalksBetweenSeeds) ? payload.randomWalksBetweenSeeds : 1,
      runRound: (query) => searchObservations(client, payload, query),
      candidatesFrom: ebayWalkCandidates,
      maxObservations: MAX_CYCLE_OBSERVATIONS,
      shouldStop,
      log,
    });
    return {
      observations: cycle.observations,
      result: {
        count: cycle.observations.length,
        stopReason: cycle.stopReason,
        rounds: cycle.rounds.map(({ round, query, querySource, count, added, error }) => ({
          round, query: String(query).slice(0, 120), querySource, count, ...(added !== undefined && { added }), ...(error && { error }),
        })),
        ...(cycle.error && { error: String(cycle.error).slice(0, 300) }),
      },
    };
  }
  const observations = await searchObservations(client, payload, String(payload.query || ''));
  return { observations, result: { count: observations.length, stopReason: observations.length ? 'completed' : 'no_results' } };
}

// The resolved row of an eBay observation (the server's projection stores it), or null.
function ebayDetailRecord(observation = {}) {
  const source = observation.content;
  if (!source || source.site !== 'ebay' || `ebay:${source.itemId}` !== observation.listingId) return null;
  const content = sharedListingContent();
  for (const key of Object.keys(content)) {
    if (typeof source[key] === 'string') content[key] = source[key].slice(0, 12000);
  }
  content.site = 'ebay';
  content.itemId = String(source.itemId);
  content.sellerName = '';
  content.sellerId = '';
  content.availabilityStatus = 'available';
  content.photos = (Array.isArray(source.photos) ? source.photos : [])
    .filter((photo) => typeof photo?.url === 'string' && /^https:\/\//i.test(photo.url))
    .slice(0, 32).map(({ url, major }, position) => ({ url: url.slice(0, 2048), major: Boolean(major), position, source: 'ebay_api' }));
  content.attributes = (Array.isArray(source.attributes) ? source.attributes : [])
    .filter((attribute) => typeof attribute?.name === 'string' && typeof attribute?.value === 'string')
    .slice(0, 80).map(({ name, value }) => ({ name: name.slice(0, 200), value: value.slice(0, 1000) }));
  content.tags = (Array.isArray(source.tags) ? source.tags : []).filter((tag) => typeof tag === 'string').slice(0, 50).map((tag) => tag.slice(0, 150));
  const title = String(source.title || observation.title || '').slice(0, 500);
  if (!title) return null;
  return { title, listingContent: content, capturedFrom: 'ebay_api' };
}

// The worker inside the dashboard that runs eBay tasks: it claims them from the task
// queue as host "ebay-api", runs them and finishes them through the same store calls a
// remote worker's requests make. Returns { stop }.
function startEbayTaskWorker({ getStore, client, log = () => {}, idleWaitMs = 25_000, errorPauseMs = 30_000, leaseMs = 180_000 }) {
  const sessionId = `dashboard-${WORKER_ID}`;
  const worker = { worker_id: WORKER_ID, session_id: sessionId, capabilities_json: '{}' };
  const host = {
    profileId: HOST_PROFILE,
    workerId: WORKER_ID,
    site: 'ebay',
    readiness: 'ready',
    capabilities: CAPABILITIES,
    publicCapabilities: [],
    resolving: false,
    health: { state: 'idle' },
  };
  let stopped = false;
  let running = null;
  const pause = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

  async function runOne(store, attempt) {
    const lease = { sessionId, taskId: attempt.task.taskId, leaseId: attempt.leaseId };
    await store.start(lease);
    const renew = setInterval(() => { store.renew(lease, leaseMs).catch(() => {}); }, Math.floor(leaseMs / 3));
    renew.unref?.();
    try {
      const { observations, result } = await runEbayTask(attempt.task, { client, shouldStop: () => stopped, log });
      // "saving results", then done: the same steps a remote worker's requests take
      await store.sync(lease);
      await store.finish(lease, { result, observations, worker });
      log(`ebay_task_done task=${attempt.task.taskId} strategy=${attempt.task.strategy} listings=${observations.length}`);
    } catch (error) {
      log(`ebay_task_failed task=${attempt.task.taskId} code=${error.code || ''} error=${error.message}`);
      await store.finish(lease, {
        error: String(error.message || error).slice(0, 2048),
        // bad keys or a bad filter fail the same way next time; a network or eBay hiccup may not
        retryable: error.retryable !== false && !['auth_failed', 'missing_credentials', 'invalid_filter', 'invalid_config'].includes(error.code),
        worker,
      }).catch((finishError) => log(`ebay_task_finish_failed task=${attempt.task.taskId} error=${finishError.message}`));
    } finally {
      clearInterval(renew);
    }
  }

  async function loop() {
    while (!stopped) {
      try {
        const store = await getStore();
        const attempt = await store.claim({ sessionId, worker: { id: WORKER_ID }, hosts: [host], leaseMs });
        if (attempt) {
          host.health = { state: 'busy' };
          await runOne(store, attempt);
          host.health = { state: 'idle' };
        } else {
          await store.waitForWork(idleWaitMs);
        }
      } catch (error) {
        host.health = { state: 'idle' };
        log(`ebay_worker_error error=${error.message}`);
        await pause(errorPauseMs);
      }
    }
  }

  running = loop();
  return {
    sessionId,
    async stop() {
      stopped = true;
      const store = await Promise.resolve(getStore()).catch(() => null);
      store?.wake?.();
      await running;
    },
  };
}

module.exports = {
  EBAY_TASK_KINDS,
  EBAY_LISTING_ID,
  EBAY_ITEM_URL,
  EBAY_MAX_ITEMS,
  isEbayStrategy,
  buildEbayTask,
  ebayWalkKeyword,
  ebayWalkCandidates,
  runEbayTask,
  ebayDetailRecord,
  startEbayTaskWorker,
};
