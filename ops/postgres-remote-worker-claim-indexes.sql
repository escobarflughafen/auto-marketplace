-- Performance fix for the backlog-indexer claim path (remote-worker-postgres-store.js:
-- listRemoteBacklogIndexerCandidates / claimRemoteWorkerWork).
--
-- Background: this query runs on every /claims call from every backlog_indexer
-- remote worker (currently 3 workers in prod, polling roughly every 5 seconds
-- each). Measured with EXPLAIN (ANALYZE, BUFFERS) on 2026-09-05 against prod
-- before any fix:
--
--   Execution Time: 237.7 ms
--   - remote_worker_claims side: used idx_remote_worker_claims_lease (leads with
--     lease_id, not status/entity_type/expires_at) -> 51,088 buffer hits to find
--     ~11 active claims.
--   - JIT compiled the plan for ~44 ms with no benefit (query is small/fast).
--
-- After applying this script, the same query measured 131.6 ms (-45%), with the
-- claims-side lookup dropping to 38 buffer hits via the new index below.
--
-- Not included here: the homepage_listings side of the same query still does a
-- full parallel seq scan (Rows Removed by Filter: ~220,000 per call) because its
-- WHERE clause is an OR across three different columns that no existing index on
-- that table can serve. See docs/postgres-claim-query-performance.md for the
-- proposed follow-up (a partial index or a maintained eligibility column) -
-- deliberately not applied yet, pending a decision on which approach to take.
--
-- Safe to re-run: every statement is idempotent.

-- 1) Disable JIT for this database. The workload here is many small,
--    short-lived OLTP-style queries (claims, heartbeats, event/artifact
--    inserts) rather than large analytical scans, so JIT compilation is pure
--    overhead: every plan whose cost estimate crosses the JIT threshold pays a
--    compile cost that is never amortized. Takes effect for new connections;
--    existing pooled connections keep their current setting until they
--    reconnect.
ALTER DATABASE marketplace SET jit = off;

-- 2) The claim-lookup CTE in listRemoteBacklogIndexerCandidates filters
--    remote_worker_claims on (entity_type, status, expires_at). No existing
--    index leads with those columns (the closest, idx_remote_worker_claims_lease,
--    leads with lease_id), so every claim call was scanning far more index
--    pages than the handful of rows it actually needed.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_remote_worker_claims_active_lookup
  ON remote_worker_claims (entity_type, status, expires_at);

-- 3) Refresh planner statistics across the whole database. Several of the
--    largest tables (listing_events, remote_worker_event_ingest,
--    remote_worker_claims) had never been analyzed since the SQLite-to-Postgres
--    cutover, so the planner was working from stale/absent row-count estimates
--    database-wide, not just on this one query path.
ANALYZE;
