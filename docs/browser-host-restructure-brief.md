# Brief: restructure workers into Task / Worker / Browser host

You are taking over an accepted architecture change in this repository. Read this brief in
full, then `CLAUDE.md` and `docs/browser-worker-plan.md` (the design of record) before you
change anything. Where this brief and the plan disagree, this brief wins, because it is newer.

## Progress

**Overall status — in progress.** The in-process browser host and common task lifecycle are
implemented. The worker chooses the site adapter. The browser host owns Chromium, its profile,
and the active tab. The Tasks form sends an operation and a marketplace using the same request
shape. The legacy strategy and capability fields still support existing workers and schedules.

| Step | Status | Evidence or remaining acceptance criteria |
|---|---|---|
| 1. In-process host | Complete | In-process lifecycle, typed jobs, compatibility shim, per-profile host list, separate heartbeat/health reporting, per-host claim selection, and two-host + mixed-version tests passed (503 Node tests + 10 UI tests). Staging verified Goofish Resolve (`GD-CGKAEZ`), signed-out public Facebook Resolve (`FD-ODH1FL`), same-browser reuse, and per-host health on `/api/tasks` and `/api/remote-workers`. |
| 2. Profile leases | Open | Dashboard-issued leases, renewal, expiry recovery, and operator-visible refusals remain. |
| 3. Pause and attach | Partial | Staging verified same-tab browser reuse after operator release with a disposable Chromium profile. Browser discovery and control across independent hosts remain. |
| 4. Separate host process | Open | T4 and the separate host service remain. |
| 5. Remote hosts and relay | Open | Registration, transport, and the Live relay remain. |
| 6. Migrate older collectors | Open | Older collector loops still use their existing launch paths. |

Local verification passed all 500 tests, including 10 dashboard browser tests. Staging
also verified a queued Goofish **search** completing after restart. The Step 1
acceptance check still needs a Goofish **Resolve**, a signed-out Facebook **Resolve** on the
current build, and per-host health visible on the dashboard.

## Goal

Split today's browser workers into three layers:

| Layer | Owns | Does not own |
|---|---|---|
| **Task** | What to do: kind, input, result, attempts, events. Rows in the task queue (`scripts/marketplace-task-store.js`). | Any process or browser |
| **Worker** (scheduling and orchestration) | Claiming tasks (long poll), leases, retries, backoff while blocked, drain and resume, pacing, shipping results through the outbox | Chromium. It hands each task to a browser host |
| **Browser host** (infrastructure) | One profile, one Chromium and its tabs: launch on demand, idle stop, recycle, keeping a sign-in or challenge page open for the operator, pause for Live control, health | Choosing or retrying work. It runs the job it is given and reports |

The worker talks to a host only through this interface, so the host can later move to its own
process or another machine without touching the worker:

```
run(job)      // job = { kind, ... }; returns a result or throws a classified error
pause() / resume()
health()      // { profileId, site, state, jobs, launchedAt, lastJobAt, lastError, egressStats }
profileBusy()
close()
```

## Why (the problems to remove, not work around)

These are the symptoms in the current code. Each step below should make one or more of them
disappear. Do not add new special cases of the same kind.

1. **Readiness is per worker, but it really belongs to a profile and site.**
   `remote-worker-runtime.js` has an `ownSite` check (around `runLeasedBrowserTask`) so that a
   Facebook resolve does not change Goofish readiness. `marketplace-task-api.js` (around
   lines 77–90) rewrites a blocked Goofish worker into a "ready Facebook" worker for one
   claim. Readiness should come from each host's `health()`.
2. **One call does two jobs.** After a task, the runtime calls `taskLease()` with no attempt
   to report readiness, and that call can also hand back a task. That caused a lost-task bug
   (fixed in `f272f83` by running the returned task). Reporting health and claiming work
   should be separate calls.
3. **The browser lives inside the worker.** `goofish-task-executor.js`
   (`createMarketplaceBrowserTaskExecutor`) is created inside the runtime constructor as
   `this.goofish` and `this.facebook`, with `browserExecutor` choosing between them. A worker
   restart kills the signed-in browser, and a worker can only drive one site's profile.
4. **Live and pausing depend on process ancestry.** `marketplace-live-view.js` finds a
   worker's browser through `DevToolsActivePort` in a shared `/app/profiles`, and pausing only
   works for children of the dashboard (`findWorkerForProfile`). The staging worker needs
   `network_mode`/`pid: service:auto-browser-staging` in `docker-compose.yml` just so Live can
   reach it, and Take control still cannot pause it.
5. **Names no longer match behaviour.** The "Goofish executor" resolves Facebook listings
   (it picks the capture by the listing's URL through `classifyListingUrl`). Goofish workers
   advertise `publicFacebookResolve` as a special capability.
6. **The profile lock is only Chromium's own.** Two processes on one profile collide on
   `SingletonLock`. The `profile_lease_*` events exist in `marketplace-worker-events.js`, but
   nothing issues or checks leases.

## Behaviour that must survive

Treat these as acceptance tests for every step. Most already have tests; keep them green and
do not weaken their assertions.

- **Lazy launch:** the browser starts on the first job, closes after 10 idle minutes, and
  keeps one tab, left on the last listing so Live can show it.
- **Keeping a page for the operator:** when a run stops for `challenge`, `access_blocked`,
  `auth_required` or `no_results_signed_out`, or the error has `stopsRun`, the browser stays
  open for the operator. Any other failure releases it. `browser_crashed` always releases it.
- **Blocked runs:** the stop reasons in `BLOCKED_STOP_REASONS` fail the task, and the worker
  backs off before claiming again (1, 2, 4 … 60 minutes).
- **Resolve output:** title, `listingContent`, and a JPEG viewport screenshot (base64,
  quality 60). The dashboard checks the JPEG magic bytes and caps it at 2 MB.
- **Errors that are not retried:** `LISTING_UNAVAILABLE` and `DETAIL_INACCESSIBLE`.
- **Signed-out Facebook resolves:** a public Facebook resolve needs no sign-in. Any browser
  host can run it, even one whose own site is signed out. A Facebook verification page still
  blocks.
- **Queue rules:** a long-poll claim; 180 s leases renewed every 30 s; an expired lease is
  requeued 30 s later as a failed attempt; at most 3 attempts. The preferred profile gets
  first refusal. One task at a time per worker and per profile. Schedules are materialized on
  claim.
- **Profile busy:** if another process holds the profile, the task is deferred without using
  an attempt, and a lock held by another machine is warned about once (`foreignLockWarning`).
- **Worker commands:** `drain`, `shutdown` and `resume` still work, and SIGTERM stops the
  worker within about 5 seconds.
- **Payloads are data:** the task envelope stays `remote-worker-contracts.js`
  (`normalizeTaskEnvelope`, `DISALLOWED_PAYLOAD_KEYS`). URLs in jobs go through
  `isOpenableUrl`.

## Steps

Do the steps in order, one at a time. Each step must leave the suite green and be deployable
to staging on its own. After each step, stop and report to the user: what changed, the test
results, what you verified, and anything you deferred. Do not start the next step until the
user says so.

### Step 1: the browser host, in process (first step; must not change behaviour)

- [x] **Create the host module.** Make `scripts/marketplace-browser-host.js` from
  `goofish-task-executor.js`. Move launch, idle close, the kept tab, keeping the page for the
  operator, crash release and the screenshot there. Add a lifecycle state
  (`stopped → starting → idle ⇄ busy → paused → draining → stopped`), `pause()`/`resume()`
  (a gate that holds the next job) and `health()`. Add recycling after N jobs (default 200)
  or M minutes (default 120).
- [x] **Dispatch jobs by kind:**
  - `collect_search_results` → the site's collect task;
  - `resolve_backlog_listing` → `captureDetail`, picked by the listing URL's site.

  The host owns one profile. The worker supplies the site adapter and locale through
  `marketplace-browser-jobs.js`. The same host can resolve public pages on another site.
- [x] **Leave a shim.** Keep `goofish-task-executor.js` as a thin re-export for one release, so
  imports outside the runtime don't break. Grep for every importer, including the tests.
- [x] **Give the runtime a list of hosts,** keyed by profile, instead of
  `this.goofish`/`this.facebook`/`browserExecutor`:
  - capabilities come from the hosts (site, profileId, which job kinds each runs);
  - readiness comes from `host.health()` per profile and site;
  - delete the `ownSite` special case;
  - keep the CLI flags (`--persistent-goofish-profile` and the Facebook one) as the way to
    declare hosts.
- [x] **Separate the health report from claiming.** Add a heartbeat or health endpoint to the
  task API (or a field on the existing worker heartbeat), so the runtime no longer calls the
  claim endpoint just to report readiness.
- [x] **Claim per host on the server.** Change `marketplace-task-api.js` so a worker's claim
  considers each host's site and readiness. A host blocked on Goofish can still take public
  Facebook resolves because its health says so, not because of a rewrite rule. Remove the
  `publicFacebookResolve` special case. Keep accepting old capability payloads for one
  release, because the staging worker and dashboard may be deployed at different times.
- **Tests:**
  - [x] host lifecycle with a fake browser: lazy launch, idle stop, recycle thresholds, the
    operator keep-open rules, the crash release, the pause gate and health;
  - [x] runtime and task-API tests with two hosts on one worker;
  - [x] cover the existing executor cases through the host and keep the compatibility tests.

**Done when:** the full suite passes; the staging worker resolves a Goofish listing and a
signed-out public Facebook listing exactly as before; and the worker heartbeat shows each
host's health.

### Step 2: profile leases

- **Storage:** add a lease store, a `browser_profile_leases` table keyed by `profile_id` (not
  the folder path), for SQLite and Postgres. Following `CLAUDE.md`, either give it its own
  `*-store.js` module or put it in `marketplace-task-store.js`. Keep both dialects in step and
  update `postgres-cutover-inventory.js`.
- **Host behaviour:** the host acquires the lease from the dashboard before launching, renews
  it on its heartbeat, and releases it on close. A lease whose holder crashed is reclaimed
  after it expires. A second host on the same profile is refused.
- **Visibility:** emit `profile_lease_acquired`, `profile_lease_rejected` and
  `profile_lease_released`, and show a refused lease in the Workers view.
- **Dashboard-started workers:** CLI workers the dashboard starts (the collectors, the
  resolver and the profile onboarder) must take the same lease. The onboarder's hand-written
  exclusivity then becomes the lease rule.

**Done when:** two hosts on one profile cannot both launch, and the refusal is visible in the
dashboard and in events.

### Step 3: pause and attach through the host

- **Take control** pauses the host (it finishes or aborts the current step, then holds jobs)
  for any worker, local or not. **Release** resumes it. A pause past the 600 s operator idle
  timeout releases itself.
- **Finding hosts:** Live finds hosts from their health reports in the dashboard, not by
  scanning `/proc` or matching child processes. "Open browser" asks the host to start with no
  job and then attaches; it never starts a second Chromium on the profile.
- **Clean-up:** remove the `findWorkerForProfile` ancestry dependency.

**Done when:** on staging, Take control pauses the separate staging worker container's host,
and Live opens it without starting a second browser.

### Step 4: the host as its own process

- **Prerequisite (step 0):** the container runs as non-root with the Chrome sandbox on, and
  the bind mounts are chowned (`docs/live-browser-threat-model.md`, T4). Do this first, as
  its own reviewed change.
- **Separate the processes:** run the host as its own process or compose service, exposing the
  same interface over a local HTTP or IPC API. The worker uses a remote-host client that
  implements the same interface. The worker's code must not change beyond picking the client.
- **Deploys:** a worker deploy or restart leaves the signed-in browser running. Update
  `docker-compose.yml`, `scripts/deploy-marketplace.sh` (`MARKETPLACE_WORKER_SERVICES`) and
  `docs/marketplace-deploy-modes.md`.
- **Clean-up:** drop the shared namespace hacks from the staging worker service once Live goes
  through the host.

**Done when:** recreating the staging worker container keeps the host's browser and its
sign-in.

### Step 5: remote hosts and the Live relay

- **The remote device:** it runs a host and a thin worker with its **own** profile and its
  own sign-in. Never copy profiles or cookies off the server; saved sessions stay in
  `secrets/`.
- **Shipping results:** results, events and screenshots go through the existing outbox
  (`remote-worker-local-store.js`, `worker-local-outbox.js`).
- **Live:** it streams a remote host through the host API, so an operator can clear a
  challenge on a remote device.
- **Threat model:** add the remote device (disk encryption, its own egress guard, and revoking
  its token on loss).

### Step 6: older collectors onto hosts

- **Move them onto hosts:** collector and resolver runs started from the dashboard use a host
  (by attaching over CDP, or as jobs) instead of launching their own Chromium.
- **Remove the old path:** take out the old launch path one release after this change, behind
  a flag until then.
- **Decide on long loops:** whether long collector loops become jobs is open decision 3 in the
  plan. Recommend an answer with evidence, and let the user decide.

## Rules for working in this repo

- **Read before you write.** Start with `CLAUDE.md`, `docs/browser-worker-plan.md`,
  `scripts/remote-worker-runtime.js` (about 1450 lines),
  `scripts/goofish-task-executor.js`, `scripts/marketplace-task-api.js`,
  `scripts/marketplace-task-store.js`, `scripts/marketplace-live-view.js`,
  `scripts/marketplace-browser-boot.js` and `scripts/chromium-profile-availability.js`, and
  their tests: `marketplace-leased-goofish`, `marketplace-leased-facebook`,
  `marketplace-task-api`, `marketplace-task-store`, `remote-worker-runtime`,
  `marketplace-live-view` and `chromium-profile-availability`.
- **Tests:** use `node --test` (the whole suite; about 490 tests at the time of writing) and
  `npm run test:ui:mock` when the frontend changes. Tests use `node:test` and
  `node:assert/strict`, temp SQLite databases and fake browsers: no network and no real
  Chromium. New behaviour comes with a test. For a bug fix, show that the test fails without
  the fix.
- **SQL** lives only in store modules, with SQLite and Postgres kept in step. Never put SQL
  in scripts.
- **Events:** the event registry is a contract. Register new event types in
  `marketplace-worker-events.js`, and cover them in `marketplace-event-registry.test.js`.
- **Frontend:** keep worker-control polling separate from form state; load expensive details
  only when a detail pane is open. Bump the asset cache version when frontend files change.
- **Compatibility:** the dashboard and remote workers can be on different versions for a
  while. Accept the old capability and claim shapes for one release, and say in your report
  when the shim can go.
- **Logs:** workers and the dashboard must keep their logs and errors readable to an operator.
  Errors say what happened and what to do.

## Hard limits

- **Commit only when the user asks,** and push only when asked. Never commit `.claude/` or the
  stray file named `=` in the repo root. Another session may also commit on this branch, so
  check `git log` and `git status` before you commit.
- **Never touch production** (the `auto-browser` container or service). You may deploy to
  staging (`auto-browser-staging` and `auto-browser-staging-worker`, through
  `scripts/deploy-marketplace.sh` with `.marketplace-deploy.staging.env`) when the user asks
  for a staging check. Get the staging URL and admin token from the user. Do not write them
  into files.
- **Credentials and cookies:** never print cookie or session values, and never enter
  credentials or sign in on the user's behalf. Strip viewer and account data (`buyer*`,
  `b2cBuyer*`) from anything stored.
- **Approvals:** firewall, system or security changes and deleting data or containers need
  the user's explicit approval each time. Examples: the old container
  `marketplace-remote-worker-staging-01-old`, staging listings, and stale profile locks on the
  server.
- **No big-bang rewrite:** if a step turns out larger than described, split it and report
  back. Don't merge steps.

## What to report after each step

- **Changes:** what changed and why, file by file, briefly.
- **Tests:** the results (counts, and any test you changed and why).
- **Verification:** what you verified beyond the tests (staging, if the user asked), with
  evidence.
- **Problems removed:** which items from the "Why" list are now gone, and which remain.
- **Leftovers:** shims or flags left behind, and when they can be removed.
- **Next:** the next step, and anything the user needs to decide first.
