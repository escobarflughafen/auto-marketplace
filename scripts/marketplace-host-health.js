'use strict';

// Can this browser do each kind of task? Worked out from what its recent tasks did, without
// opening a page (a "Check now" queues one small real task of each kind on the browser, and
// its result lands here like any other).
//
// From a review of two weeks of failures (2026-12):
//  - Goofish search and resolve need a signed-in session: "no_results_signed_out", a
//    session expired (FAIL_SYS_SESSION_EXPIRED), a login page -> blocked.
//  - Facebook search and resolve work signed out; the feed needs a sign-in.
//  - Facebook search and explore also depend on the browser knowing the area asked for:
//    "showed its default area instead of Calgary" -> degraded (the area, not the browser).
//  - A page that came up without the listing, a search box that never appeared, timeouts,
//    a crashed browser -> degraded.
//  - Some trouble hides in "succeeded": a search with no results, or still loading.
//  - Many failures are not about the browser at all (a server bug, an expired lease while
//    the worker restarted, a cancel): they are left out, so they never mark a browser bad.
//  - A listing the site says is gone proves the page loaded: it counts as a success.

const { classifyErrorCode } = require('./marketplace-error-codes');

const HOUR_MS = 3_600_000;

const TASK_KINDS = Object.freeze({
  facebook_search: { site: 'facebook', label: 'Facebook search' },
  facebook_explore: { site: 'facebook', label: 'Facebook explore' },
  facebook_detail: { site: 'facebook', label: 'Facebook resolve' },
  facebook_homepage: { site: 'facebook', label: 'Facebook feed' },
  goofish_search: { site: 'goofish', label: 'Goofish search' },
  goofish_detail: { site: 'goofish', label: 'Goofish resolve' },
  // eBay runs through its API in the dashboard (host "ebay-api"): bad keys show here
  ebay_search: { site: 'ebay', label: 'eBay search' },
  ebay_explore: { site: 'ebay', label: 'eBay explore' },
});

// not about the browser: never counted for or against it
const NOT_THE_BROWSER = new Set(['server_error', 'lease_expired', 'worker_restarted', 'profile_busy', 'cancelled']);
const BLOCKED_CODES = new Set(['signed_out', 'login_wall', 'blocked']);
const EBAY_KEYS = /eBay token request failed|eBay API credentials are missing/i;
const SESSION_EXPIRED = /logged-in session|session[_ ]?expired|needs? (a )?sign-?in|Session过期/i;
const AREA_FALLBACK = /default area instead of ([^;]+?);/i;
const EMPTY_STOPS = new Set(['loading_without_results', 'no_results']);
const STALE_AFTER_MS = 24 * HOUR_MS;

// One attempt -> { signal: 'ok' | 'degraded' | 'blocked', reason } or null (not counted).
function attemptSignal(attempt = {}) {
  if (attempt.outcome === 'succeeded') {
    const result = attempt.result || {};
    if (EMPTY_STOPS.has(result.stopReason)) return { signal: 'degraded', reason: `No results (${String(result.stopReason).replace(/_/g, ' ')})` };
    if (Number.isInteger(result.count) && result.count === 0) return { signal: 'degraded', reason: 'No results' };
    const rounds = Array.isArray(result.rounds) ? result.rounds : [];
    if (rounds.length && rounds.every((round) => round?.error)) return { signal: 'degraded', reason: `Every round failed: ${String(rounds[0].error).slice(0, 120)}` };
    return { signal: 'ok', reason: '' };
  }
  if (attempt.outcome !== 'failed') return null;
  const error = String(attempt.error || '');
  const code = attempt.errorCode || classifyErrorCode(error);
  if (NOT_THE_BROWSER.has(code)) return null;
  if (code === 'listing_unavailable') return { signal: 'ok', reason: '' };
  if (EBAY_KEYS.test(error)) return { signal: 'blocked', reason: 'eBay rejected the API keys (or they are missing)' };
  if (BLOCKED_CODES.has(code) || SESSION_EXPIRED.test(error)) {
    return { signal: 'blocked', reason: SESSION_EXPIRED.test(error) && !/blocked|captcha|verif/i.test(error) ? 'Signed out (session expired)' : shortReason(code, error) };
  }
  const area = error.match(AREA_FALLBACK);
  if (area) return { signal: 'degraded', reason: `Area not recognised: ${area[1].trim()}` };
  if (code === 'detail_inaccessible') return { signal: 'degraded', reason: 'Listing not shown' };
  if (/waitForSelector/i.test(error)) return { signal: 'degraded', reason: 'The page did not finish loading (search box never appeared)' };
  return { signal: 'degraded', reason: shortReason(code, error) };
}

const CODE_REASONS = {
  signed_out: 'Signed out', login_wall: 'Login page shown', blocked: 'Blocked or verification',
  timeout: 'Timed out', network: 'Network error', browser_closed: 'Browser closed or crashed', no_results: 'No results',
};
function shortReason(code, error) {
  return CODE_REASONS[code] || String(error).split('\n')[0].slice(0, 140) || 'Failed';
}

// The recent signals of one kind of task on one browser (newest first) -> its cell.
function cellFromSignals(signals, { now = Date.now() } = {}) {
  if (!signals.length) return { status: 'unknown', reason: 'Not run recently', lastAt: '', lastOkAt: '', counts: { ok: 0, degraded: 0, blocked: 0 } };
  const counts = { ok: 0, degraded: 0, blocked: 0 };
  for (const entry of signals) counts[entry.signal] += 1;
  const [latest] = signals;
  const lastOk = signals.find((entry) => entry.signal === 'ok');
  const lastFive = signals.slice(0, 5);
  const troubled = lastFive.filter((entry) => entry.signal !== 'ok');
  let status = latest.signal;
  let reason = latest.reason;
  if (latest.signal === 'ok' && troubled.length >= 3) {
    status = 'degraded';
    reason = `${troubled.length} of the last ${lastFive.length} had trouble: ${troubled[0].reason}`;
  }
  const lastMs = Date.parse(latest.at);
  return {
    status,
    reason,
    lastAt: latest.at,
    lastOkAt: lastOk?.at || '',
    counts,
    ...(Number.isFinite(lastMs) && now - lastMs > STALE_AFTER_MS && { stale: true }),
  };
}

// The reports of one browser on one worker, one per site it signs in to, as one browser.
function mergeHostReports(hosts) {
  const merged = new Map();
  for (const host of hosts) {
    const key = `${host.workerId}\u0000${host.profileId}`;
    const entry = merged.get(key) || {
      workerId: host.workerId, profileId: host.profileId, profileName: host.profileName || '',
      sites: [], readinessBySite: {}, capabilities: [], publicCapabilities: [],
      online: false, reportedAt: '', browserState: '',
    };
    if (!entry.sites.includes(host.site)) entry.sites.push(host.site);
    entry.readinessBySite[host.site] = host.readiness;
    entry.capabilities.push(...(host.capabilities || []).map((strategy) => ({ strategy, site: host.site })));
    entry.publicCapabilities.push(...(host.publicCapabilities || []));
    entry.online ||= Boolean(host.online);
    if (String(host.reportedAt || '') > entry.reportedAt || !entry.browserState) {
      entry.reportedAt = String(host.reportedAt || '') > entry.reportedAt ? host.reportedAt : entry.reportedAt;
      entry.browserState = host.health?.state || entry.browserState;
    }
    merged.set(key, entry);
  }
  return [...merged.values()];
}

// { hosts, attempts } from the task store's healthInputs -> one row per browser, with a cell
// for each kind of task it can run. Online browsers first.
function summarizeHostHealth({ hosts = [], attempts = [] } = {}, { now = Date.now(), profileNames = new Map() } = {}) {
  const byKey = new Map();
  for (const attempt of attempts) {
    const signal = attemptSignal(attempt);
    if (!signal) continue;
    const key = `${attempt.profileId}\u0000${attempt.strategy}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push({ ...signal, at: attempt.endedAt || attempt.startedAt, taskId: attempt.taskId });
  }
  const order = Object.keys(TASK_KINDS);
  return mergeHostReports(hosts).map((host) => {
    const signedIn = new Map(host.capabilities.map(({ strategy, site }) => [strategy, site]));
    const publicOnes = new Set(host.publicCapabilities);
    const strategies = [...new Set([...signedIn.keys(), ...publicOnes])]
      .filter((strategy) => TASK_KINDS[strategy])
      .sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const cells = strategies.map((strategy) => {
      const signals = (byKey.get(`${host.profileId}\u0000${strategy}`) || [])
        .sort((a, b) => String(b.at).localeCompare(String(a.at)));
      const cell = cellFromSignals(signals, { now });
      // the worker's own word on the browser, now: signed out or challenged on that site
      const needsSignIn = signedIn.has(strategy) && !publicOnes.has(strategy);
      const site = TASK_KINDS[strategy].site;
      if (needsSignIn && host.readinessBySite[site] === 'blocked' && cell.status !== 'blocked') {
        Object.assign(cell, { status: 'blocked', reason: `The worker reports this browser blocked on ${site}` });
      }
      return { strategy, label: TASK_KINDS[strategy].label, needsSignIn, ...cell };
    });
    return {
      workerId: host.workerId,
      profileId: host.profileId,
      profileName: host.profileName || profileNames.get(host.profileId) || '',
      sites: host.sites,
      readinessBySite: host.readinessBySite,
      online: host.online,
      reportedAt: host.reportedAt,
      browserState: host.browserState,
      cells,
    };
  }).sort((a, b) => Number(b.online) - Number(a.online)
    || String(a.workerId).localeCompare(String(b.workerId))
    || String(a.profileName || a.profileId).localeCompare(String(b.profileName || b.profileId)));
}

module.exports = {
  TASK_KINDS,
  attemptSignal,
  cellFromSignals,
  summarizeHostHealth,
};
