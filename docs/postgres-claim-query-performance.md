# Postgres Claim Query Performance

## Background

Since the SQLite-to-Postgres cutover (`docs/postgres-prod-migration.md`, 2026-06-30),
the marketplace Postgres database has had no equivalent to the SQLite maintenance
job described in `docs/marketplace-db-maintenance.md`. That job is explicitly
SQLite-only (`npm run marketplace:home:db:maintain`), so nothing has ever run
`ANALYZE` against the Postgres database on a schedule, and no one had reviewed
the query plans on the hottest read path: the remote-worker claim endpoint.

Symptoms observed on 2026-09-05, in order:

1. `GET /api/remote-workers` on prod took over 2 minutes to respond (normally
   sub-100ms). `pg_stat_activity` showed a query against
   `remote_worker_claims`/`remote_worker_sessions` running for several minutes.
2. After that resolved, `marketplace-postgres` still showed sustained 65-154%
   CPU with no single long-running query visible in short `pg_stat_activity`
   polls - i.e. many short, expensive queries firing back to back rather than
   one stuck query.
3. The three production `backlog_indexer` remote workers each poll
   `POST /api/v2/remote-workers/sessions/:id/claims` roughly every 5 seconds.
   That endpoint calls `claimRemoteWorkerWork` ->
   `listRemoteBacklogIndexerCandidates` in `scripts/remote-worker-postgres-store.js`.

## Root cause (measured, not guessed)

`EXPLAIN (ANALYZE, BUFFERS)` against the actual claim-candidate query, before
any fix:

```text
Limit (actual time=215.334..222.016 rows=25 loops=1)
  Buffers: shared hit=56909 read=72547
  -> Gather Merge
     -> Sort
        -> Hash Anti Join (actual time=91.909..188.688 rows=6416 loops=3)
           -> Parallel Seq Scan on homepage_listings h
                Filter: (detail_status='done' OR detail_completed_at IS NOT NULL
                         OR NULLIF(snapshot_path,'') IS NOT NULL)
                        AND length(trim(detail_listed_ago)) > 0
                Rows Removed by Filter: 220597
                Buffers: shared hit=5773 read=72547
           -> ... Nested Loop
                -> Index Scan using idx_remote_worker_claims_lease on remote_worker_claims c
                     Index Cond: (status = ANY ('{claimed,renewed}'))
                     Filter: entity_type = 'listing_batch' AND expires_at > now()
                     Buffers: shared hit=51088
Planning Time: 1.070 ms
JIT: ... Total 44.057 ms
Execution Time: 237.727 ms
```

Two independent problems, both indexing gaps rather than missing hardware:

1. **`homepage_listings`**: the eligibility filter is an `OR` across three
   different columns (`detail_status`, `detail_completed_at`, `snapshot_path`).
   None of the 13 existing indexes on that table can serve an `OR` across
   different columns, so every call does a full parallel sequential scan,
   keeping ~6,400 rows and discarding ~220,600. **Not fixed by this change** -
   see Follow-up below.
2. **`remote_worker_claims`**: the only index that could partially apply,
   `idx_remote_worker_claims_lease`, leads with `lease_id`, not with
   `status`/`entity_type`/`expires_at`, which is what this query actually
   filters on. Result: 51,088 buffer hits to locate roughly a dozen actually-
   active claims.
3. **JIT compilation** added ~44ms (about 18% of total execution time) to a
   plan too small and too fast to benefit from it. It fires here because the
   (already-inflated, pre-`ANALYZE`) cost estimate crossed Postgres's default
   JIT threshold.

This single query runs up to `capacity` (default up to 5) times per `/claims`
call, across 3 workers polling every ~5 seconds - so the per-call cost above
is multiplied continuously, which is what produced the sustained CPU/I/O load
rather than one identifiable slow request.

## Fix applied (2026-09-05)

Captured as idempotent SQL in `ops/postgres-remote-worker-claim-indexes.sql`:

```bash
docker exec marketplace-postgres psql -U marketplace -d marketplace \
  -f ops/postgres-remote-worker-claim-indexes.sql
```

1. `ALTER DATABASE marketplace SET jit = off;` - this workload is many small,
   short OLTP-style queries, not large analytical scans; JIT has no query here
   where it pays for itself.
2. `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_remote_worker_claims_active_lookup
   ON remote_worker_claims (entity_type, status, expires_at);` - matches the
   claim-lookup CTE's actual filter. Built `CONCURRENTLY` so it did not lock
   the table while the 3 live workers were still polling it.
3. `ANALYZE;` - refreshes planner statistics database-wide. Several of the
   largest tables (`listing_events`, `remote_worker_event_ingest`,
   `remote_worker_claims`) had never been analyzed since the migration.

### Measured result

Same `EXPLAIN (ANALYZE, BUFFERS)`, same query, after the fix:

```text
Limit (actual time=128.109..131.515 rows=25 loops=1)
  Buffers: shared hit=4797 read=73593
  -> ... Index Scan using idx_remote_worker_claims_active_lookup on remote_worker_claims c
        Index Cond: (entity_type = 'listing_batch' AND status = ANY(...) AND expires_at > now())
        Buffers: shared hit=38
Execution Time: 131.634 ms
```

- Execution time: **237.7ms -> 131.6ms (-45%)**.
- `remote_worker_claims` side: **51,088 -> 38 buffer hits** (~1,340x fewer).
- No JIT section in the plan at all (confirms it is disabled for this database).
- `homepage_listings` side is unchanged as expected (still the dominant
  remaining cost: `Buffers: shared hit=4727 read=73593`, `Rows Removed by
  Filter: 220597`) - that part was deliberately left for the follow-up below.

## Follow-up (not applied yet)

Two further changes were identified but not applied in this pass, pending a
decision on approach:

- A partial index (or a maintained boolean/eligibility column with a plain
  index) on `homepage_listings` to serve the `OR`-across-columns filter, so
  the query stops scanning and discarding ~220,000 rows on every call.
- Stop calling `listRemoteBacklogIndexerCandidates` up to `capacity` (5) times
  per `/claims` request with a growing exclusion list; fetch
  `capacity * batchSize` rows once and partition in application code.
- Normalize claimed listing IDs out of `remote_worker_claims.payload_json`
  (currently re-parsed via `jsonb_array_elements` on every call) into a small
  side table keyed by `listing_id`, decoupled from claim payload size.

## Scheduling this going forward

There is currently no scheduled `ANALYZE` for the Postgres database - the
existing `ops/marketplace-db-analyze.timer.example` /
`ops/marketplace-db-analyze.service.example` pair only refreshes the SQLite
homepage database (`docs/marketplace-db-maintenance.md`). Until an equivalent
Postgres timer exists, statistics will go stale again as the large tables grow
further; re-running `ops/postgres-remote-worker-claim-indexes.sql`'s `ANALYZE;`
periodically (or standing up `pg_stat_statements` to catch regressions sooner)
is a reasonable interim measure.
