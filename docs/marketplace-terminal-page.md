# Marketplace Terminal Page

A dense, query-first listings view served alongside the existing dashboard. It
is an **additional page**, not a replacement: `index.html` and the Tabulator
dashboard are untouched.

- File: `frontend/marketplace-monitor/terminal.html`
- URL: `/app/terminal.html?token=<admin-or-readonly-token>`
- Token-gated: `.html` is not in `isPublicScriptOrStylePath`, so the page
  requires read access like any other non-js/css frontend asset (verified: an
  unauthenticated request returns `401`).

## What it is

A spreadsheet-first view for scanning listings, in the shape of a trading
terminal rather than a dashboard: no summary tiles, no charts, one dense grid
plus a detail pane.

- **Queries are the app's own language.** The page does not implement its own
  filter syntax. It sends the raw query string to `GET /api/listings?q=...` and
  the server's existing lite-KQL engine parses it, so
  `listings | where status == done | sort by last_seen_at desc | take 50`
  behaves exactly as it does anywhere else. Simple `field:value` mode works too,
  and the mode indicator mirrors `looksLikeLiteKql`.
- **Errors come from the server.** A bad query surfaces the API's own message
  and `diagnostics` (e.g. `Unknown field "nope" for listings.`) rather than a
  client-side guess.
- **Indexed fields are visible.** The field list in `scripts/lite-kql-fields.js`
  marks `id`, `status`, `source`, `keyword`, `rank`, `last_seen_at` and
  `first_seen_at` as `indexed` and scores them 95 vs 80 in completions. The page
  mirrors that: completions rank indexed fields first and tag them `IDX`, and
  indexed columns carry a dot in the header, so it is obvious which filters and
  sorts are cheap.
- **Column sort rewrites the query text**, so the bar always shows the query
  that produced what is on screen.
- Keyboard: `/` focuses the query bar, `↑`/`↓` (or `j`/`k`) move the selection,
  `Esc` closes the detail pane. Density toggle and last query persist in
  `localStorage`.

## Deploying it

This is a frontend-only change, so it uses the `static` deploy path documented
in `docs/marketplace-deploy-modes.md` — hot-copy into the running container, no
restart, no token rotation:

```bash
npm run marketplace:deploy -- static
```

When prod is the local host (no SSH hop), the equivalent single-file copy is:

```bash
docker cp frontend/marketplace-monitor/terminal.html \
  auto-browser:/app/frontend/marketplace-monitor/terminal.html
```

Copying only this one file keeps the deploy strictly additive. Copying the whole
directory would also ship the uncommitted-at-the-time `app.js` changes, which
are paired with server-side changes that are not in the running image yet.

## Restoring / rolling back

The page is purely additive, so rollback is removing one file:

```bash
docker exec auto-browser rm /app/frontend/marketplace-monitor/terminal.html
```

Verified on 2026-09-05: after removal, `/app/terminal.html` returns `404`, `/`
still serves the original 34,080-byte `index.html`, and `/healthz` stays `200`.
Re-deploying is the same `docker cp` again.

Two additional safety nets:

- A full copy of the container's frontend directory as it was before this change
  is kept under `artifacts/frontend-backups/prod-<timestamp>/` (gitignored).
  Restore it wholesale with
  `docker cp <backup-dir>/. auto-browser:/app/frontend/marketplace-monitor/`.
- Because the file lives in the container's writable layer, **recreating the
  container removes it automatically** and returns prod to exactly its previous
  state. To make the page survive a rebuild, it has to go into the image — it is
  committed to the repo, so the next image build picks it up.

## Notes from the first prod run

Against live prod data (681,040 listings) the default query returned in ~29ms
server-side, and `listings | where status == done | sort by last_seen_at desc`
matched 31,915 rows in ~6ms. No container restart was required and remote-worker
claim traffic continued uninterrupted throughout.

One discrepancy worth fixing separately: the registry in
`scripts/lite-kql-fields.js` declares the `source` enum as
`['homepage', 'search', 'manual', 'ebay']`, but production rows also carry
`goofish`. Filtering still works (the server does the matching), but the
completion hints for `source` are incomplete.


## Variant: Terminal theme on the existing dashboard

The standalone page above is one approach. The second, and the one to prefer if
the terminal treatment should apply to the app rather than sit beside it, adds a
fourth entry to the existing theme system instead of introducing a new page.

The app already ships three styles — `escobarflughafen-blanc`, `classic` and
`escobarflughafen-noir` — selected in Settings, persisted in
`localStorage['marketplace-monitor-theme']`, applied as `data-theme` on
`<html>`. `terminal` is now a fourth.

Files touched:

- `frontend/marketplace-monitor/terminal.css` (new) — every rule scoped to
  `:root[data-theme="terminal"]`, overriding the same token set the noir theme
  defines, plus density rules for rows, subtabs and the hero strip. The house
  style is kept: radii stay `0`, the layout is untouched, and the MTA signal
  colours (`--good` / `--bad` / `--warm`) still carry state rather than being
  replaced. `--sans: var(--mono)` puts the whole shell in the mono face.
- `frontend/marketplace-monitor/index.html` — three lines: `terminal` added to
  the bootstrap's allowed list, counted as a dark `color-scheme`, and the new
  stylesheet linked after `styles.css`.
- `frontend/marketplace-monitor/app.js` — `terminal` added to `normalizeTheme`,
  to the `color-scheme` mapping in `setTheme`, and as one `<option>` in the
  Style picker.

Because every rule is scoped behind the data attribute, the theme is inert
until a user selects it, and the default for anyone without a saved preference
is still `escobarflughafen-blanc`.

### Deploying and restoring the theme variant

Prod's `app.js` is the Jun-28 image build and predates the committed
`loadWorkflows` change, whose server-side half is not in the running image yet.
So the deployed `app.js` is prod's own file patched with only the three theme
lines, verified with a diff before copying:

```bash
docker cp frontend/marketplace-monitor/terminal.css auto-browser:/app/frontend/marketplace-monitor/terminal.css
docker cp frontend/marketplace-monitor/index.html   auto-browser:/app/frontend/marketplace-monitor/index.html
docker cp <patched-app.js>                          auto-browser:/app/frontend/marketplace-monitor/app.js
```

Restore is the pre-theme backup under
`artifacts/frontend-backups/prod-<timestamp>-pre-theme/`:

```bash
docker cp <backup>/index.html auto-browser:/app/frontend/marketplace-monitor/index.html
docker cp <backup>/app.js     auto-browser:/app/frontend/marketplace-monitor/app.js
docker exec auto-browser rm -f /app/frontend/marketplace-monitor/terminal.css
```

Verified on 2026-09-05: after restore, `/` serves the original 34,080 bytes and
`/app/app.js` the original 271,085 bytes, `/app/terminal.css` returns `404`, and
`/healthz` stays `200`. Re-deploying is the same three copies again. As with the
standalone page, recreating the container discards all of it and returns prod to
the image state.


## Snapshot drill-downs (original dashboard)

Functional change to the dashboard itself, independent of any theme: the
existing snapshot panel gained drill-downs, so a listing becomes a starting
point for a query rather than a dead end.

`renderSnapshotPanel` in `frontend/marketplace-monitor/listings-viewer.js` now
builds its queries through `snapshotDrillQueries(row)`:

| Where | Label | Query |
| --- | --- | --- |
| Detail row | Status | `listings \| where status == "<status>" \| sort by last_seen_at desc` |
| Detail row | Source | `listings \| where source == "<source>" \| sort by last_seen_at desc` |
| Detail row | Keyword | `listings \| where keyword == "<kw>" \| sort by last_seen_at desc` |
| Detail row | Seller | `listings \| where seller == "<seller>" \| sort by last_seen_at desc` |
| Detail row | Location | `listings \| where location contains "<city>" \| sort by price asc` |
| Action | Cheaper, same keyword | `listings \| where keyword == "<kw>" and price < <price> \| sort by price desc` |
| Action | Cheaper nearby | `listings \| where location contains "<city>" and price < <price> \| sort by price desc` |

Design points:

- Clicks route through the existing `applyQuery()`, so a drill-down lands in the
  query bar as **editable text**, updates the URL parameter, syncs the saved-query
  select and reloads rows — the same path as typing the query by hand. Nothing is
  hidden in private filter state.
- The two compound actions sort **descending** below the current price, so the
  closest-cheaper alternative is first rather than the cheapest junk.
- Each drill-down is only offered when its underlying field exists on the row;
  rows without a seller or price simply show fewer options.
- Values are quoted for the lite-KQL tokenizer and stripped of embedded quotes.
- Implemented additively: the existing resolve-button handler is untouched, and
  the drill handler is a separate delegated listener on the panel.
- No new CSS — reuses `.button-link.compact`, so it works under every theme.

Verified against a seeded server before deploy: all seven generated queries
return HTTP 200 from the real lite-KQL engine, `keyword ==` returns exactly the
matching rows, `cheaper, same keyword` excludes the clicked row itself and orders
closest-cheaper first, and `cheaper nearby` filters to the right city. 31 existing
tests still pass.

Deploy and restore are one file:

```bash
docker cp frontend/marketplace-monitor/listings-viewer.js \
  auto-browser:/app/frontend/marketplace-monitor/listings-viewer.js
# restore
docker cp artifacts/frontend-backups/prod-<timestamp>-pre-drill/listings-viewer.js \
  auto-browser:/app/frontend/marketplace-monitor/listings-viewer.js
```

Rollback verified on 2026-09-05: restoring returns the file to its original
107,356 bytes with no drill markup, `/` and `/healthz` still `200`.


## Button affordance pass: yellow bar reserved for active tabs

Previously the MTA yellow bottom bar (`inset 0 -3px 0 var(--accent-strong)`)
was used for two different jobs: marking the **selected** tab, and giving
**hover/focus** feedback on ordinary buttons and on table rows. That made the
yellow ambiguous — it no longer told you where you were.

Now the bar means exactly one thing: *this is the active tab or segment*.
Everything else distinguishes itself by colour contrast.

Kept (active-state indicators, 6 rules):

- `.tab.active`, `.subtab.active`
- `:root[data-theme="classic"] .tab.active` / `.subtab.active`
- `.querybar .query-mode-button.active`
- `.segmented button.active`
- `.tabulator .tabulator-footer .tabulator-page.active`

Converted to contrast only (13 rules had the bar removed, 3 gained colour
because the bar had been their *only* feedback):

| Element | Now |
| --- | --- |
| `button`, `.button-link` hover | `--button-hover-shadow: none`; inverts via `--button-hover-bg` / `--button-hover-ink` |
| `.secondary`, `.button-link.compact` hover | inverts via `--secondary-hover-*` |
| `.tab:hover`, `.subtab:hover`, `.segmented button:hover` | **added** `color: var(--ink); background: var(--fill)` |
| `.query-tool-button`, `.query-action-button` | white on `--ink` |
| `.query-chart-row-button`, `.results-meta-button`, `.summary-card` | `--ink` on `--fill` |
| `.hero-home-button` | translucent white wash |
| `.tabulator-page`, `.tabulator-page-size` | white on `--ink` |
| `.tabulator-row:hover` (incl. selected, and the noir variant) | `--accent-soft` background |

The `--button-hover-shadow` token is now `none` in all three original themes
(it also dropped the classic theme's blue `#0969da` bar) and in the terminal
theme.

Verified by enumerating every button-like rule that carries an interaction or
active state: **6 yellow-bar rules, 21 contrast-only rules, 0 rules left with no
colour change** — nothing lost its affordance. Brace balance checked; the file
went 87,502 -> 86,929 bytes.

Restore: `artifacts/frontend-backups/prod-<timestamp>-pre-buttons/`. Rollback
tested on 2026-09-05 — restoring returns `styles.css` to exactly 87,502 bytes
with `/` and `/healthz` still `200`.


## On-demand single-item resolve: responsiveness

Measured on prod 2026-09-05.

### Dispatch is fast, the work is not

`POST /api/listings/resolve` only *dispatches*: it writes a batch file and
spawns `marketplace:home:process`, then returns. It never appears in the
request-timing log, whose threshold is 250 ms, so the click feels instant and
the UI shows "Starting detail worker..." immediately.

The capture itself is another matter. The 16 historical on-demand runs (found
by the `--listing-id-file` argument signature) took:

    7, 11, 17, 23, 37, 44, 45, 45, 47, 47, 51, 51, 79, 152, 185, 667 seconds

Median ~46 s, worst 11 minutes. About 7 s of every run is fixed overhead:
each resolve spawns a fresh Node process, launches Playwright and
re-establishes the Facebook session before it touches the listing. The
2026-06-12 log shows `worker_session_ready` at +6.9 s.

Nothing has run through this path since 2026-06-29, and 404 k listings are
still `pending`.

### A resolve can report success having done nothing

The fastest run above exited 0 in 7 s, having logged
`processedCount: 0` and `backlog_exit reason=no_eligible_jobs`. Mode `listing`
only accepts rows whose `detail_status` is `pending`, `error` or `processing`
(`getBacklogListingIdsByIds`), so resolving an already-`done` row is a silent
no-op. `pollResolveProcess` renders `Detail worker <id>: exited.` for any
non-failure status, so the UI cannot distinguish "captured the listing" from
"did nothing". Surfacing `processedCount` would fix this.

### The progress poll was timing out

`pollResolveProcess` polls `/api/workflows?reconcile=0&stats=0&config=0` every
2 s (8 s when the tab is hidden). On prod that URL was **timing out at 60-100
seconds**, so a resolve reported no meaningful progress at all.

Root causes, in the order they were found and fixed:

| Problem | Before | After |
| --- | --- | --- |
| `remote_worker_claims` never vacuumed - index-only scan doing 18,438 heap fetches to count 13 rows | 754 ms | 1.06 ms |
| "latest event type" subquery seq-scanning the 14 GB `remote_worker_event_ingest` (no index matched `event_at DESC, received_at DESC`) | 5,119 ms | 0.044 ms |
| `/api/remote-workers` | timeout at 100 s | **5.8 s** |
| `/api/workflows` (the resolve poll URL) | timeout at 100 s | **7.2 s** |

Applied via `ops/postgres-remote-worker-maintenance.sql`: vacuum all four
remote-worker tables, add
`idx_remote_worker_event_ingest_session_recent`, and tighten autovacuum to 2%
so it actually runs on tables this size.

Two incidental findings worth recording:

- **None of these tables had ever been vacuumed.** `vacuum_count = 0` *and*
  `autovacuum_count = 0` on both `remote_worker_claims` and
  `remote_worker_event_ingest`. The default 20% churn trigger never fires on an
  11 M row table.
- **The Postgres container's `/dev/shm` is Docker's default 64 MB**, so a
  parallel `VACUUM` dies with `could not resize shared memory segment ... No
  space left on device`. `PARALLEL 0` works around it. Raising `shm_size` needs
  the container recreated, so it is left as a decision rather than done here;
  it may also explain `IPC` waits seen on parallel query plans.

### Still outstanding

The remaining ~5.8 s is one subquery:

```sql
SELECT COUNT(*) FROM remote_worker_event_ingest e WHERE e.session_id = s.session_id
```

That counts ~3.8 M rows per active session on every poll, and no index makes
counting 3.8 M rows fast. The fix is to stop counting: `remote_worker_sessions`
already carries `last_acked_sequence`, which tracks the real count closely:

| worker | last_acked_sequence | actual events | delta |
| --- | --- | --- | --- |
| generic-remote-worker-01 | 3,850,064 | 3,745,787 | +2.8% |
| generic-remote-worker-02 | 3,914,334 | 3,799,800 | +3.0% |
| generic-remote-worker-03 | 3,861,746 | 3,747,686 | +3.0% |

Swapping the subquery for `s.last_acked_sequence` should take the endpoint to
roughly 0.2 s, at the cost of an approximate event count in the workers list.
That is a server-side change to `serve-marketplace-homepage.js`, which is baked
into the image, so it needs an `app`-mode deploy (container restart) rather than
the hot copy used for frontend files.

The other option is pruning `remote_worker_event_ingest` (11.3 M rows, 14 GB).
That deletes real ingest history, so it is not done here.
