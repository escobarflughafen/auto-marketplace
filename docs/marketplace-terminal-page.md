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
