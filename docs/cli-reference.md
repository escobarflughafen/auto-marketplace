# CLI & Legacy Command Reference

Detailed CLI flags and standalone scripts for `auto-browser`. For the standard dashboard + worker workflow, see the root [README.md](../README.md).

## Standalone & Maintenance Scripts

| Script | Purpose |
| :--- | :--- |
| `npm run marketplace` | Interactive headed browser workflow |
| `npm run marketplace:doctor` | Local readiness, Chromium, and DB preflight check |
| `npm run marketplace:home:collect` | Standalone Facebook Marketplace homepage collector |
| `npm run marketplace:search:explore` | Standalone Facebook search explorer with title-bag random walks |
| `npm run marketplace:goofish:search:explore` | Standalone Goofish (Xianyu) search explorer |
| `npm run marketplace:ebay:search:collect` | Standalone eBay search collector |
| `npm run marketplace:home:process` | Standalone backlog detail resolver (`--once`, `--drain`, `--backlog-order`) |
| `npm run marketplace:home:index` | Non-browser derived-metadata indexer (normalized listed-time fields) |
| `npm run marketplace:home:backlog:indexes` | Read-only backlog index & claim-order preview |
| `npm run marketplace:home:db:maintain` | SQLite checkpoint / optimize / analyze / stale-claim recovery |
| `npm run marketplace:home:db:merge` | Merge one SQLite homepage DB into another |
| `npm run marketplace:home:export` | Export homepage DB rows to JSON |
| `npm run marketplace:home:tier3:dry-run` | Local verdict dry-run over resolved detail artifacts |
| `npm run marketplace:auth:bootstrap` | Refresh a persistent Facebook profile from `credentials.json` |
| `npm run marketplace:auth:headless-onboard` | Headless credential/profile onboarding helper |
| `npm run marketplace:auth:profile-onboarder` | Legacy interactive profile onboarding worker |
| `npm run marketplace:credentials:import` | Import or update credential profiles |
| `npm run history:normalize-inventory` | Normalize purchase-history inventory CSV rows |
| `npm run marketplace:postgres:export` | Export SQLite data for PostgreSQL migration |
| `npm run marketplace:postgres:shadow-compare` | Compare SQLite vs PostgreSQL shadow reads |
| `npm run marketplace:postgres:status` | Inspect PostgreSQL migration status |
| `npm run marketplace:postgres:cutover:inventory` | Inventory tables and read paths for PostgreSQL cutover |
| `npm run marketplace:postgres:app-smoke` | Run PostgreSQL app smoke test |

## Auth Modes

Shared by `marketplace:home:collect`, `marketplace:search:explore`, and `marketplace:home:process`:

- `required`: reuse an already signed-in persistent profile; fail if logged out
- `credentials`: reuse the profile or log in from `credentials.json`; fail if still logged out
- `optional`: try profile/credentials, then continue unauthenticated if login fails
- `none` (`--unauthenticated` / `--no-auth`): skip login checks and browse signed out

## Common Examples

```bash
# Interactive visible Facebook Marketplace session
npm run marketplace -- --manual-login --user-data-dir ./profiles/facebook-marketplace --query "zeiss ze 50 1.4"

# One-shot homepage collection in Ottawa
npm run marketplace:home:collect -- --use-credentials --location "Ottawa, Ontario" --once --max-items 15

# Round-robin search exploration with 2 random-walk queries between seeds
npm run marketplace:search:explore -- --use-credentials --queries "leica m6, nikon d850, pentax 67" --random-walks-between-seeds 2 --collect-all

# Drain pending backlog rows (newest first)
npm run marketplace:home:process -- --drain --backlog-order latest --batch-size 5 --limit 50

# Revisit sold/pending_sale rows explicitly
npm run marketplace:home:process -- --status-filter sold --resolve-inactive --once

# Non-browser derived-metadata indexer
npm run marketplace:home:index -- --once --limit 250

# SQLite maintenance & stale-claim dry run
npm run marketplace:home:db:maintain -- --recover-stale-processing --stale-processing-seconds 1800 --dry-run

# Tier 3 verdict dry run against personal trading history CSV
npm run marketplace:home:tier3:dry-run -- --history-csv examples/trading-history.example.csv --limit 5 --json
```

## Flag Reference

### `marketplace:home:serve`
`--host <host>`, `--port <port>`, `--db-path <file>`, `--admin-token <token>`, `--read-only-token <token>`

### `remote-worker` (`scripts/remote-worker-runtime.js`)
`--host-url <url>`, `--token-file <file>`, `--local-db <path>`, `--worker-id <id>`, `--worker-type <type>`, `--strategy <name>`, `--source-id <id>`, `--events-file <path>`, `--profiles-dir <dir>`, `--exclude-profiles <csv>`, `--once`, `--json`

### `marketplace:home:collect`
`--once`, `--refresh-seconds <secs>`, `--refresh-jitter-min <ratio>`, `--refresh-jitter-max <ratio>`, `--max-items <n>`, `--collect-all`, `--first-load-only`, `--initial-load-wait-ms <ms>`, `--max-runtime-seconds <secs>`, `--stable-passes <n>`, `--db-path <file>`, `--location "<city, region>"`, `--radius-miles <n>`, `--use-credentials`, `--credentials-path <file>`, `--login-timeout-seconds <secs>`, `--auth-mode <mode>`, `--headed` / `--headless`

### `marketplace:search:explore`
All `marketplace:home:collect` flags plus: `--query "<text>"` (repeatable), `--queries "<csv>"`, `--area <slug>`, `--random-walks-between-seeds <n>`, `--random-walks-between-seeds-min <n>`, `--random-walks-between-seeds-max <n>`, `--reseed-round-min <n>`, `--reseed-round-max <n>`, `--bag-min-keyword-length <n>`, `--bag-max-keyword-length <n>`, `--bag-min-times-seen <n>`, `--exclude-seed-from-bag`

### `marketplace:home:process`
`--once`, `--drain` / `--until-empty`, `--poll-interval-seconds <secs>`, `--poll-jitter-min <n>`, `--poll-jitter-max <n>`, `--item-delay-seconds <secs>`, `--item-jitter-min <n>`, `--item-jitter-max <n>`, `--batch-size <n>`, `--limit <n>`, `--stale-after-seconds <secs>`, `--retry-delay-seconds <secs>`, `--max-attempts <n>`, `--status-filter <all|pending|error|processing|sold|pending_sale|inactive>`, `--backlog-order <priority|rank|latest|earliest>`, `--seen-time-field <last_seen|first_seen>`, `--seen-after <iso>`, `--seen-before <iso>`, `--resolve-inactive`, `--source-filter <source>`, `--keyword-filter <text>`, `--listing-id <id>`, `--listing-ids <csv>`, `--listing-id-file <file>`, `--db-path <file>`, `--capture-dir <dir>`, `--headed`

### `marketplace:doctor`
`--db-path <file>`, `--user-data-dir <dir>`, `--credentials-path <file>`, `--skip-browser-launch`, `--json`

### `marketplace:home:db:maintain` / `db:merge` / `export`
- `db:maintain`: `--db-path <file>`, `--dry-run`, `--json`, `--checkpoint` / `--no-checkpoint`, `--optimize` / `--no-optimize`, `--analyze`, `--vacuum`, `--recover-stale-processing`, `--stale-processing-seconds <secs>`, `--stale-processing-status <pending|error>`
- `db:merge`: `--source-db <file>`, `--target-db <file>`, `--statuses <csv>`, `--execute`, `--dry-run`, `--no-resolved-listings`, `--no-listing-events`, `--no-workflow-events`, `--preserve-media-paths`, `--clear-media-paths`, `--rewrite-prefix <from=to>`, `--json`
- `export`: `--db-path <file>`, `--output <file>`, `--stdout`, `--pretty`, `--compact`

## Deprecated Legacy File-Based Commands

Still present for compatibility; they write JSON files under `artifacts/` instead of the shared database:

- `npm run marketplace:collect` (replaced by `marketplace:search:explore` or UI Tasks)
- `npm run marketplace:poll` (replaced by `marketplace:search:explore` or UI Tasks)
- `npm run marketplace:capture` (replaced by `marketplace:home:process` or UI Resolve)
- `npm run marketplace:poll:mamiya-645af`
- `node scripts/extract-marketplace-results.js`
