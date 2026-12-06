# Plan: an always-on (warm) browser worker

Status: accepted 2026-12-05; implementation not started, step 1 is next (see "Phases"). Proposal dated 2026-12-04. Builds on `413eb74` (unified browser boot, egress guard,
Live browser) and reviews it against the remote worker work (`scripts/remote-worker-*.js`,
`docs/remote-worker-*.md`, `docs/multiple-worker-browser-model-proposal.md`).

## Why

Today every browser task starts its own Chromium. That includes each collector or resolver
cycle, every remote collector cycle (`remote-worker-runtime.js` runs a CLI per cycle), and
each operator browser opened from the Live browser. Each start pays for the following:

- Chrome start, the egress proxy, the profile load and the sign-in check: several seconds,
  and a burst of traffic from a "new" browser that marketplaces may notice.
- A profile lock fight: two scripts on one profile collide on Chromium's `SingletonLock`.
  Today the profile onboarder is made exclusive by hand.
- Nothing to attach to: the Live browser can only show a worker while that worker happens
  to be running.

Ad hoc work fits a warm browser better, so it does not need its own spawn each time. Examples:
- "resolve these 3 listings now"
- "collect the page I'm looking at"
- "is this profile still signed in"
- "open this bookmark"

Long loops (the feed collector, the search explorer) keep working as they do now. They only
change how they get their browser.

**Recommendation:** run one **browser host** per profile. It is started when the first job
for that profile arrives, stays warm while there is work, stops after an idle timeout, and is
recycled regularly. Jobs reach it through a queue. Do not run a browser around the clock.

## Layers

Three layers, each with one job. Decided 2026-12-05, after the task queue
(`marketplace-task-store.js`), the long-poll claim and remote Facebook/Goofish tasks landed.

| Layer | Owns | Does not own |
|---|---|---|
| **Task** | What to do: kind, input, result, attempts, events. Data in the task queue. | Any process or browser |
| **Worker** (scheduling and orchestration) | Claiming tasks (long poll), leases, retries, backoff while blocked, drain/resume, per-site pacing, sending results through the outbox | Chromium. It hands each task to a browser host |
| **Browser host** (infrastructure) | One profile, one Chromium, its tabs: launch on demand, idle stop, recycle (crash, N jobs), keep a sign-in or challenge page open for the operator, pause for Live control, health | Choosing or retrying work. It runs the job it is given and reports |

```
 dashboard ──queue──▶ marketplace_tasks ◀──claim (long poll, lease)── worker
                                                                        │ host.run(job)
                                                                        ▼
                                              browser host (one per profile)
                                                ├─ launchWorkerBrowser() (egress guard, CDP port)
                                                ├─ one job at a time, one kept tab
                                                ├─ pause gate: Live "Take control"
                                                └─ health(): state, jobs, last error
                                                        ▲
                                     Live browser attaches over CDP (later: through the host API)
```

The worker talks to a host through one interface, so a host can live in the worker's
process (step 1), in its own process next to it (step 4), or on another machine (step 5),
and the worker does not change:

- `run(job)`: run a job in the browser; jobs are `{ kind, ... }` handled by the site code
  (`collect_search_results`, `resolve_backlog_listing`; later `capture_page`,
  `check_profile_session`).
- `pause()` / `resume()`: hold jobs while an operator drives the browser.
- `health()`: `{ profile, site, state, jobs, launchedAt, lastJobAt, lastError }`.
- `profileBusy()`: another process holds the profile.
- `close()`.

Why this split:

- A worker restart or deploy no longer kills the signed-in browser (once hosts run apart).
- Live attaches to, and pauses, the host, so it works for any worker, not only children of
  the dashboard ("no worker attached to pause" goes away).
- The host owns its profile, so two browsers on one profile cannot happen by construction.
- One worker can drive several hosts (Goofish and Facebook); parallelism is more hosts.
- Remote devices run a host with their own profile and sign in locally; cookies never
  leave the server's `secrets/`, and Live can relay a remote host through the host API.

### Browser host (`scripts/marketplace-browser-host.js`)

It generalises the worker's persistent executor (`goofish-task-executor.js`: lazy launch,
idle close, one kept tab, crash release) and `live-operator-browser.js`. It does the following:

- **Owns one profile.** It takes the profile lease before launching (see "Leases"). A
  second host or a CLI on the same profile is refused with a clear error. Today such a
  collision ends in a Chromium lock failure.
- **Lifecycle:**
  `starting → idle ⇄ busy → (paused) → draining → stopped`. A crash goes to `stopped`,
  and the next job starts it again with backoff (1s, 5s, 30s, then give up and raise an
  alert).
- **Idle timeout:** `MARKETPLACE_BROWSER_HOST_IDLE_SECONDS`, default 600 (the same as the
  operator browser). Stop when there are no jobs and no operator.
- **Recycle:** restart the browser after N jobs (default 200), M minutes (default 120), RSS
  above a cap, a renderer crash, or a challenge or checkpoint page. This keeps leaks and
  tracking state bounded.
- **Job isolation:** a new page per job, closed afterwards. A job may not leave pages
  behind. The tap buffer is cleared per job.
- **One job at a time per profile** for the MVP, matching the proposal's concurrency rule.
  Page-level parallelism can come later, if it proves safe on a signed-in account.
- **Heartbeat:** write the host state and the current job every 5s. The dashboard shows it
  next to the worker list, and the lease is renewed from the same tick.

### Jobs are tasks

There is no separate `browser_jobs` table. The task queue built for the Tasks page already
has what it needed: leases with renew and expiry, retries, deferral that costs no attempt,
a preferred profile with first refusal, one task per profile, schedules, and a long-poll
claim. A worker claims a task and passes it to its host as a job.

Use the **task envelope from `remote-worker-contracts.js`** (`normalizeTaskEnvelope`,
`ALLOWED_TASK_TYPES`, `DISALLOWED_PAYLOAD_KEYS`). It already lists `resolve_backlog_listing`,
`collect_search_results` and `profile_onboarding_step`, and it forbids `sql`, `script`,
`shell` and similar fields in payloads. A local job and a remote job are then the same thing.

| Job type | What it does | Reuses |
|---|---|---|
| `resolve_backlog_listing` | Opens a listing and captures detail, screenshot and snapshot | the resolver's capture code, refactored into a callable handler; `sites.captureDetail` |
| `capture_page` *(new task type)* | Collects the cards or detail of a URL, without scrolling | `marketplace-manual-capture.js` and the adapters' `collectCardsOnScreen` / `collectDetailOnScreen` |
| `check_profile_session` *(new)* | Signed in or not, plus a challenge check | `marketplace-profile-auth.js` |
| `collect_search_results` | One explorer or feed cycle in the warm browser | the collector loop body |
| `profile_onboarding_step` | Later; it needs an operator | onboarder |

Rules (status today):

- **Claim:** done. The oldest due task the worker can run, preferred profile first; a 180s
  lease renewed every 30s; an expired lease is queued again 30s later as a failed attempt.
- **Retry:** done as a flat 30s; graded backoff (30s, 2m, 10m) is still to do. Sold or
  removed listings finish as bypassed, not failed.
- **Dedupe:** done for resolves (`active_key`, one active task per listing).
- **Cancel:** to do; a flag the host checks between steps.

### Operator control = pause the queue

The pause gate (`marketplace-operator-pause.js`) is already in place, so this is a small
change:

- **Take control** sets the pause. The host finishes the current step of the current job (or
  aborts it if the operator asks), then stops claiming jobs. The queue shows "paused: in use
  by <operator>".
- **Release** clears the pause and claiming resumes.
- **The Live page opens no second browser.** "Open browser" asks the host to start (with no
  job), and the page then attaches to it. Bookmarks and "Collect this page" become
  `capture_page` jobs, or run directly in the operator's page while they are in control (as
  now).
- **Pause timeout:** a host that stays paused past the operator idle timeout (600s) releases
  the pause by itself.

### How existing workers change

- **`launchWorkerBrowser({ attach: 'host' })`:** if a host owns this profile, connect to it
  with `chromium.connectOverCDP(port)` and work in a new page. Never close the browser on
  exit; close only your own pages.
- **No host running:** launch as today and take the profile lease. This keeps the current
  single-process mode working (an acceptance criterion in the earlier proposal).
- **The resolver loop becomes a scheduler.** It enqueues `resolve_backlog_listing` jobs from
  the backlog at a controlled rate, and the host runs them. "Resolve now" in the dashboard
  enqueues with a high priority.
- **Collectors** keep their loops for now and attach to the host's browser.

### Leases

This is Phase 1 of `multiple-worker-browser-model-proposal.md`, which was never
implemented: only the event names `profile_lease_acquired`, `_rejected` and `_released` exist
in `marketplace-worker-events.js`.

- Table `browser_profile_leases(profile_id PK, owner_id, leased_at, heartbeat_at,
  expires_at)`.
- Acquire it before `launchPersistentContext` and renew it on the heartbeat. A crashed owner
  is reclaimed after expiry.
- The lease key is `profileId`, not the folder path, as the remote design says. That way the
  same rule holds on a remote device.

### Events

Add the following to the event registry, with registry tests as for any other worker type:

- `browser_host_started`, `browser_host_idle_stopped`, `browser_host_recycled`,
  `browser_host_crashed`
- `browser_job_queued`, `browser_job_claimed`, `browser_job_succeeded`, `browser_job_failed`,
  `browser_job_retry_scheduled`, `browser_job_cancelled`
- `browser_queue_paused`, `browser_queue_resumed`

Listing-level events stay those of the resolver and the collector, so the Collected and Events
panes and the audit views keep working.

## Safety first

A warm browser lives longer, so a compromised renderer has more time.

1. **T4 before anything else.** Run the container as non-root with the Chrome sandbox on, and
   chown the bind mounts. A long-lived `--no-sandbox` browser running as root is the worst
   case in `live-browser-threat-model.md`.
2. **The egress guard stays per host.** It already starts inside `launchWorkerBrowser`. Show
   the host's `egressStats` in its heartbeat.
3. **Recycle after a challenge or crash,** and on a schedule (see above), so that one bad page
   does not keep the browser.
4. **No downloads:** set `acceptDownloads: false` in the host context (T15).
5. **Payloads are data.** Use the contract's `DISALLOWED_PAYLOAD_KEYS`. URLs in jobs go
   through `isOpenableUrl`, so a queued job can never point the browser into the LAN.

## Review against the remote worker attempt

The goal of the remote worker was to take work off the single machine. Here is where it got
to, and how this plan uses it.

### What it built that we keep

| Piece | Where | Use here |
|---|---|---|
| Task envelope and payload deny-list | `remote-worker-contracts.js` | The job format, local and remote alike |
| Claims with leases, renew and complete | host `/api/v2/remote-workers/sessions/:id/claims`, `leases/:id/renew` and `/complete` | The same semantics as the task queue. A remote worker claims over HTTP, a local one in-process |
| Durable outbox with ACKs | `remote-worker-local-store.js`, `worker-local-outbox.js` | Remote hosts ship job events and artifacts the same way |
| Command polling (`drain`, `shutdown`) | runtime `pollCommands` | Host drain on deploy, and "pause queue" for remote hosts |
| Heartbeat with backpressure (pending artifact bytes) | runtime `claimWork` | Hosts stop claiming when their spool is full |
| Liveness states (degraded, offline, lost) | `remote-worker-liveness-and-offline-behavior.md` | Host states in the dashboard |
| Artifact manifests and staged CDN plan | `remote-worker-host-api-v2-design.md` | Screenshots and snapshots from remote resolves |

### What it did not get to, and why the machine was never offloaded

- **No browser work runs remotely in production.** Only `backlog_indexer` is deployed
  (`remote-worker-production-deployment.md`), and it needs no browser. Claims accept only
  `index_resolved_listing_metadata_batch`, and `resolve_backlog_listing` has no executor.
- **The remote collector is cold.** `executeCollectorAdapterRun` spawns a collector CLI
  `--once` per cycle into a side SQLite DB and then replays its events. It pays the full start
  cost every cycle, the same problem this plan fixes locally.
- **Profile leases are only designed.** The implementation design requires a host-issued
  profile lease before a browser opens a profile, but nothing enforces it, locally or
  remotely.
- **Profiles have to be copied to the device.** That means the cookies leave the host. It
  conflicts with the "saved sessions stay in `secrets/`" rule, and the remote device was never
  in the threat model.
- **Remote browsers cannot be seen.** The Live browser attaches over local CDP only, so a
  checkpoint or challenge on a remote device cannot be cleared by an operator.

### The convergence

**The browser host is the executor the remote runtime lacks.** Build it once and run it in
two places:

- **On the server:** a worker next to the dashboard drives a host per profile and claims
  from the task queue directly.
- **On another machine:** `remote-worker-runtime.js` drives the same host module. It claims
  tasks through the task API (long poll) and ships results, events and artifacts through
  the existing outbox.

The work-claiming code is the only thing that differs. The queue, envelope, leases and events
are the same, so the scheduler does not care where a job runs.

That is what actually offloads the single machine. Chrome (roughly 300–600 MB and a CPU core
per browser) is the expensive part, and it moves to other devices. The server keeps the
queue, the DB and the dashboard.

### Profiles for remote hosts

Prefer **profile pool mode** (Mode A of the earlier proposal): each device has its **own**
profile with its own sign-in, rather than a copied one.

- The sign-in happens on the device, through an operator session. That needs remote live view
  (Phase 5), or a one-time local VNC session as a stopgap.
- Leases are keyed by `profileId`, so the same account is never driven from two places.
- If a copy is unavoidable, treat the device as holding a credential. Add it to the threat
  model (disk encryption, its own egress guard, and revoking its token on loss).

## Phases

Re-ordered 2026-12-05 for the three layers; the queue phase is already done by the task store.

| Step | Deliverable | Done when | Status |
|---|---|---|---|
| 0 | **T4**: non-root container, Chrome sandbox on | Staging runs workers and the Live browser without `--no-sandbox` | to do (do before step 4) |
| 1 | **Browser host, in process.** `marketplace-browser-host.js` owns launch, idle stop, recycle after N jobs, operator-stop keep-open, pause and health; the worker's task adapter runs jobs through it | Worker behaviour unchanged; host lifecycle covered by fake-browser tests; heartbeat reports host health | next |
| 2 | Profile leases | A host takes a dashboard-issued lease on its profile and renews it; a second host is refused and the refusal is visible | to do |
| 3 | Pause and attach through the host | Take control pauses the host's jobs for any worker; Live finds hosts through the dashboard, not `/proc` | to do |
| 4 | Host as its own process | Staging runs the host as its own compose service; a deploy recreates the worker and the signed-in browser survives | to do |
| 5 | Remote hosts and Live relay | A remote device runs host + thin worker with its own profile; Live streams it through the host API | to do |
| 6 | Older collectors onto hosts | Dashboard-started collector/resolver runs use a host; their own launches are removed after one release behind a flag | to do |

## Tests (node:test, no real browser)

- **Jobs:** claim, lease expiry, retry and backoff, dedupe, cancel. Run them on SQLite and on
  the Postgres store.
- **Leases:** acquire, renew, expiry reclaim and rejection.
- **Host lifecycle** with a fake browser: idle stop, recycle thresholds, crash backoff, and
  pausing that blocks claims.
- **Contract:** the new task types pass `normalizeTaskEnvelope`, and URLs that are not
  openable are rejected.
- **Registry:** the new event types are registered (`marketplace-event-registry.test.js`).

## Open decisions

1. ~~**Where the queue lives.**~~ Decided: the task queue (`marketplace_tasks`). Workers
   claim tasks and hand them to hosts as jobs.
2. **Where a host runs.** In the worker's process first (step 1), then its own process or
   container (step 4), so a Chrome crash or a worker deploy does not take the other down.
   Never inside the dashboard's API process.
3. **Whether long collector loops become jobs too,** or only attach. Recommendation: attach
   first, and decide after Phase 4.
4. **Whether a remote device ever gets a copied profile,** or only its own sign-in.
