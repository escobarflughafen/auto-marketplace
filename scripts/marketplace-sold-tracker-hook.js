'use strict';

// Sold & price-drop tracking hook plugin for createTaskHookRegistry.
//
// Implements:
//  1. Decaying re-check cadence (24h -> 3d -> 7d -> stop after 45d; 12h for pending_sale;
//     never for terminal sold / removed).
//  2. Confirmed sold / pending_sale / removed transition recording with last_active_price
//     and days_on_market preserved in listing_events + homepage_listings lifecycle columns.
//  3. Zero-cost absence detection after search/explore batches: previously-seen active
//     listings missing from fresh search results are marked due for re-check (and
//     optionally auto-queued within a daily budget).
//  4. Scheduled `resolve_query` (`RQ-`) hook support for `scope: 'recheck'`.

const crypto = require('node:crypto');

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const TERMINAL_STATUSES = new Set(['sold', 'removed']);
const RECHECKABLE_STATUSES = new Set(['done', 'pending_sale']);
const SEARCH_STRATEGIES = new Set(['goofish_search', 'facebook_search', 'facebook_explore']);

function parseMs(value) {
  if (!value) return NaN;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : NaN;
}

function cardTextPrice(cardText) {
  const first = String(cardText || '').split('|')[0].trim();
  return /\d/.test(first) && /[$€£¥₩]|free/i.test(first) && first.length <= 24 ? first : '';
}

// Decaying re-check schedule based on listing status and age since first_seen_at.
function computeNextRecheckAt({ status, firstSeenAt, now = Date.now(), maxAgeDays = 45 } = {}) {
  const normalized = String(status || '').trim().toLowerCase();
  if (TERMINAL_STATUSES.has(normalized)) return '';
  if (normalized === 'pending_sale') {
    return new Date(now + 12 * HOUR_MS).toISOString();
  }
  if (normalized !== 'done') return '';
  const firstMs = parseMs(firstSeenAt);
  const ageDays = Number.isFinite(firstMs) ? Math.max(0, (now - firstMs) / DAY_MS) : 0;
  if (ageDays > maxAgeDays) return '';
  if (ageDays <= 3) return new Date(now + 24 * HOUR_MS).toISOString();
  if (ageDays <= 14) return new Date(now + 3 * DAY_MS).toISOString();
  return new Date(now + 7 * DAY_MS).toISOString();
}

// Computes sold / pending_sale / removed transition metadata.
function extractSoldTransition({ previousListing = null, nextStatus = '', content = {}, now = Date.now() } = {}) {
  const next = String(nextStatus || '').trim().toLowerCase();
  const prev = String(previousListing?.detail_status || '').trim().toLowerCase();
  const isInactiveNext = TERMINAL_STATUSES.has(next) || next === 'pending_sale';
  const changedToInactive = isInactiveNext && prev !== next;
  const prevActivePrice = String(
    previousListing?.last_active_price
    || previousListing?.detail_price
    || cardTextPrice(previousListing?.card_text)
    || '',
  ).trim();
  const currentPrice = String(content?.price || '').trim();
  const lastActivePrice = isInactiveNext
    ? (prevActivePrice || currentPrice)
    : (currentPrice || prevActivePrice);
  const existingSoldAt = String(previousListing?.sold_detected_at || '').trim();
  const soldDetectedAt = (next === 'sold' || next === 'pending_sale')
    ? (existingSoldAt || new Date(now).toISOString())
    : existingSoldAt;
  const firstMs = parseMs(previousListing?.first_seen_at);
  const soldMs = parseMs(soldDetectedAt);
  const daysOnMarket = Number.isFinite(firstMs) && Number.isFinite(soldMs)
    ? Math.max(0, Math.round(((soldMs - firstMs) / DAY_MS) * 10) / 10)
    : null;
  return {
    previousStatus: prev || 'unknown',
    nextStatus: next || 'unknown',
    changedToInactive,
    isTerminal: TERMINAL_STATUSES.has(next),
    lastActivePrice,
    soldDetectedAt,
    daysOnMarket,
  };
}

// Pure absence detector: active listings previously seen for the same query that
// did not appear in the fresh batch of observations.
function detectAbsentListingIds({
  activeRows = [],
  observedIds = [],
  now = Date.now(),
  absenceGraceMs = HOUR_MS,
  recheckCooldownMs = 12 * HOUR_MS,
  maxAgeDays = 45,
} = {}) {
  const seenNow = new Set(observedIds);
  const absent = [];
  for (const row of activeRows) {
    const id = String(row?.listing_id || '').trim();
    if (!id || seenNow.has(id)) continue;
    const status = String(row?.detail_status || '').trim().toLowerCase();
    if (!RECHECKABLE_STATUSES.has(status)) continue;
    const lastSeenMs = parseMs(row.last_seen_at);
    if (Number.isFinite(lastSeenMs) && (now - lastSeenMs) < absenceGraceMs) continue;
    const completedMs = parseMs(row.detail_completed_at);
    if (Number.isFinite(completedMs) && (now - completedMs) < recheckCooldownMs) continue;
    const firstMs = parseMs(row.first_seen_at);
    if (Number.isFinite(firstMs) && (now - firstMs) > maxAgeDays * DAY_MS) continue;
    absent.push(id);
  }
  return absent;
}

// Pure selector for scheduled `scope: 'recheck'` queries: returns listings whose
// next_recheck_at is due (or never scheduled and still within maxAgeDays),
// ordered most-overdue first.
function selectDueRecheckListingIds({ rows = [], now = Date.now(), limit = 50, maxAgeDays = 45 } = {}) {
  const due = [];
  for (const row of rows) {
    const id = String(row?.listing_id || '').trim();
    if (!id) continue;
    const status = String(row?.detail_status || '').trim().toLowerCase();
    if (!RECHECKABLE_STATUSES.has(status)) continue;
    const firstMs = parseMs(row.first_seen_at);
    if (Number.isFinite(firstMs) && (now - firstMs) > maxAgeDays * DAY_MS) continue;
    const nextMs = parseMs(row.next_recheck_at);
    if (Number.isFinite(nextMs)) {
      if (nextMs <= now) due.push({ id, sortMs: nextMs });
    } else {
      // Never had a recheck timestamp: treat as due if resolved at least 24h ago.
      const completedMs = parseMs(row.detail_completed_at);
      if (!Number.isFinite(completedMs) || (now - completedMs) >= 24 * HOUR_MS) {
        due.push({ id, sortMs: Number.isFinite(completedMs) ? completedMs : 0 });
      }
    }
  }
  due.sort((a, b) => a.sortMs - b.sortMs);
  return due.slice(0, Math.max(0, limit)).map((entry) => entry.id);
}

// Default DB adapter supporting both better-sqlite3 and pg.Pool.
function createDefaultDbAdapter() {
  const migratedPools = new WeakSet();
  async function ensurePostgresColumns(pool) {
    if (!pool || migratedPools.has(pool)) return;
    await pool.query(`
      ALTER TABLE homepage_listings
        ADD COLUMN IF NOT EXISTS next_recheck_at TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS sold_detected_at TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS last_active_price TEXT NOT NULL DEFAULT ''
    `);
    migratedPools.add(pool);
  }

  async function updateLifecycleFields({ db, postgres, listingId, nextRecheckAt, soldDetectedAt, lastActivePrice }) {
    if (!db || !listingId) return;
    if (postgres && db.pool) {
      await ensurePostgresColumns(db.pool);
      await db.pool.query(
        `UPDATE homepage_listings
         SET next_recheck_at = $1,
             sold_detected_at = COALESCE(NULLIF($2, ''), sold_detected_at),
             last_active_price = COALESCE(NULLIF($3, ''), last_active_price)
         WHERE listing_id = $4`,
        [nextRecheckAt || '', soldDetectedAt || '', lastActivePrice || '', listingId],
      );
      return;
    }
    db.prepare(
      `UPDATE homepage_listings
       SET next_recheck_at = ?,
           sold_detected_at = CASE WHEN ? != '' THEN ? ELSE sold_detected_at END,
           last_active_price = CASE WHEN ? != '' THEN ? ELSE last_active_price END
       WHERE listing_id = ?`,
    ).run(
      nextRecheckAt || '',
      soldDetectedAt || '',
      soldDetectedAt || '',
      lastActivePrice || '',
      lastActivePrice || '',
      listingId,
    );
  }

  async function markDueForRecheck({ db, postgres, listingIds, dueAt }) {
    if (!db || !listingIds.length) return;
    if (postgres && db.pool) {
      await ensurePostgresColumns(db.pool);
      await db.pool.query(
        `UPDATE homepage_listings
         SET next_recheck_at = $1
         WHERE listing_id = ANY($2::text[])
           AND detail_status IN ('done', 'pending_sale')`,
        [dueAt, listingIds],
      );
      return;
    }
    const placeholders = listingIds.map(() => '?').join(', ');
    db.prepare(
      `UPDATE homepage_listings
       SET next_recheck_at = ?
       WHERE listing_id IN (${placeholders})
         AND detail_status IN ('done', 'pending_sale')`,
    ).run(dueAt, ...listingIds);
  }

  async function listActiveByQuery({ db, postgres, source, query, limit = 250 }) {
    if (!db || !source || !query) return [];
    if (postgres && db.pool) {
      await ensurePostgresColumns(db.pool);
      const { rows } = await db.pool.query(
        `SELECT listing_id, detail_status, first_seen_at, last_seen_at, detail_completed_at, next_recheck_at
         FROM homepage_listings
         WHERE source = $1 AND lower(source_keyword) = lower($2)
           AND detail_status IN ('done', 'pending_sale')
         ORDER BY last_seen_at DESC
         LIMIT $3`,
        [source, query, limit],
      );
      return rows;
    }
    return db.prepare(
      `SELECT listing_id, detail_status, first_seen_at, last_seen_at, detail_completed_at, next_recheck_at
       FROM homepage_listings
       WHERE source = ? AND lower(source_keyword) = lower(?)
         AND detail_status IN ('done', 'pending_sale')
       ORDER BY last_seen_at DESC
       LIMIT ?`,
    ).all(source, query, limit);
  }

  async function listLifecycleRowsByIds({ db, postgres, listingIds }) {
    if (!db || !listingIds.length) return [];
    if (postgres && db.pool) {
      await ensurePostgresColumns(db.pool);
      const { rows } = await db.pool.query(
        `SELECT listing_id, detail_status, first_seen_at, last_seen_at, detail_completed_at, next_recheck_at
         FROM homepage_listings
         WHERE listing_id = ANY($1::text[])`,
        [listingIds],
      );
      return rows;
    }
    const placeholders = listingIds.map(() => '?').join(', ');
    return db.prepare(
      `SELECT listing_id, detail_status, first_seen_at, last_seen_at, detail_completed_at, next_recheck_at
       FROM homepage_listings
       WHERE listing_id IN (${placeholders})`,
    ).all(...listingIds);
  }

  async function appendTransitionEvent({ db, postgres, event }) {
    if (!db) return;
    if (postgres && db.stores?.workerEvents?.appendListingEvent) {
      await db.stores.workerEvents.appendListingEvent(event);
      return;
    }
    const { appendListingEvent } = require('./marketplace-homepage-db');
    appendListingEvent(db, event);
  }

  return {
    updateLifecycleFields,
    markDueForRecheck,
    listActiveByQuery,
    listLifecycleRowsByIds,
    appendTransitionEvent,
  };
}

function createSoldTrackerHook({
  clock = Date.now,
  dailyRecheckBudget = Number(process.env.MARKETPLACE_SOLD_RECHECK_DAILY_BUDGET || 40),
  minObservedForAbsence = 3,
  absenceGraceMs = HOUR_MS,
  recheckCooldownMs = 12 * HOUR_MS,
  maxAgeDays = 45,
  autoQueueAbsenceRechecks = process.env.MARKETPLACE_SOLD_AUTO_RECHECK_ABSENT !== '0',
  dbAdapter = createDefaultDbAdapter(),
} = {}) {
  let budgetDayKey = '';
  let budgetUsedToday = 0;

  function remainingBudget(now) {
    const key = new Date(now).toISOString().slice(0, 10);
    if (key !== budgetDayKey) {
      budgetDayKey = key;
      budgetUsedToday = 0;
    }
    return Math.max(0, dailyRecheckBudget - budgetUsedToday);
  }

  function consumeBudget(count, now) {
    remainingBudget(now);
    budgetUsedToday += Math.max(0, count);
  }

  return {
    name: 'sold-tracker',

    async afterListingResolved({
      db,
      postgres = false,
      task,
      attempt,
      worker,
      listingId,
      previousListing = null,
      nextStatus = 'done',
      content = {},
    }) {
      const now = clock();
      const transition = extractSoldTransition({ previousListing, nextStatus, content, now });
      const nextRecheckAt = computeNextRecheckAt({
        status: nextStatus,
        firstSeenAt: previousListing?.first_seen_at,
        now,
        maxAgeDays,
      });
      await dbAdapter.updateLifecycleFields({
        db,
        postgres,
        listingId,
        nextRecheckAt,
        soldDetectedAt: transition.soldDetectedAt,
        lastActivePrice: transition.lastActivePrice,
      });
      if (transition.changedToInactive) {
        await dbAdapter.appendTransitionEvent({
          db,
          postgres,
          event: {
            eventId: `${attempt?.leaseId || crypto.randomUUID()}:${listingId}:status_transition`,
            workflowRunId: task?.taskId || '',
            listingId,
            eventType: 'listing_status_transition',
            eventAt: new Date(now).toISOString(),
            workerId: worker?.worker_id || '',
            status: transition.nextStatus,
            content: {
              hook: 'sold-tracker',
              previousStatus: transition.previousStatus,
              nextStatus: transition.nextStatus,
              lastActivePrice: transition.lastActivePrice,
              soldDetectedAt: transition.soldDetectedAt,
              daysOnMarket: transition.daysOnMarket,
              reason: String(content?.availabilityReason || transition.nextStatus),
            },
          },
        });
      }
      return { nextRecheckAt, transition };
    },

    async afterListingResolveFailed({
      db,
      postgres = false,
      task,
      attempt,
      worker,
      listingId,
      previousListing = null,
      errorCode = '',
      willRetry = false,
    }) {
      if (willRetry || errorCode !== 'LISTING_UNAVAILABLE') return { handled: false };
      const now = clock();
      const transition = extractSoldTransition({
        previousListing,
        nextStatus: 'removed',
        content: {},
        now,
      });
      await dbAdapter.updateLifecycleFields({
        db,
        postgres,
        listingId,
        nextRecheckAt: '',
        soldDetectedAt: '',
        lastActivePrice: transition.lastActivePrice,
      });
      if (transition.changedToInactive) {
        await dbAdapter.appendTransitionEvent({
          db,
          postgres,
          event: {
            eventId: `${attempt?.leaseId || crypto.randomUUID()}:${listingId}:unavailable_removed`,
            workflowRunId: task?.taskId || '',
            listingId,
            eventType: 'listing_status_transition',
            eventAt: new Date(now).toISOString(),
            workerId: worker?.worker_id || '',
            status: 'removed',
            content: {
              hook: 'sold-tracker',
              previousStatus: transition.previousStatus,
              nextStatus: 'removed',
              lastActivePrice: transition.lastActivePrice,
              daysOnMarket: transition.daysOnMarket,
              reason: 'listing_unavailable',
            },
          },
        });
      }
      return { handled: true, transition };
    },

    async afterCollectBatch({
      db,
      postgres = false,
      strategy = '',
      source = '',
      query = '',
      observedIds = [],
      submitResolveTasks,
    }) {
      const normalizedQuery = String(query || '').trim();
      if (!SEARCH_STRATEGIES.has(strategy) || !normalizedQuery || observedIds.length < minObservedForAbsence) {
        return { absentIds: [], queued: 0 };
      }
      const now = clock();
      const activeRows = await dbAdapter.listActiveByQuery({ db, postgres, source, query: normalizedQuery });
      const absentIds = detectAbsentListingIds({
        activeRows,
        observedIds,
        now,
        absenceGraceMs,
        recheckCooldownMs,
        maxAgeDays,
      });
      if (!absentIds.length) return { absentIds: [], queued: 0 };
      await dbAdapter.markDueForRecheck({ db, postgres, listingIds: absentIds, dueAt: new Date(now).toISOString() });
      let queued = 0;
      if (autoQueueAbsenceRechecks && typeof submitResolveTasks === 'function') {
        const budget = remainingBudget(now);
        const toQueue = absentIds.slice(0, budget);
        if (toQueue.length) {
          const groupLabel = `Sold check (absent): ${normalizedQuery.slice(0, 80)}`;
          const result = await submitResolveTasks(toQueue, { force: true, batch: groupLabel, groupLabel, origin: { kind: 'hook', hook: 'sold-tracker', label: 'Sold tracker: absent from fresh results' } });
          queued = Number(result?.listingCount || toQueue.length);
          consumeBudget(queued, now);
        }
      }
      return { absentIds, queued };
    },

    async beforeResolveQuerySchedule({ db, postgres = false, payload = {}, limit = 50, state = {} }) {
      const scope = String(payload?.scope || '').trim().toLowerCase();
      if (scope !== 'recheck') return null;
      const now = clock();
      const budget = remainingBudget(now);
      const effectiveLimit = Math.min(Math.max(0, Number(limit) || 50), budget);
      if (effectiveLimit <= 0) {
        return { candidateIds: [], force: true };
      }
      const candidateIds = Array.isArray(state.candidateIds) ? state.candidateIds : [];
      if (!candidateIds.length) return { candidateIds: [], force: true };
      const rows = await dbAdapter.listLifecycleRowsByIds({ db, postgres, listingIds: candidateIds });
      const dueIds = selectDueRecheckListingIds({ rows, now, limit: effectiveLimit, maxAgeDays });
      consumeBudget(dueIds.length, now);
      const queryText = String(payload?.query || '').trim();
      return {
        candidateIds: dueIds,
        force: true,
        groupLabel: String(
          payload?.workflowLabel
          || (queryText ? `Sold recheck: ${queryText.slice(0, 60)}` : `Sold recheck (${dueIds.length})`),
        ).slice(0, 120),
      };
    },
  };
}

module.exports = {
  TERMINAL_STATUSES,
  RECHECKABLE_STATUSES,
  computeNextRecheckAt,
  extractSoldTransition,
  detectAbsentListingIds,
  selectDueRecheckListingIds,
  createSoldTrackerHook,
};
