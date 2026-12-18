// Tasks page: queue or schedule work for the task workers (Goofish search, Facebook
// homepage and search), manage the schedules, see each worker's runs on a timeline, and
// open any task to see its attempts and the events it produced.
import { refreshLocalRows, refreshRemotePage } from './stable-table.js?v=stable-refresh-20261210';
import { modalHead, watchCompactHead as watchModalHead } from './modal-shell.js?v=review-20261217';

const ACTIVE_STATES = new Set(['queued', 'leased', 'running', 'syncing']);
const TASK_STATES = {
  queued: 'Queued',
  leased: 'Accepted',
  running: 'Running',
  syncing: 'Saving results',
  succeeded: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};
// What people can queue or schedule from the form.
const KINDS = {
  goofish_search: { label: 'Goofish search', needsQuery: true, defaultItems: 120, maxItems: 500 },
  facebook_homepage: { label: 'Facebook homepage', needsQuery: false, defaultItems: 60, maxItems: 300 },
  facebook_search: { label: 'Facebook search', needsQuery: true, defaultItems: 60, maxItems: 300 },
  facebook_explore: { label: 'Facebook explore', needsQuery: true, defaultItems: 60, maxItems: 300, isExplore: true },
  // through eBay's API, run by the dashboard itself (no browser)
  ebay_search: { label: 'eBay search', needsQuery: true, defaultItems: 50, maxItems: 200 },
  ebay_explore: { label: 'eBay explore', needsQuery: true, defaultItems: 50, maxItems: 200, isExplore: true },
  resolve_query: { label: 'Resolve query', needsQuery: true, defaultItems: 50, maxItems: 200, isResolveQuery: true },
};
const SITE_LABELS = { facebook: 'Facebook', goofish: 'Goofish', ebay: 'eBay', resolve: 'All sites' };
const KIND_LABELS = { search: 'Search', homepage: 'Homepage', explore: 'Explore', detail: 'Resolve', query: 'Resolve query', group: 'Resolve group' };
const INTERVAL_UNITS = [604800, 86400, 3600, 60, 1];
const STRATEGY_LABELS = {
  ...Object.fromEntries(Object.entries(KINDS).map(([kind, { label }]) => [kind, label])),
  goofish_detail: 'Goofish resolve',
  facebook_detail: 'Facebook resolve',
};
const FREQUENCIES = [
  ['', 'Run once'], ['300', 'Every 5 minutes'], ['900', 'Every 15 minutes'], ['1800', 'Every 30 minutes'],
  ['3600', 'Hourly'], ['14400', 'Every 4 hours'], ['21600', 'Every 6 hours'], ['86400', 'Daily'], ['604800', 'Weekly'],
  ['custom', 'Custom interval…'],
];
const OUTCOME_COLORS = { succeeded: 'var(--good)', late_recorded: 'var(--good)', failed: 'var(--bad)', expired: 'var(--warm)', deferred: 'var(--muted)', cancelled: 'var(--muted)' };
const HOUR = 3_600_000;
const SVG = 'http://www.w3.org/2000/svg';

function strategyOf(task) { return task?.strategy || 'goofish_search'; }
// the site of a timeline attempt, from its strategy ("ebay_search" -> "ebay")
function attemptSite(strategy) {
  const site = String(strategy || '').split('_')[0];
  return ['facebook', 'goofish', 'ebay'].includes(site) ? site : 'goofish';
}
function isCollectionTask(run) {
  return Boolean(run?.task && (run.task.workerType === 'collector' || run.task.taskType === 'collect_search_results'));
}
function formatResolveCollectedMessage(payload) {
  if (!payload) return 'Resolve tasks queued.';
  if (!payload.listingCount) {
    return payload.message || 'All collected listings are already resolved.';
  }
  const noun = payload.listingCount === 1 ? 'task' : 'tasks';
  const group = payload.groupId ? ` (${payload.groupId})` : '';
  const skipped = Array.isArray(payload.skipped) && payload.skipped.length
    ? ` · ${payload.skipped.length} skipped`
    : '';
  return `Queued ${payload.listingCount} resolve ${noun}${group}${skipped}.`;
}
function taskSite(task) { return strategyOf(task).split('_')[0]; }
function taskKind(task) { return strategyOf(task).split('_')[1]; }
function marketplaceOf(task) { return SITE_LABELS[taskSite(task)] || taskSite(task); }
function kindLabel(task) { return KIND_LABELS[taskKind(task)] || strategyOf(task); }

function queryLabel(task) {
  if (task?.taskType === 'resolve_backlog_listing') {
    return `Resolve ${task.payload?.listingTitle || task.entityId}`;
  }
  if (task?.payload?.query) return task.payload.query;
  const args = task?.payload?.adapterArgs || [];
  const query = args.indexOf('--query');
  return query >= 0 ? args[query + 1] : task?.payload?.workflowLabel || 'Search';
}

function maxItemsOf(task) {
  if (Number.isInteger(task?.payload?.maxItems)) return task.payload.maxItems;
  const args = task?.payload?.adapterArgs || [];
  const index = args.indexOf('--max-items');
  return index >= 0 ? Number(args[index + 1]) : null;
}

function shorten(text, length) {
  const value = String(text || '');
  return value.length > length ? `${value.slice(0, length - 1)}…` : value;
}

// a task's title for its details head: an explore with many seeds names the first two
function taskTitleLabel(run) {
  const seeds = run.task?.payload?.seedQueries;
  if (Array.isArray(seeds) && seeds.length > 2) return `${seeds.slice(0, 2).join(', ')} +${seeds.length - 2} more`;
  return run.label || queryLabel(run.task);
}

// every seed of an explore, in the facts under the head (the title names two)
function seedFacts(task) {
  const seeds = task?.payload?.seedQueries;
  return Array.isArray(seeds) && seeds.length > 1 ? [['Seeds', seeds.join(', ')]] : [];
}

function dateLabel(value) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.valueOf())) return '—';
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
}

function durationLabel(from, to) {
  const ms = Date.parse(to || new Date().toISOString()) - Date.parse(from);
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

function intervalLabel(ms) {
  const seconds = ms / 1000;
  if (seconds === 604800) return 'Weekly';
  if (seconds === 86400) return 'Daily';
  if (seconds === 3600) return 'Hourly';
  const labels = { 604800: 'wk', 86400: 'd', 3600: 'h', 60: 'min', 1: 's' };
  const unit = INTERVAL_UNITS.find((value) => seconds % value === 0) || 1;
  return `Every ${seconds / unit} ${labels[unit]}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function svg(tag, attributes = {}, text) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text != null) node.textContent = text;
  return node;
}

// A link that opens one listing in the dashboard, in a new tab.
function listingLink(listingId, text) {
  const url = new URL('/', location.origin);
  const token = new URLSearchParams(location.search).get('token');
  if (token) url.searchParams.set('token', token);
  url.searchParams.set('q', `listings | where id == "${String(listingId).replace(/["\\]/g, '\\$&')}"`);
  url.searchParams.set('open', listingId);
  const link = el('a', '', text);
  link.href = url.toString();
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}

// Short names for why an attempt failed (scripts/marketplace-error-codes.js); the server
// sends the code, the page puts its name before the message so failures read at a glance.
const ERROR_CODE_LABELS = {
  server_error: 'Server error',
  signed_out: 'Signed out',
  login_wall: 'Login page shown',
  blocked: 'Blocked or verification',
  listing_unavailable: 'Listing unavailable',
  detail_inaccessible: 'Listing not shown',
  no_results: 'No results',
  timeout: 'Timed out',
  network: 'Network error',
  browser_closed: 'Browser closed or crashed',
  lease_expired: 'Lease expired',
  worker_restarted: 'Worker restarted',
  cancelled: 'Cancelled',
};

// What a failed resolve decided about its listing (resolveFailureOutcome on the server).
function failureVerdict(failure) {
  const days = (value) => `${Math.floor(value)} day${Math.floor(value) === 1 ? '' : 's'}`;
  const listed = Number.isFinite(failure.listedDays) ? ` · in searches for ${failure.listedDays < 1 ? 'under a day' : days(failure.listedDays)}` : '';
  switch (failure.outcome) {
    case 'gone':
      return `Gone, sold or withdrawn${Number.isFinite(failure.daysOutOfSearch) ? ` · no search has shown it for ${days(failure.daysOutOfSearch)}` : ''}${listed}`;
    case 'retry':
      return `Not shown, but a search showed it recently: tried again${failure.retryAt ? ` at ${new Date(failure.retryAt).toLocaleString()}` : ' later'}`;
    case 'error':
      return 'Not shown on the second try either: left in the backlog as failed';
    default:
      return '';
  }
}

function errorWithCode(code, message) {
  const label = ERROR_CODE_LABELS[code];
  if (!label || String(message).toLowerCase().startsWith(label.toLowerCase())) return message;
  return `${label} — ${message}`;
}

function formatGroupResult(summary) {
  if (!summary) return '—';
  const parts = [`${summary.succeeded}/${summary.total} done`];
  if (summary.running) parts.push(`${summary.running} running`);
  if (summary.queued) parts.push(`${summary.queued} queued`);
  if (summary.failed) parts.push(`${summary.failed} failed`);
  if (summary.cancelled) parts.push(`${summary.cancelled} cancelled`);
  return parts.join(' · ');
}

function taskResultLabel(run, { detailed = false } = {}) {
  if (run?.isGroup && run.groupSummary) return formatGroupResult(run.groupSummary);
  if (run.lastError) return errorWithCode(run.lastErrorCode, run.lastError);
  const res = run.result;
  if (Number.isInteger(res?.count)) {
    const parts = [`${res.count} listings`];
    const hasBreakdown = Number.isInteger(res.newCount) || Number.isInteger(res.updatedCount) || Number.isInteger(res.unchangedCount);
    if (hasBreakdown) {
      const details = [];
      if (Number.isInteger(res.newCount)) details.push(`${res.newCount} new`);
      if (Number.isInteger(res.updatedCount)) details.push(`${res.updatedCount} updated`);
      if (Number.isInteger(res.unchangedCount)) details.push(`${res.unchangedCount} same`);
      if (details.length) parts.push(detailed ? details.join(' · ') : `(${details.join(', ')})`);
    }
    if (detailed && res.stopReason) parts.push(`stop: ${res.stopReason}`);
    return detailed ? parts.join(' · ') : parts.join(' ');
  }
  if (res?.availability) {
    // a resolve: what the listing page said, and the price it showed
    const price = res.detailRecord?.listingContent?.price || res.detailRecord?.price || '';
    return [AVAILABILITY_WORDS[res.availability] || res.availability, price].filter(Boolean).join(' · ');
  }
  return '—';
}
const AVAILABILITY_WORDS = { available: 'Available', unknown: 'Captured', sold: 'Sold', pending: 'Pending sale', pending_sale: 'Pending sale', unavailable: 'Unavailable', removed: 'Removed' };

// A collect run's listings split into new, updated and same. -> [{ key, n, label }] or []
const OUTCOME_WORDS = { new: 'new', updated: 'updated', same: 'same' };
function resultOutcomes(res) {
  if (!Number.isInteger(res?.count)) return [];
  return [['new', res.newCount], ['updated', res.updatedCount], ['same', res.unchangedCount]]
    .filter(([, n]) => Number.isInteger(n))
    .map(([key, n]) => ({ key, n, label: OUTCOME_WORDS[key] }));
}

const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// The Result cell: the listing count with new / updated / same as chips that open the task
// with its events narrowed to that outcome; anything else as plain text.
function taskResultCell(cell) {
  const data = cell.getData();
  const outcomes = data.outcomes || [];
  if (!outcomes.length) return escapeHtml(data.result);
  return `<span class="task-result-count">${escapeHtml(data.count)} listings</span> `
    + outcomes.map(({ key, n, label }) => `<button type="button" class="task-outcome-chip task-outcome-chip-${key}${n ? '' : ' is-zero'}" data-outcome="${key}" title="Show the ${label} listings">${n} ${label}</button>`).join(' ');
}

// a table cell with the same result chips as the Task History Result column
function resultTd(run) {
  const td = el('td', 'task-result-cell');
  td.innerHTML = taskResultCell({ getData: () => ({ result: taskResultLabel(run), count: run.result?.count, outcomes: resultOutcomes(run.result) }) });
  return td;
}

function taskLiveLink(profileId, label = 'Go to Live View') {
  const url = new URL('/app/live.html', location.origin);
  const params = new URLSearchParams(location.search);
  const token = params.get('token') || params.get('apiToken');
  if (token) url.searchParams.set('token', token);
  url.searchParams.set('profile', profileId);
  const link = el('a', 'button-link', label);
  link.href = url.toString();
  link.target = '_blank';
  link.rel = 'noopener';
  link.addEventListener('click', (event) => event.stopPropagation());
  return link;
}

export function bindTaskQueue({ root, fetchJson, Tabulator }) {
  const form = root.querySelector('form');
  const kind = form.elements.namedItem('kind');
  const site = form.elements.namedItem('marketplace');
  const query = form.elements.namedItem('query');
  const queryField = query.closest('label');
  const queryLabelEl = form.querySelector('[data-task-query-label]');
  const area = form.elements.namedItem('area');
  const radiusKm = form.elements.namedItem('radiusKm');
  const areaOptions = form.querySelector('#facebookAreaOptions');
  const randomWalksBetweenSeeds = form.elements.namedItem('randomWalksBetweenSeeds');
  const scopeSelect = form.elements.namedItem('scope');
  const labelInput = form.elements.namedItem('label');
  // an edit is checked (the server's dry run) before it is saved; any change asks for a new check
  const editPreview = el('div', 'task-edit-preview');
  editPreview.setAttribute('role', 'status');
  editPreview.hidden = true;
  let checkedSig = '';
  const exploreFields = [...form.querySelectorAll('[data-task-explore-field]')];
  const resolveFields = [...form.querySelectorAll('[data-task-resolve-field]')];
  const facebookFields = [...form.querySelectorAll('[data-task-facebook-field]')];
  const ebayFields = [...form.querySelectorAll('[data-task-ebay-field]')];
  const maxPrice = form.elements.namedItem('maxPrice');
  const maxItems = form.elements.namedItem('maxItems');
  const frequency = form.elements.namedItem('frequency');
  const intervalValue = form.elements.namedItem('intervalValue');
  const intervalUnit = form.elements.namedItem('intervalUnit');
  const runAt = form.elements.namedItem('runAt');
  const runAtLabel = form.querySelector('[data-run-at-label]');
  const homepage = kind.querySelector('option[value="homepage"]');
  const explore = kind.querySelector('option[value="explore"]');
  const submit = form.querySelector('button[type="submit"]');
  submit.before(editPreview);
  const cancelEdit = form.querySelector('[data-task-cancel-edit]');
  const formTitle = root.querySelector('[data-task-form-title]');
  const loadHint = form.querySelector('[data-task-load]');
  const editDialog = root.querySelector('[data-schedule-dialog]');
  const editDialogTitle = root.querySelector('[data-schedule-dialog-title]');
  const editDialogBody = root.querySelector('[data-schedule-dialog-body]');
  const editDialogStatus = root.querySelector('[data-schedule-dialog-status]');
  // where the form lives when it is not in the edit dialog
  const formHome = document.createComment('task form');
  form.before(formHome);
  const status = root.querySelector('[data-task-status]');
  const readiness = root.querySelector('[data-task-readiness]');
  const facebookReadiness = root.querySelector('[data-facebook-readiness]');
  const scheduleElement = root.querySelector('[data-task-schedules]');
  const openSchedulesYamlBtn = root.querySelector('[data-open-schedules-yaml]');
  const taskElement = root.querySelector('[data-task-runs]');
  const timelineElement = root.querySelector('[data-task-timeline]');
  const timetableElement = root.querySelector('[data-task-timetable]');
  const panelScope = root.closest('.panel') || root;
  const timelineTabButtons = [...panelScope.querySelectorAll('[data-timeline-tab]')];
  const openTimetableButton = root.querySelector('[data-open-timetable]');
  const timelinePanels = [...root.querySelectorAll('[data-timeline-panel]')];
  const ttPresetButtons = [...root.querySelectorAll('[data-tt-preset]')];
  const ttShiftButtons = [...root.querySelectorAll('[data-tt-shift]')];
  const ttRangeForm = root.querySelector('[data-tt-range-form]');
  const ttSiteSelect = root.querySelector('[data-tt-site]');
  const ttOutcomeSelect = root.querySelector('[data-tt-outcome]');
  const ttShowRuns = root.querySelector('[data-tt-show-runs]');
  const ttShowSchedules = root.querySelector('[data-tt-show-schedules]');
  const ttShowPaused = root.querySelector('[data-tt-show-paused]');
  const ttHoverInfo = root.querySelector('[data-tt-hover-info]');
  const ttEditor = root.querySelector('[data-tt-editor]');
  const ttAgendaSummary = root.querySelector('[data-tt-agenda-summary]');
  const ttAgendaBody = root.querySelector('[data-tt-agenda-body]');
  let inFlight;
  let previous;
  let request;
  let submitting = false;
  let canWrite = false;
  let workers = [];
  let lastPayload = null;
  let editing = null;   // the schedule the form is editing
  let timer;
  let activeTimelineTab = 'schedules';
  const timetableState = {
    preset: '12h',
    spanMs: 12 * HOUR,
    centerOffsetMs: 0,
    customFrom: null,
    customTo: null,
    site: '',
    outcome: '',
    showRuns: true,
    showSchedules: true,
    showPaused: false,
    quickEditScheduleId: '',
    quickEditRunAtMs: null,
  };

  for (const [value, label] of FREQUENCIES) frequency.append(new Option(label, value));

  // Facebook areas checked against Facebook: offered in the Area box, and used to name a
  // task's area ("la" -> "Los Angeles").
  const areaLabels = new Map();
  fetchJson('/api/facebook-areas').then((payload) => {
    for (const entry of payload.areas || []) {
      areaLabels.set(entry.area, entry.label);
      areaOptions?.append(new Option(entry.label, entry.label));
    }
  }).catch(() => {});

  function areaTag(payload = {}) {
    if (!payload.area) return '';
    const name = (areaLabels.get(payload.area) || payload.area).split(',')[0];
    return payload.radiusKm ? `${name} ${payload.radiusKm} km` : name;
  }

  function readinessLabel(marketplace, label) {
    const siteWorkers = workers.filter((worker) => (worker.marketplace || 'goofish') === marketplace);
    const ready = siteWorkers.filter((worker) => worker.readiness === 'ready').length;
    const states = new Set(siteWorkers.map((worker) => worker.readiness));
    if (ready) return `${ready} ${label} ${ready === 1 ? 'worker' : 'workers'} ready`;
    if (states.has('busy')) return `The ${label} worker is busy. New work waits for it.`;
    if (states.has('unknown')) return `A ${label} worker is available. Sign-in has not been verified.`;
    if (states.has('blocked')) return `A ${label} worker needs sign-in. Work will wait for an available session.`;
    if (states.has('profile_busy')) return `A ${label} Chrome profile is in use. Work will wait for an available worker.`;
    return `No ${label} worker ready. Work will wait in the queue.`;
  }

  // ---------------- the form: queue once, schedule, or edit a schedule
  function syncForm(changed = '') {
    if (changed === 'kind') {
      if (kind.value === 'query') site.value = 'resolve';
      else if (site.value === 'resolve') site.value = 'facebook';
    } else if (changed === 'site') {
      if (site.value === 'resolve') kind.value = 'query';
      else if (kind.value === 'query') kind.value = 'search';
    } else if (kind.value === 'query') {
      site.value = 'resolve';
    } else if (site.value === 'resolve') {
      kind.value = 'query';
    }
    const isResolveQuery = kind.value === 'query';
    homepage.disabled = isResolveQuery || !KINDS[`${site.value}_homepage`];
    if (explore) explore.disabled = isResolveQuery || !KINDS[`${site.value}_explore`];
    if (!isResolveQuery && ((homepage.disabled && kind.value === 'homepage') || (explore?.disabled && kind.value === 'explore'))) {
      kind.value = 'search';
    }
    const spec = KINDS[`${site.value}_${kind.value}`] || KINDS.goofish_search;
    const isExplore = Boolean(spec.isExplore);
    if (isResolveQuery && !frequency.value) frequency.value = '14400';
    const custom = frequency.value === 'custom';
    intervalValue.closest('label').hidden = !custom;
    intervalUnit.closest('label').hidden = !custom;
    intervalValue.required = custom;
    intervalValue.disabled = intervalUnit.disabled = !canWrite || !custom;
    runAtLabel.textContent = editing ? 'Next run' : frequency.value ? 'First run' : 'Run at';
    runAt.title = editing ? 'Leave blank to keep the next run time' : 'Leave blank to run as soon as a worker is available';
    // a watchlist resolve has no query: its listings are the watched ones that are due
    const watchlistScope = isResolveQuery && scopeSelect?.value === 'watchlist';
    queryField.hidden = !spec.needsQuery || watchlistScope;
    // a resolve schedule saved with no query (Resolve filtered on the Listings page, nothing
    // typed) covers every listing, and its edit may keep it that way
    query.required = spec.needsQuery && !watchlistScope && !(isResolveQuery && editing);
    // a KQL query takes several lines; keywords one
    query.rows = isResolveQuery ? 4 : 1;
    query.maxLength = isResolveQuery ? 1000 : 300;
    query.classList.toggle('is-kql', isResolveQuery);
    if (labelInput) labelInput.disabled = !canWrite || !isResolveQuery;
    if (queryLabelEl) queryLabelEl.textContent = isResolveQuery ? 'KQL query' : (isExplore ? 'Seed keywords' : 'Search keywords');
    query.placeholder = isResolveQuery
      ? 'e.g. listings | where status == "pending" | sort by first_seen_at desc | take 100'
      : (isExplore ? 'e.g. Pentax 67, Nikon FM2, Leica M6' : 'e.g. Pentax 67');
    const isFacebook = site.value === 'facebook';
    for (const field of exploreFields) field.hidden = !isExplore;
    for (const field of resolveFields) field.hidden = !isResolveQuery;
    for (const field of facebookFields) field.hidden = !isFacebook;
    const isEbay = site.value === 'ebay';
    for (const field of ebayFields) field.hidden = !isEbay;
    if (maxPrice) maxPrice.disabled = !canWrite || !isEbay;
    if (area) area.disabled = !canWrite || !isFacebook;
    if (radiusKm) radiusKm.disabled = !canWrite || !isFacebook;
    if (randomWalksBetweenSeeds) randomWalksBetweenSeeds.disabled = !canWrite || !isExplore;
    if (scopeSelect) scopeSelect.disabled = !canWrite || !isResolveQuery;
    maxItems.placeholder = `${spec.defaultItems} (default)`;
    maxItems.max = String(spec.maxItems);
    frequency.options[0].disabled = Boolean(editing || isResolveQuery);   // schedules & resolve_query need an interval
    submit.textContent = editing ? (checkedSig ? 'Save changes' : 'Check changes') : frequency.value ? 'Save schedule' : 'Queue task';
    // in the dialog its Close cancels; Cancel is for the form in place
    cancelEdit.hidden = !editing || form.parentElement === editDialogBody;
    form.classList.toggle('is-editing', Boolean(editing));
    formTitle.textContent = editing ? `Edit schedule ${editing.ref || ''}`.trim() : 'New task';
    for (const control of [kind, site, query, maxItems, frequency, runAt]) control.disabled = !canWrite;
    submit.disabled = submitting || !canWrite;
    syncLoadHint();
  }

  // How much searching this task means: per run, and per day when it repeats. Explore runs
  // every seed plus its related-title walks; heavy logged-out Facebook traffic gets slowed
  // or blocked, so say so before saving.
  function syncLoadHint() {
    if (!loadHint) return;
    const strategy = `${site.value}_${kind.value}`;
    const spec = KINDS[strategy];
    if (!spec) { loadHint.textContent = ''; return; }
    if (spec.isResolveQuery) {
      const cap = Number(maxItems.value) || spec.defaultItems;
      const seconds = frequency.value === 'custom' ? Number(intervalValue.value) * Number(intervalUnit.value) : Number(frequency.value);
      const perDay = frequency.value && seconds > 0 ? Math.round((86_400 / seconds) * cap) : null;
      loadHint.textContent = perDay == null
        ? `Up to ${cap} listing resolves per run.`
        : `Up to ${cap} listing resolves per run · up to ${perDay.toLocaleString()} a day.`;
      loadHint.classList.toggle('is-heavy', perDay != null && perDay > 600);
      return;
    }
    let perRun = 1;
    if (spec.isExplore) {
      const seeds = query.value.split(',').map((part) => part.trim()).filter(Boolean).length || 1;
      const walks = randomWalksBetweenSeeds?.value === '' ? 1 : Math.max(0, Number(randomWalksBetweenSeeds?.value) || 0);
      perRun = seeds * (1 + walks);
    }
    const seconds = frequency.value === 'custom' ? Number(intervalValue.value) * Number(intervalUnit.value) : Number(frequency.value);
    const perDay = frequency.value && seconds > 0 ? Math.round((86_400 / seconds) * perRun) : null;
    const runText = `About ${perRun} search${perRun === 1 ? '' : 'es'} per run`;
    loadHint.textContent = perDay == null ? `${runText}.` : `${runText} · about ${perDay.toLocaleString()} a day.`;
    const heavy = site.value === 'facebook' && perDay != null && perDay > 400;
    loadHint.classList.toggle('is-heavy', heavy);
    if (heavy) loadHint.textContent += ' Facebook slows or blocks heavy logged-out searching: consider a longer interval or fewer walks.';
    // each eBay search is an API call (more for over 200 listings); eBay allows about 5,000 a day
    const overQuota = site.value === 'ebay' && perDay != null && perDay > 4000;
    loadHint.classList.toggle('is-heavy', heavy || overQuota);
    if (overQuota) loadHint.textContent += ' eBay allows about 5,000 API calls a day across all eBay tasks: consider a longer interval.';
  }

  function localDateTimeValue(iso) {
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return '';
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  // A schedule is edited in a dialog over the list, on a phone as on a wide screen.
  function openEditDialog(schedule) {
    if (!editDialog) return false;
    editDialogTitle.textContent = `Edit schedule ${schedule.ref || ''} · ${schedule.label || queryLabel(schedule.task)}`.trim();
    editDialogBody.append(form);
    formTitle.hidden = true;   // its form is in the dialog now
    if (!editDialog.open) editDialog.showModal();
    return true;
  }

  function closeEditDialog() {
    if (form.parentElement === editDialogBody) formHome.after(form);
    formTitle.hidden = false;
    if (editDialog?.open) editDialog.close();
  }

  // The form's task fields from a task (a schedule's, or one that ran)
  function fillFormFromTask(task) {
    const strategy = strategyOf(task) in KINDS ? strategyOf(task) : 'goofish_search';
    [site.value, kind.value] = strategy.split('_');
    const payload = task?.payload || {};
    if (KINDS[strategy].isExplore) {
      const seeds = Array.isArray(payload.seedQueries) && payload.seedQueries.length
        ? payload.seedQueries.join(', ')
        : queryLabel(task);
      query.value = seeds;
      if (randomWalksBetweenSeeds) {
        randomWalksBetweenSeeds.value = Number.isInteger(payload.randomWalksBetweenSeeds)
          ? String(payload.randomWalksBetweenSeeds)
          : '';
      }
    } else if (KINDS[strategy].isResolveQuery) {
      // its KQL query, not its label (a resolve's label reads "Resolve …")
      query.value = String(payload.query || '');
      if (randomWalksBetweenSeeds) randomWalksBetweenSeeds.value = '';
    } else {
      query.value = KINDS[strategy].needsQuery ? queryLabel(task) : '';
      if (randomWalksBetweenSeeds) randomWalksBetweenSeeds.value = '';
    }
    // a label someone wrote; the automatic one ("Resolve: <query>", "Resolve filtered (N)") stays
    // empty so it follows the query when that is edited
    if (labelInput) labelInput.value = KINDS[strategy].isResolveQuery && !isAutomaticResolveLabel(payload) ? String(payload.workflowLabel || '') : '';
    const facebook = strategy.startsWith('facebook_');
    if (area) area.value = facebook && payload.area ? (areaLabels.get(payload.area) || payload.area) : '';
    if (radiusKm) radiusKm.value = facebook && Number.isInteger(payload.radiusKm) ? String(payload.radiusKm) : '';
    if (maxPrice) maxPrice.value = strategy.startsWith('ebay_') && Number.isFinite(payload.maxPrice) ? String(payload.maxPrice) : '';
    if (scopeSelect) scopeSelect.value = strategy === 'resolve_query' && payload.scope ? String(payload.scope) : 'unresolved';
    const items = maxItemsOf(task);
    maxItems.value = items && items !== KINDS[strategy].defaultItems ? String(items) : '';
  }

  function isAutomaticResolveLabel(payload = {}) {
    const label = String(payload.workflowLabel || '');
    const queryText = String(payload.query || '').trim();
    return !label || label === `Resolve: ${queryText.slice(0, 60)}` || /^Resolve filtered \(\d+\)$/.test(label);
  }

  function startEdit(schedule) {
    if (activeTimelineTab !== 'schedules') switchTimelineTab('schedules');
    editing = schedule;
    resetEditCheck();
    fillFormFromTask(schedule.task);
    const seconds = schedule.intervalMs / 1000;
    const preset = FREQUENCIES.some(([value]) => value === String(seconds));
    frequency.value = preset ? String(seconds) : 'custom';
    const unit = INTERVAL_UNITS.find((value) => seconds % value === 0) || 1;
    intervalUnit.value = String(unit);
    intervalValue.value = String(seconds / unit);
    // the schedule's own next run, so the field shows it; only a changed value is sent
    runAt.value = schedule.nextRunAt ? localDateTimeValue(schedule.nextRunAt) : '';
    runAt.dataset.initial = runAt.value;
    status.textContent = '';
    syncForm();
    scheduleTable.reformat();
    if (!openEditDialog(schedule)) form.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    query.focus({ preventScroll: true });
  }

  // A schedule that repeats a task that ran: the form filled from the task, set to daily,
  // for the person to choose how often and save. The task itself is left as it was.
  function startScheduleFromTask(run) {
    if (editing) stopEdit();
    fillFormFromTask(run.task);
    frequency.value = '86400';
    runAt.value = '';
    delete runAt.dataset.initial;
    syncForm();
    status.textContent = `New schedule from ${run.ref || 'this task'}: choose how often and when it first runs, then Save schedule.`;
    form.scrollIntoView({ block: 'start', behavior: 'smooth' });
    frequency.focus({ preventScroll: true });
  }

  function stopEdit() {
    editing = null;
    resetEditCheck();
    frequency.options[0].disabled = false;   // first, or the reset skips "Run once"
    form.reset();
    delete runAt.dataset.initial;
    closeEditDialog();
    syncForm();
    scheduleTable.reformat();
  }

  const CHANGE_LABELS = {
    kind: 'Kind', query: 'Query', seeds: 'Seed keywords', walks: 'Related-title walks', every: 'Repeats',
    area: 'Area', radiusKm: 'Radius (km)', maxPrice: 'Max price', scope: 'Scope', label: 'Label',
    maxItems: 'Max listings', nextRun: 'Next run',
  };
  const changeValue = (field, value) => {
    if (value == null || value === '') return '—';
    if (field === 'nextRun') return dateLabel(value);
    return Array.isArray(value) ? value.join(', ') : String(value);
  };

  function resetEditCheck() {
    checkedSig = '';
    editPreview.hidden = true;
    editPreview.replaceChildren();
    editPreview.classList.remove('is-stale', 'is-error');
  }

  // The server's dry run of the edit: what changes, what is wrong, what it would cover.
  async function checkEdit(body) {
    editPreview.hidden = false;
    editPreview.classList.remove('is-stale', 'is-error');
    editPreview.replaceChildren(el('p', 'process-meta', 'Checking…'));
    let result;
    try {
      result = await fetchJson('/api/task-schedules/' + encodeURIComponent(editing.id), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, dryRun: true }),
      });
    } catch (error) {
      // the check itself failed (the schedule is gone, the server refused it, no network)
      checkedSig = '';
      editPreview.classList.add('is-error');
      editPreview.replaceChildren(el('p', 'task-edit-heading', 'The check did not run.'), el('p', 'task-edit-error', error.message || String(error)));
      syncForm();
      throw error;
    }
    const parts = [];
    const changes = result.changes || [];
    if (changes.length) {
      const list = el('ul', 'task-edit-changes');
      for (const change of changes) {
        const item = el('li');
        item.append(el('strong', '', `${CHANGE_LABELS[change.field] || change.field}: `),
          el('span', 'task-edit-from', changeValue(change.field, change.from)), ' → ', el('span', 'task-edit-to', changeValue(change.field, change.to)));
        list.append(item);
      }
      parts.push(el('p', 'task-edit-heading', `${changes.length} change${changes.length === 1 ? '' : 's'}`), list);
    } else {
      parts.push(el('p', 'task-edit-heading', 'Nothing changed.'));
    }
    for (const error of result.errors || []) parts.push(el('p', 'task-edit-error', error));
    for (const fact of result.facts || []) parts.push(el('p', 'process-meta', fact));
    editPreview.replaceChildren(...parts);
    editPreview.classList.toggle('is-error', Boolean(result.errors?.length));
    checkedSig = result.ok && changes.length ? JSON.stringify(body) : '';
    syncForm();
  }

  // an edit after the check: the check no longer stands
  function invalidateEditCheck() {
    if (!editing || !checkedSig || checkedSig === JSON.stringify(formBody())) return;
    checkedSig = '';
    editPreview.classList.add('is-stale');
    const note = editPreview.querySelector('.task-edit-stale') || el('p', 'task-edit-stale');
    note.textContent = 'Changed since the check: Check changes again before saving.';
    editPreview.prepend(note);
    syncForm();
  }
  form.addEventListener('input', invalidateEditCheck);
  form.addEventListener('change', invalidateEditCheck);
  // Enter in a one-line keyword box submits, as the input it was; a KQL query takes new lines
  query.addEventListener('keydown', (event) => {
    // not while an input method is composing (Enter there picks a Japanese or Chinese candidate)
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !query.classList.contains('is-kql')) {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  function formBody() {
    const body = { kind: `${site.value}_${kind.value}`, marketplace: site.value, operation: kind.value };
    if (KINDS[body.kind].needsQuery) body.query = query.value.trim();
    if (site.value === 'facebook') {
      if (area?.value.trim()) body.area = area.value.trim();
      if (radiusKm?.value) body.radiusKm = Number(radiusKm.value);
    }
    if (site.value === 'ebay' && maxPrice?.value !== '' && maxPrice?.value != null) body.maxPrice = Number(maxPrice.value);
    if (KINDS[body.kind].isExplore) {
      if (randomWalksBetweenSeeds && randomWalksBetweenSeeds.value !== '') {
        body.randomWalksBetweenSeeds = Number(randomWalksBetweenSeeds.value);
      }
    }
    if (KINDS[body.kind].isResolveQuery && scopeSelect?.value) {
      body.scope = scopeSelect.value;
    }
    if (KINDS[body.kind].isResolveQuery && labelInput?.value.trim()) body.label = labelInput.value.trim();
    if (maxItems.value) body.maxItems = Number(maxItems.value);
    if (frequency.value === 'custom') body.intervalSeconds = Number(intervalValue.value) * Number(intervalUnit.value);
    else if (frequency.value) body.intervalSeconds = Number(frequency.value);
    const runAtChanged = !editing || runAt.value !== (runAt.dataset.initial ?? '');
    if (runAt.value && runAtChanged) body.runAt = new Date(runAt.value).toISOString();
    return body;
  }

  // ---------------- tables
  function actionButtons(cell) {
    const actions = cell.getValue();
    if (!actions?.length) return '';
    const box = el('div', 'task-actions');
    for (const action of actions) {
      if (action.profileId) {
        box.append(taskLiveLink(action.profileId, action.label));
        continue;
      }
      if (!canWrite) continue;
      const button = el('button', action.danger ? 'secondary danger' : 'secondary', action.label);
      button.type = 'button';
      button.disabled = Boolean(action.disabledReason);
      if (action.disabledReason) button.title = action.disabledReason;
      button.addEventListener('click', async (event) => {
        event.stopPropagation();   // not a row click (which opens the details)
        if (action.run) { action.run(); return; }
        if (action.confirm && !window.confirm(action.confirm)) return;
        button.disabled = true;
        status.textContent = '';
        try {
          const responsePayload = await fetchJson(action.url, {
            method: action.method || 'POST',
            headers: { 'content-type': 'application/json' },
            body: action.method === 'DELETE' ? undefined : JSON.stringify(action.body || {}),
          });
          if (typeof action.done === 'function') status.textContent = action.done(responsePayload);
          else if (action.done) status.textContent = action.done;
          if (inFlight) await inFlight;
          await refresh();
        } catch (error) {
          status.textContent = error.message;
        } finally {
          button.disabled = false;
        }
      });
      box.append(button);
    }
    return box;
  }

  const actionColumn = { title: 'Actions', field: 'actions', headerSort: false, minWidth: 150, widthGrow: 2, formatter: actionButtons };
  const refColumn = { title: 'ID', field: 'ref', minWidth: 100, width: 105, cssClass: 'task-ref' };
  const scheduleColumns = [
    refColumn,
    { title: 'Kind', field: 'kind', minWidth: 110 },
    { title: 'Site', field: 'site', minWidth: 100 },
    { title: 'Search', field: 'search', minWidth: 140, widthGrow: 2 },
    { title: 'Repeats', field: 'repeats', minWidth: 110 },
    { title: 'Configured', field: 'configuredAt', minWidth: 175, formatter: (cell) => dateLabel(cell.getValue()) },
    { title: 'Next run', field: 'nextRun', minWidth: 140, headerSort: false },
    { title: 'Last run', field: 'lastRun', minWidth: 150, formatter: 'textarea' },
    actionColumn,
  ];
  // sorting happens on the server: only these columns sort, the rest show what the page holds
  const taskColumns = [
    { ...refColumn, headerSort: false },
    { title: 'Task', field: 'label', minWidth: 170, widthGrow: 2, formatter: 'textarea', headerSort: false },
    { title: 'Origin', field: 'origin', minWidth: 130, headerSort: false, formatter: (cell) => {
      const span = el('span', 'task-origin', cell.getValue() || '—');
      span.title = cell.getRow().getData().originLong || '';
      return span;
    } },
    { title: 'Kind', field: 'kind', minWidth: 110 },
    { title: 'Site', field: 'site', minWidth: 100 },
    { title: 'Status', field: 'status', minWidth: 110 },
    { title: 'Queued at', field: 'createdAt', minWidth: 175, formatter: (cell) => dateLabel(cell.getValue()) },
    { title: 'Started', field: 'startedAt', minWidth: 175, formatter: (cell) => dateLabel(cell.getValue()) },
    { title: 'Ended', field: 'endedAt', minWidth: 175, formatter: (cell) => dateLabel(cell.getValue()) },
    { title: 'Worker', field: 'worker', minWidth: 150, formatter: 'textarea', headerSort: false },
    { title: 'Result', field: 'result', minWidth: 140, widthGrow: 2, formatter: taskResultCell, headerSort: false, cssClass: 'task-result-cell' },
    { ...actionColumn, widthGrow: 1, minWidth: 120 },
  ];

  function taskTable(element, columns, placeholder, onRowClick, { rowFormatter } = {}) {
    let table;
    let built = false;
    let data;
    let lastSig = '';
    // only the rows that changed are redrawn, and the reader's place is kept (stable-table.js)
    const replacePreservingScroll = (rows) => {
      const sig = JSON.stringify(rows);
      if (sig === lastSig) return Promise.resolve();
      lastSig = sig;
      return refreshLocalRows(table, element, rows);
    };
    return {
      update(rows) {
        data = rows;
        if (built) return replacePreservingScroll(rows);
        if (table) return;
        table = new Tabulator(element, { layout: 'fitColumns', placeholder, columns, index: 'id', dataLoader: false, ...(rowFormatter ? { rowFormatter } : {}) });
        if (onRowClick) table.on('rowClick', (_event, row) => onRowClick(row.getData()));
        table.on('tableBuilt', () => {
          built = true;
          element.setAttribute('role', 'table');
          void replacePreservingScroll(data);
        });
      },
      redraw() {
        if (built) table.redraw();
      },
      reformat() {
        if (built) for (const row of table.getRows()) row.reformat();
      },
    };
  }

  // the schedule being edited stays marked in the list while its dialog is open
  const scheduleTable = taskTable(scheduleElement, scheduleColumns, 'No schedules yet.', null, {
    rowFormatter: (row) => {
      const id = row.getData()?.id;
      row.getElement().classList.toggle('is-editing', Boolean(editing && id === editing.id));
      row.getElement().classList.toggle('is-flash', Boolean(flashScheduleId && id === flashScheduleId));
    },
  });

  // Where a task came from (taskOrigin on the server), for the history list and task details.
  // -> { short, long, scheduleId (if the schedule still exists) }
  const HOOK_LABELS = { 'sold-tracker': 'Sold tracker', 'health-check': 'Health check' };
  function taskOriginText(run) {
    // a server from before origins: a batch member still says which batch it came from
    const payload = run?.task?.payload || {};
    const origin = run?.origin || (payload.groupId ? { kind: 'resolve_batch', groupId: payload.groupId, groupLabel: payload.groupLabel || payload.batch } : {});
    const schedule = origin.scheduleId ? (lastPayload?.schedules || []).find((entry) => entry.id === origin.scheduleId) : null;
    const scheduleName = schedule ? (schedule.label || queryLabel(schedule.task)) : (origin.label || '');
    const scheduleBits = (ref) => [ref, scheduleName && `“${shorten(scheduleName, 60)}”`, schedule ? intervalLabel(schedule.intervalMs).toLowerCase() : 'schedule deleted'].filter(Boolean).join(' · ');
    const ref = origin.scheduleRef || 'a schedule';
    switch (origin.kind) {
      case 'schedule':
        return { short: `Schedule ${ref}`, long: `Schedule ${scheduleBits(ref)}${origin.groupId ? ` · batch ${origin.groupId}` : ''}`, scheduleId: schedule ? schedule.id : '' };
      case 'schedule_run_now':
        return { short: `Run now · ${ref}`, long: `Run now on schedule ${scheduleBits(ref)}`, scheduleId: schedule ? schedule.id : '' };
      case 'resolve_batch':
        return { short: `Batch ${origin.groupId || ''}`.trim(), long: `Resolve batch ${origin.groupId || ''}${origin.groupLabel && origin.groupLabel !== origin.groupId ? ` · ${origin.groupLabel}` : ''} (from Listings)`, scheduleId: '' };
      case 'resolve':
        return { short: 'Listing Resolve', long: 'Resolve on a listing', scheduleId: '' };
      case 'tasks_page':
        return { short: 'Tasks page', long: 'Queued from the Tasks page', scheduleId: '' };
      case 'listing':
        return {
          short: origin.operation === 'explore' ? 'Listing Explore' : 'Listing Search',
          long: `${origin.operation === 'explore' ? 'Explore' : 'Search'} from a listing${origin.label ? ` · “${shorten(origin.label, 60)}”` : ''}`,
          scheduleId: '',
          listingId: origin.listingId || '',
        };
      case 'api':
        return { short: 'API', long: 'Queued through the API', scheduleId: '' };
      case 'add_links':
        return { short: 'Add Links', long: `Add Links & Groups${origin.groupLabel ? ` · ${origin.groupLabel}` : ''}`, scheduleId: '' };
      case 'hook': {
        const name = HOOK_LABELS[origin.hook] || origin.hook || 'hook';
        return { short: `Hook · ${name}`, long: `${origin.label || `Hook: ${name}`}${origin.groupId ? ` · batch ${origin.groupId}` : ''}`, scheduleId: '' };
      }
      default:
        return { short: '—', long: 'Not recorded', scheduleId: '' };
    }
  }

  // Show a schedule in the Schedules list: switch there, scroll to it, mark it for a moment.
  let flashScheduleId = '';
  let flashTimer;
  function showSchedule(scheduleId) {
    switchTimelineTab('schedules');
    flashScheduleId = scheduleId;
    scheduleTable.reformat();
    requestAnimationFrame(() => {
      scheduleElement.querySelector('.tabulator-row.is-flash')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { flashScheduleId = ''; scheduleTable.reformat(); }, 4000);
  }
  const taskRunTable = remoteTaskTable();

  // ---------------- the Tasks table: one page at a time from /api/task-runs, like Listings
  function remoteTaskTable() {
    const filters = root.querySelector('[data-task-run-filters]');
    const presetBar = root.querySelector('[data-task-run-presets]');
    const presetButtons = presetBar ? [...presetBar.querySelectorAll('[data-task-preset]')] : [];
    const sinceButtons = presetBar ? [...presetBar.querySelectorAll('[data-task-since]')] : [];
    const groupedBtn = presetBar ? presetBar.querySelector('[data-task-run-grouped]') : null;
    const count = root.querySelector('[data-task-run-count]');
    const state = { q: '', status: '', site: '', kind: '', preset: '', since: '', grouped: true };
    let table;
    let built = false;
    let reloading = null;
    let typing;

    function syncPresetButtons() {
      for (const btn of presetButtons) {
        const active = (btn.dataset.taskPreset || '') === state.preset;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
      for (const btn of sinceButtons) {
        const active = (btn.dataset.taskSince || '') === state.since;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
      if (groupedBtn) {
        groupedBtn.classList.toggle('is-active', state.grouped);
        groupedBtn.setAttribute('aria-pressed', String(state.grouped));
        groupedBtn.textContent = state.grouped ? 'Grouped' : 'Flat';
      }
    }

    async function request(_url, _config, params = {}) {
      const search = new URLSearchParams({ page: String(params.page || 1), size: String(params.size || 25) });
      for (const [name, value] of Object.entries(state)) {
        if (name === 'grouped') {
          if (value) search.set('grouped', '1');
        } else if (value) {
          search.set(name, value);
        }
      }
      const sorter = (Array.isArray(params.sort) ? params.sort : [])[0];
      if (sorter) { search.set('sort', sorter.field); search.set('dir', sorter.dir === 'asc' ? 'asc' : 'desc'); }
      const payload = await fetchJson(`/api/task-runs?${search}`);
      const filtered = Boolean(state.q || state.status || state.site || state.kind || state.preset || state.since);
      const unit = payload.grouped ? (payload.total === 1 ? 'item' : 'items') : (payload.total === 1 ? 'task' : 'tasks');
      count.textContent = payload.total
        ? `${payload.total} ${unit}${filtered ? ' match' : ''} · page ${payload.page} of ${payload.lastPage}`
        : filtered ? 'No tasks match.' : '';
      return { data: (payload.tasks || []).map(runRow), last_page: payload.lastPage, last_row: payload.total };
    }

    function build() {
      if (table) return;
      table = new Tabulator(taskElement, {
        layout: 'fitColumns',
        placeholder: 'No tasks match.',
        columns: taskColumns,
        index: 'id',
        dataLoader: false,
        ajaxURL: '/api/task-runs',
        ajaxRequestFunc: request,
        pagination: true,
        paginationMode: 'remote',
        paginationSize: 25,
        paginationSizeSelector: [25, 50, 100, 200],
        paginationCounter: 'rows',
        sortMode: 'remote',
        columnHeaderSortMulti: false,
        initialSort: [{ column: 'createdAt', dir: 'desc' }],
      });
      table.on('rowClick', (event, row) => {
        const data = row.getData();
        if (data.isGroup && data.groupId) void openGroupDetails(data);
        else void openDetails(data.id, { outcome: event.target.closest?.('[data-outcome]')?.dataset.outcome || '' });
      });
      table.on('tableBuilt', () => { built = true; taskElement.setAttribute('role', 'table'); });
    }

    // the page in view, again (statuses move while tasks run), keeping the scroll position
    function reload({ first = false } = {}) {
      if (!built) return Promise.resolve();
      if (reloading) return reloading;
      const winX = window.scrollX;
      const winY = window.scrollY;
      reloading = Promise.resolve(table.setPage(first ? 1 : table.getPage() || 1))
        .catch(() => {})
        .then(() => { if (window.scrollX !== winX || window.scrollY !== winY) window.scrollTo(winX, winY); })
        .finally(() => { reloading = null; });
      return reloading;
    }

    function readFilters() {
      const next = {
        ...state,
        q: filters.elements.namedItem('q').value.trim(),
        status: filters.elements.namedItem('status').value,
        site: filters.elements.namedItem('site').value,
        kind: filters.elements.namedItem('kind').value,
      };
      if (JSON.stringify(next) === JSON.stringify(state)) return;
      Object.assign(state, next);
      void reload({ first: true });
    }
    for (const btn of presetButtons) {
      btn.addEventListener('click', () => {
        const nextPreset = btn.dataset.taskPreset || '';
        if (state.preset === nextPreset) return;
        state.preset = nextPreset;
        syncPresetButtons();
        void reload({ first: true });
      });
    }
    for (const btn of sinceButtons) {
      btn.addEventListener('click', () => {
        const nextSince = btn.dataset.taskSince || '';
        if (state.since === nextSince) return;
        state.since = nextSince;
        syncPresetButtons();
        void reload({ first: true });
      });
    }
    if (groupedBtn) {
      groupedBtn.addEventListener('click', () => {
        state.grouped = !state.grouped;
        syncPresetButtons();
        void reload({ first: true });
      });
    }
    filters.addEventListener('submit', (event) => { event.preventDefault(); clearTimeout(typing); readFilters(); });
    filters.addEventListener('change', () => { clearTimeout(typing); readFilters(); });
    filters.elements.namedItem('q').addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(readFilters, 300); });
    filters.addEventListener('reset', () => {
      clearTimeout(typing);
      state.preset = '';
      state.since = '';
      state.grouped = true;
      syncPresetButtons();
      setTimeout(readFilters, 0);
    });
    syncPresetButtons();

    // a poll: the page in view again, redrawing only the rows that changed (a filter or page
    // change still loads the page afresh through reload)
    function refreshInPlace() {
      if (!built) return Promise.resolve();
      if (reloading) return reloading;
      reloading = refreshRemotePage(table, taskElement, request)
        .catch(() => {})
        .finally(() => { reloading = null; });
      return reloading;
    }

    return {
      update() { if (!table) build(); else void refreshInPlace(); },
      redraw() { if (built) table.redraw(); },
    };
  }

  function runRow(run) {
    if (run?.isGroup && run.groupSummary) {
      const g = run.groupSummary;
      const activeCount = (g.queued || 0) + (g.running || 0);
      return {
        id: run.task.taskId,
        isGroup: true,
        groupId: g.groupId,
        groupSummary: g,
        ref: g.groupId,
        label: shorten(`${g.label} (${g.total} tasks)`, 90),
        origin: /^sold check/i.test(g.label || '') ? 'Hook · Sold tracker' : `Batch ${g.groupId}`,
        originLong: `Resolve batch ${g.groupId} · ${g.label}`,
        kind: 'Resolve group',
        site: marketplaceOf(run.task),
        createdAt: run.createdAt,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        status: TASK_STATES[run.status] || run.status,
        worker: run.workerId || (activeCount > 0 ? 'Active batch' : '—'),
        result: formatGroupResult(g),
        actions: [
          ...(canWrite && activeCount > 0
            ? [{
              label: 'Cancel group',
              url: '/api/resolve-groups/' + encodeURIComponent(g.groupId) + '/cancel',
              done: `Cancelled remaining tasks in ${g.groupId}.`,
            }]
            : []),
          ...(canWrite && g.failed > 0
            ? [{
              label: 'Retry failed',
              url: '/api/resolve-groups/' + encodeURIComponent(g.groupId) + '/retry-failed',
              done: (payload) => `Re-queued ${payload?.listingCount || 0} failed tasks in ${g.groupId}.`,
            }]
            : []),
        ],
      };
    }
    const worker = workers.find((entry) => entry.sessionId === run.sessionId);
    const marketplace = marketplaceOf(run.task);
    const payload = run.task?.payload || {};
    let label = run.label || queryLabel(run.task);
    if (taskKind(run.task) === 'explore') {
      // one run is a whole cycle: every seed, each followed by its random walks
      const walks = Number.isInteger(payload.randomWalksBetweenSeeds) ? payload.randomWalksBetweenSeeds : 1;
      const searches = Array.isArray(run.result?.rounds) ? run.result.rounds.length : 0;
      const parts = [walks ? `+${walks} ${walks === 1 ? 'walk' : 'walks'} per seed` : '', searches ? `${searches} searches` : ''].filter(Boolean);
      label = `${label}${parts.length ? ` (${parts.join(', ')})` : ''}`;
    }
    if (taskSite(run.task) === 'facebook' && payload.area) label = `${areaTag(payload)} · ${label}`;
    return {
      id: run.task.taskId,
      ref: run.ref || '',
      label: shorten(label, 90),
      origin: taskOriginText(run).short,
      originLong: taskOriginText(run).long,
      kind: kindLabel(run.task),
      site: marketplace,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      status: TASK_STATES[run.status] || run.status,
      worker: run.status === 'queued'
        ? (run.attempt > 0 ? `Retry after ${dateLabel(run.readyAt)}`
          : Date.parse(run.readyAt) > Date.now() ? `Scheduled for ${dateLabel(run.readyAt)}` : `Next available ${marketplace} worker`)
        : (worker?.workerId || run.workerId || (run.attempt ? `Attempt ${run.attempt}` : '—')),
      result: taskResultLabel(run),
      count: run.result?.count,
      outcomes: run.isGroup ? [] : resultOutcomes(run.result),
      actions: [
        ...(run.browserProfileId ? [{ profileId: run.browserProfileId }] : []),
        ...(canWrite && isCollectionTask(run) && run.status === 'succeeded' && (run.result?.count == null || run.result.count > 0)
          ? [{
            label: 'Resolve all',
            url: '/api/tasks/' + encodeURIComponent(run.task.taskId) + '/resolve-collected',
            body: { scope: 'unresolved' },
            done: (payload) => formatResolveCollectedMessage(payload),
          }]
          : []),
        ...(ACTIVE_STATES.has(run.status) && canWrite
          ? [{ label: 'Cancel task', url: '/api/tasks/' + encodeURIComponent(run.task.taskId) + '/cancel' }]
          : []),
      ],
    };
  }

  function scheduleRow(schedule) {
    const currentStatus = schedule.latestTask?.status;
    const inProgress = ACTIVE_STATES.has(currentStatus);
    const waitLabel = currentStatus === 'queued' ? 'Due after queued run' : 'Due after active run';
    const isDue = Date.parse(schedule.nextRunAt) <= Date.now();
    const name = schedule.label || queryLabel(schedule.task);
    const wait = schedule.waitReason;
    let duePrefix = inProgress ? waitLabel : 'Due now';
    if (!inProgress && wait && wait.code !== 'ready') {
      duePrefix = wait.until ? `${wait.text} (until ${dateLabel(wait.until)})` : wait.text;
    }
    const payload = schedule.task?.payload || {};
    let searchText = KINDS[strategyOf(schedule.task)]?.needsQuery === false ? '—' : name;
    if (strategyOf(schedule.task) === 'resolve_query') {
      const scope = payload.scope || 'unresolved';
      const cap = Number.isInteger(payload.maxItems) ? payload.maxItems : 50;
      const q = payload.query || payload.workflowLabel || 'Filtered listings';
      searchText = scope === 'watchlist'
        ? `Watchlist · the due checks · up to ${cap} a round`
        : shorten(`${q} · ${scope} · cap ${cap}`, 100);
    }
    if (taskKind(schedule.task) === 'explore') {
      const seeds = Array.isArray(payload.seedQueries) && payload.seedQueries.length ? payload.seedQueries.join(', ') : name;
      const walks = Number.isInteger(payload.randomWalksBetweenSeeds) ? payload.randomWalksBetweenSeeds : 1;
      const parts = [];
      parts.push(seeds);
      if (walks > 0) parts.push(`+${walks} ${walks === 1 ? 'walk' : 'walks'}`);
      searchText = shorten(parts.join(' · '), 100);
    }
    if (taskSite(schedule.task) === 'facebook' && payload.area) searchText = shorten(`${areaTag(payload)} · ${searchText}`, 110);
    return {
      id: schedule.id,
      ref: schedule.ref || '',
      kind: kindLabel(schedule.task),
      site: marketplaceOf(schedule.task),
      search: searchText,
      repeats: intervalLabel(schedule.intervalMs),
      configuredAt: schedule.task?.createdAt,
      nextRun: !schedule.enabled ? `Paused · ${dateLabel(schedule.nextRunAt)}` : isDue
        ? `${duePrefix} · ${dateLabel(schedule.nextRunAt)}`
        : dateLabel(schedule.nextRunAt),
      lastRun: schedule.latestTask
        ? [TASK_STATES[currentStatus] || currentStatus, dateLabel(schedule.latestTask.endedAt || schedule.latestTask.startedAt || schedule.latestTask.createdAt)].join(' · ')
        : 'No runs yet',
      actions: [
        ...(wait?.profileId && ['needs_sign_in', 'operator_held'].includes(wait.code)
          ? [{ profileId: wait.profileId, label: wait.code === 'needs_sign_in' ? 'Sign in' : 'Open Browser' }]
          : []),
        {
          label: 'Run now', url: `/api/task-schedules/${encodeURIComponent(schedule.id)}/run`, done: `${name}: queued now.`,
          disabledReason: inProgress ? `This schedule already has a ${currentStatus === 'queued' ? 'queued' : 'running'} run.` : '',
        },
        {
          label: schedule.enabled ? 'Pause schedule' : 'Resume schedule',
          url: '/api/task-schedules/' + encodeURIComponent(schedule.id),
          method: 'PATCH',
          body: { enabled: !schedule.enabled },
        },
        { label: 'Edit', run: () => startEdit(schedule) },
        {
          label: 'Delete', danger: true, method: 'DELETE',
          url: '/api/task-schedules/' + encodeURIComponent(schedule.id),
          confirm: `Delete the schedule "${name}"? Its queued run is cancelled; past runs stay in the list.`,
          done: 'Schedule deleted.',
        },
      ],
    };
  }

  function render(payload) {
    canWrite = payload.canWrite === true;
    syncForm();
    scheduleTable.update((payload.schedules || []).map(scheduleRow));
    taskRunTable.update();
    renderTimeline(payload);
  }

  // ---------------- unified timetable renderer (compact Overview + Detailed Timetable sub-tab)
  const TT_PRESETS = {
    '2h': 2 * HOUR,
    '6h': 6 * HOUR,
    '12h': 12 * HOUR,
    '24h': 24 * HOUR,
    '72h': 72 * HOUR,
    '168h': 168 * HOUR,
  };

  function toDatetimeLocalValue(ms) {
    const d = new Date(ms);
    if (!Number.isFinite(d.valueOf())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function timetableWindow(now = Date.now()) {
    if (Number.isFinite(timetableState.customFrom) && Number.isFinite(timetableState.customTo) && timetableState.customTo > timetableState.customFrom) {
      return { from: timetableState.customFrom, to: timetableState.customTo };
    }
    const center = now + timetableState.centerOffsetMs;
    const half = timetableState.spanMs / 2;
    return { from: center - half, to: center + half };
  }

  function syncTimetableControls() {
    for (const btn of timelineTabButtons) {
      const active = btn.dataset.timelineTab === activeTimelineTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    for (const panel of timelinePanels) {
      panel.hidden = panel.dataset.timelinePanel !== activeTimelineTab;
    }
    for (const btn of ttPresetButtons) {
      btn.classList.toggle('is-active', !timetableState.customFrom && btn.dataset.ttPreset === timetableState.preset);
    }
    if (ttRangeForm) {
      const { from, to } = timetableWindow();
      const fromInput = ttRangeForm.elements.namedItem('from');
      const toInput = ttRangeForm.elements.namedItem('to');
      if (fromInput && document.activeElement !== fromInput) fromInput.value = toDatetimeLocalValue(from);
      if (toInput && document.activeElement !== toInput) toInput.value = toDatetimeLocalValue(to);
    }
  }

  function timetableTickStepMs(spanMs) {
    if (spanMs <= 2 * HOUR) return 15 * 60_000;
    if (spanMs <= 6 * HOUR) return 30 * 60_000;
    if (spanMs <= 14 * HOUR) return HOUR;
    if (spanMs <= 36 * HOUR) return 3 * HOUR;
    if (spanMs <= 96 * HOUR) return 6 * HOUR;
    return 12 * HOUR;
  }

  function switchTimelineTab(tab) {
    activeTimelineTab = ['schedules', 'timetable', 'history'].includes(tab) ? tab : 'schedules';
    syncTimetableControls();
    if (activeTimelineTab === 'timetable') {
      lastTimetableSigs.detailed = '';
      if (lastPayload) renderTimetableChart(lastPayload, { mode: 'detailed' });
      void refresh();
    } else if (activeTimelineTab === 'history') {
      taskRunTable.update();
      taskRunTable.redraw();
    } else {
      scheduleTable.redraw();
    }
  }

  function openQuickScheduleEditor(schedule, suggestedRunAtMs = null) {
    if (!ttEditor || !schedule) return;
    timetableState.quickEditScheduleId = schedule.id;
    timetableState.quickEditRunAtMs = suggestedRunAtMs;
    ttEditor.hidden = false;
    const seconds = Math.max(60, Math.round((schedule.intervalMs || 3_600_000) / 1000));
    const unit = INTERVAL_UNITS.find((u) => seconds % u === 0) || 60;
    const count = Math.max(1, Math.round(seconds / unit));
    const runAtMs = Number.isFinite(suggestedRunAtMs) ? suggestedRunAtMs : Date.parse(schedule.nextRunAt);

    const head = el('div', 'timetable-quick-edit-head');
    const title = el('strong', '', `Edit schedule ${schedule.ref || schedule.id} · ${schedule.label || queryLabel(schedule.task)}`);
    const closeBtn = el('button', 'secondary', 'Close');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => {
      timetableState.quickEditScheduleId = '';
      timetableState.quickEditRunAtMs = null;
      ttEditor.hidden = true;
      ttEditor.replaceChildren();
    });
    head.append(title, closeBtn);

    const editForm = el('form', 'timetable-quick-edit-form');
    const intervalLabelNode = el('label', 'settings-field', 'Every');
    const intervalInput = document.createElement('input');
    intervalInput.type = 'number';
    intervalInput.min = '1';
    intervalInput.step = '1';
    intervalInput.value = String(count);
    intervalInput.disabled = !canWrite;
    intervalLabelNode.append(intervalInput);

    const unitLabelNode = el('label', 'settings-field', 'Unit');
    const unitSelect = document.createElement('select');
    for (const [val, text] of [['60', 'minutes'], ['3600', 'hours'], ['86400', 'days']]) {
      unitSelect.append(new Option(text, val, false, Number(val) === unit));
    }
    unitSelect.disabled = !canWrite;
    unitLabelNode.append(unitSelect);

    const nextRunLabel = el('label', 'settings-field', 'Next run');
    const nextRunInput = document.createElement('input');
    nextRunInput.type = 'datetime-local';
    nextRunInput.value = toDatetimeLocalValue(runAtMs);
    nextRunInput.disabled = !canWrite;
    nextRunLabel.append(nextRunInput);

    const enabledLabel = el('label', 'timetable-check');
    const enabledCheck = document.createElement('input');
    enabledCheck.type = 'checkbox';
    enabledCheck.checked = Boolean(schedule.enabled);
    enabledCheck.disabled = !canWrite;
    enabledLabel.append(enabledCheck, ' Enabled');

    const actions = el('div', 'timetable-quick-edit-actions');
    const saveBtn = el('button', '', 'Save schedule');
    saveBtn.type = 'submit';
    saveBtn.disabled = !canWrite;

    const runNowBtn = el('button', 'secondary', 'Run now');
    runNowBtn.type = 'button';
    runNowBtn.disabled = !canWrite;
    runNowBtn.addEventListener('click', async () => {
      runNowBtn.disabled = true;
      try {
        await fetchJson(`/api/task-schedules/${encodeURIComponent(schedule.id)}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        status.textContent = `Queued ${schedule.ref || schedule.id} to run now.`;
        await refresh();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        runNowBtn.disabled = !canWrite;
      }
    });

    const fullEditBtn = el('button', 'secondary', 'Full edit…');
    fullEditBtn.type = 'button';
    fullEditBtn.disabled = !canWrite;
    fullEditBtn.addEventListener('click', () => {
      switchTimelineTab('schedules');
      startEdit(schedule);
    });

    const deleteBtn = el('button', 'secondary danger', 'Delete');
    deleteBtn.type = 'button';
    deleteBtn.disabled = !canWrite;
    deleteBtn.addEventListener('click', async () => {
      if (!window.confirm(`Delete schedule ${schedule.ref || schedule.id}? Past runs stay in history.`)) return;
      deleteBtn.disabled = true;
      try {
        await fetchJson(`/api/task-schedules/${encodeURIComponent(schedule.id)}`, { method: 'DELETE' });
        timetableState.quickEditScheduleId = '';
        ttEditor.hidden = true;
        ttEditor.replaceChildren();
        status.textContent = 'Schedule deleted.';
        await refresh();
      } catch (error) {
        status.textContent = error.message;
        deleteBtn.disabled = !canWrite;
      }
    });

    actions.append(saveBtn, runNowBtn, fullEditBtn, deleteBtn);
    editForm.append(intervalLabelNode, unitLabelNode, nextRunLabel, enabledLabel, actions);

    editForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!canWrite) return;
      const intervalSeconds = Math.round(Number(intervalInput.value) * Number(unitSelect.value));
      if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 1) {
        status.textContent = 'Enter a positive repeat interval.';
        return;
      }
      const strategy = strategyOf(schedule.task) in KINDS ? strategyOf(schedule.task) : 'goofish_search';
      const [marketplace, operation] = strategy.split('_');
      const patch = {
        kind: strategy,
        marketplace,
        operation,
        ...(KINDS[strategy].needsQuery ? { query: queryLabel(schedule.task) } : {}),
        ...(KINDS[strategy].isResolveQuery && schedule.task?.payload?.scope ? { scope: schedule.task.payload.scope } : {}),
        ...(maxItemsOf(schedule.task) ? { maxItems: maxItemsOf(schedule.task) } : {}),
        intervalSeconds,
        enabled: enabledCheck.checked,
        ...(nextRunInput.value ? { runAt: new Date(nextRunInput.value).toISOString() } : {}),
      };
      saveBtn.disabled = true;
      try {
        await fetchJson(`/api/task-schedules/${encodeURIComponent(schedule.id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        });
        status.textContent = `Schedule ${schedule.ref || schedule.id} updated.`;
        timetableState.quickEditScheduleId = '';
        timetableState.quickEditRunAtMs = null;
        ttEditor.hidden = true;
        ttEditor.replaceChildren();
        await refresh();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        saveBtn.disabled = !canWrite;
      }
    });

    ttEditor.replaceChildren(head, editForm);
    ttEditor.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  const lastTimetableSigs = { overview: '', detailed: '' };
  function renderTimetableChart(payload, { mode = 'overview' } = {}) {
    const detailed = mode === 'detailed';
    const container = detailed ? timetableElement : timelineElement;
    if (!container || !payload) return;
    if (detailed) syncTimetableControls();

    const now = Date.now();
    const { from, to } = detailed ? timetableWindow(now) : { from: now - 6 * HOUR, to: now + 6 * HOUR };
    const spanMs = Math.max(60_000, to - from);
    const width = Math.max(detailed ? 640 : 480, container.clientWidth || (detailed ? 960 : 900));
    const attempts = payload.timeline?.attempts || [];
    const schedules = payload.schedules || [];
    const sig = JSON.stringify([
      Math.floor(now / (detailed ? 30_000 : 60_000)),
      Math.floor(from / 60_000),
      Math.floor(to / 60_000),
      width,
      detailed ? [timetableState.site, timetableState.outcome, timetableState.showRuns, timetableState.showSchedules, timetableState.showPaused] : null,
      workers.map((w) => [w.sessionId, w.workerId, w.marketplace, w.readiness]),
      schedules.map((s) => [s.id, s.enabled, s.nextRunAt, s.intervalMs, s.label]),
      attempts.map((a) => [a.taskId, a.attempt, a.startedAt, a.endedAt, a.outcome, a.workerId]),
    ]);
    if (sig === lastTimetableSigs[mode]) return;
    lastTimetableSigs[mode] = sig;
    const prevScrollLeft = container.scrollLeft || 0;

    const labelWidth = detailed ? 220 : 190;
    const laneHeight = detailed ? 32 : 26;
    const bottomPad = detailed ? 30 : 24;
    const axisY = bottomPad - 8;
    const plotWidth = Math.max(240, width - labelWidth - (detailed ? 12 : 8));
    const x = (ms) => labelWidth + ((Math.min(Math.max(ms, from), to) - from) / spanMs) * plotWidth;
    const msAtX = (px) => from + (Math.min(Math.max(px - labelWidth, 0), plotWidth) / plotWidth) * spanMs;

    const workerOf = (sessionId, fallback) => workers.find((w) => w.sessionId === sessionId)?.workerId || fallback || sessionId;
    const sites = detailed && timetableState.site ? [timetableState.site] : ['goofish', 'facebook', 'ebay'];
    const showRuns = detailed ? timetableState.showRuns : true;
    const showSchedules = detailed ? timetableState.showSchedules : true;
    const showPaused = detailed ? timetableState.showPaused : false;
    const outcomeFilter = detailed ? timetableState.outcome : '';

    const filteredAttempts = attempts.filter((a) => {
      const aSite = a.marketplace || attemptSite(a.strategy);
      if (!sites.includes(aSite)) return false;
      const outcome = a.endedAt ? a.outcome : 'running';
      if (outcomeFilter && outcome !== outcomeFilter) return false;
      const start = Date.parse(a.startedAt);
      const end = a.endedAt ? Date.parse(a.endedAt) : now;
      return end >= from && start <= to;
    });

    const lanes = [];
    for (const marketplace of sites) {
      const siteName = SITE_LABELS[marketplace] || marketplace;
      if (showRuns) {
        const workerIds = new Set();
        for (const w of workers) {
          if ((w.marketplace || 'goofish') === marketplace) workerIds.add(w.workerId);
        }
        for (const a of filteredAttempts) {
          const aSite = a.marketplace || attemptSite(a.strategy);
          if (aSite === marketplace) workerIds.add(workerOf(a.sessionId, a.workerId));
        }
        for (const workerId of workerIds) lanes.push({ kind: 'worker', marketplace, title: `${siteName} · ${workerId}`, workerId });
      }
      if (showSchedules) {
        for (const schedule of schedules) {
          if (marketplaceOf(schedule.task).toLowerCase() !== marketplace) continue;
          if (!schedule.enabled && !showPaused) continue;
          const name = schedule.label || queryLabel(schedule.task);
          const pausedSuffix = schedule.enabled ? '' : ' [paused]';
          lanes.push({
            kind: 'schedule',
            marketplace,
            title: `${siteName} · ${name} (${intervalLabel(schedule.intervalMs).toLowerCase()})${pausedSuffix}`,
            schedule,
          });
        }
      }
    }

    const height = Math.max(1, lanes.length) * laneHeight + bottomPad;
    const chart = svg('svg', {
      width, height, viewBox: `0 0 ${width} ${height}`, role: 'img',
      'aria-label': detailed ? 'Detailed worker timetable' : 'Worker timeline',
    });

    const tickStep = detailed ? timetableTickStepMs(spanMs) : HOUR;
    let lastDay = '';
    for (let t = Math.ceil(from / tickStep) * tickStep; t <= to; t += tickStep) {
      const d = new Date(t);
      const dayKey = `${d.getMonth() + 1}/${d.getDate()}`;
      const isNewDay = dayKey !== lastDay;
      lastDay = dayKey;
      chart.append(svg('line', { x1: x(t), x2: x(t), y1: 0, y2: height - axisY, class: 'timeline-grid' }));
      const labelText = detailed && (spanMs > 24 * HOUR || isNewDay)
        ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', ...(tickStep < HOUR ? { minute: '2-digit' } : {}) })
        : d.toLocaleTimeString(undefined, { hour: 'numeric', ...(tickStep < HOUR ? { minute: '2-digit' } : {}) });
      chart.append(svg('text', {
        x: x(t), y: height - (detailed ? 6 : 4),
        class: detailed && isNewDay && spanMs > 18 * HOUR ? 'timeline-tick timeline-day-tick' : 'timeline-tick',
        'text-anchor': 'middle',
      }, labelText));
    }

    if (!lanes.length) {
      chart.append(svg('text', { x: labelWidth, y: detailed ? 20 : 16, class: 'timeline-empty' },
        detailed ? 'No matching workers or schedules in this range.' : 'No task workers or schedules yet.'));
    }

    const agendaItems = [];
    const maxTitleChars = detailed ? 34 : 30;
    lanes.forEach((lane, index) => {
      const top = index * laneHeight;
      chart.append(svg('text', { x: 0, y: top + (detailed ? 20 : 17), class: 'timeline-lane' },
        lane.title.length > maxTitleChars ? `${lane.title.slice(0, maxTitleChars - 1)}…` : lane.title));
      chart.append(svg('line', { x1: labelWidth, x2: width - (detailed ? 10 : 8), y1: top + laneHeight - 0.5, y2: top + laneHeight - 0.5, class: 'timeline-rule' }));

      if (lane.kind === 'schedule') {
        const { schedule } = lane;
        if (detailed && canWrite) {
          const hit = svg('rect', { x: labelWidth, y: top + 1, width: plotWidth, height: laneHeight - 2, class: 'timeline-track-hit' });
          hit.append(svg('title', {}, `Click to reschedule ${schedule.ref || schedule.id} to that time`));
          hit.addEventListener('click', (event) => {
            const rect = chart.getBoundingClientRect();
            const clickMs = msAtX(event.clientX - rect.left);
            openQuickScheduleEditor(schedule, Math.max(Date.now(), Math.round(clickMs / 60_000) * 60_000));
          });
          chart.append(hit);
        }

        const slotStart = Math.max(Date.parse(schedule.nextRunAt), now);
        const marks = [];
        const stepPx = x(slotStart + schedule.intervalMs) - x(slotStart);
        if (slotStart <= to) {
          if (stepPx < (detailed ? 7 : 6)) {
            marks.push({ at: slotStart, band: true });
          } else {
            for (let at = slotStart; at <= to && marks.length < (detailed ? 250 : 200); at += schedule.intervalMs) {
              if (at >= from) marks.push({ at, band: false });
            }
          }
        }
        if (detailed) {
          for (let at = slotStart, count = 0; at <= to && count < 10; at += schedule.intervalMs, count += 1) {
            if (at < from) continue;
            agendaItems.push({
              at,
              kind: 'schedule',
              site: lane.marketplace,
              lane: schedule.ref || schedule.id,
              label: `${schedule.label || queryLabel(schedule.task)} (${kindLabel(schedule.task)})`,
              status: schedule.enabled ? `Planned · ${intervalLabel(schedule.intervalMs)}` : 'Paused',
              schedule,
            });
          }
        }
        const tip = `${schedule.ref || ''} ${schedule.label || queryLabel(schedule.task)} · ${kindLabel(schedule.task)} · `
          + `${intervalLabel(schedule.intervalMs).toLowerCase()} from ${dateLabel(slotStart)} (${detailed ? 'click to quick-edit' : 'click to edit'})`;
        for (const item of marks) {
          const markWidth = detailed ? 6 : 4;
          const mark = item.band
            ? svg('rect', {
              x: x(item.at), y: top + (detailed ? 10 : 9), width: Math.max(markWidth, x(to) - x(item.at)), height: laneHeight - (detailed ? 20 : 18),
              class: schedule.enabled ? 'timeline-planned' : 'timeline-planned-paused', tabindex: 0,
            })
            : svg('rect', {
              x: x(item.at) - markWidth / 2, y: top + 6, width: markWidth, height: laneHeight - 12,
              class: schedule.enabled ? 'timeline-planned' : 'timeline-planned-paused', tabindex: 0,
            });
          mark.append(svg('title', {}, tip));
          if (detailed) {
            mark.addEventListener('mouseenter', () => { if (ttHoverInfo) ttHoverInfo.textContent = tip; });
            mark.addEventListener('click', (event) => {
              event.stopPropagation();
              openQuickScheduleEditor(schedule, item.at);
            });
          } else {
            mark.addEventListener('click', () => { if (canWrite) startEdit(schedule); });
          }
          chart.append(mark);
        }
        return;
      }

      const laneAttempts = filteredAttempts.filter((entry) => workerOf(entry.sessionId, entry.workerId) === lane.workerId);
      for (const attempt of laneAttempts) {
        const start = Date.parse(attempt.startedAt);
        const end = attempt.endedAt ? Date.parse(attempt.endedAt) : now;
        const left = x(start);
        const barWidth = Math.max(detailed ? 4 : 3, x(end) - left);
        const bar = svg('rect', {
          x: left, y: top + (detailed ? 6 : 5), width: barWidth, height: laneHeight - (detailed ? 12 : 10),
          fill: attempt.endedAt ? OUTCOME_COLORS[attempt.outcome] || 'var(--muted)' : 'var(--accent)',
          class: 'timeline-run', tabindex: 0,
        });
        const tip = `${attempt.ref} ${attempt.label} · ${STRATEGY_LABELS[attempt.strategy] || attempt.strategy} · `
          + `${attempt.endedAt ? attempt.outcome : 'running'} · ${detailed ? `${dateLabel(start)} (` : ''}${durationLabel(attempt.startedAt, attempt.endedAt)}${detailed ? ')' : ''}`;
        bar.append(svg('title', {}, tip));
        if (detailed) bar.addEventListener('mouseenter', () => { if (ttHoverInfo) ttHoverInfo.textContent = tip; });
        bar.addEventListener('click', () => openDetails(attempt.taskId));
        chart.append(bar);
        if (detailed && barWidth >= 56) {
          const textLabel = attempt.ref || attempt.label || '';
          chart.append(svg('text', { x: left + 4, y: top + 20, class: 'timeline-bar-label' }, textLabel.slice(0, Math.floor((barWidth - 8) / 6))));
        }
        if (detailed) {
          agendaItems.push({
            at: start,
            kind: 'run',
            site: lane.marketplace,
            lane: lane.workerId,
            label: `${attempt.ref} ${attempt.label}`,
            status: `${attempt.endedAt ? attempt.outcome : 'running'} · ${durationLabel(attempt.startedAt, attempt.endedAt)}`,
            taskId: attempt.taskId,
          });
        }
      }
    });

    if (now >= from && now <= to) {
      chart.append(svg('line', { x1: x(now), x2: x(now), y1: 0, y2: height - axisY, class: 'timeline-now' }));
    }
    container.replaceChildren(chart);
    if (prevScrollLeft) container.scrollLeft = prevScrollLeft;

    if (detailed && ttAgendaBody && ttAgendaSummary) {
      agendaItems.sort((a, b) => a.at - b.at);
      ttAgendaSummary.textContent = `Timetable entries in range (${agendaItems.length})`;
      if (!agendaItems.length) {
        const emptyRow = el('tr');
        const td = el('td', 'process-meta', 'No runs or planned slots in this range.');
        td.colSpan = 6;
        emptyRow.append(td);
        ttAgendaBody.replaceChildren(emptyRow);
      } else {
        const rows = agendaItems.slice(0, 200).map((item) => {
          const tr = el('tr');
          tr.append(
            el('td', '', dateLabel(item.at)),
            el('td', '', item.site === 'facebook' ? 'Facebook' : 'Goofish'),
            el('td', 'task-ref', item.lane),
            el('td', 'tt-agenda-label', item.label),
            el('td', '', item.status),
          );
          const actionTd = el('td');
          if (item.kind === 'run') {
            const btn = el('button', 'secondary', 'Details');
            btn.type = 'button';
            btn.addEventListener('click', () => openDetails(item.taskId));
            actionTd.append(btn);
          } else {
            const btn = el('button', 'secondary', canWrite ? 'Edit' : 'View');
            btn.type = 'button';
            btn.addEventListener('click', () => openQuickScheduleEditor(item.schedule, item.at));
            actionTd.append(btn);
          }
          tr.append(actionTd);
          return tr;
        });
        ttAgendaBody.replaceChildren(...rows);
      }
    }
  }

  function renderTimeline(payload) {
    if (timelineElement) renderTimetableChart(payload, { mode: 'overview' });
    if (activeTimelineTab === 'timetable') renderTimetableChart(payload, { mode: 'detailed' });
  }

  for (const btn of timelineTabButtons) {
    btn.addEventListener('click', () => switchTimelineTab(btn.dataset.timelineTab));
  }
  window.addEventListener('marketplace:tasks-subtab', (event) => {
    const targetTab = event.detail?.tab;
    if (targetTab) switchTimelineTab(targetTab);
  });
  window.addEventListener('marketplace:open-task-details', (event) => {
    const taskId = event.detail?.taskId;
    if (!taskId) return;
    switchTimelineTab('history');
    void openDetails(taskId);
  });
  openTimetableButton?.addEventListener('click', () => switchTimelineTab('timetable'));
  for (const btn of ttPresetButtons) {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.ttPreset;
      if (!TT_PRESETS[preset]) return;
      timetableState.preset = preset;
      timetableState.spanMs = TT_PRESETS[preset];
      timetableState.customFrom = null;
      timetableState.customTo = null;
      lastTimetableSigs.detailed = '';
      syncTimetableControls();
      void refresh();
    });
  }
  for (const btn of ttShiftButtons) {
    btn.addEventListener('click', () => {
      const dir = btn.dataset.ttShift;
      const { from, to } = timetableWindow();
      const step = Math.round((to - from) * 0.5);
      if (dir === 'now') {
        timetableState.centerOffsetMs = 0;
        timetableState.customFrom = null;
        timetableState.customTo = null;
      } else if (timetableState.customFrom && timetableState.customTo) {
        const delta = dir === 'prev' ? -step : step;
        timetableState.customFrom += delta;
        timetableState.customTo += delta;
      } else {
        timetableState.centerOffsetMs += dir === 'prev' ? -step : step;
      }
      lastTimetableSigs.detailed = '';
      syncTimetableControls();
      void refresh();
    });
  }
  ttRangeForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    const fromVal = Date.parse(ttRangeForm.elements.namedItem('from')?.value || '');
    const toVal = Date.parse(ttRangeForm.elements.namedItem('to')?.value || '');
    if (!Number.isFinite(fromVal) || !Number.isFinite(toVal) || toVal <= fromVal) {
      status.textContent = 'Choose a valid From and To time range.';
      return;
    }
    timetableState.customFrom = fromVal;
    timetableState.customTo = toVal;
    lastTimetableSigs.detailed = '';
    syncTimetableControls();
    void refresh();
  });
  ttSiteSelect?.addEventListener('change', () => {
    timetableState.site = ttSiteSelect.value;
    lastTimetableSigs.detailed = '';
    if (lastPayload) renderTimetableChart(lastPayload, { mode: 'detailed' });
  });
  ttOutcomeSelect?.addEventListener('change', () => {
    timetableState.outcome = ttOutcomeSelect.value;
    lastTimetableSigs.detailed = '';
    if (lastPayload) renderTimetableChart(lastPayload, { mode: 'detailed' });
  });
  ttShowRuns?.addEventListener('change', () => {
    timetableState.showRuns = ttShowRuns.checked;
    lastTimetableSigs.detailed = '';
    if (lastPayload) renderTimetableChart(lastPayload, { mode: 'detailed' });
  });
  ttShowSchedules?.addEventListener('change', () => {
    timetableState.showSchedules = ttShowSchedules.checked;
    lastTimetableSigs.detailed = '';
    if (lastPayload) renderTimetableChart(lastPayload, { mode: 'detailed' });
  });
  ttShowPaused?.addEventListener('change', () => {
    timetableState.showPaused = ttShowPaused.checked;
    lastTimetableSigs.detailed = '';
    if (lastPayload) renderTimetableChart(lastPayload, { mode: 'detailed' });
  });

  // ---------------- one task: what it was, its attempts, and the events it produced
  // a click on the backdrop closes it, as every modal (app.js)
  const dialog = el('dialog', 'modal task-details-dialog');
  dialog.setAttribute('aria-label', 'Task details');
  root.append(dialog);

  // The open task or batch is in the address (#/tasks/<ref>, #/tasks/batches/<RG-…>), so it
  // can be linked, reloaded and left with Back. Each dialog opened by a click pushes one entry;
  // closing goes back over all of them, so the page is where it was before the first.
  let routePushes = 0;
  let batchShown = null;   // the batch last shown, and how many entries deep it sits
  const TASK_ROUTE = /^#\/tasks\/.+/;
  function showRoute(path) {
    dialog.dataset.route = path;
    if (location.hash === `#${path}`) return;
    history.pushState(null, '', `#${path}`);
    routePushes += 1;
  }
  const taskRoutePath = (run) => `/tasks/${encodeURIComponent(run?.ref || run?.task?.taskId || '')}`;
  const batchRoutePath = (groupId) => `/tasks/batches/${encodeURIComponent(groupId)}`;
  dialog.addEventListener('close', () => {
    delete dialog.dataset.route;
    batchShown = null;
    if (!TASK_ROUTE.test(location.hash)) { routePushes = 0; return; }
    if (routePushes > 0) {
      const steps = routePushes;
      routePushes = 0;
      history.go(-steps);
    } else {
      history.replaceState(null, '', '#/tasks');
    }
  });

  // a task named by its ref (FD-1DMVF2) is looked up first; an ID opens as it is
  async function taskIdForRoute(id) {
    if (!/^[a-z]{1,2}-[0-9a-z]{6}$/i.test(id)) return id;
    const found = await fetchJson(`/api/task-runs?q=${encodeURIComponent(id.toLowerCase())}&size=25`);
    const run = (found?.tasks || []).find((entry) => String(entry.ref || '').toLowerCase() === id.toLowerCase());
    return run?.task?.taskId || id;
  }

  const QUERY_SOURCE_WORDS = { seed: 'seed', seed_round_robin: 'seed', round_random_walk: 'random walk', round_random_walk_bag_fallback: 'random walk' };

  // What the task does, in a sentence: what it searches or resolves, where, how much,
  // and when it runs. -> [text parts]
  function taskDescriptionParts(run) {
    const task = run.task || {};
    const payload = task.payload || {};
    const site = marketplaceOf(task);
    const area = areaTag(payload);
    const max = maxItemsOf(task);
    const parts = [];
    const quoted = (text) => `“${shorten(text, 80)}”`;
    if (task.taskType === 'resolve_backlog_listing') {
      parts.push(`Resolve the ${site} listing ${payload.listingTitle ? quoted(payload.listingTitle) : ''} (${task.entityId})`.replace('  ', ' '));
    } else if (strategyOf(task) === 'resolve_query') {
      parts.push(`Resolve listings matching ${quoted(payload.query || '')}`);
      if (payload.scope) parts.push(`${payload.scope} only`);
      if (Number.isInteger(payload.maxItems)) parts.push(`up to ${payload.maxItems}`);
    } else if (taskKind(task) === 'explore') {
      const seeds = Array.isArray(payload.seedQueries) && payload.seedQueries.length ? payload.seedQueries : [payload.query].filter(Boolean);
      const walks = Number.isInteger(payload.randomWalksBetweenSeeds) ? payload.randomWalksBetweenSeeds : 1;
      parts.push(`${site} explore from ${seeds.length === 1 ? 'the seed' : `${seeds.length} seeds`} ${seeds.slice(0, 5).map(quoted).join(', ')}${seeds.length > 5 ? ` +${seeds.length - 5} more` : ''}`);
      parts.push(walks ? `${walks} random ${walks === 1 ? 'walk' : 'walks'} after each seed` : 'no random walks');
      if (area) parts.push(area);
      if (max) parts.push(`up to ${max} cards per search`);
      if (Number.isInteger(payload.cycleNumber)) parts.push(`cycle ${payload.cycleNumber}`);
    } else if (taskKind(task) === 'homepage') {
      parts.push(`${site} homepage feed`);
      if (area) parts.push(area);
      if (max) parts.push(`up to ${max} listings`);
    } else {
      parts.push(`${site} search for ${quoted(queryLabel(task))}`);
      if (area) parts.push(area);
      if (max) parts.push(`up to ${max} listings`);
    }
    const schedule = run.scheduleId ? (lastPayload?.schedules || []).find((entry) => entry.id === run.scheduleId) : null;
    if (schedule) parts.push(`${intervalLabel(schedule.intervalMs).toLowerCase()} (${schedule.ref})`);
    else if (!run.scheduleId) parts.push('queued once');
    if (payload.manualTrigger) parts.push('started by hand');
    return parts;
  }

  // an explore cycle's searches, in order: seed or walk, the query, cards seen, new to the run
  function exploreSearchesTable(rounds = []) {
    const table = el('table', 'task-details-table');
    table.setAttribute('aria-label', 'Searches');
    table.append(Object.assign(el('thead'), { innerHTML: '<tr><th>#</th><th>Type</th><th>Query</th><th>Cards</th><th>New in this run</th></tr>' }));
    const body = el('tbody');
    for (const round of rounds) {
      const row = el('tr');
      row.append(el('td', '', String(round.round)), el('td', '', QUERY_SOURCE_WORDS[round.querySource] || round.querySource || ''),
        el('td', '', round.query || ''), el('td', '', String(round.count ?? '')),
        el('td', '', round.error ? `failed: ${round.error}` : String(round.added ?? '')));
      body.append(row);
    }
    table.append(body);
    return table;
  }

  async function openGroupDetails(groupRow, { route = true } = {}) {
    const groupId = String(groupRow?.groupId || '').trim();
    if (!groupId) return;
    if (route) showRoute(batchRoutePath(groupId));
    else dialog.dataset.route = batchRoutePath(groupId);
    batchShown = { groupId, depth: routePushes };
    dialog.replaceChildren(el('p', 'process-meta', `Loading resolve group ${groupId}…`));
    if (!dialog.open) dialog.showModal();
    let payload;
    try {
      payload = await fetchJson(`/api/task-runs?groupId=${encodeURIComponent(groupId)}&size=200&sort=createdAt&dir=desc`);
    } catch (error) {
      dialog.replaceChildren(modalHead({ title: groupId }), el('p', 'process-meta', `Could not load resolve group ${groupId}. ${error.message}`));
      return;
    }
    const children = Array.isArray(payload?.tasks) ? payload.tasks : [];
    // opened from its address, the batch knows only its ID: its tasks carry its name
    const childPayload = children.find((c) => c.task?.payload?.groupLabel || c.task?.payload?.batch)?.task?.payload || {};
    const groupLabel = (groupRow.label && groupRow.label !== groupId ? groupRow.label : '') || childPayload.groupLabel || childPayload.batch || groupId;
    const summary = groupRow.groupSummary || {
      groupId,
      label: groupLabel,
      total: children.length,
      queued: children.filter((c) => c.status === 'queued').length,
      running: children.filter((c) => ['leased', 'running', 'syncing'].includes(c.status)).length,
      succeeded: children.filter((c) => c.status === 'succeeded').length,
      failed: children.filter((c) => c.status === 'failed').length,
      cancelled: children.filter((c) => c.status === 'cancelled').length,
    };
    const activeCount = (summary.queued || 0) + (summary.running || 0);
    const headActions = el('div');
    const statusBanner = el('div', 'view-progress-banner');
    statusBanner.setAttribute('role', 'status');
    statusBanner.dataset.tone = activeCount > 0 ? 'processing' : (summary.failed > 0 && !summary.succeeded ? 'error' : 'done');
    statusBanner.textContent = formatGroupResult(summary);

    if (canWrite && activeCount > 0) {
      const cancelBtn = el('button', 'secondary', 'Cancel group');
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', async () => {
        cancelBtn.disabled = true;
        try {
          await fetchJson(`/api/resolve-groups/${encodeURIComponent(groupId)}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
          statusBanner.dataset.tone = 'done';
          statusBanner.textContent = `Cancelled remaining tasks in ${groupId}.`;
          status.textContent = statusBanner.textContent;
          if (inFlight) await inFlight;
          await refresh();
        } catch (error) {
          statusBanner.dataset.tone = 'error';
          statusBanner.textContent = error.message;
        } finally {
          cancelBtn.disabled = false;
        }
      });
      headActions.append(cancelBtn);
    }
    if (canWrite && summary.failed > 0) {
      const retryBtn = el('button', 'secondary', 'Retry failed');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', async () => {
        retryBtn.disabled = true;
        try {
          const retried = await fetchJson(`/api/resolve-groups/${encodeURIComponent(groupId)}/retry-failed`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
          statusBanner.dataset.tone = 'done';
          statusBanner.textContent = `Re-queued ${retried?.listingCount || 0} failed tasks in ${groupId}.`;
          status.textContent = statusBanner.textContent;
          if (inFlight) await inFlight;
          await refresh();
        } catch (error) {
          statusBanner.dataset.tone = 'error';
          statusBanner.textContent = error.message;
        } finally {
          retryBtn.disabled = false;
        }
      });
      headActions.append(retryBtn);
    }
    const stickyHead = detailsHead({
      title: `${groupId} ${summary.label || groupId}`,
      actions: [...headActions.children],
      statusBanner,
    });

    const filterBar = el('div', 'task-group-filter-bar');
    const pills = el('div', 'task-preset-group');
    const allBtn = el('button', 'secondary task-preset-pill is-active', `All (${children.length})`);
    allBtn.type = 'button';
    const failedCount = children.filter((c) => c.status === 'failed').length;
    const failedBtn = el('button', 'secondary task-preset-pill', `Failed only (${failedCount})`);
    failedBtn.type = 'button';
    pills.append(allBtn, failedBtn);
    filterBar.append(pills, el('span', 'process-meta', 'Click any task to inspect attempts & events'));

    const table = el('table', 'task-details-table task-group-children-table');
    table.setAttribute('aria-label', 'Group tasks');
    table.append(Object.assign(el('thead'), { innerHTML: '<tr><th>ID</th><th>Task</th><th>Status</th><th>Worker</th><th>Result</th></tr>' }));
    const tbody = el('tbody');
    table.append(tbody);

    let failedOnly = false;
    function drawChildren() {
      allBtn.classList.toggle('is-active', !failedOnly);
      failedBtn.classList.toggle('is-active', failedOnly);
      const visible = failedOnly ? children.filter((c) => c.status === 'failed') : children;
      tbody.replaceChildren();
      if (!visible.length) {
        tbody.append(Object.assign(el('tr'), { innerHTML: '<td colspan="5">No tasks match.</td>' }));
        return;
      }
      for (const child of visible) {
        const tr = el('tr');
        tr.append(
          el('td', 'task-ref', child.ref || ''),
          el('td', '', shorten(child.label || queryLabel(child.task), 70)),
          el('td', '', TASK_STATES[child.status] || child.status),
          el('td', '', child.workerId || '—'),
          resultTd(child),
        );
        tr.addEventListener('click', (event) => void openDetails(child.task.taskId, { outcome: event.target.closest?.('[data-outcome]')?.dataset.outcome || '' }));
        tr.tabIndex = 0;
        tr.addEventListener('keydown', (event) => { if (event.key === 'Enter') tr.click(); });
        tbody.append(tr);
      }
    }
    allBtn.addEventListener('click', () => { failedOnly = false; drawChildren(); });
    failedBtn.addEventListener('click', () => { failedOnly = true; drawChildren(); });
    drawChildren();

    dialog.replaceChildren(stickyHead, filterBar, table);
    watchCompactHead(stickyHead);
  }

  async function openDetails(taskId, { outcome = '', route = true } = {}) {
    dialog.replaceChildren(el('p', 'process-meta', 'Loading task…'));
    if (!dialog.open) dialog.showModal();
    let details;
    try {
      details = await fetchJson(`/api/tasks/${encodeURIComponent(taskId)}?details=1`);
    } catch (error) {
      dialog.replaceChildren(modalHead({ title: 'Task' }), el('p', 'process-meta', `Could not load the task. ${error.message}`));
      return;
    }
    const { task: run, attempts = [], events = [] } = details;
    if (route) showRoute(taskRoutePath(run));
    else dialog.dataset.route = taskRoutePath(run);
    const headActions = el('div');
    // a task from a resolve batch leads back to the batch
    const groupId = String(run.origin?.groupId || run.task?.payload?.groupId || '').trim();
    if (groupId) {
      const back = el('button', 'secondary task-back-to-batch', `‹ ${groupId}`);
      back.type = 'button';
      back.title = `Back to resolve batch ${groupId}`;
      back.setAttribute('aria-label', `Back to resolve batch ${groupId}`);
      back.addEventListener('click', () => {
        // came from the batch: step back to it, as Back would; otherwise open it on top
        if (batchShown?.groupId === groupId && routePushes > batchShown.depth) {
          const steps = routePushes - batchShown.depth;
          routePushes = batchShown.depth;
          history.go(-steps);   // the route change reopens the batch
        } else {
          void openGroupDetails({ groupId, label: run.origin?.groupLabel || run.task?.payload?.groupLabel || groupId });
        }
      });
      headActions.append(back);
    }
    const statusBanner = el('div', 'view-progress-banner');
    statusBanner.setAttribute('role', 'status');
    const bannerTone = run.status === 'succeeded' ? 'done'
      : ['failed', 'cancelled'].includes(run.status) ? 'error'
        : 'processing';
    statusBanner.dataset.tone = bannerTone;
    const resultText = taskResultLabel(run, { detailed: true });
    statusBanner.textContent = resultText && resultText !== '—'
      ? `${TASK_STATES[run.status] || run.status} · ${resultText}`
      : (TASK_STATES[run.status] || run.status);
    const hasCollectedListings = events.some((entry) => entry?.listing_id);
    if (canWrite && isCollectionTask(run) && (run.status === 'succeeded' || hasCollectedListings)) {
      const resolveAllBtn = el('button', 'secondary', 'Resolve all');
      resolveAllBtn.type = 'button';
      resolveAllBtn.addEventListener('click', async () => {
        resolveAllBtn.disabled = true;
        statusBanner.dataset.tone = 'processing';
        statusBanner.textContent = 'Queueing resolve tasks…';
        try {
          const payload = await fetchJson(`/api/tasks/${encodeURIComponent(taskId)}/resolve-collected`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ scope: 'unresolved' }),
          });
          const message = formatResolveCollectedMessage(payload);
          statusBanner.dataset.tone = 'done';
          statusBanner.textContent = message;
          status.textContent = message;
          if (inFlight) await inFlight;
          await refresh();
        } catch (error) {
          statusBanner.dataset.tone = 'error';
          statusBanner.textContent = error.message;
          status.textContent = error.message;
        } finally {
          resolveAllBtn.disabled = false;
        }
      });
      headActions.append(resolveAllBtn);
    }
    // repeat it on a schedule: the kinds the Tasks form makes (not resolves or health checks)
    if (canWrite && strategyOf(run.task) in KINDS && run.task?.taskType !== 'resolve_backlog_listing') {
      const scheduleBtn = el('button', 'secondary task-make-schedule', 'Make a schedule');
      scheduleBtn.type = 'button';
      scheduleBtn.title = 'A schedule that runs this task again, filled in from it';
      scheduleBtn.addEventListener('click', () => {
        dialog.close();
        startScheduleFromTask(run);
      });
      headActions.append(scheduleBtn);
    }
    const description = [taskDescriptionParts(run).join(' · ')];
    if (run.task?.taskType === 'resolve_backlog_listing' && run.task.entityId) {
      const itemLink = Object.assign(el('a', '', 'Open item'), { href: `#/listings/${encodeURIComponent(run.task.entityId)}` });
      description.push(' · ', itemLink);
    }
    const stickyHead = detailsHead({
      title: `${run.ref || ''} ${taskTitleLabel(run)}`.trim(),
      fullTitle: `${run.ref || ''} ${run.label || queryLabel(run.task)}`.trim(),
      description,
      actions: [...headActions.children],
      statusBanner,
    });
    const meta = el('dl', 'task-details-meta');
    const facts = [
      ['Kind', kindLabel(run.task)],
      ['Site', marketplaceOf(run.task)],
      ...seedFacts(run.task),
      ['Status', TASK_STATES[run.status] || run.status],
      ['Queued at', dateLabel(run.createdAt)],
      ...(run.status === 'queued' && Date.parse(run.readyAt) > Date.parse(run.createdAt) ? [['Available at', dateLabel(run.readyAt)]] : []),
      ['Started', dateLabel(run.startedAt)],
      ['Ended', dateLabel(run.endedAt)],
      // the tiles above carry the counts; only what they do not say stays here
      ...(resultOutcomes(run.result).length
        ? (run.result.stopReason ? [['Stopped', String(run.result.stopReason).replace(/_/g, ' ')]] : [])
        : [['Result', taskResultLabel(run, { detailed: true })]]),
      ['Task ID', run.task.taskId],
    ];
    for (const [term, value] of facts) meta.append(el('dt', '', term), el('dd', '', value));
    // a failed resolve: what it means for the listing, and the page the browser ended on
    const failure = run.status === 'failed' ? run.result?.failure : null;
    if (failure) {
      const verdict = failureVerdict(failure);
      if (verdict) meta.append(el('dt', '', 'Listing'), el('dd', 'task-failure-verdict', verdict));
      if (failure.finalUrl || failure.pageTitle) {
        const shown = el('dd', 'task-failure-page');
        if (/^https?:\/\//i.test(failure.finalUrl || '')) {
          const link = Object.assign(el('a', '', shorten(failure.pageTitle || failure.finalUrl, 80)), { href: failure.finalUrl, target: '_blank', rel: 'noopener noreferrer' });
          shown.append(link);
          if (failure.pageTitle) shown.append(el('span', 'muted', ` · ${shorten(new URL(failure.finalUrl).pathname, 60)}`));
        } else {
          shown.textContent = failure.pageTitle;
        }
        meta.append(el('dt', '', 'Page shown'), shown);
      }
      if (typeof failure.screenshot === 'string' && failure.screenshot.startsWith('/')) {
        const shot = el('dd', 'task-failure-shot');
        const link = Object.assign(el('a'), { href: failure.screenshot, target: '_blank', rel: 'noopener' });
        link.append(Object.assign(el('img'), { src: failure.screenshot, alt: 'The page the browser showed', loading: 'lazy' }));
        shot.append(link);
        meta.append(el('dt', '', 'Screenshot'), shot);
      }
    }
    // where it came from, with a way to the schedule that made it
    const origin = taskOriginText(run);
    const originValue = el('dd', 'task-details-origin', origin.long);
    if (origin.listingId) {
      const itemLink = Object.assign(el('a', 'task-origin-link', 'Open item'), { href: `#/listings/${encodeURIComponent(origin.listingId)}` });
      itemLink.addEventListener('click', () => dialog.close());
      originValue.append(' · ', itemLink);
    }
    if (origin.scheduleId) {
      const showButton = el('button', 'secondary task-origin-link', 'Show schedule');
      showButton.type = 'button';
      showButton.addEventListener('click', () => { dialog.close(); showSchedule(origin.scheduleId); });
      originValue.append(' ', showButton);
    }
    meta.insertBefore(originValue, meta.children[(3 + seedFacts(run.task).length) * 2] || null);   // after Kind, Site, (Seeds,) Status
    meta.insertBefore(el('dt', '', 'Origin'), originValue);
    if (run.browserProfileId) {
      const browser = el('dd');
      browser.append(taskLiveLink(run.browserProfileId));
      meta.append(el('dt', '', 'Browser'), browser);
    }

    const attemptList = el('table', 'task-details-table');
    attemptList.setAttribute('aria-label', 'Attempts');
    attemptList.append(Object.assign(el('thead'), { innerHTML: '<tr><th>#</th><th>Worker</th><th>Started</th><th>Ended</th><th>Took</th><th>Outcome</th></tr>' }));
    const attemptBody = el('tbody');
    for (const attempt of attempts) {
      const row = el('tr');
      row.append(el('td', '', String(attempt.attempt)), el('td', '', attempt.workerId || attempt.sessionId),
        el('td', '', dateLabel(attempt.startedAt)), el('td', '', dateLabel(attempt.endedAt)), el('td', '', durationLabel(attempt.startedAt, attempt.endedAt)),
        el('td', '', attempt.error ? `${attempt.outcome || 'running'}: ${errorWithCode(attempt.errorCode, attempt.error)}` : attempt.outcome || 'running'));
      attemptBody.append(row);
    }
    if (!attempts.length) attemptBody.append(Object.assign(el('tr'), { innerHTML: '<td colspan="6">No worker has taken it yet.</td>' }));
    attemptList.append(attemptBody);

    const rounds = Array.isArray(run.result?.rounds) ? run.result.rounds : [];
    const searches = rounds.length ? [el('h4', '', `Searches (${rounds.length})`), exploreSearchesTable(rounds)] : [];
    const eventsHeading = el('h4', '', `Events (${events.length}${events.length >= 1000 ? ', the latest 1000' : ''})`);
    const eventsView = pagedEvents(events, { outcome });
    // what the run found, big enough to read at a glance; each tile narrows the events to it
    const outcomes = resultOutcomes(run.result);
    const tiles = outcomes.length ? outcomeTiles(run.result.count, outcomes, eventsView, eventsHeading) : null;
    dialog.replaceChildren(stickyHead, ...(tiles ? [tiles] : []), meta, ...searches, el('h4', '', `Attempts (${attempts.length})`), attemptList,
      eventsHeading, ...eventsView.nodes);
    watchCompactHead(stickyHead);
    if (outcome) requestAnimationFrame(() => eventsHeading.scrollIntoView({ block: 'start' }));
  }

  // [All n] [New n] [Updated n] [Same n]: pressed shows the outcome the events are narrowed to
  function outcomeTiles(total, outcomes, eventsView, eventsHeading) {
    const group = el('div', 'task-outcome-tiles');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Listings found');
    const tiles = [{ key: '', n: total, label: 'listings' }, ...outcomes].map(({ key, n, label }) => {
      const tile = el('button', `task-outcome-tile task-outcome-tile-${key || 'all'}${n ? '' : ' is-zero'}`);
      tile.type = 'button';
      tile.dataset.outcome = key;
      tile.append(el('span', 'label', label), el('span', 'value', String(n)));
      tile.title = key ? `Show the ${label} listings` : 'Show every listing event';
      tile.addEventListener('click', () => {
        eventsView.setOutcome(key);
        eventsHeading.scrollIntoView({ block: 'start', behavior: 'smooth' });
      });
      group.append(tile);
      return tile;
    });
    const sync = (value) => { for (const tile of tiles) tile.setAttribute('aria-pressed', String(tile.dataset.outcome === value)); };
    eventsView.onOutcome(sync);
    return group;
  }

  function eventOutcomeKey(event) {
    const raw = String(event?.outcome || event?.status || '').trim().toLowerCase();
    if (raw === 'new') return 'new';
    if (raw === 'existing_updated' || raw === 'updated') return 'updated';
    if (raw === 'existing_same' || raw === 'same') return 'same';
    return '';
  }

  // The events of one task, a page at a time, narrowed by type, outcome, or words in the listing.
  const EVENT_PAGE_SIZES = [25, 50, 100];
  function pagedEvents(events, { outcome: initialOutcome = '' } = {}) {
    const list = el('ul', 'task-details-events');
    const listeners = [];
    if (!events.length) {
      list.append(el('li', 'process-meta', 'No events yet.'));
      return { nodes: [list], setOutcome() {}, onOutcome() {} };
    }
    const bar = el('div', 'task-details-pager');
    const search = Object.assign(el('input', 'task-details-search'), { type: 'search', placeholder: 'Find a listing', ariaLabel: 'Find a listing' });
    const type = el('select');
    type.setAttribute('aria-label', 'Event type');
    type.append(new Option('All events', ''));
    const counts = new Map();
    const outcomeCounts = { new: 0, updated: 0, same: 0 };
    for (const event of events) {
      counts.set(event.event_type, (counts.get(event.event_type) || 0) + 1);
      const key = eventOutcomeKey(event);
      if (key) outcomeCounts[key] += 1;
    }
    for (const [name, n] of [...counts].sort()) type.append(new Option(`${name.replace(/_/g, ' ')} (${n})`, name));
    const hasOutcomes = outcomeCounts.new + outcomeCounts.updated + outcomeCounts.same > 0;
    // outcome as a row of pills, like the task presets: one click, and the counts stay in view
    const outcomeFilter = el('div', 'task-preset-group task-event-outcomes');
    outcomeFilter.setAttribute('role', 'group');
    outcomeFilter.setAttribute('aria-label', 'Listing outcome');
    let outcomeValue = '';
    const outcomePills = [['', 'All', events.length], ['new', 'New', outcomeCounts.new], ['updated', 'Updated', outcomeCounts.updated], ['same', 'Same', outcomeCounts.same]]
      .filter(([key, , n]) => !key || n)
      .map(([key, label, n]) => {
        const pill = Object.assign(el('button', `task-preset-pill task-event-outcome-pill${key ? ` task-event-outcome-pill-${key}` : ''}`, `${label} ${n}`), { type: 'button' });
        pill.dataset.outcome = key;
        pill.addEventListener('click', () => setOutcome(key));
        outcomeFilter.append(pill);
        return pill;
      });
    outcomeFilter.hidden = !hasOutcomes;
    const size = el('select');
    size.setAttribute('aria-label', 'Events per page');
    for (const n of EVENT_PAGE_SIZES) size.append(new Option(`${n} per page`, String(n)));
    const previous = Object.assign(el('button', 'secondary', '‹ Previous'), { type: 'button' });
    const next = Object.assign(el('button', 'secondary', 'Next ›'), { type: 'button' });
    const where = el('span', 'process-meta');
    where.setAttribute('role', 'status');
    const filters = el('div', 'task-details-pager-filters');
    filters.append(search, type, size);
    const nav = el('div', 'task-details-pager-nav');
    nav.append(previous, where, next);
    bar.append(filters, outcomeFilter, nav);
    let page = 1;
    function setOutcome(value) {
      outcomeValue = outcomePills.some((pill) => pill.dataset.outcome === value) ? value : '';
      for (const pill of outcomePills) {
        const on = pill.dataset.outcome === outcomeValue;
        pill.classList.toggle('is-active', on);
        pill.setAttribute('aria-pressed', String(on));
      }
      for (const listener of listeners) listener(outcomeValue);
      page = 1;
      draw();
    }

    function matching() {
      const words = search.value.trim().toLowerCase();
      return events.filter((event) => (!type.value || event.event_type === type.value)
        && (!outcomeValue || eventOutcomeKey(event) === outcomeValue)
        && (!words || [event.detail_title, event.card_title, event.listing_id, event.detail_price]
          .some((value) => String(value || '').toLowerCase().includes(words))));
    }
    function draw() {
      const rows = matching();
      const per = Number(size.value);
      const pages = Math.max(1, Math.ceil(rows.length / per));
      page = Math.min(Math.max(1, page), pages);
      list.replaceChildren();
      for (const event of rows.slice((page - 1) * per, page * per)) {
        const item = el('li');
        const title = event.detail_title || event.card_title || event.listing_id;
        const outcome = eventOutcomeKey(event);
        item.append(el('span', 'task-event-type', event.event_type.replace(/_/g, ' ')), ' ');
        if (outcome) item.append(el('span', `task-event-outcome task-event-outcome-${outcome}`, outcome), ' ');
        item.append(listingLink(event.listing_id, title), ' ', el('span', 'process-meta', `${event.detail_price || ''} · ${dateLabel(event.event_at)}`));
        list.append(item);
      }
      if (!rows.length) list.append(el('li', 'process-meta', 'No events match.'));
      const first = rows.length ? (page - 1) * per + 1 : 0;
      where.textContent = `${first}–${Math.min(page * per, rows.length)} of ${rows.length} · page ${page} of ${pages}`;
      previous.disabled = page <= 1;
      next.disabled = page >= pages;
      bar.hidden = events.length <= EVENT_PAGE_SIZES[0] && !hasOutcomes && !search.value && !type.value && !outcomeValue;
    }
    previous.addEventListener('click', () => { page -= 1; draw(); list.scrollIntoView({ block: 'nearest' }); });
    next.addEventListener('click', () => { page += 1; draw(); list.scrollIntoView({ block: 'nearest' }); });
    search.addEventListener('input', () => { page = 1; draw(); });
    type.addEventListener('change', () => { page = 1; draw(); });
    size.addEventListener('change', () => { page = 1; draw(); });
    setOutcome(initialOutcome);
    return {
      nodes: [bar, list],
      setOutcome,
      onOutcome(listener) { listeners.push(listener); listener(outcomeValue); },
    };
  }

  // The pinned head of a details dialog (modal-shell.js): the title with Close beside it, the
  // description folded to two lines, the actions on a row under the title, then the status.
  function detailsHead({ title, fullTitle = title, description = [], actions = [], statusBanner }) {
    return modalHead({ title, fullTitle, description, actions, banner: statusBanner });
  }

  // Scrolled down, the head folds to one line; one watcher at a time, for the head on show.
  let stopCompactWatch = null;
  function watchCompactHead(head) {
    stopCompactWatch?.();
    stopCompactWatch = watchModalHead(dialog, head);
  }

  // ---------------- loading
  function refresh() {
    if (inFlight) return inFlight;
    let url = '/api/tasks';
    if (activeTimelineTab === 'timetable') {
      const { from, to } = timetableWindow();
      url = `/api/tasks?timelineFrom=${encodeURIComponent(new Date(from).toISOString())}&timelineTo=${encodeURIComponent(new Date(to).toISOString())}`;
    }
    inFlight = fetchJson(url).then((payload) => {
      workers = payload.workers || [];
      readiness.textContent = readinessLabel('goofish', 'Goofish');
      facebookReadiness.textContent = readinessLabel('facebook', 'Facebook');
      lastPayload = payload;
      window.dispatchEvent(new CustomEvent('marketplace:tasks-updated', { detail: payload }));
      const signature = JSON.stringify(payload);
      if (signature !== previous) {
        previous = signature;
        render(payload);
      } else {
        renderTimeline(payload);   // the clock moves even when nothing else does
      }
    })
      .catch((error) => {
        if (!previous) status.textContent = `Could not load tasks. ${error.message}`;
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  kind.addEventListener('change', () => syncForm('kind'));
  scopeSelect?.addEventListener('change', () => syncForm('scope'));
  site.addEventListener('change', () => syncForm('site'));
  frequency.addEventListener('change', () => syncForm('frequency'));
  openSchedulesYamlBtn?.addEventListener('click', () => { void openSchedulesYamlModal(); });

  // ---------------- Schedules YAML viewer & check-before-apply modal
  const yamlDialog = el('dialog', 'modal modal-lg schedules-yaml-dialog');
  yamlDialog.setAttribute('aria-label', 'Schedules YAML');
  root.append(yamlDialog);

  function formatYamlPlanLines(plan) {
    const out = [];
    for (const item of plan.create || []) {
      out.push(`+ create  ${item.key}  (${item.kind} · every ${item.every}${item.enabled ? '' : ' · paused'})`);
    }
    for (const item of plan.update || []) {
      const detail = (item.changes || []).map((c) => `${c.field}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`).join(', ');
      out.push(`~ update  ${item.key}  (${detail})`);
    }
    for (const item of plan.prune || []) {
      out.push(`- remove  ${item.key}  (${item.kind})`);
    }
    if (!out.length) out.push(`= no changes (${(plan.unchanged || []).length} unchanged)`);
    return out.join('\n');
  }

  async function openSchedulesYamlModal() {
    yamlDialog.replaceChildren(modalHead({ title: 'Schedules YAML' }), el('p', 'process-meta', 'Loading schedules YAML…'));
    if (!yamlDialog.open) yamlDialog.showModal();
    let exported;
    try {
      exported = await fetchJson('/api/task-schedules/export');
    } catch (error) {
      yamlDialog.replaceChildren(modalHead({ title: 'Schedules YAML' }), el('p', 'process-meta', `Could not load schedules YAML. ${error.message}`));
      return;
    }

    const checkBtn = el('button', 'secondary', 'Check');
    checkBtn.type = 'button';
    checkBtn.disabled = !canWrite;
    const applyBtn = el('button', '', 'Apply');
    applyBtn.type = 'button';
    applyBtn.disabled = true;

    const banner = el('div', 'view-progress-banner');
    banner.setAttribute('role', 'status');
    banner.dataset.tone = 'done';
    banner.textContent = canWrite ? 'Edit YAML and click Check before applying.' : 'Read-only view of schedules YAML.';

    const stickyHead = modalHead({ title: `Schedules YAML (${exported.count || 0})`, actions: [checkBtn, applyBtn], banner });

    const toolbar = el('div', 'schedules-yaml-toolbar');
    const pruneLabel = el('label', 'timetable-check');
    const pruneCheck = document.createElement('input');
    pruneCheck.type = 'checkbox';
    pruneCheck.disabled = !canWrite;
    pruneLabel.append(pruneCheck, ' Remove schedules missing from YAML');
    const copyBtn = el('button', 'secondary', 'Copy');
    copyBtn.type = 'button';
    const reloadBtn = el('button', 'secondary', 'Reload');
    reloadBtn.type = 'button';
    const toolbarRight = el('div', 'schedules-yaml-toolbar-actions');
    toolbarRight.append(copyBtn, reloadBtn);
    toolbar.append(pruneLabel, toolbarRight);

    const editor = el('textarea', 'schedules-yaml-editor');
    editor.spellcheck = false;
    editor.readOnly = !canWrite;
    editor.value = exported.yaml || '';

    const diffBox = el('pre', 'schedules-yaml-diff');
    diffBox.hidden = true;

    let checkedSig = '';
    const currentSig = () => `${pruneCheck.checked ? '1' : '0'}:${editor.value}`;
    const invalidateCheck = () => {
      if (checkedSig && checkedSig !== currentSig()) {
        checkedSig = '';
        applyBtn.disabled = true;
        banner.dataset.tone = 'processing';
        banner.textContent = 'Modified — click Check before applying.';
      }
    };
    editor.addEventListener('input', invalidateCheck);
    pruneCheck.addEventListener('change', invalidateCheck);

    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(editor.value);
        banner.dataset.tone = 'done';
        banner.textContent = 'Copied YAML to clipboard.';
      } catch {
        banner.dataset.tone = 'error';
        banner.textContent = 'Could not access clipboard.';
      }
    });
    reloadBtn.addEventListener('click', () => { void openSchedulesYamlModal(); });

    checkBtn.addEventListener('click', async () => {
      if (!canWrite) return;
      checkBtn.disabled = true;
      applyBtn.disabled = true;
      banner.dataset.tone = 'processing';
      banner.textContent = 'Checking YAML…';
      try {
        const res = await fetchJson('/api/task-schedules/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ yaml: editor.value, dryRun: true, prune: pruneCheck.checked }),
        });
        const p = res.plan || {};
        const changeCount = (p.create?.length || 0) + (p.update?.length || 0) + (p.prune?.length || 0);
        diffBox.textContent = formatYamlPlanLines(p);
        diffBox.hidden = false;
        banner.dataset.tone = 'done';
        banner.textContent = changeCount
          ? `Check passed: +${p.create.length} create · ~${p.update.length} update · -${p.prune.length} remove · ${p.unchanged.length} unchanged.`
          : `Check passed: no changes (${p.unchanged?.length || 0} unchanged).`;
        checkedSig = currentSig();
        applyBtn.disabled = changeCount === 0;
      } catch (error) {
        checkedSig = '';
        applyBtn.disabled = true;
        banner.dataset.tone = 'error';
        banner.textContent = error.message || 'Check failed.';
        if (Array.isArray(error.payload?.errors) && error.payload.errors.length) {
          diffBox.textContent = error.payload.errors.join('\n');
          diffBox.hidden = false;
        }
      } finally {
        checkBtn.disabled = !canWrite;
      }
    });

    applyBtn.addEventListener('click', async () => {
      if (!canWrite || checkedSig !== currentSig()) return;
      applyBtn.disabled = true;
      checkBtn.disabled = true;
      banner.dataset.tone = 'processing';
      banner.textContent = 'Applying schedule changes…';
      try {
        const res = await fetchJson('/api/task-schedules/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ yaml: editor.value, dryRun: false, prune: pruneCheck.checked }),
        });
        const a = res.applied || {};
        const msg = `Applied YAML: +${a.created || 0} created · ~${a.updated || 0} updated · -${a.pruned || 0} removed.`;
        banner.dataset.tone = 'done';
        banner.textContent = msg;
        status.textContent = msg;
        checkedSig = '';
        if (inFlight) await inFlight;
        await refresh();
      } catch (error) {
        banner.dataset.tone = 'error';
        banner.textContent = error.message || 'Apply failed.';
      } finally {
        checkBtn.disabled = !canWrite;
      }
    });

    yamlDialog.replaceChildren(stickyHead, toolbar, editor, diffBox);
  }
  for (const control of [query, randomWalksBetweenSeeds, intervalValue, intervalUnit].filter(Boolean)) control.addEventListener('input', syncLoadHint);
  intervalUnit.addEventListener('change', syncLoadHint);
  cancelEdit.addEventListener('click', stopEdit);
  // Esc or the dialog's close button ends the edit too
  editDialog?.addEventListener('close', () => { if (editing) stopEdit(); });
  editDialog?.querySelector('[data-schedule-dialog-close]')?.addEventListener('click', stopEdit);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting || !canWrite) return;
    const body = formBody();
    if (KINDS[body.kind].needsQuery && !body.query && body.scope !== 'watchlist' && !(KINDS[body.kind].isResolveQuery && editing)) return;
    if (frequency.value && (!Number.isSafeInteger(body.intervalSeconds) || body.intervalSeconds < 1)) {
      status.textContent = 'Enter a positive repeat interval in whole seconds.';
      if (editDialogStatus && editing) editDialogStatus.textContent = status.textContent;
      return;
    }
    submitting = true;
    submit.disabled = true;
    status.textContent = '';
    if (editDialogStatus) editDialogStatus.textContent = '';
    try {
      if (editing && checkedSig !== JSON.stringify(body)) {
        await checkEdit(body);
      } else if (editing) {
        await fetchJson('/api/task-schedules/' + encodeURIComponent(editing.id), {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        status.textContent = 'Schedule updated.';
        stopEdit();
      } else {
        // the same request ID while the form is unchanged, so a double submit queues once
        const signature = JSON.stringify(body);
        if (request?.signature !== signature) {
          const bytes = crypto.getRandomValues(new Uint8Array(16));
          request = { id: Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''), signature };
        }
        await fetchJson(body.intervalSeconds ? '/api/task-schedules' : '/api/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: request.id, ...body }),
        });
        request = null;
        status.textContent = body.intervalSeconds ? 'Schedule saved.' : body.runAt ? 'Task scheduled.' : 'Task queued.';
      }
      if (inFlight) await inFlight;
      await refresh();
    } catch (error) {
      status.textContent = error.message;
      if (editDialogStatus && editing) editDialogStatus.textContent = error.message;
    } finally {
      submitting = false;
      submit.disabled = !canWrite;
    }
  });
  window.addEventListener('resize', () => {
    if (lastPayload) renderTimeline(lastPayload);
  });
  syncForm();

  return {
    // #/tasks/<ref or ID> or #/tasks/batches/<RG-…> in the address (a link, a reload, Back)
    async openRoute({ kind, id } = {}) {
      const path = kind === 'batch' ? batchRoutePath(id) : `/tasks/${encodeURIComponent(id)}`;
      if (dialog.open && dialog.dataset.route === path) return;
      // Back from a task to its batch (or similar) leaves one entry fewer to undo on close
      if (dialog.open && routePushes > 0) routePushes -= 1;
      if (kind === 'batch') {
        await openGroupDetails({ groupId: id, label: id }, { route: false });
      } else {
        try {
          await openDetails(await taskIdForRoute(id), { route: false });
        } catch (error) {
          dialog.replaceChildren(modalHead({ title: id }), el('p', 'process-meta', `Could not find task ${id}. ${error.message}`));
          if (!dialog.open) dialog.showModal();
        }
      }
    },
    closeRoute() {
      if (dialog.open && dialog.dataset.route) dialog.close();
    },
    setActive(active) {
      clearInterval(timer);
      if (active) {
        scheduleTable.redraw();
        taskRunTable.redraw();
        void refresh();
        timer = setInterval(() => {
          if (!document.hidden && root.closest('.panel')?.classList.contains('active')) void refresh();
        }, 5000);
      }
    },
  };
}
