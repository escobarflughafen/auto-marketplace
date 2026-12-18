const { createHash, randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const { normalizeTaskEnvelope } = require('./remote-worker-contracts');
const { runPostgresTransaction } = require('./marketplace-postgres-runtime');
const { classifyErrorCode } = require('./marketplace-error-codes');
const { parseExplorerState } = require('./marketplace-facebook-explorer');

const ACTIVE = "'queued', 'leased', 'running', 'syncing'";
const LEASED = "'leased', 'running', 'syncing'";

const sqliteTransactions = new Map();

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS marketplace_task_schedules (
    id TEXT PRIMARY KEY,
    envelope_json TEXT NOT NULL,
    interval_ms BIGINT NOT NULL CHECK (interval_ms > 0),
    next_run_at TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
    state_json TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS marketplace_tasks (
    id TEXT PRIMARY KEY,
    envelope_json TEXT NOT NULL,
    schedule_id TEXT REFERENCES marketplace_task_schedules(id),
    active_key TEXT,
    preferred_profile TEXT,
    preferred_worker TEXT,
    status TEXT NOT NULL CHECK (status IN (${ACTIVE}, 'succeeded', 'failed', 'cancelled')),
    worker_type TEXT NOT NULL,
    strategy TEXT NOT NULL,
    created_at TEXT NOT NULL,
    ready_at TEXT NOT NULL,
    max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
    attempt INTEGER NOT NULL DEFAULT 0,
    deferred_attempts INTEGER NOT NULL DEFAULT 0,
    lease_id TEXT UNIQUE,
    lease_owner TEXT,
    lease_expires_at TEXT,
    result_json TEXT,
    last_error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS marketplace_task_workers (
    session_id TEXT PRIMARY KEY,
    worker_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    readiness TEXT NOT NULL,
    marketplace TEXT NOT NULL DEFAULT 'goofish',
    resolving INTEGER NOT NULL,
    seen_until TEXT NOT NULL
  )`,
  // One row per browser host (a profile on a worker session): its site, its standing on
  // that site, the strategies it runs signed in and those it can run on public pages.
  `CREATE TABLE IF NOT EXISTS marketplace_task_hosts (
    session_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    site TEXT NOT NULL,
    readiness TEXT NOT NULL,
    capabilities_json TEXT NOT NULL,
    public_capabilities_json TEXT NOT NULL,
    resolving INTEGER NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    health_json TEXT NOT NULL DEFAULT '{}',
    reported_at TEXT NOT NULL,
    seen_until TEXT NOT NULL,
    PRIMARY KEY (session_id, profile_id)
  )`,
  `CREATE INDEX IF NOT EXISTS marketplace_tasks_dispatch
    ON marketplace_tasks(worker_type, strategy, ready_at, id) WHERE status = 'queued'`,
  `CREATE INDEX IF NOT EXISTS marketplace_tasks_expiry
    ON marketplace_tasks(lease_expires_at) WHERE status IN (${LEASED})`,
  // the Tasks table: newest first, optionally narrowed to one status or strategy
  `CREATE INDEX IF NOT EXISTS marketplace_tasks_created
    ON marketplace_tasks(created_at, id)`,
  `CREATE INDEX IF NOT EXISTS marketplace_tasks_status_created
    ON marketplace_tasks(status, created_at)`,
  `CREATE INDEX IF NOT EXISTS marketplace_tasks_strategy_created
    ON marketplace_tasks(strategy, created_at)`,
  `CREATE TABLE IF NOT EXISTS marketplace_task_attempts (
    lease_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES marketplace_tasks(id),
    attempt INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    outcome TEXT,
    error TEXT,
    UNIQUE (task_id, attempt)
  )`,
  `CREATE TABLE IF NOT EXISTS marketplace_worker_policies (
    worker_id TEXT NOT NULL,
    site TEXT NOT NULL DEFAULT 'all',
    cooldown_min_ms INTEGER NOT NULL DEFAULT 0 CHECK (cooldown_min_ms >= 0),
    cooldown_max_ms INTEGER NOT NULL DEFAULT 0 CHECK (cooldown_max_ms >= 0),
    blackout_json TEXT,
    cooldown_until TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (worker_id, site)
  )`,
];

function iso(ms) { return new Date(ms).toISOString(); }

function parseClockMinutes(value) {
  if (typeof value !== 'string') return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function parseTimeRule(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mode = raw.mode === 'working' ? 'working' : 'blackout';
  const list = Array.isArray(raw.windows)
    ? raw.windows
    : (raw.start && raw.end ? [{ start: raw.start, end: raw.end }] : []);
  const windows = [];
  for (const entry of list) {
    const startMin = parseClockMinutes(entry?.start);
    const endMin = parseClockMinutes(entry?.end);
    if (startMin == null || endMin == null || startMin === endMin) continue;
    windows.push({ start: entry.start.trim(), end: entry.end.trim(), startMin, endMin });
  }
  if (!windows.length) return null;
  const utcOffsetMinutes = Number.isFinite(Number(raw.utcOffsetMinutes)) ? Math.trunc(Number(raw.utcOffsetMinutes)) : 0;
  return { mode, utcOffsetMinutes, windows };
}

function isBlockedByTimeRule(ms, rawRule) {
  if (!Number.isFinite(ms)) return false;
  const rule = parseTimeRule(rawRule);
  if (!rule) return false;
  const local = new Date(ms + rule.utcOffsetMinutes * 60_000);
  const curMin = local.getUTCHours() * 60 + local.getUTCMinutes();
  const inAnyWindow = rule.windows.some(({ startMin, endMin }) => (
    startMin < endMin ? (curMin >= startMin && curMin < endMin) : (curMin >= startMin || curMin < endMin)
  ));
  return rule.mode === 'working' ? !inAnyWindow : inAnyWindow;
}

// A host's readiness is its standing on its own site. Signed-in work needs a ready (or
// not yet checked) host; public pages only need a host that is not paused.
const HOST_READINESS = ['ready', 'unknown', 'blocked', 'draining', 'profile_busy'];
const SIGNED_IN_READINESS = new Set(['ready', 'unknown']);
const PAUSED_READINESS = new Set(['draining', 'profile_busy']);

function parseList(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function hostFromRow(row) {
  let health = {};
  try { health = JSON.parse(row.health_json || '{}') || {}; } catch (_) { health = {}; }
  return {
    profileId: row.profile_id,
    workerId: row.worker_id,
    site: row.site,
    readiness: row.readiness,
    capabilities: parseList(row.capabilities_json),
    publicCapabilities: parseList(row.public_capabilities_json),
    resolving: Number(row.resolving) === 1,
    health,
    reportedAt: row.reported_at,
  };
}

// The strategies a host can take now, given its readiness.
// A browser that is running a job, held for an operator, or shutting down takes nothing new.
const BUSY_BROWSER_STATES = new Set(['busy', 'paused', 'draining']);

function claimableCapabilities(host) {
  if (PAUSED_READINESS.has(host.readiness) || BUSY_BROWSER_STATES.has(host.health?.state)) return [];
  const all = [...(SIGNED_IN_READINESS.has(host.readiness) ? host.capabilities || [] : []), ...(host.publicCapabilities || [])];
  const seen = new Set();
  return all.filter(({ workerType, strategy }) => {
    const key = `${workerType}:${strategy}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The session row summarises its hosts for views that predate per-host health.
function bestReadiness(hosts) {
  for (const readiness of HOST_READINESS) {
    if (hosts.some((host) => host.readiness === readiness)) return readiness;
  }
  return 'unknown';
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
}

// Short, stable names people can say and search for: the kind of work, then six
// characters derived from the full ID (e.g. GS-4K2Q9Z for a Goofish search).
const REF_PREFIX = {
  goofish_search: 'GS', goofish_detail: 'GD', facebook_detail: 'FD', facebook_homepage: 'FH', facebook_search: 'FS', facebook_explore: 'FE', resolve_query: 'RQ', ebay_search: 'ES', ebay_explore: 'EE',
};
function shortRef(prefix, id) {
  const digest = createHash('sha256').update(String(id)).digest();
  return `${prefix}-${digest.readUIntBE(0, 5).toString(36).toUpperCase().padStart(6, '0').slice(-6)}`;
}
function taskRef(strategy, id) { return shortRef(REF_PREFIX[strategy] || 'T', id); }
// Columns the Tasks table may sort on (never interpolate the requested name itself).
const TASK_SORTS = {
  createdAt: 'task.created_at',
  status: 'task.status',
  kind: 'task.strategy',
  site: 'task.strategy',
  startedAt: 'latest_attempt.started_at',
  endedAt: 'latest_attempt.ended_at',
};
function likeEscape(value) { return value.replace(/[\\%_]/g, (character) => `\\${character}`); }
function scheduleRef(id) { return shortRef('S', id); }

// What a person would call the task: the search words, the listing, or the workflow.
function taskLabel(task) {
  const payload = task?.payload || {};
  if (task?.taskType === 'resolve_backlog_listing') return `Resolve ${payload.listingTitle || task.entityId || ''}`.trim();
  if (payload.query) return String(payload.query);
  const args = Array.isArray(payload.adapterArgs) ? payload.adapterArgs : [];
  const query = args.indexOf('--query');
  if (query >= 0 && args[query + 1]) return String(args[query + 1]);
  return payload.workflowLabel || task?.strategy || 'Task';
}

// Where a task came from: a schedule (on its own or by "Run now"), a resolve batch, the
// Tasks page, Add Links & Groups, a hook, or a listing's Resolve. Tasks created since this
// was added carry payload.origin; older ones are worked out from what they kept
// (schedule id, manualTrigger, group, batch, requestedBy), marked derived: true.
//   { kind, label?, scheduleId?, scheduleRef?, groupId?, groupLabel?, hook?, derived? }
const ORIGIN_KINDS = new Set(['listing', 'schedule', 'schedule_run_now', 'resolve_batch', 'resolve', 'tasks_page', 'add_links', 'hook', 'api', 'unknown']);
function taskOrigin(task = {}, scheduleId = null) {
  const payload = task?.payload || {};
  const stamped = payload.origin && typeof payload.origin === 'object' && ORIGIN_KINDS.has(payload.origin.kind) ? payload.origin : null;
  const links = {
    ...(scheduleId != null && scheduleId !== '' ? { scheduleId: String(scheduleId), scheduleRef: scheduleRef(scheduleId) } : {}),
    ...(payload.groupId ? { groupId: String(payload.groupId), groupLabel: String(payload.groupLabel || payload.batch || payload.groupId).slice(0, 120) } : {}),
  };
  if (stamped) return { ...stamped, ...links };
  const batch = String(payload.groupLabel || payload.batch || '');
  let kind = 'unknown';
  if (links.scheduleId) kind = payload.manualTrigger ? 'schedule_run_now' : 'schedule';
  else if (/^sold check/i.test(batch)) kind = 'hook';
  else if (payload.groupId) kind = 'resolve_batch';
  else if (/^Added /.test(String(payload.batch || ''))) kind = 'add_links';
  else if (task?.taskType === 'resolve_backlog_listing') kind = 'resolve';
  else if (payload.requestedBy === 'web-ui') kind = 'tasks_page';
  return { kind, ...links, ...(kind === 'hook' ? { hook: 'sold-tracker' } : {}), derived: true };
}

function taskFromRow(row) {
  if (!row) return null;
  const task = JSON.parse(row.envelope_json);
  // the browser profile holding the task, while it is held
  const browserProfileId = row.lease_owner ? (row.lease_profile || row.browser_profile_id) : row.browser_profile_id;
  return {
    ref: taskRef(task.strategy, task.taskId),
    label: taskLabel(task),
    createdAt: row.created_at,
    task,
    scheduleId: row.schedule_id,
    origin: taskOrigin(task, row.schedule_id),
    startedAt: row.latest_started_at || null,
    endedAt: row.latest_ended_at || null,
    status: row.status,
    attempt: Number(row.attempt),
    maxAttempts: Number(row.max_attempts),
    readyAt: row.ready_at,
    leaseId: row.lease_id,
    sessionId: row.lease_owner,
    ...(browserProfileId && { browserProfileId }),
    ...(row.last_worker_id !== undefined && { workerId: row.last_worker_id || '' }),
    expiresAt: row.lease_expires_at,
    result: row.result_json == null ? null : JSON.parse(row.result_json),
    lastError: row.last_error,
    lastErrorCode: classifyErrorCode(row.last_error),
  };
}

const POLICY_SITES = new Set(['all', 'goofish', 'facebook']);
function normalizePolicySite(value) {
  const site = String(value || 'all').trim().toLowerCase();
  if (!POLICY_SITES.has(site)) throw new Error(`Unsupported policy site: ${site}`);
  return site;
}

function strategySite(strategy) {
  const s = String(strategy || '');
  if (s.startsWith('goofish_')) return 'goofish';
  if (s.startsWith('facebook_')) return 'facebook';
  if (s.startsWith('ebay_')) return 'ebay';
  return '';
}

function policyFromRow(row, nowMs) {
  if (!row) return null;
  let rawRule = null;
  if (row.blackout_json) {
    try { rawRule = JSON.parse(row.blackout_json); } catch (_) { rawRule = null; }
  }
  const parsed = parseTimeRule(rawRule);
  const timeRule = parsed
    ? { mode: parsed.mode, utcOffsetMinutes: parsed.utcOffsetMinutes, windows: parsed.windows.map(({ start, end }) => ({ start, end })) }
    : null;
  const cooldownMinSeconds = Math.max(0, Math.round(Number(row.cooldown_min_ms || 0) / 1000));
  const cooldownMaxSeconds = Math.max(cooldownMinSeconds, Math.round(Number(row.cooldown_max_ms || 0) / 1000));
  const cooldownUntil = row.cooldown_until || null;
  const activeCooldown = Boolean(cooldownUntil && Date.parse(cooldownUntil) > nowMs);
  const activeTimeBlock = Boolean(parsed && isBlockedByTimeRule(nowMs, parsed));
  return {
    workerId: row.worker_id,
    site: row.site || 'all',
    cooldownMinSeconds,
    cooldownMaxSeconds,
    timeRule,
    cooldownUntil: activeCooldown ? cooldownUntil : null,
    activeCooldown,
    activeTimeBlock,
    updatedAt: row.updated_at || null,
  };
}

function jitteredIntervalMs(intervalMs, rng = Math.random, ratio = 0.15) {
  const base = Number(intervalMs);
  if (!Number.isFinite(base) || base < 60_000 || !ratio || ratio <= 0) return base;
  const r = Math.min(1, Math.max(0, Number(rng())));
  const factor = 1 + (r * 2 - 1) * ratio;
  return Math.max(1000, Math.round(base * factor));
}

function computeScheduleWaitReason(schedule, { hosts = [], policiesByWorker = new Map(), nowMs = Date.now() } = {}) {
  const activeStatuses = new Set(['queued', 'leased', 'running', 'syncing']);
  if (!schedule?.enabled || activeStatuses.has(schedule.latestTask?.status)) return null;
  if (Date.parse(schedule.nextRunAt) > nowMs) return null;
  const workerType = schedule.task?.workerType || 'collector';
  const strategy = schedule.task?.strategy || '';
  const site = strategySite(strategy);
  const capable = hosts.filter((host) => {
    const allCaps = [...(host.capabilities || []), ...(host.publicCapabilities || [])];
    return allCaps.some((cap) => cap.workerType === workerType && cap.strategy === strategy);
  });
  if (!capable.length) {
    return { code: 'no_worker', text: `No online ${site || 'marketplace'} worker` };
  }
  const policyStatus = (host) => {
    const map = policiesByWorker.get(host.workerId);
    if (!map) return null;
    for (const scope of ['all', site].filter(Boolean)) {
      const p = map[scope];
      if (!p) continue;
      if (p.activeTimeBlock) {
        return {
          code: 'outside_hours',
          text: p.timeRule?.mode === 'working' ? 'Outside worker working hours' : 'In worker blackout window',
        };
      }
      if (p.activeCooldown) {
        return { code: 'cooling_down', text: 'Worker cooling down', until: p.cooldownUntil };
      }
    }
    return null;
  };
  const unblockedByPolicy = [];
  const policyBlocks = [];
  for (const host of capable) {
    const block = policyStatus(host);
    if (block) policyBlocks.push(block);
    else unblockedByPolicy.push(host);
  }
  if (!unblockedByPolicy.length) {
    const cooldown = policyBlocks.find((b) => b.code === 'cooling_down');
    return cooldown || policyBlocks[0];
  }
  const runnable = unblockedByPolicy.find((host) => claimableCapabilities(host).some(
    (cap) => cap.workerType === workerType && cap.strategy === strategy,
  ));
  if (runnable) return { code: 'ready', text: 'Due now' };
  const busy = unblockedByPolicy.find((host) => host.readiness === 'busy' || host.health?.state === 'busy');
  if (busy) return { code: 'workers_busy', text: 'Waiting for busy worker' };
  const held = unblockedByPolicy.find((host) => host.readiness === 'profile_busy' || host.health?.state === 'paused');
  if (held) return { code: 'operator_held', text: 'Browser held by operator', profileId: held.profileId || '' };
  const needsSignIn = unblockedByPolicy.find((host) => host.readiness === 'blocked');
  if (needsSignIn) return { code: 'needs_sign_in', text: 'Needs sign-in', profileId: needsSignIn.profileId || '' };
  const draining = unblockedByPolicy.find((host) => host.readiness === 'draining' || host.health?.state === 'draining');
  if (draining) return { code: 'draining', text: 'Worker is draining' };
  return { code: 'ready', text: 'Due now' };
}

function conflict(message, code) {
  return Object.assign(new Error(message), { statusCode: 409, code });
}

// Use an owned SQLite connection. Serial transactions on this connection can
// await the same SQL helpers as PostgreSQL without interleaving with app writes.
async function openMarketplaceTaskStore({ dbPath, pool, clock = Date.now, retryMs = 30_000, rng = Math.random, scheduleJitterRatio = 0.15, projectTaskResults, projectTaskFailure, onResolveQuerySchedule }) {
  const sqlite = pool ? null : new DatabaseSync(dbPath);
  const postgres = Boolean(pool);
  if (sqlite) sqlite.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const sql = (client) => async (statement, ...params) => {
    if (sqlite) return sqlite.prepare(statement).all(...params);
    let index = 0;
    return (await client.query(statement.replace(/\?/g, () => '$' + ++index), params)).rows;
  };
  const queueKey = sqlite && (dbPath === ':memory:' ? sqlite : path.resolve(dbPath));
  let pending = Promise.resolve();
  function transaction(work) {
    if (postgres) return runPostgresTransaction(pool, (client) => work(sql(client), client));
    const result = (sqliteTransactions.get(queueKey) || Promise.resolve()).then(async () => {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const value = await work(sql(sqlite), sqlite);
        sqlite.exec('COMMIT');
        return value;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    });
    pending = result.catch(() => {});
    const tail = pending;
    sqliteTransactions.set(queueKey, tail);
    void tail.then(() => {
      if (sqliteTransactions.get(queueKey) === tail) sqliteTransactions.delete(queueKey);
    });
    return result;
  }

  try {
    await transaction(async (query) => {
      if (postgres) await query("SELECT pg_advisory_xact_lock(hashtext('marketplace_task_schema'))");
      for (const statement of SCHEMA) await query(statement);
      const columns = postgres ? [] : await query('PRAGMA table_info(marketplace_tasks)');
      for (const [name, type] of Object.entries({
        active_key: 'TEXT', preferred_profile: 'TEXT', preferred_worker: 'TEXT',
        deferred_attempts: 'INTEGER NOT NULL DEFAULT 0', lease_profile: 'TEXT',
        group_id: 'TEXT',
        // only this browser may run it (a health check of that browser); preferred_profile is a wish
        required_profile: 'TEXT',
      })) {
        if (postgres) await query(`ALTER TABLE marketplace_tasks ADD COLUMN IF NOT EXISTS ${name} ${type}`);
        else if (!columns.some((column) => column.name === name)) await query(`ALTER TABLE marketplace_tasks ADD COLUMN ${name} ${type}`);
      }
      if (postgres) await query("ALTER TABLE marketplace_task_workers ADD COLUMN IF NOT EXISTS marketplace TEXT NOT NULL DEFAULT 'goofish'");
      else if (!(await query('PRAGMA table_info(marketplace_task_workers)')).some((column) => column.name === 'marketplace')) {
        await query("ALTER TABLE marketplace_task_workers ADD COLUMN marketplace TEXT NOT NULL DEFAULT 'goofish'");
      }
      // why an attempt failed, as a short code (marketplace-error-codes.js); old rows are classified on read
      if (postgres) await query('ALTER TABLE marketplace_task_attempts ADD COLUMN IF NOT EXISTS error_code TEXT');
      else if (!(await query('PRAGMA table_info(marketplace_task_attempts)')).some((column) => column.name === 'error_code')) {
        await query('ALTER TABLE marketplace_task_attempts ADD COLUMN error_code TEXT');
      }
      // the browser an attempt ran in, for each browser's health (marketplace-host-health.js)
      if (postgres) await query('ALTER TABLE marketplace_task_attempts ADD COLUMN IF NOT EXISTS profile_id TEXT');
      else if (!(await query('PRAGMA table_info(marketplace_task_attempts)')).some((column) => column.name === 'profile_id')) {
        await query('ALTER TABLE marketplace_task_attempts ADD COLUMN profile_id TEXT');
      }
      if (postgres) await query('ALTER TABLE marketplace_task_schedules ADD COLUMN IF NOT EXISTS state_json TEXT');
      else if (!(await query('PRAGMA table_info(marketplace_task_schedules)')).some((column) => column.name === 'state_json')) {
        await query('ALTER TABLE marketplace_task_schedules ADD COLUMN state_json TEXT');
      }
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS marketplace_tasks_active_key
        ON marketplace_tasks(active_key) WHERE active_key IS NOT NULL AND status IN (${ACTIVE})`);
      // One running task per worker and browser (it was one per worker): a worker with
      // several browsers runs a task on each. A lease without a browser counts as one.
      await query('DROP INDEX IF EXISTS marketplace_tasks_active_owner');
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS marketplace_tasks_active_owner_browser
        ON marketplace_tasks(lease_owner, COALESCE(lease_profile, '')) WHERE status IN (${LEASED})`);
      await query(`CREATE INDEX IF NOT EXISTS marketplace_tasks_group_created
        ON marketplace_tasks(group_id, created_at DESC) WHERE group_id IS NOT NULL`);
      // Allow multi-task resolve_query batches (group_id IS NOT NULL) to share one schedule_id
      // while keeping single-task schedules strictly unique per active run.
      await query('DROP INDEX IF EXISTS marketplace_tasks_active_schedule');
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS marketplace_tasks_active_schedule
        ON marketplace_tasks(schedule_id) WHERE schedule_id IS NOT NULL AND status IN (${ACTIVE}) AND (group_id IS NULL OR group_id = '')`);
    });
  } catch (error) {
    sqlite?.close();
    throw error;
  }

  async function insertTask(query, task, { scheduleId = null, maxAttempts = 3, readyAt, activeKey = null, preferredProfile = null, preferredWorker = null, requiredProfile = null }, now) {
    if (activeKey) {
      if (postgres) await query('SELECT pg_advisory_xact_lock(hashtext(?))', activeKey);
      const [active] = await query(`SELECT * FROM marketplace_tasks WHERE active_key = ? AND status IN (${ACTIVE})`, activeKey);
      if (active) return taskFromRow(active);
    }
    positiveInteger(maxAttempts, 'maxAttempts');
    const envelope = JSON.stringify(task);
    const groupId = task?.payload?.groupId ? String(task.payload.groupId).slice(0, 80) : null;
    const [inserted] = await query(`
      INSERT INTO marketplace_tasks (id, envelope_json, schedule_id, active_key, preferred_profile, preferred_worker, required_profile, group_id, status,
        worker_type, strategy, created_at, ready_at, max_attempts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO NOTHING RETURNING *
    `, task.taskId, envelope, scheduleId, activeKey, requiredProfile || preferredProfile, preferredWorker, requiredProfile, groupId,
      task.workerType, task.strategy, now, readyAt || now, maxAttempts);
    if (inserted) return taskFromRow(inserted);
    const [previous] = await query('SELECT * FROM marketplace_tasks WHERE id = ?', task.taskId);
    // A repeated submission can carry a regenerated creation timestamp.
    const { createdAt: _first, ...previousTask } = JSON.parse(previous.envelope_json);
    const { createdAt: _second, ...incomingTask } = task;
    if (previous.schedule_id !== scheduleId || Number(previous.max_attempts) !== maxAttempts
      || !isDeepStrictEqual(previousTask, incomingTask)) {
      throw conflict('Task ID was already used for different work.', 'task_id_conflict');
    }
    return taskFromRow(previous);
  }

  async function reapExpired(query, nowMs) {
    const now = iso(nowMs);
    const rows = await query(`
      UPDATE marketplace_tasks SET
        status = CASE WHEN attempt - deferred_attempts < max_attempts THEN 'queued' ELSE 'failed' END,
        ready_at = ?, lease_owner = NULL, lease_profile = NULL, lease_expires_at = NULL, last_error = 'Lease expired'
      WHERE status IN (${LEASED}) AND lease_expires_at <= ?
      RETURNING lease_id
    `, iso(nowMs + retryMs), now);
    for (const { lease_id: leaseId } of rows) {
      await query("UPDATE marketplace_task_attempts SET ended_at = ?, outcome = 'expired', error = 'Lease expired', error_code = 'lease_expired' WHERE lease_id = ?", now, leaseId);
    }
  }

  async function materializeScheduleTask(query, sched, now, extraPayload = {}) {
    const parsed = JSON.parse(sched.envelope_json);
    extraPayload = {
      ...extraPayload,
      origin: { kind: extraPayload.manualTrigger ? 'schedule_run_now' : 'schedule', label: taskLabel(parsed).slice(0, 120) },
    };
    if (parsed.strategy !== 'facebook_explore') {
      return {
        ...parsed,
        taskId: randomUUID(),
        createdAt: now,
        payload: { ...(parsed.payload || {}), ...extraPayload },
      };
    }
    // a Facebook explore run is a whole cycle (every seed and its random walks, run by
    // the worker in one browser session); the schedule only counts the cycles
    const state = parseExplorerState(sched.state_json);
    const cycleNumber = (Number.isInteger(state.cycleNumber) ? state.cycleNumber : 0) + 1;
    await query('UPDATE marketplace_task_schedules SET state_json = ? WHERE id = ?', JSON.stringify({ cycleNumber }), sched.id);
    return {
      ...parsed,
      taskId: randomUUID(),
      createdAt: now,
      payload: { ...(parsed.payload || {}), ...extraPayload, cycleNumber },
    };
  }

  function materializeDue(nowMs = clock()) {
    const now = iso(nowMs);
    return transaction(async (query) => {
      await reapExpired(query, nowMs);
      const rows = await query(`
        SELECT * FROM marketplace_task_schedules AS schedule
        WHERE enabled = 1 AND next_run_at <= ? AND NOT EXISTS (
          SELECT 1 FROM marketplace_tasks WHERE schedule_id = schedule.id AND status IN (${ACTIVE})
        )
        ORDER BY next_run_at, id LIMIT 100
        ${postgres ? 'FOR UPDATE SKIP LOCKED' : ''}
      `, now);
      const tasks = [];
      for (const row of rows) {
        const [updated] = await query(`
          UPDATE marketplace_task_schedules SET next_run_at = ?
          WHERE id = ? AND enabled = 1 AND next_run_at = ? RETURNING id
        `, iso(nowMs + Number(row.interval_ms)), row.id, row.next_run_at);
        if (!updated) continue;
        const task = await materializeScheduleTask(query, row, now);
        tasks.push(await insertTask(query, task, { scheduleId: row.id, maxAttempts: Number(row.max_attempts) }, now));
      }
      return tasks;
    });
  }

  function normalizeHostRecord(host, workerId = '') {
    const readiness = HOST_READINESS.includes(host?.readiness) ? host.readiness : 'unknown';
    const capabilities = Array.isArray(host?.capabilities) ? host.capabilities : [];
    const publicCapabilities = Array.isArray(host?.publicCapabilities) ? host.publicCapabilities : [];
    return {
      profileId: String(host?.profileId || ''),
      workerId: String(host?.workerId || workerId || ''),
      site: String(host?.site || 'goofish'),
      readiness,
      capabilities,
      publicCapabilities,
      resolving: host?.resolving === true || [...capabilities, ...publicCapabilities].some((cap) => cap?.workerType === 'resolver'),
      health: host?.health && typeof host.health === 'object' ? host.health : {},
    };
  }

  function chooseHostForTask(candidates, row) {
    if (row.required_profile) return candidates.find((host) => host.profileId === row.required_profile) || null;
    if (candidates.length <= 1) return candidates[0] || null;
    const rank = (host) => [
      row.preferred_profile && host.profileId === row.preferred_profile ? 0 : 1,
      String(row.strategy || '').startsWith(`${host.site}_`) && SIGNED_IN_READINESS.has(host.readiness) ? 0 : 1,
      host.readiness === 'ready' ? 0 : host.readiness === 'unknown' ? 1 : 2,
      // an open, idle browser starts the job at once; a stopped one has to launch first
      host.health?.state === 'idle' ? 0 : 1,
      host.position ?? 0,
    ];
    return [...candidates].sort((left, right) => {
      const a = rank(left);
      const b = rank(right);
      for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return a[i] - b[i];
      }
      return 0;
    })[0];
  }

  async function upsertHosts(query, { sessionId, workerId, hosts, nowMs, ttlMs = 30_000 }) {
    const normalized = hosts.map((host, position) => ({ ...normalizeHostRecord(host, workerId), position }));
    const now = iso(nowMs);
    const seenUntil = iso(nowMs + ttlMs);
    for (const host of normalized) {
      await query(`
        INSERT INTO marketplace_task_hosts (
          session_id, profile_id, worker_id, site, readiness,
          capabilities_json, public_capabilities_json, resolving, position,
          health_json, reported_at, seen_until
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (session_id, profile_id) DO UPDATE SET
          worker_id = excluded.worker_id,
          site = excluded.site,
          readiness = excluded.readiness,
          capabilities_json = excluded.capabilities_json,
          public_capabilities_json = excluded.public_capabilities_json,
          resolving = excluded.resolving,
          position = excluded.position,
          health_json = excluded.health_json,
          reported_at = excluded.reported_at,
          seen_until = excluded.seen_until
      `, sessionId, host.profileId, host.workerId, host.site, host.readiness,
        JSON.stringify(host.capabilities), JSON.stringify(host.publicCapabilities),
        host.resolving ? 1 : 0, host.position, JSON.stringify(host.health), now, seenUntil);
    }
    if (normalized.length) {
      const keep = normalized.map(() => '?').join(', ');
      await query(
        `DELETE FROM marketplace_task_hosts WHERE session_id = ? AND profile_id NOT IN (${keep})`,
        sessionId, ...normalized.map((host) => host.profileId),
      );
      const primary = normalized[0];
      await query(`
        INSERT INTO marketplace_task_workers (session_id, worker_id, profile_id, readiness, marketplace, resolving, seen_until)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (session_id) DO UPDATE SET worker_id = excluded.worker_id,
          profile_id = excluded.profile_id, readiness = excluded.readiness,
          marketplace = excluded.marketplace, resolving = excluded.resolving, seen_until = excluded.seen_until
      `, sessionId, primary.workerId, primary.profileId, bestReadiness(normalized), primary.site,
        normalized.some((host) => host.resolving) ? 1 : 0, seenUntil);
    }
    return normalized;
  }

  async function releaseSessionLeasesInTx(query, sessionId, nowMs, reason) {
    const now = iso(nowMs);
    const rows = await query(`
      UPDATE marketplace_tasks SET
        status = 'queued', deferred_attempts = deferred_attempts + 1,
        ready_at = ?, lease_owner = NULL, lease_profile = NULL, lease_expires_at = NULL, last_error = ?
      WHERE lease_owner = ? AND status IN ('leased', 'running')
      RETURNING id, lease_id
    `, now, reason, sessionId);
    for (const { lease_id: leaseId } of rows) {
      if (leaseId) {
        await query(
          "UPDATE marketplace_task_attempts SET ended_at = ?, outcome = 'deferred', error = ?, error_code = ? WHERE lease_id = ? AND ended_at IS NULL",
          now, reason, classifyErrorCode(reason), leaseId,
        );
      }
    }
    return rows.length;
  }

  function releaseSessionLeases(sessionId, { reason = 'Worker restarted before finishing' } = {}) {
    if (!sessionId) throw new Error('A worker session is required');
    return transaction(async (query) => {
      if (postgres) await query("SELECT pg_advisory_xact_lock(hashtext('marketplace_task_session:' || ?))", sessionId);
      return releaseSessionLeasesInTx(query, sessionId, clock(), reason);
    }).then((count) => {
      if (count > 0) work.emit('work');
      return count;
    });
  }

  function reportHosts({ sessionId, workerId = '', hosts = [], ttlMs = 30_000 }) {
    if (!sessionId) throw new Error('A worker session is required');
    if (!Array.isArray(hosts) || !hosts.length) return Promise.resolve([]);
    return transaction(async (query) => {
      const nowMs = clock();
      return upsertHosts(query, { sessionId, workerId, hosts, nowMs, ttlMs });
    });
  }

  function listActiveTasksBySession() {
    return transaction(async (query) => {
      const now = iso(clock());
      const rows = await query(`
        SELECT task.id, task.envelope_json, task.status, task.lease_owner, task.lease_profile,
          task.lease_expires_at, attempt.started_at
        FROM marketplace_tasks AS task
        LEFT JOIN marketplace_task_attempts AS attempt
          ON attempt.task_id = task.id AND attempt.attempt = task.attempt
        WHERE task.status IN (${LEASED}) AND task.lease_owner IS NOT NULL AND task.lease_expires_at > ?
        ORDER BY attempt.started_at, task.id
      `, now);
      // every task a worker is running: one per browser
      const out = new Map();
      for (const row of rows) {
        const envelope = JSON.parse(row.envelope_json);
        if (!out.has(row.lease_owner)) out.set(row.lease_owner, []);
        out.get(row.lease_owner).push({
          taskId: row.id,
          ref: taskRef(envelope.strategy, row.id),
          label: taskLabel(envelope),
          strategy: envelope.strategy || '',
          status: row.status,
          startedAt: row.started_at || null,
          expiresAt: row.lease_expires_at || null,
          browserProfileId: row.lease_profile || '',
        });
      }
      return out;
    });
  }

  function listHosts({ activeOnly = false } = {}) {
    return transaction(async (query) => {
      const now = iso(clock());
      const rows = await query(`
        SELECT h.*,
          CASE WHEN EXISTS (
            SELECT 1 FROM marketplace_tasks AS task WHERE task.lease_owner = h.session_id
              AND (task.lease_profile IS NULL OR task.lease_profile = h.profile_id)
              AND task.status IN (${LEASED}) AND task.lease_expires_at > ?
          ) THEN 'busy' ELSE h.readiness END AS effective_readiness
        FROM marketplace_task_hosts AS h
        ${activeOnly ? 'WHERE h.seen_until > ?' : ''}
        ORDER BY h.worker_id, h.session_id, h.position, h.profile_id
      `, ...(activeOnly ? [now, now] : [now]));
      return rows.map((row) => ({
        sessionId: row.session_id,
        ...hostFromRow(row),
        readiness: row.effective_readiness,
      }));
    });
  }

  function claim({ sessionId, capabilities, leaseMs = 180_000, worker = null, hosts = null, releaseOrphaned = false }) {
    if (!sessionId) throw new Error('A worker session is required');
    positiveInteger(leaseMs, 'leaseMs');
    const hostList = Array.isArray(hosts)
      ? hosts
      : worker
        ? [{
          profileId: worker.profileId || '',
          workerId: worker.id || '',
          site: worker.marketplace || 'goofish',
          readiness: worker.readiness || 'unknown',
          capabilities: Array.isArray(capabilities) ? capabilities : [],
          publicCapabilities: [],
          resolving: Boolean(worker.resolving),
          health: worker.health || {},
        }]
        : null;
    if (hostList && !hostList.length) return Promise.resolve(null);
    if (!hostList && (!Array.isArray(capabilities) || !capabilities.length)) return Promise.resolve(null);
    return transaction(async (query) => {
      const profileLocks = hostList
        ? [...new Set(hostList.map((host) => String(host?.profileId || '')).filter(Boolean))].sort()
        : [];
      if (postgres) {
        for (const profileId of profileLocks) {
          await query("SELECT pg_advisory_xact_lock(hashtext('marketplace_task_profile:' || ?))", profileId);
        }
        await query("SELECT pg_advisory_xact_lock(hashtext('marketplace_task_session:' || ?))", sessionId);
      }
      const nowMs = clock();
      const now = iso(nowMs);
      const workerId = worker?.id || hostList?.[0]?.workerId || '';
      const storedHosts = hostList
        ? await upsertHosts(query, { sessionId, workerId, hosts: hostList, nowMs })
        : [];
      await reapExpired(query, nowMs);
      if (releaseOrphaned) {
        await releaseSessionLeasesInTx(query, sessionId, nowMs, 'Worker restarted before finishing');
      }
      // A worker that reports its browsers runs one task per browser (each host's profile
      // lease is checked below); an older worker runs one task at a time.
      const [busy] = await query(`
        SELECT id FROM marketplace_tasks WHERE lease_owner = ? AND status IN (${LEASED})
          ${hostList ? 'AND lease_profile IS NULL' : ''}
        LIMIT 1
      `, sessionId);
      if (busy) return null;

      let allSitesBlocked = false;
      const blockedSites = [];
      if (workerId) {
        const policyRows = await query('SELECT * FROM marketplace_worker_policies WHERE worker_id = ?', workerId);
        for (const policyRow of policyRows) {
          const policy = policyFromRow(policyRow, nowMs);
          if (!policy || (!policy.activeTimeBlock && !policy.activeCooldown)) continue;
          if (policy.site === 'all') allSitesBlocked = true;
          else if (POLICY_SITES.has(policy.site)) blockedSites.push(policy.site);
        }
      }

      let eligibleHosts = [];
      let claimCapabilities = [];
      if (hostList) {
        for (const host of storedHosts) {
          const claimable = claimableCapabilities(host);
          if (!claimable.length) continue;
          if (host.profileId) {
            const [profileLease] = await query(`
              SELECT task.id FROM marketplace_tasks AS task
              LEFT JOIN marketplace_task_workers AS owner ON owner.session_id = task.lease_owner
              WHERE task.status IN (${LEASED})
                AND (task.lease_profile = ? OR (task.lease_profile IS NULL AND owner.profile_id = ?))
              LIMIT 1
            `, host.profileId, host.profileId);
            if (profileLease) continue;
          }
          eligibleHosts.push({ ...host, claimable });
        }
        if (!eligibleHosts.length) return null;
        const seenCap = new Set();
        for (const host of eligibleHosts) {
          for (const cap of host.claimable) {
            const key = `${cap.workerType}:${cap.strategy}`;
            if (seenCap.has(key)) continue;
            seenCap.add(key);
            claimCapabilities.push(cap);
          }
        }
      } else {
        claimCapabilities = capabilities;
      }

      const terms = claimCapabilities.map(() => '(worker_type = ? AND strategy = ?)').join(' OR ');
      const values = claimCapabilities.flatMap(({ workerType, strategy }) => [workerType, strategy]);
      const eligibleProfiles = [...new Set(eligibleHosts.map((host) => host.profileId).filter(Boolean))];
      const ownProfileClause = eligibleProfiles.length
        ? `task.preferred_profile IN (${eligibleProfiles.map(() => '?').join(', ')})`
        : '0 = 1';
      // a task only one browser may run: that browser must be among this worker's free hosts
      // and able to run the task (checked again when the host is chosen)
      const requiredProfileHosts = eligibleHosts.filter((host) => host.profileId && host.claimable.length);
      const requiredProfileClause = requiredProfileHosts.length
        ? `(${requiredProfileHosts.map((host) => `(task.required_profile = ? AND task.strategy IN (${host.claimable.map(() => '?').join(', ')}))`).join(' OR ')})`
        : '0 = 1';
      const requiredProfileValues = requiredProfileHosts.flatMap((host) => [host.profileId, ...host.claimable.map((cap) => cap.strategy)]);
      let pacingClause = '';
      if (allSitesBlocked) {
        pacingClause = `AND (task.schedule_id IS NULL OR task.worker_type <> 'collector' OR task.envelope_json LIKE '%"manualTrigger":true%')`;
      } else if (blockedSites.length) {
        const siteChecks = blockedSites.map((site) => `task.strategy LIKE '${site}_%'`).join(' OR ');
        pacingClause = `AND (task.schedule_id IS NULL OR task.worker_type <> 'collector' OR task.envelope_json LIKE '%"manualTrigger":true%' OR NOT (${siteChecks}))`;
      }
      const lock = postgres ? 'FOR UPDATE SKIP LOCKED' : '';
      const [row] = await query(`
        SELECT task.id, task.worker_type, task.strategy, task.preferred_profile, task.required_profile FROM marketplace_tasks AS task
        WHERE task.status = 'queued' AND task.ready_at <= ?
          AND (${terms})
          ${pacingClause}
          AND (task.required_profile IS NULL OR ${requiredProfileClause})
          AND (
            ${ownProfileClause}
            OR (task.preferred_profile IS NULL AND task.preferred_worker = ?)
            OR (
              NOT EXISTS (
                SELECT 1 FROM marketplace_task_hosts AS preferred
                WHERE preferred.session_id <> ? AND preferred.readiness = 'ready'
                  AND preferred.resolving = 1 AND preferred.seen_until > ?
                  AND task.strategy = (preferred.site || '_detail')
                  AND ((task.preferred_profile IS NOT NULL AND preferred.profile_id = task.preferred_profile)
                    OR (task.preferred_profile IS NULL AND preferred.worker_id = task.preferred_worker))
                  AND NOT EXISTS (
                    SELECT 1 FROM marketplace_tasks AS busy
                    WHERE (busy.lease_profile = preferred.profile_id
                        OR (busy.lease_owner = preferred.session_id AND busy.lease_profile IS NULL))
                      AND busy.status IN (${LEASED})
                  )
              )
              AND NOT EXISTS (
                SELECT 1 FROM marketplace_task_workers AS preferred
                WHERE preferred.session_id <> ? AND preferred.readiness = 'ready'
                  AND preferred.resolving = 1 AND preferred.seen_until > ?
                  AND task.strategy = (preferred.marketplace || '_detail')
                  AND ((task.preferred_profile IS NOT NULL AND preferred.profile_id = task.preferred_profile)
                    OR (task.preferred_profile IS NULL AND preferred.worker_id = task.preferred_worker))
                  AND NOT EXISTS (
                    SELECT 1 FROM marketplace_task_hosts AS modern
                    WHERE modern.session_id = preferred.session_id
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM marketplace_tasks AS busy
                    WHERE busy.lease_owner = preferred.session_id AND busy.status IN (${LEASED})
                  )
              )
            )
          )
        ORDER BY CASE WHEN (${ownProfileClause}) OR
          (task.preferred_profile IS NULL AND task.preferred_worker = ?) THEN 0 ELSE 1 END,
          ready_at, created_at, id LIMIT 1 ${lock}
      `, now, ...values, ...requiredProfileValues, ...eligibleProfiles, workerId,
        sessionId, now, sessionId, now, ...eligibleProfiles, workerId);
      if (!row) {
        // Phase 1 JIT blueprint materialization: only materialize a due schedule when an
        // eligible, unblocked worker is actually ready to run it (most-overdue first).
        if (allSitesBlocked) return null;
        const dueSchedules = await query(`
          SELECT * FROM marketplace_task_schedules AS schedule
          WHERE enabled = 1 AND next_run_at <= ? AND NOT EXISTS (
            SELECT 1 FROM marketplace_tasks WHERE schedule_id = schedule.id AND status IN (${ACTIVE})
          )
          ORDER BY next_run_at ASC, id ASC LIMIT 50
          ${lock}
        `, now);
        const capSet = new Set(claimCapabilities.map((c) => `${c.workerType}:${c.strategy}`));
        const hasResolverCap = claimCapabilities.some((c) => c.workerType === 'resolver');
        const blockedSiteSet = new Set(blockedSites);
        for (const sched of dueSchedules) {
          const parsed = JSON.parse(sched.envelope_json);
          if (parsed.strategy === 'resolve_query') {
            if (!hasResolverCap || typeof onResolveQuerySchedule !== 'function') continue;
            const nextDelay = jitteredIntervalMs(Number(sched.interval_ms), rng, scheduleJitterRatio);
            const [advanced] = await query(`
              UPDATE marketplace_task_schedules SET next_run_at = ?
              WHERE id = ? AND enabled = 1 AND next_run_at = ? RETURNING id
            `, iso(nowMs + nextDelay), sched.id, sched.next_run_at);
            if (!advanced) continue;
            return { __resolveQuerySchedule: { scheduleId: sched.id, envelope: parsed } };
          }
          if (!capSet.has(`${parsed.workerType}:${parsed.strategy}`)) continue;
          const site = strategySite(parsed.strategy);
          if (parsed.workerType === 'collector' && site && blockedSiteSet.has(site)) continue;
          const nextDelay = jitteredIntervalMs(Number(sched.interval_ms), rng, scheduleJitterRatio);
          const [advanced] = await query(`
            UPDATE marketplace_task_schedules SET next_run_at = ?
            WHERE id = ? AND enabled = 1 AND next_run_at = ? RETURNING id
          `, iso(nowMs + nextDelay), sched.id, sched.next_run_at);
          if (!advanced) continue;
          const task = await materializeScheduleTask(query, sched, now);
          const matchingHosts = eligibleHosts.filter((host) => host.claimable.some(
            (cap) => cap.workerType === task.workerType && cap.strategy === task.strategy,
          ));
          const chosenHost = chooseHostForTask(matchingHosts, {
            worker_type: task.workerType, strategy: task.strategy, preferred_profile: null,
          });
          const leaseProfile = chosenHost?.profileId || null;
          const leaseId = randomUUID();
          const [leased] = await query(`
            INSERT INTO marketplace_tasks (
              id, envelope_json, schedule_id, status, worker_type, strategy,
              created_at, ready_at, max_attempts, attempt, lease_id, lease_owner, lease_profile, lease_expires_at
            )
            VALUES (?, ?, ?, 'leased', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
            RETURNING *
          `, task.taskId, JSON.stringify(task), sched.id, task.workerType, task.strategy,
            now, now, sched.max_attempts, leaseId, sessionId, leaseProfile, iso(nowMs + leaseMs));
          if (!leased) continue;
          await query(`
            INSERT INTO marketplace_task_attempts (task_id, attempt, lease_id, session_id, started_at, profile_id)
            VALUES (?, 1, ?, ?, ?, ?)
          `, task.taskId, leaseId, sessionId, now, leaseProfile);
          return taskFromRow(leased);
        }
        return null;
      }
      const matchingHosts = eligibleHosts.filter((host) => host.claimable.some(
        (cap) => cap.workerType === row.worker_type && cap.strategy === row.strategy,
      ));
      const chosenHost = chooseHostForTask(matchingHosts, row);
      if (row.required_profile && !chosenHost) return null;
      const leaseProfile = chosenHost?.profileId || null;
      const leaseId = randomUUID();
      const [leased] = await query(`
        UPDATE marketplace_tasks SET status = 'leased', attempt = attempt + 1,
          lease_id = ?, lease_owner = ?, lease_profile = ?, lease_expires_at = ? WHERE id = ? AND status = 'queued'
        RETURNING *
      `, leaseId, sessionId, leaseProfile, iso(nowMs + leaseMs), row.id);
      if (!leased) return null;
      await query(`
        INSERT INTO marketplace_task_attempts (task_id, attempt, lease_id, session_id, started_at, profile_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `, row.id, leased.attempt, leaseId, sessionId, now, leaseProfile);
      return taskFromRow(leased);
    }).then(async (result) => {
      if (result?.__resolveQuerySchedule && typeof onResolveQuerySchedule === 'function') {
        const fired = await onResolveQuerySchedule(result.__resolveQuerySchedule);
        if (fired?.listingCount > 0) {
          work.emit('work');
          return claim({ sessionId, worker, hosts, capabilities, leaseMs, releaseOrphaned: false });
        }
        return null;
      }
      return result;
    });
  }

  // Writes a successful attempt's listings and detail where they belong. With keepResult the
  // projection's summary is folded into the task's result; a late result whose task has
  // moved on (taken by another attempt, or cancelled) adds its listings and leaves the task be.
  async function projectSuccess(query, client, row, { worker, result, observations = [], detail = null, keepResult = true }) {
    if (!(observations.length || detail || JSON.parse(row.envelope_json).taskType === 'resolve_backlog_listing')) return null;
    if (!projectTaskResults) throw new Error('Task result projection is not configured.');
    const projected = await projectTaskResults(client, taskFromRow(row), worker, observations, detail);
    if (keepResult && projected && typeof projected === 'object' && !Array.isArray(projected)) {
      const mergedJson = JSON.stringify({ ...(result && typeof result === 'object' ? result : {}), ...projected });
      await query('UPDATE marketplace_tasks SET result_json = ? WHERE id = ?', mergedJson, row.id);
      row.result_json = mergedJson;
    }
    return projected;
  }

  function withLease({ taskId, sessionId, leaseId }, update) {
    return transaction(async (query, client) => {
      const nowMs = clock();
      const now = iso(nowMs);
      const rows = await update(query, nowMs, [
        taskId, sessionId, leaseId, now,
      ], client);
      if (!rows[0]) throw conflict('Attempt no longer owns this task or the transition is invalid.', 'stale_task_lease');
      return taskFromRow(rows[0]);
    });
  }
  const leaseFilter = 'id = ? AND lease_owner = ? AND lease_id = ? AND lease_expires_at > ?';

  // Idle workers wait on this (a long poll) so a new task starts at once instead of
  // at their next poll.
  const work = new EventEmitter();
  work.setMaxListeners(0);
  const announceWork = (result) => { work.emit('work'); return result; };
  // Wakes early when work is announced (a new task, a schedule run, a command for the
  // workers), and on time when a schedule or a retry falls due during the wait.
  async function waitForWork(ms) {
    const nowMs = clock();
    // only what falls due later: work already due that this worker could not take must
    // not end the wait at once, or an idle worker would spin
    const now = iso(nowMs);
    const [due] = await transaction((query) => query(`
      SELECT MIN(due) AS due FROM (
        SELECT MIN(next_run_at) AS due FROM marketplace_task_schedules WHERE enabled = 1 AND next_run_at > ?
        UNION ALL SELECT MIN(ready_at) AS due FROM marketplace_tasks WHERE status = 'queued' AND ready_at > ?
      ) AS upcoming
    `, now, now));
    const untilDue = due?.due ? Math.max(0, Date.parse(due.due) - nowMs) : Infinity;
    const waitMs = Math.min(ms, untilDue);
    if (waitMs <= 0) return;
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); work.off('work', done); resolve(); };
      const timer = setTimeout(done, waitMs);
      work.on('work', done);
    });
  }

  function scheduleFromRow(row) {
    const task = JSON.parse(row.envelope_json);
    return {
      id: row.id,
      ref: scheduleRef(row.id),
      label: taskLabel(task),
      task,
      intervalMs: Number(row.interval_ms),
      nextRunAt: row.next_run_at,
      enabled: Number(row.enabled) === 1,
      ...(row.state_json ? { explorerState: parseExplorerState(row.state_json) } : {}),
      latestTask: row.latest_id ? {
        id: row.latest_id,
        ref: taskRef(task.strategy, row.latest_id),
        status: row.latest_status,
        createdAt: row.latest_created_at,
        startedAt: row.latest_started_at || null,
        endedAt: row.latest_ended_at || null,
      } : null,
    };
  }

  return {
    submit(task, { scheduleId = null, maxAttempts, readyAt, activeKey, preferredProfile, preferredWorker, requiredProfile } = {}) {
      const envelope = normalizeTaskEnvelope(task);
      if (readyAt != null) readyAt = iso(Date.parse(readyAt));
      return transaction((query) => insertTask(query, envelope, { scheduleId, maxAttempts, readyAt, activeKey, preferredProfile, preferredWorker, requiredProfile }, iso(clock())))
        .then(announceWork);
    },
    waitForWork,
    wake() { work.emit('work'); },
    attempts(taskId) {
      return transaction(async (query) => (await query(`
        SELECT attempt.*, worker.worker_id FROM marketplace_task_attempts AS attempt
        LEFT JOIN marketplace_task_workers AS worker ON worker.session_id = attempt.session_id
        WHERE attempt.task_id = ? ORDER BY attempt.attempt
      `, taskId)).map((row) => ({
        attempt: Number(row.attempt), leaseId: row.lease_id, sessionId: row.session_id, workerId: row.worker_id || '',
        startedAt: row.started_at, endedAt: row.ended_at, outcome: row.outcome, error: row.error,
        errorCode: row.error_code || classifyErrorCode(row.error),
      })));
    },
    updateSchedule(id, { task, intervalMs, nextRunAt }) {
      positiveInteger(intervalMs, 'intervalMs');
      const envelope = normalizeTaskEnvelope({ ...task, taskId: id });
      return transaction(async (query) => {
        const [row] = await query('SELECT * FROM marketplace_task_schedules WHERE id = ?', id);
        if (!row) return null;
        // a shorter interval should not leave the next run further away than one interval
        const soonest = iso(clock() + intervalMs);
        const next = nextRunAt == null ? (row.next_run_at > soonest ? soonest : row.next_run_at) : iso(Date.parse(nextRunAt));
        const [updated] = await query(`
          UPDATE marketplace_task_schedules SET envelope_json = ?, interval_ms = ?, next_run_at = ?
          WHERE id = ? RETURNING *
        `, JSON.stringify(envelope), intervalMs, next, id);
        return scheduleFromRow(updated);
      });
    },
    // the schedules alone (no tasks, workers or timeline), for a lookup by what a schedule runs
    listSchedules() {
      return transaction(async (query) => (await query('SELECT * FROM marketplace_task_schedules ORDER BY next_run_at, id')).map(scheduleFromRow));
    },
    deleteSchedule(id) {
      return transaction(async (query) => {
        // queued runs go with it; a run already on a worker finishes and stays in the history
        await query(`UPDATE marketplace_tasks SET status = 'cancelled' WHERE schedule_id = ? AND status = 'queued'`, id);
        await query('UPDATE marketplace_tasks SET schedule_id = NULL WHERE schedule_id = ?', id);
        return Boolean((await query('DELETE FROM marketplace_task_schedules WHERE id = ? RETURNING id', id))[0]);
      });
    },
    runScheduleNow(id) {
      return transaction(async (query) => {
        const [row] = await query('SELECT * FROM marketplace_task_schedules WHERE id = ?', id);
        if (!row) return null;
        const [active] = await query(`SELECT id FROM marketplace_tasks WHERE schedule_id = ? AND status IN (${ACTIVE})`, id);
        if (active) throw conflict('This schedule already has a run queued or in progress.', 'schedule_run_active');
        const stored = JSON.parse(row.envelope_json);
        if (stored.strategy === 'resolve_query' && typeof onResolveQuerySchedule === 'function') {
          return { __resolveQuerySchedule: { scheduleId: id, envelope: stored, manualTrigger: true } };
        }
        const now = iso(clock());
        const task = await materializeScheduleTask(query, row, now, { manualTrigger: true });
        return insertTask(query, task, { scheduleId: id, maxAttempts: Number(row.max_attempts) }, now);
      }).then(async (result) => {
        if (result?.__resolveQuerySchedule) {
          const fired = await onResolveQuerySchedule(result.__resolveQuerySchedule);
          announceWork(fired);
          return fired?.tasks?.[0] || { groupId: fired?.groupId || '', listingCount: fired?.listingCount || 0 };
        }
        return announceWork(result);
      });
    },
    get(taskId) {
      return transaction(async (query) => taskFromRow((await query(`
        SELECT task.*, owner.profile_id AS browser_profile_id,
            latest_attempt.started_at AS latest_started_at, latest_attempt.ended_at AS latest_ended_at
        FROM marketplace_tasks AS task
        LEFT JOIN marketplace_task_workers AS owner ON owner.session_id = task.lease_owner
          LEFT JOIN marketplace_task_attempts AS latest_attempt ON latest_attempt.task_id = task.id AND latest_attempt.attempt = task.attempt
        WHERE task.id = ?
      `, taskId))[0]));
    },
    // The most recent task of this kind that worked, to copy for a health check.
    // -> task envelope or null
    latestSucceeded(strategy, { days = 14 } = {}) {
      return transaction(async (query) => {
        const [row] = await query(`
          SELECT envelope_json FROM marketplace_tasks
          WHERE strategy = ? AND status = 'succeeded' AND created_at >= ?
          ORDER BY created_at DESC LIMIT 1
        `, String(strategy), iso(clock() - days * 86_400_000));
        return row ? JSON.parse(row.envelope_json) : null;
      });
    },
    // What each browser's health is worked out from (marketplace-host-health.js): every
    // browser a worker reported in the last `hostDays`, the latest report of each, and the
    // finished attempts since, newest first, with the browser that ran them. Attempts from
    // before profile_id was recorded fall back to the worker's main browser.
    // -> { hosts: [...], attempts: [...] }
    healthInputs({ days = 7, hostDays = 2, perStrategy = 12 } = {}) {
      const since = iso(clock() - days * 86_400_000);
      const hostsSince = iso(clock() - hostDays * 86_400_000);
      const now = iso(clock());
      return transaction(async (query) => {
        const reported = await query(`
          SELECT * FROM marketplace_task_hosts WHERE reported_at >= ?
          ORDER BY reported_at DESC, seen_until DESC
        `, hostsSince);
        // the latest report of each browser on each worker, per site it signs in to (a worker
        // that restarted has a new session)
        const seenHosts = new Set();
        const hostRows = reported.filter((row) => {
          const key = `${row.worker_id}\u0000${row.profile_id}\u0000${row.site}`;
          if (seenHosts.has(key)) return false;
          seenHosts.add(key);
          return true;
        }).sort((a, b) => String(a.worker_id).localeCompare(String(b.worker_id)) || (a.position - b.position) || String(a.profile_id).localeCompare(String(b.profile_id)));
        const parse = (text) => { try { return JSON.parse(text || 'null'); } catch { return null; } };
        const hosts = hostRows.map((row) => ({
          workerId: row.worker_id,
          profileId: row.profile_id,
          site: row.site,
          readiness: row.readiness,
          online: row.seen_until > now,
          reportedAt: row.reported_at,
          capabilities: (parse(row.capabilities_json) || []).map((cap) => cap?.strategy).filter(Boolean),
          publicCapabilities: (parse(row.public_capabilities_json) || []).map((cap) => cap?.strategy).filter(Boolean),
          health: parse(row.health_json) || {},
        }));
        const attemptRows = await query(`
          SELECT * FROM (
            SELECT attempt.started_at, attempt.ended_at, attempt.outcome, attempt.error, attempt.error_code,
              COALESCE(attempt.profile_id, owner.profile_id) AS profile_id,
              COALESCE(owner.worker_id, (SELECT h.worker_id FROM marketplace_task_hosts AS h WHERE h.session_id = attempt.session_id LIMIT 1)) AS worker_id,
              task.strategy, task.status, task.result_json, task.id AS task_id,
              ROW_NUMBER() OVER (
                PARTITION BY COALESCE(attempt.profile_id, owner.profile_id), task.strategy
                ORDER BY attempt.started_at DESC
              ) AS recent_rank
            FROM marketplace_task_attempts AS attempt
            JOIN marketplace_tasks AS task ON task.id = attempt.task_id
            LEFT JOIN marketplace_task_workers AS owner ON owner.session_id = attempt.session_id
            WHERE attempt.started_at >= ? AND attempt.ended_at IS NOT NULL
          ) AS recent
          WHERE recent_rank <= ?
          ORDER BY started_at DESC
        `, since, perStrategy);
        const attempts = attemptRows.map((row) => ({
          taskId: row.task_id,
          profileId: row.profile_id || '',
          workerId: row.worker_id || '',
          strategy: row.strategy,
          outcome: row.outcome,
          error: row.error || '',
          errorCode: row.error_code || '',
          startedAt: row.started_at,
          endedAt: row.ended_at,
          // a succeeded attempt is the task's last one, so the task's result is its result
          result: row.outcome === 'succeeded' ? parse(row.result_json) : null,
        }));
        return { hosts, attempts };
      });
    },
    // What a listing's timeline says about the tasks that touched it: the kind, the
    // query and, for an explore round, whether it was a seed or a random walk.
    // -> Map(taskId -> summary); unknown IDs are left out.
    summaries(taskIds = []) {
      const ids = [...new Set(taskIds.map((id) => String(id || '').trim()).filter(Boolean))].slice(0, 200);
      if (!ids.length) return Promise.resolve(new Map());
      return transaction(async (query) => {
        const rows = await query(`
          SELECT id, envelope_json, schedule_id, status FROM marketplace_tasks
          WHERE id IN (${ids.map(() => '?').join(', ')})
        `, ...ids);
        return new Map(rows.map((row) => {
          const task = JSON.parse(row.envelope_json);
          const payload = task.payload || {};
          return [row.id, {
            taskId: row.id,
            ref: taskRef(task.strategy, row.id),
            strategy: task.strategy || '',
            label: taskLabel(task),
            query: String(payload.query || ''),
            querySource: String(payload.querySource || ''),
            roundNumber: Number.isInteger(payload.roundNumber) ? payload.roundNumber : null,
            scheduleRef: row.schedule_id == null ? '' : scheduleRef(row.schedule_id),
            origin: taskOrigin(task, row.schedule_id),
            status: row.status,
          }];
        }));
      });
    },
    list(options = {}) {
      return transaction(async (query) => {
        const schedules = await query(`
          SELECT schedule.*, latest.id AS latest_id, latest.status AS latest_status, latest.created_at AS latest_created_at,
            latest_attempt.started_at AS latest_started_at, latest_attempt.ended_at AS latest_ended_at
          FROM marketplace_task_schedules AS schedule
          LEFT JOIN marketplace_tasks AS latest ON latest.id = (
            SELECT id FROM marketplace_tasks WHERE schedule_id = schedule.id
            ORDER BY created_at DESC, id DESC LIMIT 1
          )
          LEFT JOIN marketplace_task_attempts AS latest_attempt ON latest_attempt.task_id = latest.id AND latest_attempt.attempt = latest.attempt
          ORDER BY next_run_at, schedule.id LIMIT 100
        `);
        // with the worker of each task's latest attempt (the lease owner is cleared when it ends)
        const tasks = await query(`
          SELECT task.*, owner.profile_id AS browser_profile_id,
            latest_attempt.started_at AS latest_started_at, latest_attempt.ended_at AS latest_ended_at, (
            SELECT worker.worker_id FROM marketplace_task_attempts AS attempt
            LEFT JOIN marketplace_task_workers AS worker ON worker.session_id = attempt.session_id
            WHERE attempt.task_id = task.id ORDER BY attempt.attempt DESC LIMIT 1
          ) AS last_worker_id
          FROM marketplace_tasks AS task
          LEFT JOIN marketplace_task_workers AS owner ON owner.session_id = task.lease_owner
          LEFT JOIN marketplace_task_attempts AS latest_attempt ON latest_attempt.task_id = task.id AND latest_attempt.attempt = task.attempt
          ORDER BY task.created_at DESC, task.id LIMIT 100
        `);
        // attempts for the per-worker timeline (default last 12h, or custom [timelineFrom, timelineTo] up to 30d)
        const currentMs = clock();
        const parsedFrom = options?.timelineFrom != null ? Date.parse(options.timelineFrom) : NaN;
        const parsedTo = options?.timelineTo != null ? Date.parse(options.timelineTo) : NaN;
        const timelineFromMs = Number.isFinite(parsedFrom)
          ? Math.max(currentMs - 30 * 24 * 3_600_000, parsedFrom)
          : currentMs - 12 * 3_600_000;
        const timelineFrom = iso(timelineFromMs);
        const timelineToIso = Number.isFinite(parsedTo) && parsedTo >= timelineFromMs
          ? iso(Math.min(parsedTo, timelineFromMs + 30 * 24 * 3_600_000))
          : null;
        const timelineLimit = timelineToIso || Number.isFinite(parsedFrom) ? 1500 : 500;
        const attempts = timelineToIso
          ? await query(`
            SELECT attempt.*, task.envelope_json, task.schedule_id, worker.worker_id, worker.marketplace
            FROM marketplace_task_attempts AS attempt
            JOIN marketplace_tasks AS task ON task.id = attempt.task_id
            LEFT JOIN marketplace_task_workers AS worker ON worker.session_id = attempt.session_id
            WHERE attempt.started_at >= ? AND attempt.started_at <= ?
            ORDER BY attempt.started_at DESC LIMIT ${timelineLimit}
          `, timelineFrom, timelineToIso)
          : await query(`
            SELECT attempt.*, task.envelope_json, task.schedule_id, worker.worker_id, worker.marketplace
            FROM marketplace_task_attempts AS attempt
            JOIN marketplace_tasks AS task ON task.id = attempt.task_id
            LEFT JOIN marketplace_task_workers AS worker ON worker.session_id = attempt.session_id
            WHERE attempt.started_at >= ? ORDER BY attempt.started_at DESC LIMIT ${timelineLimit}
          `, timelineFrom);
        const now = iso(currentMs);
        const hostRows = await query(`
          SELECT h.*,
            CASE WHEN EXISTS (
              SELECT 1 FROM marketplace_tasks AS task WHERE task.lease_owner = h.session_id
                AND (task.lease_profile IS NULL OR task.lease_profile = h.profile_id)
                AND task.status IN (${LEASED}) AND task.lease_expires_at > ?
            ) THEN 'busy' ELSE h.readiness END AS effective_readiness
          FROM marketplace_task_hosts AS h WHERE h.seen_until > ?
          ORDER BY h.worker_id, h.session_id, h.position, h.profile_id
        `, now, now);
        const legacyWorkers = await query(`
          SELECT w.session_id, w.worker_id, w.profile_id, w.marketplace,
            CASE WHEN EXISTS (
              SELECT 1 FROM marketplace_tasks AS task WHERE task.lease_owner = w.session_id
              AND task.status IN (${LEASED}) AND task.lease_expires_at > ?
            ) THEN 'busy' ELSE w.readiness END AS readiness
          FROM marketplace_task_workers AS w
          WHERE w.seen_until > ?
            AND NOT EXISTS (SELECT 1 FROM marketplace_task_hosts AS h WHERE h.session_id = w.session_id)
          ORDER BY w.worker_id, w.session_id
        `, now, now);
        const hosts = hostRows.map((row) => ({
          sessionId: row.session_id,
          ...hostFromRow(row),
          readiness: row.effective_readiness,
        }));
        const nowMs = clock();
        const policyRows = await query('SELECT * FROM marketplace_worker_policies');
        const policiesByWorker = new Map();
        for (const row of policyRows) {
          const policy = policyFromRow(row, nowMs);
          if (!policy) continue;
          if (!policiesByWorker.has(policy.workerId)) policiesByWorker.set(policy.workerId, {});
          policiesByWorker.get(policy.workerId)[policy.site] = policy;
        }
        const scheduleList = schedules.map((row) => {
          const sched = scheduleFromRow(row);
          const waitReason = computeScheduleWaitReason(sched, { hosts, policiesByWorker, nowMs });
          return waitReason ? { ...sched, waitReason } : sched;
        });
        return {
          workers: [
            ...hosts.map((host) => ({
              sessionId: host.sessionId,
              workerId: host.workerId,
              profileId: host.profileId,
              marketplace: host.site,
              readiness: host.readiness,
              health: host.health,
            })),
            ...legacyWorkers.map((row) => ({
              sessionId: row.session_id,
              workerId: row.worker_id,
              profileId: row.profile_id || '',
              marketplace: row.marketplace,
              readiness: row.readiness,
            })),
          ],
          hosts,
          schedules: scheduleList,
          tasks: tasks.map(taskFromRow),
          timeline: {
            from: timelineFrom,
            to: timelineToIso || now,
            attempts: attempts.map((row) => {
              const task = JSON.parse(row.envelope_json);
              const strategySite = String(task.strategy || '').startsWith('facebook') ? 'facebook'
                : String(task.strategy || '').startsWith('goofish') ? 'goofish' : '';
              return {
                taskId: row.task_id, ref: taskRef(task.strategy, row.task_id), label: taskLabel(task), strategy: task.strategy,
                scheduleId: row.schedule_id, attempt: Number(row.attempt), sessionId: row.session_id, workerId: row.worker_id || '',
                marketplace: strategySite || row.marketplace || '', startedAt: row.started_at, endedAt: row.ended_at, outcome: row.outcome,
              };
            }),
          },
        };
      });
    },
    // One page of the task history for the Tasks table: filtered by free text (search words,
    // listing title, error, task ID, worker, or the short reference like GS-1A2B3C), status,
    // site and kind, sorted on a known column, with the total for the pager.
    queryTasks({ text = '', status = '', site = '', kind = '', preset = '', since = '', groupId = '', grouped = false, sort = 'createdAt', dir = 'desc', page = 1, size = 25 } = {}) {
      const pageSize = Math.min(200, Math.max(1, Number.parseInt(size, 10) || 25));
      const pageNumber = Math.max(1, Number.parseInt(page, 10) || 1);
      const order = TASK_SORTS[sort] || TASK_SORTS.createdAt;
      const direction = String(dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
      const sinceMsMap = { '24h': 24 * 3_600_000, '7d': 7 * 24 * 3_600_000, '30d': 30 * 24 * 3_600_000 };
      const sinceMs = sinceMsMap[String(since || '').toLowerCase()] || 0;
      return transaction(async (query) => {
        const where = [];
        const params = [];
        if (status === 'active') where.push(`task.status IN (${ACTIVE})`);
        else if (status) { where.push('task.status = ?'); params.push(String(status)); }
        if (site) { where.push("task.strategy LIKE ? ESCAPE '\\'"); params.push(`${likeEscape(String(site))}\\_%`); }
        if (kind) { where.push("task.strategy LIKE ? ESCAPE '\\'"); params.push(`%\\_${likeEscape(String(kind))}`); }
        if (preset === 'collections') {
          where.push("task.worker_type = 'collector'");
        } else if (preset === 'resolves') {
          where.push("task.worker_type = 'resolver'");
        } else if (preset === 'sold_checks') {
          where.push("task.worker_type = 'resolver' AND (LOWER(task.envelope_json) LIKE '%sold check%' OR LOWER(task.envelope_json) LIKE '%sold recheck%' OR LOWER(task.envelope_json) LIKE '%\"scope\":\"recheck\"%')");
        } else if (preset === 'attention') {
          where.push("(task.status = 'failed' OR (task.last_error IS NOT NULL AND task.last_error != '' AND task.status != 'succeeded'))");
        }
        if (sinceMs > 0) {
          where.push('task.created_at >= ?');
          params.push(iso(clock() - sinceMs));
        }
        const targetGroupId = String(groupId || '').trim();
        if (targetGroupId) {
          where.push("(task.group_id = ? OR task.envelope_json LIKE ? ESCAPE '\\')");
          params.push(targetGroupId, `%"groupId":"${likeEscape(targetGroupId)}"%`);
        }
        const words = String(text || '').trim().toLowerCase().slice(0, 200);
        if (words) {
          const like = `%${likeEscape(words)}%`;
          const either = [
            "LOWER(task.envelope_json) LIKE ? ESCAPE '\\'",
            "LOWER(COALESCE(task.last_error, '')) LIKE ? ESCAPE '\\'",
            "LOWER(task.id) LIKE ? ESCAPE '\\'",
            "LOWER(COALESCE(task.group_id, '')) LIKE ? ESCAPE '\\'",
            `EXISTS (SELECT 1 FROM marketplace_task_attempts AS a
              JOIN marketplace_task_workers AS w ON w.session_id = a.session_id
              WHERE a.task_id = task.id AND LOWER(w.worker_id) LIKE ? ESCAPE '\\')`,
          ];
          params.push(like, like, like, like, like);
          // the short reference is a hash of the ID, so match it here and filter by ID
          if (/^[a-z]{1,2}-?[0-9a-z]{0,6}$/.test(words) && words.includes('-')) {
            const ids = (await query('SELECT id, strategy FROM marketplace_tasks'))
              .filter((row) => taskRef(row.strategy, row.id).toLowerCase().startsWith(words))
              .slice(0, 500).map((row) => row.id);
            if (ids.length) { either.push(`task.id IN (${ids.map(() => '?').join(', ')})`); params.push(...ids); }
          }
          where.push(`(${either.join(' OR ')})`);
        }
        const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
        if (grouped && !targetGroupId) {
          const rows = await query(`
            SELECT task.*, owner.profile_id AS browser_profile_id,
              latest_attempt.started_at AS latest_started_at, latest_attempt.ended_at AS latest_ended_at, (
              SELECT worker.worker_id FROM marketplace_task_attempts AS attempt
              LEFT JOIN marketplace_task_workers AS worker ON worker.session_id = attempt.session_id
              WHERE attempt.task_id = task.id ORDER BY attempt.attempt DESC LIMIT 1
            ) AS last_worker_id
            FROM marketplace_tasks AS task
            LEFT JOIN marketplace_task_workers AS owner ON owner.session_id = task.lease_owner
            LEFT JOIN marketplace_task_attempts AS latest_attempt ON latest_attempt.task_id = task.id AND latest_attempt.attempt = task.attempt
            ${filter}
            ORDER BY task.created_at DESC, task.id DESC
            LIMIT 2000
          `, ...params);
          const groupMap = new Map();
          const items = [];
          for (const row of rows) {
            const mapped = taskFromRow(row);
            const gid = String(row.group_id || mapped.task?.payload?.groupId || '').trim();
            if (!gid) {
              items.push(mapped);
              continue;
            }
            let entry = groupMap.get(gid);
            if (!entry) {
              const groupLabel = String(mapped.task?.payload?.groupLabel || mapped.task?.payload?.batch || gid).slice(0, 120);
              entry = {
                isGroup: true,
                groupId: gid,
                ref: gid,
                label: groupLabel,
                status: 'queued',
                createdAt: mapped.createdAt,
                readyAt: mapped.readyAt,
                startedAt: mapped.startedAt || null,
                endedAt: mapped.endedAt || null,
                workerId: mapped.workerId || '',
                browserProfileId: mapped.browserProfileId || '',
                task: {
                  taskId: `group:${gid}`,
                  workerType: 'resolver',
                  taskType: 'resolve_group',
                  strategy: mapped.task?.strategy || 'resolve_group',
                  payload: { groupId: gid, groupLabel },
                },
                groupSummary: {
                  groupId: gid,
                  label: groupLabel,
                  total: 0,
                  queued: 0,
                  running: 0,
                  succeeded: 0,
                  failed: 0,
                  cancelled: 0,
                  sites: new Set(),
                  workers: new Set(),
                },
                result: null,
              };
              groupMap.set(gid, entry);
              items.push(entry);
            }
            const g = entry.groupSummary;
            g.total += 1;
            const sSite = strategySite(mapped.task?.strategy);
            if (sSite) g.sites.add(sSite);
            if (mapped.workerId) g.workers.add(mapped.workerId);
            if (mapped.createdAt && (!entry.createdAt || mapped.createdAt > entry.createdAt)) entry.createdAt = mapped.createdAt;
            if (mapped.startedAt && (!entry.startedAt || mapped.startedAt < entry.startedAt)) entry.startedAt = mapped.startedAt;
            if (mapped.endedAt && (!entry.endedAt || mapped.endedAt > entry.endedAt)) entry.endedAt = mapped.endedAt;
            if (mapped.status === 'queued') g.queued += 1;
            else if (['leased', 'running', 'syncing'].includes(mapped.status)) g.running += 1;
            else if (mapped.status === 'succeeded') g.succeeded += 1;
            else if (mapped.status === 'failed') g.failed += 1;
            else if (mapped.status === 'cancelled') g.cancelled += 1;
          }
          for (const entry of groupMap.values()) {
            const g = entry.groupSummary;
            if (g.running > 0) entry.status = 'running';
            else if (g.queued > 0) entry.status = 'queued';
            else if (g.failed > 0 && g.succeeded === 0) entry.status = 'failed';
            else if (g.cancelled === g.total) entry.status = 'cancelled';
            else entry.status = 'succeeded';
            if (g.running > 0 || g.queued > 0) entry.endedAt = null;
            if (g.sites.size > 1) entry.task.strategy = 'resolve_group';
            const workersList = [...g.workers];
            entry.workerId = workersList.length === 1 ? workersList[0] : (workersList.length > 1 ? `${workersList.length} workers` : '');
            entry.groupSummary = {
              groupId: g.groupId,
              label: g.label,
              total: g.total,
              queued: g.queued,
              running: g.running,
              succeeded: g.succeeded,
              failed: g.failed,
              cancelled: g.cancelled,
            };
            entry.result = { ...entry.groupSummary };
          }
          const sortField = (item) => {
            if (sort === 'startedAt') return item.startedAt || '';
            if (sort === 'endedAt') return item.endedAt || '';
            if (sort === 'status') return item.status || '';
            if (sort === 'kind' || sort === 'site') return item.task?.strategy || '';
            return item.createdAt || '';
          };
          const mul = direction === 'ASC' ? 1 : -1;
          items.sort((a, b) => {
            const av = sortField(a);
            const bv = sortField(b);
            if (!av && bv) return 1;
            if (av && !bv) return -1;
            if (av !== bv) return av < bv ? -mul : mul;
            return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
          });
          const count = items.length;
          const startIdx = (pageNumber - 1) * pageSize;
          return {
            total: count,
            page: pageNumber,
            size: pageSize,
            lastPage: Math.max(1, Math.ceil(count / pageSize)),
            grouped: true,
            tasks: items.slice(startIdx, startIdx + pageSize),
          };
        }
        const [{ total }] = await query(`SELECT COUNT(*) AS total FROM marketplace_tasks AS task ${filter}`, ...params);
        const rows = await query(`
          SELECT task.*, owner.profile_id AS browser_profile_id,
            latest_attempt.started_at AS latest_started_at, latest_attempt.ended_at AS latest_ended_at, (
            SELECT worker.worker_id FROM marketplace_task_attempts AS attempt
            LEFT JOIN marketplace_task_workers AS worker ON worker.session_id = attempt.session_id
            WHERE attempt.task_id = task.id ORDER BY attempt.attempt DESC LIMIT 1
          ) AS last_worker_id
          FROM marketplace_tasks AS task
          LEFT JOIN marketplace_task_workers AS owner ON owner.session_id = task.lease_owner
          LEFT JOIN marketplace_task_attempts AS latest_attempt ON latest_attempt.task_id = task.id AND latest_attempt.attempt = task.attempt
          ${filter}
          ORDER BY ${order} ${direction}${postgres ? ' NULLS LAST' : ''}, task.created_at DESC, task.id
          LIMIT ? OFFSET ?
        `, ...params, pageSize, (pageNumber - 1) * pageSize);
        const count = Number(total) || 0;
        return { total: count, page: pageNumber, size: pageSize, lastPage: Math.max(1, Math.ceil(count / pageSize)), grouped: false, tasks: rows.map(taskFromRow) };
      });
    },
    createSchedule({ id, task, intervalMs, maxAttempts = 3, firstRunAt = iso(clock()) }) {
      if (typeof id !== 'string' || !id.trim()) throw new Error('A schedule ID is required');
      positiveInteger(intervalMs, 'intervalMs');
      positiveInteger(maxAttempts, 'maxAttempts');
      firstRunAt = iso(Date.parse(firstRunAt));
      const envelope = normalizeTaskEnvelope({ ...task, taskId: id });
      return transaction(async (query) => {
        const [inserted] = await query(`
          INSERT INTO marketplace_task_schedules (id, envelope_json, interval_ms, next_run_at, max_attempts)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING *
        `, id, JSON.stringify(envelope), intervalMs, firstRunAt, maxAttempts);
        const row = inserted || (await query('SELECT * FROM marketplace_task_schedules WHERE id = ?', id))[0];
        const { createdAt: _first, ...original } = JSON.parse(row.envelope_json);
        const { createdAt: _second, ...requested } = envelope;
        if (Number(row.interval_ms) !== intervalMs || Number(row.max_attempts) !== maxAttempts || !isDeepStrictEqual(original, requested)) {
          throw conflict('Schedule ID was already used for different work.', 'schedule_id_conflict');
        }
        return { id, intervalMs, nextRunAt: row.next_run_at, enabled: Number(row.enabled) === 1 };
      }).then(announceWork);
    },
    setScheduleEnabled(id, enabled) {
      if (enabled) setImmediate(() => work.emit('work'));
      return transaction(async (query) => Boolean((await query(
        'UPDATE marketplace_task_schedules SET enabled = ? WHERE id = ? RETURNING id',
        enabled ? 1 : 0, id,
      ))[0]));
    },
    materializeDue,
    reportHosts,
    releaseSessionLeases,
    listHosts,
    listActiveTasksBySession,
    claim,
    start(lease) {
      return withLease(lease, (query, _now, key) => query(
        `UPDATE marketplace_tasks SET status = 'running' WHERE ${leaseFilter} AND status = 'leased' RETURNING *`, ...key,
      ));
    },
    sync(lease) {
      return withLease(lease, (query, _now, key) => query(
        `UPDATE marketplace_tasks SET status = 'syncing' WHERE ${leaseFilter} AND status IN ('running', 'syncing') RETURNING *`, ...key,
      ));
    },
    renew(lease, leaseMs = 180_000) {
      positiveInteger(leaseMs, 'leaseMs');
      return withLease(lease, (query, now, key) => query(
        `UPDATE marketplace_tasks SET lease_expires_at = ?
         WHERE ${leaseFilter} AND status IN (${LEASED}) RETURNING *`, iso(now + leaseMs), ...key,
      ));
    },
    defer(lease, { readiness = 'profile_busy', profileId = '' } = {}) {
      return withLease(lease, async (query, now, key) => {
        const [current] = await query(`SELECT lease_profile FROM marketplace_tasks WHERE ${leaseFilter} AND status IN ('leased', 'running')`, ...key);
        const targetProfile = profileId || current?.lease_profile || '';
        const reason = readiness === 'draining'
          ? 'Waiting for a worker accepting new tasks' : 'Waiting for the Chrome profile to become available';
        const rows = await query(`
          UPDATE marketplace_tasks SET status = 'queued', deferred_attempts = deferred_attempts + 1,
            lease_owner = NULL, lease_profile = NULL, lease_expires_at = NULL, last_error = ?
          WHERE ${leaseFilter} AND status IN ('leased', 'running') RETURNING *
        `, reason, ...key);
        if (rows[0]) {
          await query("UPDATE marketplace_task_attempts SET ended_at = ?, outcome = 'deferred', error = ?, error_code = ? WHERE lease_id = ?",
            iso(now), reason, 'profile_busy', lease.leaseId);
          if (readiness === 'draining' || !targetProfile) {
            await query('UPDATE marketplace_task_hosts SET readiness = ? WHERE session_id = ?', readiness, lease.sessionId);
            await query('UPDATE marketplace_task_workers SET readiness = ? WHERE session_id = ?', readiness, lease.sessionId);
          } else {
            await query('UPDATE marketplace_task_hosts SET readiness = ? WHERE session_id = ? AND profile_id = ?', readiness, lease.sessionId, targetProfile);
            const remaining = await query('SELECT readiness FROM marketplace_task_hosts WHERE session_id = ?', lease.sessionId);
            const summary = remaining.length ? bestReadiness(remaining) : readiness;
            await query('UPDATE marketplace_task_workers SET readiness = ? WHERE session_id = ?', summary, lease.sessionId);
          }
        }
        return rows;
      });
    },
    finish(lease, { result = null, error = null, errorCode = '', evidence = null, retryable = false, observations = [], detail = null, worker } = {}) {
      return withLease(lease, async (query, now, key, client) => {
        const success = error == null;
        const rows = await query(`
          UPDATE marketplace_tasks SET status = CASE
            WHEN ? = 1 THEN 'succeeded'
            WHEN ? = 1 AND attempt - deferred_attempts < max_attempts THEN 'queued' ELSE 'failed' END,
            ready_at = ?, result_json = ?, last_error = ?, lease_owner = NULL, lease_profile = NULL, lease_expires_at = NULL
          WHERE ${leaseFilter} AND ${success ? "status = 'syncing'" : `status IN (${LEASED})`}
          RETURNING *
        `, success ? 1 : 0, retryable ? 1 : 0, iso(now + retryMs), JSON.stringify(result), error, ...key);
        if (rows[0]) {
          if (success) await projectSuccess(query, client, rows[0], { worker, result, observations, detail });
          const failureCode = success ? null : (errorCode || classifyErrorCode(error));
          await query('UPDATE marketplace_task_attempts SET ended_at = ?, outcome = ?, error = ?, error_code = ? WHERE lease_id = ?',
            iso(now), success ? 'succeeded' : 'failed', error, failureCode, lease.leaseId);
          // a failed attempt is told where it happened too (a resolve: on the listing's timeline)
          if (!success && projectTaskFailure) {
            const projected = await projectTaskFailure(client, taskFromRow(rows[0]), worker, {
              error, errorCode: failureCode, evidence, attempt: Number(rows[0].attempt), willRetry: rows[0].status === 'queued',
            });
            // what became of the listing, and the page the attempt ended on, for the task's details
            if (projected?.failure) {
              const failureResult = { ...(result && typeof result === 'object' ? result : {}), failure: projected.failure };
              await query('UPDATE marketplace_tasks SET result_json = ? WHERE id = ?', JSON.stringify(failureResult), rows[0].id);
              rows[0].result_json = JSON.stringify(failureResult);
            }
          }
          const finishedEnvelope = JSON.parse(rows[0].envelope_json);
          if (rows[0].schedule_id != null && rows[0].worker_type === 'collector' && !finishedEnvelope?.payload?.manualTrigger) {
            const finishedWorkerId = worker?.worker_id
              || (await query('SELECT worker_id FROM marketplace_task_workers WHERE session_id = ? LIMIT 1', lease.sessionId))[0]?.worker_id
              || (await query('SELECT worker_id FROM marketplace_task_hosts WHERE session_id = ? LIMIT 1', lease.sessionId))[0]?.worker_id
              || '';
            if (finishedWorkerId) {
              const finishedSite = strategySite(rows[0].strategy);
              const scopes = finishedSite ? ['all', finishedSite] : ['all'];
              const placeholders = scopes.map(() => '?').join(', ');
              const policyRows = await query(
                `SELECT site, cooldown_min_ms, cooldown_max_ms FROM marketplace_worker_policies WHERE worker_id = ? AND site IN (${placeholders})`,
                finishedWorkerId, ...scopes,
              );
              for (const policyRow of policyRows) {
                const maxMs = Math.max(0, Number(policyRow?.cooldown_max_ms || 0));
                if (maxMs <= 0) continue;
                const minMs = Math.min(maxMs, Math.max(0, Number(policyRow?.cooldown_min_ms || 0)));
                const span = maxMs - minMs;
                const delayMs = minMs + (span > 0 ? Math.floor(Math.min(0.999999, Math.max(0, rng())) * (span + 1)) : 0);
                await query(
                  'UPDATE marketplace_worker_policies SET cooldown_until = ?, updated_at = ? WHERE worker_id = ? AND site = ?',
                  iso(now + delayMs), iso(now), finishedWorkerId, policyRow.site,
                );
              }
            }
          }
        } else if (success) {
          // A lost HTTP response can cause the worker to resend a committed finish.
          return query(`
            SELECT task.* FROM marketplace_tasks AS task JOIN marketplace_task_attempts AS attempt
              ON task.lease_id = attempt.lease_id
            WHERE task.id = ? AND attempt.session_id = ? AND attempt.lease_id = ?
              AND task.status = 'succeeded'
          `, lease.taskId, lease.sessionId, lease.leaseId);
        }
        return rows;
      });
    },
    // A result handed in after its lease ran out: the worker could not reach the host in time
    // (the dashboard was down or restarting), so the lease expired and the task went back to
    // the queue. The work was done, so it is not thrown away. If nobody has taken the task
    // since, it finishes the task as usual; if another attempt has (or it was cancelled or has
    // finished), its listings are still recorded and the task is left as it is. Recording a
    // sighting twice is harmless. A failure that arrives late changes nothing: the expiry has
    // already sent the task back for another try.
    // -> { task, late: 'finished' | 'recorded' | 'ignored' | 'duplicate' }
    finishLate(lease, { result = null, error = null, observations = [], detail = null, worker } = {}) {
      return transaction(async (query, client) => {
        const now = iso(clock());
        const [attempt] = await query(
          'SELECT * FROM marketplace_task_attempts WHERE lease_id = ? AND task_id = ?', lease.leaseId, lease.taskId,
        );
        // the session that held the lease, or a later session of the same worker (it restarted
        // while the host was down, and hands in what the previous run finished)
        const sameWorker = attempt && (attempt.session_id === lease.sessionId || (await query(`
          SELECT 1 FROM (SELECT session_id, worker_id FROM marketplace_task_workers
                         UNION SELECT session_id, worker_id FROM marketplace_task_hosts) AS held
            JOIN (SELECT session_id, worker_id FROM marketplace_task_workers
                  UNION SELECT session_id, worker_id FROM marketplace_task_hosts) AS asking
              ON held.worker_id = asking.worker_id
          WHERE held.session_id = ? AND asking.session_id = ? LIMIT 1
        `, attempt.session_id, lease.sessionId)).length > 0);
        if (!sameWorker) throw conflict('This worker never held that lease.', 'unknown_task_lease');
        const [current] = await query('SELECT * FROM marketplace_tasks WHERE id = ?', lease.taskId);
        if (['succeeded', 'late_recorded'].includes(attempt.outcome)) return { task: taskFromRow(current), late: 'duplicate' };
        if (error != null) return { task: taskFromRow(current), late: 'ignored' };
        const untaken = current.lease_id === lease.leaseId
          && (['queued', 'leased', 'running', 'syncing'].includes(current.status)
            || (current.status === 'failed' && current.last_error === 'Lease expired'));
        if (untaken) {
          const [row] = await query(`
            UPDATE marketplace_tasks SET status = 'succeeded', result_json = ?, last_error = NULL,
              lease_owner = NULL, lease_profile = NULL, lease_expires_at = NULL
            WHERE id = ? AND lease_id = ? RETURNING *
          `, JSON.stringify({ ...(result && typeof result === 'object' ? result : {}), lateResult: true }), lease.taskId, lease.leaseId);
          await projectSuccess(query, client, row, { worker, result: JSON.parse(row.result_json), observations, detail });
          await query("UPDATE marketplace_task_attempts SET ended_at = COALESCE(ended_at, ?), outcome = 'succeeded', error = NULL, error_code = NULL WHERE lease_id = ?",
            now, lease.leaseId);
          return { task: taskFromRow(row), late: 'finished' };
        }
        await projectSuccess(query, client, current, { worker, result, observations, detail, keepResult: false });
        await query("UPDATE marketplace_task_attempts SET ended_at = COALESCE(ended_at, ?), outcome = 'late_recorded' WHERE lease_id = ?",
          now, lease.leaseId);
        return { task: taskFromRow(current), late: 'recorded' };
      });
    },
    cancel(taskId) {
      return transaction(async (query) => {
        const [row] = await query(`
          UPDATE marketplace_tasks SET status = 'cancelled', lease_owner = NULL, lease_profile = NULL, lease_expires_at = NULL
          WHERE id = ? AND status IN (${ACTIVE}) RETURNING *
        `, taskId);
        if (row?.lease_id) {
          await query("UPDATE marketplace_task_attempts SET ended_at = ?, outcome = 'cancelled' WHERE lease_id = ? AND ended_at IS NULL",
            iso(clock()), row.lease_id);
        }
        return taskFromRow(row);
      });
    },
    listResolveGroups({ limit = 30 } = {}) {
      const cap = Math.min(Math.max(1, Number(limit) || 30), 100);
      return transaction(async (query) => {
        const rows = await query(`
          SELECT id, group_id, envelope_json, status, created_at
          FROM marketplace_tasks
          WHERE worker_type = 'resolver'
          ORDER BY created_at DESC, id DESC
          LIMIT 2000
        `);
        const groups = new Map();
        for (const row of rows) {
          let env;
          try { env = JSON.parse(row.envelope_json); } catch (_) { continue; }
          const payload = env?.payload || {};
          const groupId = String(row.group_id || payload.groupId || payload.batch || '').trim();
          if (!groupId) continue;
          let group = groups.get(groupId);
          if (!group) {
            group = {
              groupId,
              label: String(payload.groupLabel || payload.batch || groupId).slice(0, 120),
              total: 0,
              queued: 0,
              running: 0,
              succeeded: 0,
              failed: 0,
              cancelled: 0,
              createdAt: row.created_at,
              updatedAt: row.created_at,
              failedListingIds: [],
              activeTaskIds: [],
            };
            groups.set(groupId, group);
          }
          group.total += 1;
          if (row.created_at < group.createdAt) group.createdAt = row.created_at;
          if (row.created_at > group.updatedAt) group.updatedAt = row.created_at;
          if (row.status === 'queued') {
            group.queued += 1;
            group.activeTaskIds.push(row.id);
          } else if (['leased', 'running', 'syncing'].includes(row.status)) {
            group.running += 1;
            group.activeTaskIds.push(row.id);
          } else if (row.status === 'succeeded') {
            group.succeeded += 1;
          } else if (row.status === 'failed') {
            group.failed += 1;
            if (env.entityId) group.failedListingIds.push(String(env.entityId));
          } else if (row.status === 'cancelled') {
            group.cancelled += 1;
          }
        }
        return [...groups.values()]
          .sort((a, b) => {
            const aActive = a.queued + a.running > 0 ? 1 : 0;
            const bActive = b.queued + b.running > 0 ? 1 : 0;
            if (aActive !== bActive) return bActive - aActive;
            return String(b.updatedAt).localeCompare(String(a.updatedAt));
          })
          .slice(0, cap);
      });
    },
    cancelResolveGroup(groupId) {
      const target = String(groupId || '').trim();
      if (!target) return Promise.resolve({ groupId: '', cancelledCount: 0 });
      return transaction(async (query) => {
        const rows = await query(`
          SELECT id, group_id, envelope_json, lease_id
          FROM marketplace_tasks
          WHERE worker_type = 'resolver' AND status IN (${ACTIVE})
            AND (group_id = ? OR group_id IS NULL)
        `, target);
        const now = iso(clock());
        let cancelledCount = 0;
        for (const row of rows) {
          let rowGroupId = String(row.group_id || '').trim();
          if (!rowGroupId) {
            let env;
            try { env = JSON.parse(row.envelope_json); } catch (_) { continue; }
            const payload = env?.payload || {};
            rowGroupId = String(payload.groupId || payload.batch || '').trim();
          }
          if (rowGroupId !== target) continue;
          const [updated] = await query(`
            UPDATE marketplace_tasks SET status = 'cancelled', lease_owner = NULL, lease_profile = NULL, lease_expires_at = NULL
            WHERE id = ? AND status IN (${ACTIVE}) RETURNING id, lease_id
          `, row.id);
          if (updated) {
            cancelledCount += 1;
            if (row.lease_id) {
              await query("UPDATE marketplace_task_attempts SET ended_at = ?, outcome = 'cancelled' WHERE lease_id = ? AND ended_at IS NULL",
                now, row.lease_id);
            }
          }
        }
        return { groupId: target, cancelledCount };
      });
    },
    getWorkerPolicy(workerId, site = 'all') {
      if (!workerId) return Promise.resolve(null);
      const scope = normalizePolicySite(site);
      return transaction(async (query) => {
        const [row] = await query('SELECT * FROM marketplace_worker_policies WHERE worker_id = ? AND site = ?', String(workerId), scope);
        return policyFromRow(row, clock());
      });
    },
    listWorkerPolicies() {
      return transaction(async (query) => {
        const nowMs = clock();
        const rows = await query('SELECT * FROM marketplace_worker_policies ORDER BY worker_id, site');
        const map = new Map();
        for (const row of rows) {
          const policy = policyFromRow(row, nowMs);
          if (!policy) continue;
          if (!map.has(policy.workerId)) map.set(policy.workerId, {});
          map.get(policy.workerId)[policy.site] = policy;
        }
        return map;
      });
    },
    setWorkerPolicy(workerId, { site = 'all', cooldownMinSeconds = 0, cooldownMaxSeconds = 0, timeRule = null, blackout = null } = {}) {
      const id = String(workerId || '').trim();
      if (!id) throw new Error('A worker ID is required');
      const scope = normalizePolicySite(site);
      const minMs = Math.max(0, Math.round(Number(cooldownMinSeconds || 0) * 1000));
      const maxMs = Math.max(minMs, Math.round(Number(cooldownMaxSeconds || 0) * 1000));
      const parsedRule = parseTimeRule(timeRule ?? blackout);
      const ruleJson = parsedRule
        ? JSON.stringify({
          mode: parsedRule.mode,
          utcOffsetMinutes: parsedRule.utcOffsetMinutes,
          windows: parsedRule.windows.map(({ start, end }) => ({ start, end })),
        })
        : null;
      return transaction(async (query) => {
        const nowMs = clock();
        const now = iso(nowMs);
        const [existing] = await query('SELECT cooldown_until FROM marketplace_worker_policies WHERE worker_id = ? AND site = ?', id, scope);
        const cooldownUntil = maxMs > 0 ? (existing?.cooldown_until || null) : null;
        const [saved] = await query(`
          INSERT INTO marketplace_worker_policies (worker_id, site, cooldown_min_ms, cooldown_max_ms, blackout_json, cooldown_until, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (worker_id, site) DO UPDATE SET
            cooldown_min_ms = excluded.cooldown_min_ms,
            cooldown_max_ms = excluded.cooldown_max_ms,
            blackout_json = excluded.blackout_json,
            cooldown_until = excluded.cooldown_until,
            updated_at = excluded.updated_at
          RETURNING *
        `, id, scope, minMs, maxMs, ruleJson, cooldownUntil, now);
        return policyFromRow(saved, nowMs);
      }).then((saved) => {
        if (saved && !saved.activeTimeBlock && !saved.activeCooldown) setImmediate(() => work.emit('work'));
        return saved;
      });
    },
    async close() {
      await pending;
      sqlite?.close();
    },
  };
}

module.exports = {
  taskOrigin, isBlockedByTimeRule, openMarketplaceTaskStore, scheduleRef, taskLabel, taskRef };
