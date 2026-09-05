-- Maintenance for the remote-worker tables behind /api/remote-workers and
-- /api/workflows (the endpoint the listing resolve UI polls every 2 seconds).
--
-- Background, measured on prod 2026-09-05: both endpoints were timing out at
-- 60-100 s. The cause was not one thing:
--
--   1. None of these tables had EVER been vacuumed - pg_stat_user_tables showed
--      vacuum_count = 0 AND autovacuum_count = 0 on remote_worker_claims and
--      remote_worker_event_ingest. With no visibility map, "index only" scans
--      fell back to the heap: counting 13 live claims did 18,438 heap fetches
--      and took 754 ms.
--   2. listRemoteWorkersForUiAsync runs four correlated subqueries per session.
--      The "latest event type" one orders by (event_at DESC, received_at DESC),
--      which no index covered, so it did a parallel seq scan + sort of the 14 GB
--      remote_worker_event_ingest table - 5,119 ms per session.
--   3. Autovacuum could never have caught up anyway: the defaults only trigger
--      at 20% churn, which on an 11.3 M row table means ~2.3 M dead/inserted
--      tuples.
--
-- Result after applying this file: /api/remote-workers went from timing out at
-- 100 s to 5.8 s, /api/workflows to 7.2 s.
--
-- Still outstanding (needs an application change, not SQL): the per-session
--   SELECT COUNT(*) FROM remote_worker_event_ingest WHERE session_id = ...
-- counts ~3.8 M rows per active session on every poll and costs ~5.8 s. The
-- sessions table already carries last_acked_sequence, which tracks that count
-- to within ~3%, so the UI can read it instead of counting. See
-- docs/marketplace-terminal-page.md.
--
-- Safe to re-run: idempotent, online, no locking, no data is deleted.

-- 1) Build the visibility maps and refresh statistics.
--    PARALLEL 0 is required here: this container's /dev/shm is Docker's default
--    64 MB, and a parallel VACUUM fails with
--    "could not resize shared memory segment ... No space left on device".
VACUUM (PARALLEL 0, ANALYZE) remote_worker_claims;
VACUUM (PARALLEL 0, ANALYZE) remote_worker_event_ingest;
VACUUM (PARALLEL 0, ANALYZE) remote_worker_commands;
VACUUM (PARALLEL 0, ANALYZE) remote_worker_sessions;

-- 2) Index for the "latest event type" subquery, which was seq-scanning 14 GB.
--    Measured 5,119 ms -> 0.044 ms.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_remote_worker_event_ingest_session_recent
  ON remote_worker_event_ingest (session_id, event_at DESC, received_at DESC);

-- 3) Make autovacuum actually run on these tables. They are insert-heavy and
--    large, so the 20% defaults never fire. 2% plus a small absolute floor
--    keeps the visibility map fresh, which is what makes the index-only scans
--    above stay fast.
ALTER TABLE remote_worker_event_ingest SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 5000,
  autovacuum_vacuum_insert_scale_factor = 0.02,
  autovacuum_vacuum_insert_threshold = 5000,
  autovacuum_analyze_scale_factor = 0.02
);
ALTER TABLE remote_worker_claims SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 5000,
  autovacuum_vacuum_insert_scale_factor = 0.02,
  autovacuum_vacuum_insert_threshold = 5000,
  autovacuum_analyze_scale_factor = 0.02
);
ALTER TABLE remote_worker_commands SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 5000,
  autovacuum_vacuum_insert_scale_factor = 0.02,
  autovacuum_vacuum_insert_threshold = 5000,
  autovacuum_analyze_scale_factor = 0.02
);
ALTER TABLE remote_worker_sessions SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 5000,
  autovacuum_vacuum_insert_scale_factor = 0.02,
  autovacuum_vacuum_insert_threshold = 5000,
  autovacuum_analyze_scale_factor = 0.02
);

-- Check afterwards:
--   SELECT relname, n_dead_tup, vacuum_count, autovacuum_count, last_vacuum,
--          last_autovacuum
--   FROM pg_stat_user_tables WHERE relname LIKE 'remote_worker%';
