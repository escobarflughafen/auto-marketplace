'use strict';

const { cleanText } = require('./marketplace-utils');
const { FACEBOOK_DEFAULT_AREA, normalizeFacebookArea } = require('./marketplace-facebook-areas');

const DEFAULT_RANDOM_WALKS_BETWEEN_SEEDS = 1;
const MAX_RANDOM_WALKS_BETWEEN_SEEDS = 20;
const MAX_SEED_QUERIES = 50;
const MAX_RANDOM_WALK_CANDIDATES = 100;
const MIN_BAG_KEYWORD_LENGTH = 5;
const MAX_BAG_KEYWORD_LENGTH = 80;

function normalizeKeywordText(value) {
  return cleanText(String(value ?? '')).slice(0, 300);
}

function parseSeedQueries(raw) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw ?? '').split(/[\r\n,;]+/g);
  const seen = new Set();
  const seeds = [];
  for (const entry of list) {
    const keyword = normalizeKeywordText(entry);
    if (!keyword) continue;
    const key = keyword.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    seeds.push(keyword);
    if (seeds.length >= MAX_SEED_QUERIES) break;
  }
  return seeds;
}

function parseRandomWalksBetweenSeeds(raw, fallback = DEFAULT_RANDOM_WALKS_BETWEEN_SEEDS) {
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_RANDOM_WALKS_BETWEEN_SEEDS) {
    throw Object.assign(
      new Error(`Random walks between seeds must be an integer between 0 and ${MAX_RANDOM_WALKS_BETWEEN_SEEDS}.`),
      { statusCode: 400, code: 'invalid_workflow_args' },
    );
  }
  return value;
}

function isPriceLine(line) {
  return /^(?:[A-Z]{1,3}\s?)?[$€£¥₩]\s?[\d,]+(?:\.\d{2})?$/.test(line) || /^(?:free|免费)$/i.test(line);
}

function isFreshnessLine(line) {
  return /^(?:just listed|new listing|today|yesterday|刚刚上架|刚刚发布|listed .* ago)$/i.test(line);
}

function pickCardTitle(lines) {
  const preferred = lines.find((line) => !isPriceLine(line) && !isFreshnessLine(line));
  return preferred || lines[0] || '';
}

function cleanExplorerTitle(value) {
  let keyword = normalizeKeywordText(value);
  if (!keyword) return '';

  keyword = keyword
    .replace(/^未读\s*/i, '')
    .replace(/\s+上架了[，,].*$/i, '')
    .replace(/\s+[·•]\s*(?:附近|降价|.*项收藏).*$/i, '')
    .replace(/\s+\d+\s*(?:项收藏|人收藏).*$/i, '')
    .trim();

  if (!keyword || isPriceLine(keyword) || isFreshnessLine(keyword)) return '';
  if (keyword.includes('|')) {
    keyword = normalizeKeywordText(pickCardTitle(keyword.split('|').map((part) => part.trim()).filter(Boolean)));
  }
  if (/上架了|价格[:：]|附近|降价|项收藏|人收藏/.test(keyword)) return '';
  if ((keyword.match(/[，。]/g) || []).length > 1) return '';
  if (keyword.length < MIN_BAG_KEYWORD_LENGTH || keyword.length > MAX_BAG_KEYWORD_LENGTH) return '';
  return keyword;
}

function extractRandomWalkCandidates(observations = [], { limit = MAX_RANDOM_WALK_CANDIDATES } = {}) {
  const seen = new Set();
  const candidates = [];
  for (const obs of observations) {
    const cleaned = cleanExplorerTitle(obs?.title || obs?.cardTitle || obs?.text || obs?.cardText || '');
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(cleaned);
    if (candidates.length >= limit) break;
  }
  return candidates;
}

function buildFacebookExploreAdapterArgs({ query, area = '', radiusKm = null, maxItems = 60 }) {
  // every search names its area: a plain Marketplace search shows San Francisco
  const target = { keyword: query, area: area || FACEBOOK_DEFAULT_AREA };
  if (radiusKm) target.radiusKm = radiusKm;
  return [
    '--keyword-targets', JSON.stringify([target]),
    '--max-items', String(maxItems),
    '--max-runtime-seconds', '300',
  ];
}

function parseExplorerState(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return { ...raw };
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function pickRandomItem(items, rng = Math.random) {
  if (!items.length) return null;
  const raw = Number(rng());
  const clamped = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0;
  return items[Math.floor(clamped * items.length)];
}

// Stop reasons that mean the browser cannot go on (signed out, a challenge, blocked):
// the rest of the cycle would fail the same way.
const BLOCKING_STOP_REASONS = new Set(['auth_required', 'no_results_signed_out', 'challenge', 'access_blocked', 'browser_crashed']);
const MAX_CYCLE_OBSERVATIONS = 2000;

function isBlockingRoundError(error) {
  return Boolean(error?.stopsRun)
    || String(error?.collectorStopReason || '').split(',').some((reason) => BLOCKING_STOP_REASONS.has(reason.trim()));
}

// One explore run, in one browser session: each seed in turn, and after each seed its
// random walks, every walk searching a title from the previous search's results, until
// the last seed (and its walks) has been searched.
//   runRound(query) -> observations of that search ({ listingId, title, ... })
//   shouldStop() -> true to end the run before its next search (the worker is stopping)
//   candidatesFrom(observations) -> the next searches a walk may pick (default: cleaned card
//     titles; eBay passes shortened titles, see marketplace-ebay-tasks.js)
// -> { observations (distinct listings, each with the query, querySource and round that
//    first found it), rounds (one line per search), stopReason }
async function runExploreCycle({
  seedQueries = [],
  randomWalksBetweenSeeds = DEFAULT_RANDOM_WALKS_BETWEEN_SEEDS,
  runRound,
  rng = Math.random,
  maxObservations = MAX_CYCLE_OBSERVATIONS,
  shouldStop = () => false,
  candidatesFrom = extractRandomWalkCandidates,
  log = () => {},
}) {
  const seeds = parseSeedQueries(seedQueries);
  if (!seeds.length) throw new Error('Explore requires at least one seed keyword.');
  if (typeof runRound !== 'function') throw new Error('runExploreCycle requires runRound(query).');
  const walks = Number.isInteger(randomWalksBetweenSeeds)
    ? Math.min(MAX_RANDOM_WALKS_BETWEEN_SEEDS, Math.max(0, randomWalksBetweenSeeds))
    : DEFAULT_RANDOM_WALKS_BETWEEN_SEEDS;
  const observations = [];
  const seen = new Set();
  const visited = new Set();
  const rounds = [];
  let lastError = null;
  let stopReason = 'completed';

  async function search(query, querySource, seedIndex) {
    const round = rounds.length + 1;
    visited.add(query.toLowerCase());
    let found;
    try {
      found = await runRound(query, { round, querySource, seedIndex });
    } catch (error) {
      lastError = error;
      rounds.push({ round, query, querySource, seedIndex, count: 0, error: String(error?.message || error).slice(0, 300) });
      log(`explore_round_failed round=${round} query_source=${querySource} error=${error?.message || error}`);
      if (isBlockingRoundError(error)) throw error;
      return null;
    }
    let added = 0;
    for (const observation of found || []) {
      if (!observation?.listingId || seen.has(observation.listingId)) continue;
      if (observations.length >= maxObservations) break;
      seen.add(observation.listingId);
      observations.push({ ...observation, query: observation.query || query, querySource, round });
      added += 1;
    }
    rounds.push({ round, query, querySource, seedIndex, count: (found || []).length, added });
    return found || [];
  }

  try {
    cycle: for (let seedIndex = 0; seedIndex < seeds.length; seedIndex += 1) {
      if (observations.length >= maxObservations) { stopReason = 'observation_cap'; break; }
      if (shouldStop()) { stopReason = 'stopped'; break; }
      const seedResults = await search(seeds[seedIndex], seeds.length > 1 ? 'seed_round_robin' : 'seed', seedIndex);
      let candidates = seedResults ? candidatesFrom(seedResults) : [];
      for (let walk = 0; walk < walks; walk += 1) {
        if (observations.length >= maxObservations) { stopReason = 'observation_cap'; break cycle; }
        if (shouldStop()) { stopReason = 'stopped'; break cycle; }
        const next = pickRandomItem(candidates.filter((item) => !visited.has(item.toLowerCase())), rng);
        if (!next) break;
        const walkResults = await search(next, 'round_random_walk', seedIndex);
        const fresh = walkResults ? candidatesFrom(walkResults) : [];
        // the walk goes on from what this search found; a search that found nothing
        // leaves the walk on the previous results
        if (fresh.length) candidates = fresh;
      }
    }
  } catch (error) {
    // a blocked browser ends the cycle; what was found before it still counts
    if (!observations.length) throw error;
    stopReason = error.collectorStopReason || 'blocked';
    return { observations, rounds, stopReason, blocked: true, error: String(error?.message || error) };
  }
  if (!rounds.some((round) => !round.error) && lastError) throw lastError;
  return { observations, rounds, stopReason };
}

module.exports = {
  DEFAULT_RANDOM_WALKS_BETWEEN_SEEDS,
  MAX_RANDOM_WALKS_BETWEEN_SEEDS,
  MAX_SEED_QUERIES,
  parseSeedQueries,
  normalizeFacebookArea,
  parseRandomWalksBetweenSeeds,
  cleanExplorerTitle,
  extractRandomWalkCandidates,
  buildFacebookExploreAdapterArgs,
  parseExplorerState,
  MAX_CYCLE_OBSERVATIONS,
  runExploreCycle,
};
