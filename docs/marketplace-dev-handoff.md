# Marketplace development and deployment handoff

Updated December 4, 2026, Vancouver time.

## Current state

| Area | Status |
|---|---|
| Development | Branch `feature/goofish-item-details` is at `f272f83`, one commit ahead of its tracking branch. The latest browser, scheduling, and dashboard changes are in the working tree, including new modules that are still untracked. |
| Local preview | [Port 21437](http://127.0.0.1:21437/#/tasks) passed its health check. Port 21435 has no local listener. A running preview can serve changed frontend files while retaining older server modules until it restarts. |
| Staging | [Port 21436](http://10.10.20.3:21436/#/tasks) is healthy. It runs the in-process browser host and operator handoff. The Tasks asset is still `resolve-feedback-2-20261205`, and the deployed application has no `marketplace-browser-jobs.js` module. |
| Latest local build | Includes adapter separation, task-to-browser links, separate Kind and Site controls, custom scheduling, and timestamp improvements. All 500 tests passed, including 10 dashboard browser tests. |
| Production | Remained untouched during the two staging deployments. The production container’s observed start time was November 29 at 9:17 a.m. PST. |

The [browser-host restructure brief](browser-host-restructure-brief.md#progress) is the acceptance checklist. Step 1 is in progress. The in-process lifecycle and browser job interface are implemented. Per-profile health reporting and selection among available browser hosts remain open.

## Commit checkpoints

| Commit | Change |
|---|---|
| `a4d3070` | Persist worker drain state and support resuming queue work. |
| `028f10b` | Use the common external listing link across listing details. |
| `87bdd69` and `1ab5699` | Move Tasks to Tabulator and group price analysis by currency. |
| `432f5ee` | Track Facebook and Goofish work through the shared task queue. |
| `a629ac5` and `322e109` | Record the host plan and enable Live View to reach staging worker browsers. |
| `f272f83` | Allow public Facebook Resolve without a Facebook profile sign-in. This is the base for the working-tree handoff changes. |

## Responsibilities and code

| Layer | Responsibility | Implementation |
|---|---|---|
| Task | Defines the operation, site, inputs, schedule, status, attempts, and results. Search, homepage collection, and Resolve use the same queue and lifecycle. | [Task API](../scripts/marketplace-task-api.js), [task store](../scripts/marketplace-task-store.js), [task envelope](../scripts/remote-worker-contracts.js) |
| Worker | Chooses the site adapter, claims and renews work, applies drain and retry behavior, and publishes results and events. It sends a typed job to the host. | [Remote runtime](../scripts/remote-worker-runtime.js), [site job adapters](../scripts/marketplace-browser-jobs.js) |
| Browser | Supplies Chromium, the profile, tabs, lifecycle, and operator control. The same host provides the browser interface for any prepared job. | [Browser host](../scripts/marketplace-browser-host.js), [handoff](../scripts/marketplace-browser-handoff.js), [Live API](../scripts/marketplace-live-view.js) |

The host exposes `run(job)`, `pause()`, `resume()`, `health()`, `profileBusy()`, and `close()`. It launches Chromium on demand, keeps the active tab, stops an owned browser after ten idle minutes, and recycles between jobs after 200 jobs or 120 minutes. Operator stops keep the page open, and a browser crash releases it. Resolve returns the title, structured listing content, and a quality-60 JPEG viewport screenshot. The [old executor shim](../scripts/goofish-task-executor.js) keeps the legacy call shape available for one release.

## Tasks and scheduling

- **Kind and Site** are separate. Search supports Facebook and Goofish, homepage collection supports Facebook, and Resolve starts from a listing. Requests accept `marketplace`, `operation`, `query`, `maxItems`, and optional `runAt`. The legacy `kind` and the stored routing strategies remain compatible with existing workers.
- You can queue a one-off immediately, set a future **Run at** time, or choose a **First run** and repeat interval. Presets are 5, 15, and 30 minutes, hourly, 6 hours, daily, and weekly. Custom intervals accept whole-number seconds, minutes, hours, days, or weeks. The browser converts local time to an ISO timestamp for the API. The scheduler makes a run eligible at its scheduled time. An eligible worker still has to claim it.
- **Run now** stays visible for both sites and is disabled while the schedule already has an active run, including a queued run. The server enforces the same rule. Editing a schedule can move its next run.
- The recent task table shows queue time and the latest attempt’s start and end. Schedules show when they were configured and their next and last runs. Worker details include registration, last seen, latest event, and end time where recorded. Missing historical timestamps display a dash or an empty value.
- **Go to Live View** opens the profile assigned to the active task lease. The view waits for that browser and stays pinned to the requested profile.

The implementation is in the [Tasks form and tables](../frontend/marketplace-monitor/task-queue.js), [dashboard worker details](../frontend/marketplace-monitor/app.js), and [Live page](../frontend/marketplace-monitor/live.js).

## Browser ownership and profile management

A browser opened from Live View starts under operator control. After **Release control**, a worker can attach to the matching available profile through local Chromium DevTools and use the same tab. Disconnecting the worker leaves the browser running. When the operator takes control of a borrowed browser again, Live View holds manual input until the worker pauses at a browser step. The task lease continues to renew.

Each runtime currently supports one configured profile. The queue can choose another compatible worker if one is online and the preferred profile is busy, stale, or blocked. A Goofish worker can resolve public Facebook listings. Facebook search and homepage collection need a Facebook-capable worker. The current handoff covers matching browsers opened from Live View. Browser registration, cross-host discovery, and portable control are open.

Task leases last 180 seconds and renew every 30 seconds. Expired leases return to the queue after 30 seconds, with up to three attempts. An occupied profile can defer work without using an attempt. Sign-in failures use worker backoff. A fresh operator release on the same profile permits a new sign-in check.

Choose a profile under **Live View → Open a browser → Profile**. Worker profile bindings live in worker configuration. **Settings → Credentials** manages saved login credentials. The dashboard still needs a dedicated browser profiles view.

| Live View panel | Current scope | Follow-up |
|---|---|---|
| Collected | Listings captured during the selected Live collection run | Show task output by default when arriving from an active task. |
| Events | Listing events from that same collection run | Include attempts and lifecycle events for the selected task. |
| Recording | Browser captures with a dashboard-wide history | Filter to the selected browser by default. |
| Sign-in | Facebook sign-in indicator and saved browser state | Show site sign-in health on the profile and scope saved sign-ins to their profile and site. |

## Deployment ledger

Both staging releases used app mode after syncing an explicit file list. They restarted the staging dashboard and recreated its worker. An operator approved closing the active staging browser during the second restart.

| Vancouver time | Deployment | Verification |
|---|---|---|
| Dec 4, 9:16 p.m. PST | In-process browser host | Dashboard and worker health passed, and hashes matched the tested runtime. |
| Dec 4, 9:30 p.m. PST | Operator-browser handoff | Both containers became healthy. The Goofish worker became Ready and completed a queued search. A disposable Chromium profile verified same-tab reuse and that disconnecting the worker preserved the original browser. |
| Local changes after the handoff | Worker adapter separation, direct browser links, schedule controls, and timestamps | Local verification passed. These additions have not been deployed to staging. |

### Staging inventory

| Setting | Value |
|---|---|
| SSH target | `auto-browser@10.10.20.3` |
| Shared remote source directory | `/srv/auto-browser/app` |
| Staging config | `.marketplace-deploy.staging.env` |
| Dashboard service and container | `auto-browser-staging` |
| Worker service | `auto-browser-staging-worker` |
| Worker container | `marketplace-remote-worker-staging-01` |
| Runtime directories | `artifacts-staging`, `profiles-staging`, `secrets-staging` |
| Deployed browser host SHA-256 | `b19dac195d8efbf8d7954673c695330bc1bc22972e5038d06d4cdad0f628e68d` |
| Deployed handoff SHA-256 | `4b4cd3f6ccac70e62ea6f9ae6c4709f991ac61555b176a7f512853968005d475` |

The first deploy copied `collect-goofish-search-explorer.js`, `goofish-task-executor.js`, `marketplace-browser-host.js`, and `remote-worker-runtime.js`. The second copied `marketplace-browser-handoff.js`, `marketplace-browser-host.js`, `marketplace-live-view.js`, `remote-worker-runtime.js`, `live.html`, and `live.js`. These files live under `scripts/` or `frontend/marketplace-monitor/`.

### Prepare and verify a staging release

1. Verify the exact source to deploy. Capture the reviewed new modules as well as tracked changes. An archive of `HEAD` alone contains the older code.
2. Check the staging queue and operator browser before restarting. Coordinate the restart if someone has a live session. Record the production container’s identity and start time for comparison.
3. Sync the intended source files to the staging deployment directory. The directory is shared, so use an explicit file list for a narrow rollout. Keep databases, profiles, credentials, and tokens in their existing runtime locations.
4. Run the [app deploy script](../scripts/deploy-marketplace.sh) with the staging config after the file sync. The script can print admin links, so filter its output before sharing it. Use Bash from the repository root.

```bash
set -o pipefail
bash scripts/deploy-marketplace.sh app \
  --config .marketplace-deploy.staging.env --allow-dirty --skip-sync 2>&1 |
  sed -E 's/(Admin URL|Read-only URL):.*/\1: [hidden]/'
```

5. Check `/healthz`, both staging containers, and the deployed asset and runtime versions. Verify the worker can claim work and confirm production’s start time stayed the same.
6. To roll back, restore the corresponding staging source snapshot and run the staging app deploy again. `/tmp/auto-browser-staging-handoff-prev.gCz9m3` is the pre-handoff snapshot. `/tmp/auto-browser-staging-host-prev.RczsSG` holds the three pre-extraction scripts. Both are on the SSH host and existed at handoff. They are temporary source snapshots. Validate their contents and preserve staging profiles, databases, and secrets.

See [deployment modes](marketplace-deploy-modes.md) for the full command and target reference.

## Verification and next work

```bash
git diff --check
node --test
npm run test:ui:mock
```

The [task API tests](../test/marketplace-task-api.test.js) cover scheduled one-offs, custom recurrence, editing, and timestamp projection. The [UI tests](../test/marketplace-monitor-ui-integration.test.js) cover Kind and Site, schedule controls, and direct browser links. The [host tests](../test/marketplace-browser-host.test.js) cover lazy launch, reuse, recycling, pause, and crash handling. The [Live View test](../test/marketplace-live-view.test.js) verifies that taking control gates input while a worker is attached.

1. **Finish Step 1.** Publish per-profile health separately from claims. Let one worker select any eligible available browser while preferring the previously used profile when it is ready. Add tests with two browser hosts on one runtime and mixed-version workers. On staging, verify Goofish Resolve and signed-out public Facebook Resolve on the current build and check that each host reports its health.
2. **Enforce profile ownership.** Add dashboard-issued leases in SQLite and PostgreSQL, including renewal, expiry, and visible acquired or refused events. Cover dashboard-started browsers and persistent hosts with the same rule.
3. **Complete Live control.** Target registered browser hosts for Take control and Release. Verify that release resumes the same task when the worker runs separately.
4. **Finish the admin views.** Add one profile management view with per-site sign-in health. Connect task outputs and events to the task ID, and scope recordings to the browser.
5. **Separate the browser process.** Finish the non-root and Chrome sandbox prerequisite. Then move the browser host into a separate service and verify that a worker restart preserves the browser. Follow with the remote relay and migration of the older collectors.
