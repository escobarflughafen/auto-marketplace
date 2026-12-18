'use strict';

// The watchlist: listings a person is following. Each one is re-checked on its own adaptive
// schedule (a resolve of the listing, queued by the server's watchlist timer), and every check
// is compared with the last one: a price drop or rise, reaching the target price, pending sale,
// sold, removed, back on sale. Those are kept as events and counted as unseen until looked at.
//
// The schedule: a first check soon after adding; 2h after a change; 3h while pending sale or
// near the target; otherwise each quiet check doubles the wait, 6h up to 48h. Sold, removed,
// or the person marking it bought or passed ends the checking.
//
// The checks run through the Tasks page's own machinery: a repeating "resolve query" schedule
// with the scope `watchlist` (made when the first listing is watched) asks, each time it comes
// round, which watched listings are due (beforeResolveQuerySchedule below), and those become
// ordinary forced resolve tasks under that schedule. Unlike a query schedule its listings are
// not a search: the schedule's interval is only how often it asks, each listing keeps its own
// rhythm, and a round with nothing due leaves no task behind. eBay listings have no browser
// resolver, so they are not checked on their own.
//
// Self-contained store (CLAUDE.md): it owns its two tables for SQLite (node:sqlite) and
// PostgreSQL (db.pool), and reads homepage_listings for the listing it follows.

const crypto = require('node:crypto');

const HOUR_S = 3600;
const MIN_INTERVAL_S = 6 * HOUR_S;
const MAX_INTERVAL_S = 48 * HOUR_S;
const AFTER_CHANGE_S = 2 * HOUR_S;
const WATCHFUL_S = 3 * HOUR_S;
const FRESH_RESOLVE_MS = 24 * HOUR_S * 1000;
const USER_STATUSES = Object.freeze(['watching', 'contacted', 'offered', 'bought', 'passed']);
const ACTIVE_USER_STATUSES = new Set(['watching', 'contacted', 'offered']);
const ENDED_LISTING_STATUSES = new Set(['sold', 'removed']);
const WATCHLIST_SCOPE = 'watchlist';
const SCHEDULE_DEFAULTS = Object.freeze({ intervalMs: 15 * 60_000, maxItems: 20, label: 'Watchlist checks' });
// a listing a browser worker can re-check (eBay listings come through eBay's API instead)
const autoChecked = (listingId) => !String(listingId || '').startsWith('ebay:');

// "CA$ 1,234" -> 1234; "刚刚上架" (just listed) or "" -> null
function priceAmount(text) {
  const value = String(text || '');
  if (!/\d/.test(value)) return null;
  const match = value.replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
  const amount = match ? Number(match[1]) : NaN;
  return Number.isFinite(amount) ? amount : null;
}

function cardPrice(cardText) {
  const first = String(cardText || '').split('|')[0].trim();
  return /\d/.test(first) && first.length <= 24 ? first : '';
}

// What changed between the last check and this one -> [{ kind, from, to, detail }]
function diffCheck(previous = {}, current = {}, { targetPrice = null } = {}) {
  const events = [];
  const before = String(previous.status || '').toLowerCase();
  const after = String(current.status || '').toLowerCase();
  if (after !== before) {
    if (after === 'sold' || after === 'removed' || after === 'pending_sale') {
      events.push({ kind: after, from: before, to: after });
    } else if (after === 'done' && (before === 'pending_sale' || before === 'sold')) {
      events.push({ kind: 'back_on_sale', from: before, to: after });
    }
  }
  const was = previous.amount;
  const now = current.amount;
  if (Number.isFinite(was) && Number.isFinite(now) && now !== was && !ENDED_LISTING_STATUSES.has(after)) {
    // from free (0) there is no percentage
    const pct = was > 0 ? Math.round(((now - was) / was) * 1000) / 10 : null;
    events.push({ kind: now < was ? 'price_drop' : 'price_up', from: previous.price, to: current.price, detail: pct === null ? '' : `${pct > 0 ? '+' : ''}${pct}%` });
  }
  const target = Number(targetPrice);
  if (Number.isFinite(target) && target > 0 && Number.isFinite(now) && now <= target
    && !(Number.isFinite(was) && was <= target) && !ENDED_LISTING_STATUSES.has(after)) {
    events.push({ kind: 'at_target', from: previous.price, to: current.price, detail: `target ${target}` });
  }
  return events;
}

// When to look next -> { intervalS, nextCheckAt ('' when checking ends), ended }
function planNextCheck({ now = Date.now(), listingStatus = '', userStatus = 'watching', intervalS = 0, changed = false, amount = null, targetPrice = null } = {}) {
  const status = String(listingStatus || '').toLowerCase();
  if (!ACTIVE_USER_STATUSES.has(userStatus) || ENDED_LISTING_STATUSES.has(status)) {
    return { intervalS: intervalS || MIN_INTERVAL_S, nextCheckAt: '', ended: true };
  }
  let next;
  if (changed) next = AFTER_CHANGE_S;
  else next = Math.min(MAX_INTERVAL_S, Math.max(MIN_INTERVAL_S, (intervalS || MIN_INTERVAL_S / 2) * 2));
  if (status === 'pending_sale') next = Math.min(next, WATCHFUL_S);
  const target = Number(targetPrice);
  if (Number.isFinite(target) && target > 0 && Number.isFinite(amount) && amount <= target * 1.1) next = Math.min(next, WATCHFUL_S);
  return { intervalS: next, nextCheckAt: new Date(now + next * 1000).toISOString(), ended: false };
}

function normalizeTarget(value) {
  if (value === null || value === undefined || value === '') return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) throw Object.assign(new Error('The target price is a number, 0 or more.'), { statusCode: 400 });
  return amount;
}

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS watchlist_items (
    listing_id TEXT PRIMARY KEY,
    added_at TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'watching',
    target_price DOUBLE PRECISION,
    baseline_price TEXT NOT NULL DEFAULT '',
    baseline_amount DOUBLE PRECISION,
    last_price TEXT NOT NULL DEFAULT '',
    last_amount DOUBLE PRECISION,
    last_listing_status TEXT NOT NULL DEFAULT '',
    last_checked_at TEXT NOT NULL DEFAULT '',
    next_check_at TEXT NOT NULL DEFAULT '',
    interval_s INTEGER NOT NULL DEFAULT 21600,
    unseen INTEGER NOT NULL DEFAULT 0,
    ended_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_watchlist_items_next_check ON watchlist_items (next_check_at)',
  `CREATE TABLE IF NOT EXISTS watchlist_events (
    event_id TEXT PRIMARY KEY,
    listing_id TEXT NOT NULL,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    from_value TEXT NOT NULL DEFAULT '',
    to_value TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS idx_watchlist_events_listing ON watchlist_events (listing_id, at)',
];

const ITEM_COLUMNS = `w.listing_id, w.added_at, w.note, w.status, w.target_price, w.baseline_price, w.baseline_amount,
  w.last_price, w.last_amount, w.last_listing_status, w.last_checked_at, w.next_check_at, w.interval_s, w.unseen,
  w.ended_at, w.updated_at,
  COALESCE(NULLIF(l.detail_title, ''), l.card_title, '') AS title, COALESCE(l.href, '') AS href,
  COALESCE(l.detail_location, '') AS location, COALESCE(l.detail_status, '') AS listing_status,
  COALESCE(l.screenshot_path, '') AS screenshot_path`;

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeItem(row) {
  if (!row) return null;
  return {
    listingId: row.listing_id,
    title: row.title || '',
    href: row.href || '',
    location: row.location || '',
    // 'removed' is known only to the watchlist (a check found the listing gone; the listing row
    // keeps its last status), so it wins over the row's
    listingStatus: row.last_listing_status === 'removed' ? 'removed' : (row.listing_status || row.last_listing_status || ''),
    lastListingStatus: row.last_listing_status || '',
    addedAt: row.added_at,
    note: row.note || '',
    status: row.status,
    targetPrice: toNumber(row.target_price),
    baselinePrice: row.baseline_price || '',
    baselineAmount: toNumber(row.baseline_amount),
    price: row.last_price || '',
    amount: toNumber(row.last_amount),
    lastCheckedAt: row.last_checked_at || '',
    nextCheckAt: row.next_check_at || '',
    intervalS: Number(row.interval_s) || 0,
    unseen: Number(row.unseen) || 0,
    endedAt: row.ended_at || '',
    updatedAt: row.updated_at,
    autoChecked: autoChecked(row.listing_id),
  };
}

function normalizeEvent(row) {
  return { eventId: row.event_id, listingId: row.listing_id, at: row.at, kind: row.kind, from: row.from_value, to: row.to_value, detail: row.detail };
}

// db: a node:sqlite DatabaseSync, or the PostgreSQL runtime ({ pool }). clock: () => ms.
function createWatchlistStore(db, { clock = () => Date.now() } = {}) {
  const postgres = Boolean(db?.pool);
  let ready = null;

  // `?` placeholders, numbered for PostgreSQL
  function sqlFor(sql) {
    if (!postgres) return sql;
    let index = 0;
    return sql.replace(/\?/g, () => `$${(index += 1)}`);
  }
  async function all(sql, params = []) {
    if (postgres) return (await db.pool.query(sqlFor(sql), params)).rows;
    return db.prepare(sql).all(...params);
  }
  async function one(sql, params = []) {
    return (await all(sql, params))[0] || null;
  }
  async function run(sql, params = []) {
    if (postgres) return { changes: (await db.pool.query(sqlFor(sql), params)).rowCount || 0 };
    return { changes: db.prepare(sql).run(...params).changes || 0 };
  }
  function ensureSchema() {
    ready ||= (async () => {
      for (const statement of SCHEMA) {
        if (postgres) await db.pool.query(statement);
        else db.exec(statement);
      }
    })().catch((error) => {
      ready = null;
      throw error;
    });
    return ready;
  }
  const iso = (ms = clock()) => new Date(ms).toISOString();

  async function readListing(listingId) {
    const row = await one(`SELECT listing_id, detail_status, detail_price, card_text, detail_completed_at
      FROM homepage_listings WHERE listing_id = ?`, [listingId]);
    if (!row) return null;
    const price = row.detail_price || cardPrice(row.card_text);
    return { listingId: row.listing_id, status: row.detail_status || '', price, amount: priceAmount(price), resolvedAt: row.detail_completed_at || '' };
  }

  async function appendEvents(listingId, events, at) {
    for (const event of events) {
      await run(`INSERT INTO watchlist_events (event_id, listing_id, at, kind, from_value, to_value, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, [crypto.randomUUID(), listingId, at, event.kind, String(event.from ?? ''), String(event.to ?? ''), String(event.detail ?? '')]);
    }
  }

  async function get(listingId) {
    await ensureSchema();
    return normalizeItem(await one(`SELECT ${ITEM_COLUMNS} FROM watchlist_items w
      LEFT JOIN homepage_listings l ON l.listing_id = w.listing_id WHERE w.listing_id = ?`, [String(listingId || '')]));
  }

  return {
    postgres,
    ensureSchema,

    // the listings followed, the ones with unseen changes first, then the newest added
    async list() {
      await ensureSchema();
      const rows = await all(`SELECT ${ITEM_COLUMNS} FROM watchlist_items w
        LEFT JOIN homepage_listings l ON l.listing_id = w.listing_id
        ORDER BY CASE WHEN w.unseen > 0 THEN 0 ELSE 1 END, w.added_at DESC`);
      return rows.map(normalizeItem);
    },

    get,

    async watchedIds() {
      await ensureSchema();
      return (await all('SELECT listing_id FROM watchlist_items')).map((row) => row.listing_id);
    },

    async counts() {
      await ensureSchema();
      const row = await one(`SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN unseen > 0 THEN 1 ELSE 0 END), 0) AS changed
        FROM watchlist_items`);
      return { total: Number(row?.total) || 0, changed: Number(row?.changed) || 0 };
    },

    // Following a listing starts from what it is now. One resolved in the last day is checked
    // in 6h; an older one is checked as soon as the timer comes round.
    async add({ listingId, note = '', targetPrice = null } = {}) {
      await ensureSchema();
      const id = String(listingId || '').trim();
      if (!id) throw badRequest('Which listing? listingId is missing.');
      const listing = await readListing(id);
      if (!listing) throw Object.assign(new Error(`Unknown listing: ${id}`), { statusCode: 404 });
      const existing = await get(id);
      if (existing) return existing;
      const now = clock();
      const target = normalizeTarget(targetPrice);
      const fresh = Number.isFinite(Date.parse(listing.resolvedAt)) && now - Date.parse(listing.resolvedAt) < FRESH_RESOLVE_MS;
      const ended = ENDED_LISTING_STATUSES.has(listing.status.toLowerCase());
      const nextCheckAt = ended ? '' : (fresh ? iso(now + MIN_INTERVAL_S * 1000) : iso(now));
      await run(`INSERT INTO watchlist_items (listing_id, added_at, note, status, target_price, baseline_price, baseline_amount,
          last_price, last_amount, last_listing_status, last_checked_at, next_check_at, interval_s, unseen, ended_at, updated_at)
        VALUES (?, ?, ?, 'watching', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`, [
        id, iso(now), String(note || '').slice(0, 500), target, listing.price, listing.amount,
        listing.price, listing.amount, listing.status, fresh ? listing.resolvedAt : '', nextCheckAt, MIN_INTERVAL_S,
        ended ? iso(now) : '', iso(now),
      ]);
      await appendEvents(id, [{ kind: 'added', to: listing.price }], iso(now));
      return get(id);
    },

    // note, status (watching | contacted | offered | bought | passed), targetPrice
    async update(listingId, patch = {}) {
      await ensureSchema();
      const item = await get(listingId);
      if (!item) return null;
      const now = clock();
      const status = patch.status === undefined ? item.status : String(patch.status);
      if (!USER_STATUSES.includes(status)) throw badRequest(`The status is one of: ${USER_STATUSES.join(', ')}.`);
      const note = patch.note === undefined ? item.note : String(patch.note || '').slice(0, 500);
      const targetPrice = patch.targetPrice === undefined ? item.targetPrice : normalizeTarget(patch.targetPrice);
      let { nextCheckAt, endedAt } = item;
      const listingEnded = ENDED_LISTING_STATUSES.has(item.listingStatus.toLowerCase());
      if (!ACTIVE_USER_STATUSES.has(status)) {
        nextCheckAt = '';
        endedAt ||= iso(now);
      } else if (!ACTIVE_USER_STATUSES.has(item.status) && !listingEnded) {
        nextCheckAt = iso(now);   // following again: look now
        endedAt = '';
      }
      await run(`UPDATE watchlist_items SET note = ?, status = ?, target_price = ?, next_check_at = ?, ended_at = ?, updated_at = ?
        WHERE listing_id = ?`, [note, status, targetPrice, nextCheckAt, endedAt, iso(now), item.listingId]);
      if (status !== item.status) await appendEvents(item.listingId, [{ kind: 'status', from: item.status, to: status }], iso(now));
      return get(item.listingId);
    },

    async remove(listingId) {
      await ensureSchema();
      const item = await get(listingId);
      if (!item) return null;
      await run('DELETE FROM watchlist_events WHERE listing_id = ?', [item.listingId]);
      await run('DELETE FROM watchlist_items WHERE listing_id = ?', [item.listingId]);
      return item;
    },

    // the ones the timer should check now, soonest due first
    async listDue({ limit = 20 } = {}) {
      await ensureSchema();
      const rows = await all(`SELECT listing_id FROM watchlist_items
        WHERE ended_at = '' AND next_check_at <> '' AND next_check_at <= ? AND status IN ('watching', 'contacted', 'offered')
          AND listing_id NOT LIKE 'ebay:%'
        ORDER BY next_check_at ASC LIMIT ?`, [iso(), limit]);
      return rows.map((row) => row.listing_id);
    },

    // a check is on its way: do not queue another before it lands (or this lease runs out)
    async markQueued(listingIds = [], { leaseS = 2 * HOUR_S } = {}) {
      await ensureSchema();
      const until = iso(clock() + leaseS * 1000);
      for (const id of listingIds) await run('UPDATE watchlist_items SET next_check_at = ? WHERE listing_id = ?', [until, id]);
    },

    // A check landed (the listing was resolved, or found gone): compare, record, reschedule.
    // status: a listing status to use instead of the row's ('removed' when the site says gone).
    // -> the events recorded, or null when the listing is not watched
    async recordCheck(listingId, { status = null } = {}) {
      await ensureSchema();
      const item = await get(listingId);
      if (!item) return null;
      const listing = await readListing(item.listingId);
      const now = clock();
      const current = {
        status: status || listing?.status || item.listingStatus,
        price: listing?.price || item.price,
        amount: listing?.price ? listing.amount : item.amount,
      };
      // one the person stopped following (bought, passed) stays current, quietly: no events,
      // no unseen, no next check
      if (!ACTIVE_USER_STATUSES.has(item.status)) {
        await run(`UPDATE watchlist_items SET last_price = ?, last_amount = ?, last_listing_status = ?, last_checked_at = ?, updated_at = ?
          WHERE listing_id = ?`, [current.price, current.amount, current.status, iso(now), iso(now), item.listingId]);
        return [];
      }
      // against what the last check saw (the listing row already holds this check's result)
      const events = diffCheck({ status: item.lastListingStatus, price: item.price, amount: item.amount }, current, { targetPrice: item.targetPrice });
      const plan = planNextCheck({ now, listingStatus: current.status, userStatus: item.status, intervalS: item.intervalS, changed: events.length > 0, amount: current.amount, targetPrice: item.targetPrice });
      await run(`UPDATE watchlist_items SET last_price = ?, last_amount = ?, last_listing_status = ?, last_checked_at = ?, next_check_at = ?,
          interval_s = ?, unseen = unseen + ?, ended_at = ?, updated_at = ? WHERE listing_id = ?`, [
        current.price, current.amount, current.status, iso(now), plan.nextCheckAt,
        plan.intervalS, events.length ? 1 : 0, plan.ended ? (item.endedAt || iso(now)) : '', iso(now), item.listingId,
      ]);
      await appendEvents(item.listingId, events, iso(now));
      return events;
    },

    // check this one at the next timer round
    async checkSoon(listingId) {
      await ensureSchema();
      const item = await get(listingId);
      if (!item) return null;
      await run('UPDATE watchlist_items SET next_check_at = ? WHERE listing_id = ?', [iso(), item.listingId]);
      return get(item.listingId);
    },

    // looked at: one listing, or all of them
    async markSeen(listingId = null) {
      await ensureSchema();
      if (listingId) await run('UPDATE watchlist_items SET unseen = 0 WHERE listing_id = ?', [String(listingId)]);
      else await run('UPDATE watchlist_items SET unseen = 0 WHERE unseen > 0');
    },

    async listEvents(listingId, { limit = 50 } = {}) {
      await ensureSchema();
      const rows = await all('SELECT * FROM watchlist_events WHERE listing_id = ? ORDER BY at DESC LIMIT ?', [String(listingId || ''), limit]);
      return rows.map(normalizeEvent);
    },
  };
}

// Task hook (marketplace-task-hooks.js): the watchlist schedule asks which listings are due,
// and a resolve of a watched listing is a check of it.
function createWatchlistHook({ store, logger = console } = {}) {
  return {
    name: 'watchlist',
    // A `watchlist` resolve-query round: the due listings (up to the schedule's cap), held so
    // the next round does not queue them again before their check lands. Other rounds: untouched.
    async beforeResolveQuerySchedule({ payload = {}, limit = SCHEDULE_DEFAULTS.maxItems }) {
      if (String(payload?.scope || '').trim().toLowerCase() !== WATCHLIST_SCOPE) return null;
      const due = await store.listDue({ limit: Math.max(1, Math.min(Number(limit) || SCHEDULE_DEFAULTS.maxItems, 200)) });
      if (due.length) await store.markQueued(due);
      return { candidateIds: due, force: true, groupLabel: 'Watchlist check' };
    },
    async afterListingResolved({ listingId, nextStatus }) {
      const events = await store.recordCheck(listingId, { status: nextStatus || null });
      if (events?.length) logger?.info?.(`[watchlist] ${listingId}: ${events.map((event) => event.kind).join(', ')}`);
      return { events };
    },
    async afterListingResolveFailed({ listingId, outcome }) {
      if (outcome?.kind !== 'gone') return { handled: false };
      const events = await store.recordCheck(listingId, { status: 'removed' });
      return { handled: Boolean(events), events };
    },
  };
}

module.exports = {
  USER_STATUSES,
  priceAmount,
  diffCheck,
  planNextCheck,
  createWatchlistStore,
  createWatchlistHook,
  WATCHLIST_SCOPE,
  SCHEDULE_DEFAULTS,
};
