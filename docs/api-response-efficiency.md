# API Response Efficiency

Follow-up to `docs/postgres-claim-query-performance.md`. That document covered
the DB side of the remote-worker claim path. This one covers the other half
of the pipeline flagged in the same review: how `scripts/serve-marketplace-homepage.js`
builds and ships JSON responses to the dashboard, and one place the dashboard
was fetching more than it needed.

## Findings

1. **Every JSON response was pretty-printed and never compressed.**
   `writeJson` (`serve-marketplace-homepage.js`) called
   `JSON.stringify(payload, null, 2)` with no `Content-Encoding` and no
   `Content-Length`. The two-space indentation roughly doubles payload bytes
   for no benefit, since every consumer is `fetch().json()`, not a human
   reading raw bytes. This cost was paid on every poll: `/api/workflows`
   every 5-30s, `/api/workflows/:id/live` every 2-10s.

2. **`GET /api/workflows` always ran the remote-workers query, even in
   "light" background-poll mode.** There was no way for a caller to skip it.
   That query is the same per-session claim-count lookup already fixed in
   `docs/postgres-claim-query-performance.md` - so every open dashboard tab
   kept paying that cost on a timer, whether or not the Workers panel was
   even visible.

3. **`reconcile` defaulted to on** (`!== '0'`), meaning any caller that
   didn't know to explicitly opt out triggered a write-side reconciliation
   pass. The app's own UI already treats reconciliation as a distinct,
   explicit action (`POST /api/workflows/reconcile`, wired to a dedicated
   button in `reconcileWorkerPanel`), so a GET endpoint defaulting to
   reconcile-on was inconsistent with how the rest of the app actually uses
   it.

## Fixes applied (2026-09-05)

### 1. Compact JSON + gzip, in `writeJson`

- Dropped the `null, 2` pretty-print argument.
- Added gzip when the request's `Accept-Encoding` header includes `gzip` and
  the body is at least 1KB (`GZIP_MIN_BYTES` - below that, gzip's fixed
  overhead isn't worth the CPU cost).
- Added an explicit `Content-Length` header on both the compressed and
  uncompressed paths (previously absent).
- No call-site changes needed: `response.req` already carries the original
  request object in Node's `http` module, so the accept-encoding check lives
  entirely inside `writeJson` - all 121 existing call sites get the benefit
  without modification.

### 2. `remoteWorkers=0` opt-out on `GET /api/workflows`

- Server: `includeRemoteWorkers` query flag (default true, matching the
  existing `stats`/`config` flag convention); the `remoteWorkers` key is
  omitted from the payload entirely when skipped (`undefined` value, which
  `JSON.stringify` drops), rather than sending an empty array - the frontend
  already falls back to `store.remoteWorkers` (its last known value) when the
  key is absent, so nothing needed to change there for that part.
- Frontend (`app.js`, `loadWorkflows`): light-mode polls now append
  `&remoteWorkers=0` unless the Ops panel (`isPanelActive('opsPanel')`) is
  the active panel - that's the only panel that reads `store.remoteWorkers`
  (worker list/detail, and the workflow-start worker-assignment dropdown,
  which lives on the same panel), so this is a safe, complete gate rather
  than a partial one.

### 3. `reconcile` now defaults to off

- Server: changed from `!== '0'` to `=== '1'`.
- Frontend: the one call site that relied on the implicit default
  (`loadWorkflows`'s non-light branch) now explicitly passes `reconcile=1`,
  so its behavior is unchanged. In practice every current call site already
  passes `light: true` (which explicitly sets `reconcile=0`), so this
  non-light branch is not reachable from the UI today - the explicit
  `reconcile=1` is there so behavior stays correct if that ever changes,
  without depending on a caller remembering to opt in.

## Verification

- `node --test test/remote-worker-host-api.test.js` (11 tests),
  `test/marketplace-workflow-lifecycle-reducer.test.js`,
  `test/remote-worker-workflow-config.test.js`,
  `test/marketplace-listings-api-stats.test.js`,
  `test/marketplace-workflow-start-security.test.js`,
  `test/remote-worker-runtime.test.js` (36 more tests) - all 47 pass
  unchanged against the edited code, run inside a container built from the
  same image real workers run (`app-auto-browser-current`, which bundles a
  Node version with `node:sqlite`).
- A standalone functional check (`createServer` + raw HTTP requests, not
  committed - ad hoc verification) confirmed:
  - `Accept-Encoding: gzip` -> response actually gzip-compressed, body
    round-trips through `zlib.gunzipSync` to valid JSON with no pretty-print
    indentation; no `Accept-Encoding` header -> no compression, still valid
    compact JSON.
  - `GET /api/workflows` includes `remoteWorkers` as an array by default;
    `?remoteWorkers=0` omits the key entirely.
  - `?reconcile=0`, `?reconcile=1`, and no `reconcile` param at all all
    return `200` - the default no longer forces the write-side reconciliation
    path.

## Not changed in this pass

The narrow double-fetch noted in the original review (`syncWorkflowsInBackground`
fetching worker-live detail while the independent `workerLivePollTimer` does
the same, when both fire close together with the Ops panel open) was left
alone - it's a minor overlap, not a systemic issue, and untangling it touches
scheduling logic that's easy to get subtly wrong without a deeper look.
