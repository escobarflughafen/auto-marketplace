'use strict';

const { cleanText, getKnownMarketplaceAreaFromLocation } = require('./marketplace-utils');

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

function normalizeFacebookArea(raw) {
  const text = cleanText(String(raw ?? '')).slice(0, 100);
  if (!text) return '';
  const known = getKnownMarketplaceAreaFromLocation(text);
  if (known) return known;
  const slug = text.toLowerCase().replace(/\s+/g, '');
  if (!/^[a-z0-9-]+$/.test(slug)) {
    throw Object.assign(
      new Error('Area must be a known city name or Marketplace area slug (letters, numbers, hyphens).'),
      { statusCode: 400, code: 'invalid_workflow_args' },
    );
  }
  return slug;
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

function buildFacebookExploreAdapterArgs({ query, area = '', maxItems = 60 }) {
  const target = { keyword: query };
  if (area) {
    target.area = area;
    target.location = area;
  }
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

function chooseNextExploreRound({
  seedQueries = [],
  randomWalksBetweenSeeds = DEFAULT_RANDOM_WALKS_BETWEEN_SEEDS,
  state = {},
  bagKeyword = '',
  rng = Math.random,
}) {
  const seeds = parseSeedQueries(seedQueries);
  if (!seeds.length) {
    throw new Error('Facebook explore requires at least one seed keyword.');
  }
  const current = parseExplorerState(state);
  const roundNumber = (Number.isInteger(current.roundNumber) ? current.roundNumber : 0) + 1;
  const seedIndex = Number.isInteger(current.seedIndex) && current.seedIndex >= 0 ? current.seedIndex : 0;
  const walksLeft = Number.isInteger(current.randomWalksRemaining) && current.randomWalksRemaining > 0
    ? current.randomWalksRemaining
    : 0;
  const lastQueryKey = normalizeKeywordText(current.lastQuery || '').toLowerCase();
  const rawCandidates = Array.isArray(current.randomWalkCandidates)
    ? current.randomWalkCandidates.map((item) => normalizeKeywordText(item)).filter(Boolean)
    : [];

  if (walksLeft > 0) {
    const distinctCandidates = rawCandidates.filter((item) => item.toLowerCase() !== lastQueryKey);
    const pool = distinctCandidates.length ? distinctCandidates : rawCandidates;
    const candidate = pickRandomItem(pool, rng);
    if (candidate) {
      const nextWalks = walksLeft - 1;
      return {
        query: candidate,
        querySource: 'round_random_walk',
        roundNumber,
        nextState: {
          ...current,
          roundNumber,
          seedIndex,
          randomWalksRemaining: nextWalks,
          lastQuery: candidate,
          lastQuerySource: 'round_random_walk',
        },
      };
    }

    const fallback = normalizeKeywordText(bagKeyword);
    if (fallback) {
      const nextWalks = walksLeft - 1;
      return {
        query: fallback,
        querySource: 'round_random_walk_bag_fallback',
        roundNumber,
        nextState: {
          ...current,
          roundNumber,
          seedIndex,
          randomWalksRemaining: nextWalks,
          lastQuery: fallback,
          lastQuerySource: 'round_random_walk_bag_fallback',
        },
      };
    }
  }

  const normalizedSeedIndex = seedIndex % seeds.length;
  const query = seeds[normalizedSeedIndex];
  const nextSeedIndex = (normalizedSeedIndex + 1) % seeds.length;
  const nextWalks = Math.max(0, Number.isInteger(randomWalksBetweenSeeds) ? randomWalksBetweenSeeds : 0);
  const querySource = seeds.length > 1 ? 'seed_round_robin' : 'seed';
  return {
    query,
    querySource,
    roundNumber,
    nextState: {
      ...current,
      roundNumber,
      seedIndex: nextSeedIndex,
      randomWalksRemaining: nextWalks,
      lastQuery: query,
      lastQuerySource: querySource,
    },
  };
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
  chooseNextExploreRound,
};
