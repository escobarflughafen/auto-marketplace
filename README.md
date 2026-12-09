# Auto Browser

Playwright-based **multi-marketplace monitoring, collection, and deal-tracking platform** (Facebook Marketplace, Goofish / Xianyu, and eBay).

It combines a web dashboard, a leased task queue with schedules and resolve batches, warm persistent browser workers, Live View operator handoff, KQL-lite querying, and PostgreSQL (or SQLite) storage.

## Architecture

- **Dashboard & API (`scripts/serve-marketplace-homepage.js` + `frontend/marketplace-monitor/`)** — Tabulator-backed web UI for browsing listings, running KQL-lite queries, scheduling tasks, managing workers, reviewing price distributions, and matching against personal trading history.
- **Leased Task Queue (`marketplace_tasks`, `marketplace_task_schedules`, `marketplace_task_attempts`)** — Queues and schedules one-off or recurring searches, homepage crawls, explore random-walks, single/batch listing resolves (`RG-` resolve groups), and scheduled query-based resolve groups (`RQ-`).
- **Unified Browser Workers (`scripts/remote-worker-runtime.js`)** — Run locally from the dashboard or in separate containers/hosts. Each worker manages one or more persistent Chromium profiles (pinned or auto-discovered via `--profiles-dir`), keeps browsers warm across idle periods (`keepWarm`), and uploads events/artifacts over HTTP.
- **Live Browser View (`MARKETPLACE_LIVE_VIEW=1`)** — Stream and drive worker browsers directly from the dashboard to complete sign-ins, 2FA, or anti-bot checkpoints without SSH/VNC.
- **Storage** — PostgreSQL (`MARKETPLACE_DB_DIALECT=postgres`, recommended for production/staging) or local SQLite (`artifacts/marketplace-homepage/marketplace-homepage.db`).

## Quick Start

### Local Development

```bash
npm install
npm run marketplace:home:serve
```

The server starts on `http://127.0.0.1:3080` and prints one-time **admin** and **read-only** URLs (with `?token=...`) unless tokens are set via environment variables or flags.

Start a worker either from the **Workers** tab in the UI, or from the CLI:

```bash
npm run remote-worker -- \
  --host-url http://127.0.0.1:3080 \
  --local-db ./artifacts/remote-workers/local-01/worker.db \
  --worker-id local-01 \
  --profiles-dir ./profiles
```

### Docker Compose

`docker-compose.yml` defines:

- `auto-browser` — production dashboard (`:21435`)
- `auto-browser-staging` — staging dashboard (`:21436`, Live View enabled)
- `auto-browser-staging-worker` — staging worker sharing `auto-browser-staging`'s network/PID namespace so Live View reaches Chromium over loopback

```bash
docker compose up -d --build auto-browser-staging auto-browser-staging-worker
```

For PostgreSQL setup, see `docker-compose.postgres.yml` and [docs/postgres-prod-migration.md](docs/postgres-prod-migration.md).

## Web UI Overview

- **Listings** — Remote-paginated/sorted Tabulator table with customizable columns, docked right-hand actions sidebar, inline bulk **Select → Resolve / Schedule** bar, price histogram, item detail pane with activity timeline & audit links, and **Add Links & Groups** (`RG-` resolve groups).
- **Tasks** — Three subtabs:
  - **Schedules**: Create/edit one-off or recurring Search, Homepage, Explore (seed + random-walk), and Resolve-query (`RQ-`) jobs (with Facebook area/radius controls).
  - **Timetable**: Interactive worker run & schedule timeline with quick inline editing.
  - **Task History**: Server-filtered/paged history with attempt/event inspection and one-click **Resolve all** on completed collection tasks.
- **Workers & Live Browsers** — Unified roster of local and remote workers, profile health/readiness, and one-click Live View sign-in/handoff.
- **Trade & Match** — Personal purchase-history tracking, CSV import/export, and automated deal-matching recommendations.
- **Header Status Monitor & Settings** — Sticky live status bar across every tab with quick-jump popover and customizable accent color.

## KQL-Lite Querying

The query bar supports KQL-lite with autocomplete, syntax highlighting, and relative time functions (`ago()`, `now()`):

```kql
listings | where title contains "m6" and price >= 500 | sort by last_seen_at desc
listings | where status == "pending" and last_seen_at > ago(1d)
listings | where completed_at between (ago(7d) .. ago(1d)) | sort by completed_at desc
history | where sold_at >= ago(30d)
recommendations | where status == "queued" and score >= 80
events | where event_type contains "resolve" | sort by created_at desc
```

Timespans accept `d`, `h`, `m`, `s`, `ms`, `microsecond`, or `tick` (e.g. `7d`, `1.5h`, `30m`) and bind identically on SQLite and PostgreSQL. Legacy shortcut filters (`status:pending leica`, `price:500-1500`, `sort:rank`) also work.

## Key Environment Variables

| Variable | Description |
| :--- | :--- |
| `MARKETPLACE_MONITOR_ADMIN_TOKEN` | Admin UI/API token (`?token=`, `X-API-Token`, or `Authorization: Bearer`) |
| `MARKETPLACE_MONITOR_READONLY_TOKEN` | Read-only UI/API token |
| `MARKETPLACE_REMOTE_WORKER_TOKEN` | Shared token for worker registration, leases, and event uploads |
| `MARKETPLACE_DB_DIALECT` | `postgres` or `sqlite` (default: `sqlite`) |
| `MARKETPLACE_POSTGRES_URL` | PostgreSQL connection URL when using `postgres` |
| `MARKETPLACE_LIVE_VIEW` | Set `1` to enable Live Browser View in the dashboard |
| `MARKETPLACE_BROWSER_KEEP_WARM` | Warm browser hosts default to on; set `0` to close browsers after idle |
| `MARKETPLACE_BROWSER_HOST_IDLE_SECONDS` | Idle browser timeout when `keepWarm` is disabled (default: `600`) |
| `REMOTE_WORKER_GOOFISH_PROFILE` / `REMOTE_WORKER_FACEBOOK_PROFILE` | Pin specific profile directories for a worker |
| `REMOTE_WORKER_PROFILES_DIR` | Auto-discover all profiles in a directory (pool mode) |

## Core API Endpoints

- **Health & Summary:** `GET /healthz`, `GET /api/summary`
- **Listings & Resolve:** `GET /api/listings`, `POST /api/listings/manual`, `POST /api/listings/resolve`, `GET /api/listings/media`, `GET /api/listings/resolver-status`, `GET /api/resolve-groups`, `POST /api/resolve-groups/:groupId/(cancel|retry-failed)`
- **Tasks & Schedules:** `GET|POST /api/tasks`, `GET /api/tasks/:id?details=1`, `POST /api/tasks/:id/cancel`, `POST /api/tasks/:id/resolve-collected`, `GET /api/task-runs`, `GET|POST /api/task-schedules`, `PATCH|DELETE /api/task-schedules/:id`, `POST /api/task-schedules/:id/run`
- **Workers & Live View:** `GET|POST /api/local-workers`, `GET /api/live-browsers`, `/api/v2/remote-workers/*`
- **Trade & Match / Events:** `/api/purchase-history*`, `/api/purchase-history-match-queue*`, `GET /api/events`

## Testing & Deployment

```bash
# Unit & integration tests (Node built-in test runner)
node --test test/marketplace-task-store.test.js test/marketplace-browser-host.test.js test/remote-worker-runtime.test.js

# Playwright mock UI integration suite
npm run test:ui:mock

# Preflight doctor check
npm run marketplace:doctor

# Deploy helper
npm run marketplace:deploy
```

## More Documentation

- [CLI & Legacy Command Reference](docs/cli-reference.md) — standalone collectors, backlog resolver, DB maintenance, and full flag lists
- [Docs Index](docs/README.md) — architecture notes, remote worker v2 protocol, PostgreSQL migration, and trading history CSV schema
- [Homepage Pipeline Overview](docs/marketplace-homepage-pipeline-overview.md)
- [Remote Migration Guide](docs/remote-migration.md)
- [DB Maintenance](docs/marketplace-db-maintenance.md)
