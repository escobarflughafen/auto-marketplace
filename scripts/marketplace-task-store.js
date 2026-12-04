const { createHash, randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const { normalizeTaskEnvelope } = require('./remote-worker-contracts');
const { runPostgresTransaction } = require('./marketplace-postgres-runtime');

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
    max_attempts INTEGER NOT NULL CHECK (max_attempts > 0)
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
  `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_tasks_active_schedule
    ON marketplace_tasks(schedule_id) WHERE status IN (${ACTIVE})`,
  `CREATE UNIQUE INDEX IF NOT EXISTS marketplace_tasks_active_owner
    ON marketplace_tasks(lease_owner) WHERE status IN (${LEASED})`,
  `CREATE INDEX IF NOT EXISTS marketplace_tasks_dispatch
    ON marketplace_tasks(worker_type, strategy, ready_at, id) WHERE status = 'queued'`,
  `CREATE INDEX IF NOT EXISTS marketplace_tasks_expiry
    ON marketplace_tasks(lease_expires_at) WHERE status IN (${LEASED})`,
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
];

function iso(ms) { return new Date(ms).toISOString(); }

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
}

// Short, stable names people can say and search for: the kind of work, then six
// characters derived from the full ID (e.g. GS-4K2Q9Z for a Goofish search).
const REF_PREFIX = {
  goofish_search: 'GS', goofish_detail: 'GD', facebook_detail: 'FD', facebook_homepage: 'FH', facebook_search: 'FS',
};
function shortRef(prefix, id) {
  const digest = createHash('sha256').update(String(id)).digest();
  return `${prefix}-${digest.readUIntBE(0, 5).toString(36).toUpperCase().padStart(6, '0').slice(-6)}`;
}
function taskRef(strategy, id) { return shortRef(REF_PREFIX[strategy] || 'T', id); }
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

function taskFromRow(row) {
  if (!row) return null;
  const task = JSON.parse(row.envelope_json);
  return {
    ref: taskRef(task.strategy, task.taskId),
    label: taskLabel(task),
    createdAt: row.created_at,
    task,
    scheduleId: row.schedule_id,
    status: row.status,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    readyAt: row.ready_at,
    leaseId: row.lease_id,
    sessionId: row.lease_owner,
    ...(row.last_worker_id !== undefined && { workerId: row.last_worker_id || '' }),
    expiresAt: row.lease_expires_at,
    result: row.result_json == null ? null : JSON.parse(row.result_json),
    lastError: row.last_error,
  };
}

function conflict(message, code) {
  return Object.assign(new Error(message), { statusCode: 409, code });
}

// Use an owned SQLite connection. Serial transactions on this connection can
// await the same SQL helpers as PostgreSQL without interleaving with app writes.
async function openMarketplaceTaskStore({ dbPath, pool, clock = Date.now, retryMs = 30_000, projectTaskResults }) {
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
        deferred_attempts: 'INTEGER NOT NULL DEFAULT 0',
      })) {
        if (postgres) await query(`ALTER TABLE marketplace_tasks ADD COLUMN IF NOT EXISTS ${name} ${type}`);
        else if (!columns.some((column) => column.name === name)) await query(`ALTER TABLE marketplace_tasks ADD COLUMN ${name} ${type}`);
      }
      if (postgres) await query("ALTER TABLE marketplace_task_workers ADD COLUMN IF NOT EXISTS marketplace TEXT NOT NULL DEFAULT 'goofish'");
      else if (!(await query('PRAGMA table_info(marketplace_task_workers)')).some((column) => column.name === 'marketplace')) {
        await query("ALTER TABLE marketplace_task_workers ADD COLUMN marketplace TEXT NOT NULL DEFAULT 'goofish'");
      }
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS marketplace_tasks_active_key
        ON marketplace_tasks(active_key) WHERE active_key IS NOT NULL AND status IN (${ACTIVE})`);
    });
  } catch (error) {
    sqlite?.close();
    throw error;
  }

  async function insertTask(query, task, { scheduleId = null, maxAttempts = 3, readyAt, activeKey = null, preferredProfile = null, preferredWorker = null }, now) {
    if (activeKey) {
      if (postgres) await query('SELECT pg_advisory_xact_lock(hashtext(?))', activeKey);
      const [active] = await query(`SELECT * FROM marketplace_tasks WHERE active_key = ? AND status IN (${ACTIVE})`, activeKey);
      if (active) return taskFromRow(active);
    }
    positiveInteger(maxAttempts, 'maxAttempts');
    const envelope = JSON.stringify(task);
    const [inserted] = await query(`
      INSERT INTO marketplace_tasks (id, envelope_json, schedule_id, active_key, preferred_profile, preferred_worker, status,
        worker_type, strategy, created_at, ready_at, max_attempts)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO NOTHING RETURNING *
    `, task.taskId, envelope, scheduleId, activeKey, preferredProfile, preferredWorker,
      task.workerType, task.strategy, now, readyAt || now, maxAttempts);
    if (inserted) return taskFromRow(inserted);
    const [previous] = await query('SELECT * FROM marketplace_tasks WHERE id = ?', task.taskId);
    // A repeated submission can carry a regenerated creation timestamp.
    const { createdAt: _first, ...previousTask } = JSON.parse(previous.envelope_json);
    const { createdAt: _second, ...incomingTask } = task;
    if (previous.schedule_id !== scheduleId || previous.max_attempts !== maxAttempts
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
        ready_at = ?, lease_owner = NULL, lease_expires_at = NULL, last_error = 'Lease expired'
      WHERE status IN (${LEASED}) AND lease_expires_at <= ?
      RETURNING lease_id
    `, iso(nowMs + retryMs), now);
    for (const { lease_id: leaseId } of rows) {
      await query("UPDATE marketplace_task_attempts SET ended_at = ?, outcome = 'expired', error = 'Lease expired' WHERE lease_id = ?", now, leaseId);
    }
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
        const task = { ...JSON.parse(row.envelope_json), taskId: randomUUID(), createdAt: now };
        tasks.push(await insertTask(query, task, { scheduleId: row.id, maxAttempts: row.max_attempts }, now));
      }
      return tasks;
    });
  }

  function claim({ sessionId, capabilities, leaseMs = 180_000, worker = null }) {
    if (!sessionId) throw new Error('A worker session is required');
    positiveInteger(leaseMs, 'leaseMs');
    if (!Array.isArray(capabilities) || !capabilities.length) return Promise.resolve(null);
    return transaction(async (query) => {
      if (postgres && worker?.profileId) {
        await query("SELECT pg_advisory_xact_lock(hashtext('marketplace_task_profile:' || ?))", worker.profileId);
      }
      if (postgres) await query("SELECT pg_advisory_xact_lock(hashtext('marketplace_task_session:' || ?))", sessionId);
      const nowMs = clock();
      const now = iso(nowMs);
      if (worker) {
        await query(`
          INSERT INTO marketplace_task_workers (session_id, worker_id, profile_id, readiness, marketplace, resolving, seen_until)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (session_id) DO UPDATE SET worker_id = excluded.worker_id,
            profile_id = excluded.profile_id, readiness = excluded.readiness,
            marketplace = excluded.marketplace, resolving = excluded.resolving, seen_until = excluded.seen_until
        `, sessionId, worker.id, worker.profileId || '', worker.readiness, worker.marketplace || 'goofish',
          worker.resolving ? 1 : 0, iso(nowMs + 30_000));
        if (['blocked', 'draining', 'profile_busy'].includes(worker.readiness)) return null;
      }
      await reapExpired(query, nowMs);
      const [busy] = await query(`SELECT id FROM marketplace_tasks WHERE lease_owner = ? AND status IN (${LEASED})`, sessionId);
      if (busy) return null;
      if (worker?.profileId) {
        const [profileLease] = await query(`
          SELECT task.id FROM marketplace_tasks AS task
          JOIN marketplace_task_workers AS owner ON owner.session_id = task.lease_owner
          WHERE owner.profile_id = ? AND task.status IN (${LEASED}) LIMIT 1
        `, worker.profileId);
        if (profileLease) return null;
      }
      const terms = capabilities.map(() => '(worker_type = ? AND strategy = ?)').join(' OR ');
      const values = capabilities.flatMap(({ workerType, strategy }) => [workerType, strategy]);
      const lock = postgres ? 'FOR UPDATE SKIP LOCKED' : '';
      const [row] = await query(`
        SELECT task.id FROM marketplace_tasks AS task WHERE task.status = 'queued' AND task.ready_at <= ?
          AND (${terms})
          AND (
            task.preferred_profile = ?
            OR (task.preferred_profile IS NULL AND task.preferred_worker = ?)
            OR NOT EXISTS (
              SELECT 1 FROM marketplace_task_workers AS preferred
              WHERE preferred.session_id <> ? AND preferred.readiness = 'ready'
                AND preferred.resolving = 1 AND preferred.seen_until > ?
                AND task.strategy = (preferred.marketplace || '_detail')
                AND ((task.preferred_profile IS NOT NULL AND preferred.profile_id = task.preferred_profile)
                  OR (task.preferred_profile IS NULL AND preferred.worker_id = task.preferred_worker))
                AND NOT EXISTS (
                  SELECT 1 FROM marketplace_tasks AS busy
                  WHERE busy.lease_owner = preferred.session_id AND busy.status IN (${LEASED})
                )
            )
          )
        ORDER BY CASE WHEN task.preferred_profile = ? OR
          (task.preferred_profile IS NULL AND task.preferred_worker = ?) THEN 0 ELSE 1 END,
          ready_at, created_at, id LIMIT 1 ${lock}
      `, now, ...values, worker?.profileId || '', worker?.id || '',
        sessionId, now, worker?.profileId || '', worker?.id || '');
      if (!row) return null;
      const leaseId = randomUUID();
      const [leased] = await query(`
        UPDATE marketplace_tasks SET status = 'leased', attempt = attempt + 1,
          lease_id = ?, lease_owner = ?, lease_expires_at = ? WHERE id = ? AND status = 'queued'
        RETURNING *
      `, leaseId, sessionId, iso(nowMs + leaseMs), row.id);
      if (!leased) return null;
      await query(`
        INSERT INTO marketplace_task_attempts (task_id, attempt, lease_id, session_id, started_at)
        VALUES (?, ?, ?, ?, ?)
      `, row.id, leased.attempt, leaseId, sessionId, now);
      return taskFromRow(leased);
    });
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
      enabled: row.enabled === 1,
      latestTask: row.latest_id ? { id: row.latest_id, ref: taskRef(task.strategy, row.latest_id), status: row.latest_status } : null,
    };
  }

  return {
    submit(task, { maxAttempts, readyAt, activeKey, preferredProfile, preferredWorker } = {}) {
      const envelope = normalizeTaskEnvelope(task);
      if (readyAt != null) readyAt = iso(Date.parse(readyAt));
      return transaction((query) => insertTask(query, envelope, { maxAttempts, readyAt, activeKey, preferredProfile, preferredWorker }, iso(clock())))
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
        attempt: row.attempt, leaseId: row.lease_id, sessionId: row.session_id, workerId: row.worker_id || '',
        startedAt: row.started_at, endedAt: row.ended_at, outcome: row.outcome, error: row.error,
      })));
    },
    updateSchedule(id, { task, intervalMs }) {
      positiveInteger(intervalMs, 'intervalMs');
      const envelope = normalizeTaskEnvelope({ ...task, taskId: id });
      return transaction(async (query) => {
        const [row] = await query('SELECT * FROM marketplace_task_schedules WHERE id = ?', id);
        if (!row) return null;
        // a shorter interval should not leave the next run further away than one interval
        const soonest = iso(clock() + intervalMs);
        const nextRunAt = row.next_run_at > soonest ? soonest : row.next_run_at;
        const [updated] = await query(`
          UPDATE marketplace_task_schedules SET envelope_json = ?, interval_ms = ?, next_run_at = ?
          WHERE id = ? RETURNING *
        `, JSON.stringify(envelope), intervalMs, nextRunAt, id);
        return scheduleFromRow(updated);
      });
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
        const now = iso(clock());
        const task = { ...JSON.parse(row.envelope_json), taskId: randomUUID(), createdAt: now };
        return insertTask(query, task, { scheduleId: id, maxAttempts: row.max_attempts }, now);
      }).then(announceWork);
    },
    get(taskId) {
      return transaction(async (query) => taskFromRow((await query('SELECT * FROM marketplace_tasks WHERE id = ?', taskId))[0]));
    },
    list() {
      return transaction(async (query) => {
        const schedules = await query(`
          SELECT schedule.*, latest.id AS latest_id, latest.status AS latest_status
          FROM marketplace_task_schedules AS schedule
          LEFT JOIN marketplace_tasks AS latest ON latest.id = (
            SELECT id FROM marketplace_tasks WHERE schedule_id = schedule.id
            ORDER BY created_at DESC, id DESC LIMIT 1
          )
          ORDER BY next_run_at, schedule.id LIMIT 100
        `);
        // with the worker of each task's latest attempt (the lease owner is cleared when it ends)
        const tasks = await query(`
          SELECT task.*, (
            SELECT worker.worker_id FROM marketplace_task_attempts AS attempt
            LEFT JOIN marketplace_task_workers AS worker ON worker.session_id = attempt.session_id
            WHERE attempt.task_id = task.id ORDER BY attempt.attempt DESC LIMIT 1
          ) AS last_worker_id
          FROM marketplace_tasks AS task ORDER BY task.created_at DESC, task.id LIMIT 100
        `);
        // the last 12 hours of attempts, for the per-worker timeline
        const timelineFrom = iso(clock() - 12 * 3_600_000);
        const attempts = await query(`
          SELECT attempt.*, task.envelope_json, task.schedule_id, worker.worker_id, worker.marketplace
          FROM marketplace_task_attempts AS attempt
          JOIN marketplace_tasks AS task ON task.id = attempt.task_id
          LEFT JOIN marketplace_task_workers AS worker ON worker.session_id = attempt.session_id
          WHERE attempt.started_at >= ? ORDER BY attempt.started_at DESC LIMIT 500
        `, timelineFrom);
        const workers = await query(`
          SELECT w.session_id, w.worker_id, w.marketplace,
            CASE WHEN EXISTS (
              SELECT 1 FROM marketplace_tasks AS task WHERE task.lease_owner = w.session_id
              AND task.status IN (${LEASED}) AND task.lease_expires_at > ?
            ) THEN 'busy' ELSE w.readiness END AS readiness
          FROM marketplace_task_workers AS w WHERE w.seen_until > ? ORDER BY w.worker_id, w.session_id
        `, iso(clock()), iso(clock()));
        return {
          workers: workers.map((row) => ({ sessionId: row.session_id, workerId: row.worker_id, marketplace: row.marketplace, readiness: row.readiness })),
          schedules: schedules.map(scheduleFromRow),
          tasks: tasks.map(taskFromRow),
          timeline: {
            from: timelineFrom,
            to: iso(clock()),
            attempts: attempts.map((row) => {
              const task = JSON.parse(row.envelope_json);
              return {
                taskId: row.task_id, ref: taskRef(task.strategy, row.task_id), label: taskLabel(task), strategy: task.strategy,
                scheduleId: row.schedule_id, attempt: row.attempt, sessionId: row.session_id, workerId: row.worker_id || '',
                marketplace: row.marketplace || '', startedAt: row.started_at, endedAt: row.ended_at, outcome: row.outcome,
              };
            }),
          },
        };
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
        if (Number(row.interval_ms) !== intervalMs || row.max_attempts !== maxAttempts || !isDeepStrictEqual(original, requested)) {
          throw conflict('Schedule ID was already used for different work.', 'schedule_id_conflict');
        }
        return { id, intervalMs, nextRunAt: row.next_run_at, enabled: row.enabled === 1 };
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
    defer(lease, { readiness = 'profile_busy' } = {}) {
      return withLease(lease, async (query, now, key) => {
        const reason = readiness === 'draining'
          ? 'Waiting for a worker accepting new tasks' : 'Waiting for the Chrome profile to become available';
        const rows = await query(`
          UPDATE marketplace_tasks SET status = 'queued', deferred_attempts = deferred_attempts + 1,
            lease_owner = NULL, lease_expires_at = NULL, last_error = ?
          WHERE ${leaseFilter} AND status IN ('leased', 'running') RETURNING *
        `, reason, ...key);
        if (rows[0]) {
          await query("UPDATE marketplace_task_attempts SET ended_at = ?, outcome = 'deferred', error = ? WHERE lease_id = ?",
            iso(now), reason, lease.leaseId);
          await query('UPDATE marketplace_task_workers SET readiness = ? WHERE session_id = ?', readiness, lease.sessionId);
        }
        return rows;
      });
    },
    finish(lease, { result = null, error = null, retryable = false, observations = [], detail = null, worker } = {}) {
      return withLease(lease, async (query, now, key, client) => {
        const success = error == null;
        const rows = await query(`
          UPDATE marketplace_tasks SET status = CASE
            WHEN ? = 1 THEN 'succeeded'
            WHEN ? = 1 AND attempt - deferred_attempts < max_attempts THEN 'queued' ELSE 'failed' END,
            ready_at = ?, result_json = ?, last_error = ?, lease_owner = NULL, lease_expires_at = NULL
          WHERE ${leaseFilter} AND ${success ? "status = 'syncing'" : `status IN (${LEASED})`}
          RETURNING *
        `, success ? 1 : 0, retryable ? 1 : 0, iso(now + retryMs), JSON.stringify(result), error, ...key);
        if (rows[0]) {
          if (success && (observations.length || detail || JSON.parse(rows[0].envelope_json).taskType === 'resolve_backlog_listing')) {
            if (!projectTaskResults) throw new Error('Task result projection is not configured.');
            await projectTaskResults(client, taskFromRow(rows[0]), worker, observations, detail);
          }
          await query('UPDATE marketplace_task_attempts SET ended_at = ?, outcome = ?, error = ? WHERE lease_id = ?',
            iso(now), success ? 'succeeded' : 'failed', error, lease.leaseId);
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
    cancel(taskId) {
      return transaction(async (query) => {
        const [row] = await query(`
          UPDATE marketplace_tasks SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL
          WHERE id = ? AND status IN (${ACTIVE}) RETURNING *
        `, taskId);
        if (row?.lease_id) {
          await query("UPDATE marketplace_task_attempts SET ended_at = ?, outcome = 'cancelled' WHERE lease_id = ? AND ended_at IS NULL",
            iso(clock()), row.lease_id);
        }
        return taskFromRow(row);
      });
    },
    async close() {
      await pending;
      sqlite?.close();
    },
  };
}

module.exports = { openMarketplaceTaskStore, scheduleRef, taskLabel, taskRef };
