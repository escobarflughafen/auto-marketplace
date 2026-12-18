// The Watchlist page (#/watchlist) and the watched state the listing pane's Watch button uses.
// Each watched listing is re-checked by the server on its own schedule (sooner after a change,
// further apart while quiet); this page shows what changed since it was added and refreshes
// itself while open (GET /api/watchlist).

const STATUSES = [
  ['watching', 'Watching'],
  ['contacted', 'Contacted'],
  ['offered', 'Offered'],
  ['bought', 'Bought'],
  ['passed', 'Passed'],
];
const EVENT_LABELS = {
  added: 'Added',
  price_drop: 'Price drop',
  price_up: 'Price up',
  at_target: 'At your target',
  pending_sale: 'Pending sale',
  sold: 'Sold',
  removed: 'Removed',
  back_on_sale: 'Back on sale',
  status: 'Status',
};
const POLL_MS = 30_000;
const BADGE_POLL_MS = 120_000;

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== '' && text !== null && text !== undefined) node.textContent = text;
  return node;
}

function button(text, className = 'secondary') {
  return Object.assign(el('button', className, text), { type: 'button' });
}

function relative(iso, { future = false } = {}) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.round((future ? ms - Date.now() : Date.now() - ms) / 60_000);
  if (minutes < 1) return future ? 'now' : 'just now';
  const text = minutes < 60 ? `${minutes} min`
    : minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
  return future ? `in ${text}` : `${text} ago`;
}

// ---------------- the watched ids, shared with the listing pane
const listeners = new Set();
export const watchState = {
  ids: new Set(),
  counts: { total: 0, changed: 0 },
  loaded: null,
  fetchJson: null,
  configure(fetchJson) { this.fetchJson ||= fetchJson; },
  load(force = false) {
    if (!this.fetchJson) return Promise.resolve(this.ids);
    if (!force && this.loaded) return this.loaded;
    this.loaded = this.fetchJson('/api/watchlist/ids').then((payload) => {
      this.ids = new Set(payload.ids || []);
      this.counts = payload.counts || this.counts;
      this.notify();
      return this.ids;
    }).catch(() => this.ids);
    return this.loaded;
  },
  has(listingId) { return this.ids.has(String(listingId)); },
  onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  notify() { for (const listener of listeners) listener(this); },
  async toggle(listingId) {
    const id = String(listingId);
    if (this.has(id)) {
      await this.fetchJson(`/api/watchlist/${encodeURIComponent(id)}`, { method: 'DELETE' });
      this.ids.delete(id);
      this.counts = { ...this.counts, total: Math.max(0, this.counts.total - 1) };
    } else {
      await this.fetchJson('/api/watchlist', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ listingId: id }) });
      this.ids.add(id);
      this.counts = { ...this.counts, total: this.counts.total + 1 };
    }
    this.notify();
    return this.has(id);
  },
};

// The Watch button's look for a listing: ☆ Watch / ★ Watching
export function watchButtonLabel(listingId) {
  return watchState.has(listingId) ? '★ Watching' : '☆ Watch';
}

// ---------------- the page
// Facebook puts the listing's state before its title ("已售 · …", "交易中 · …", "Sold · …"); the
// state has its own chip here
function cleanTitle(title) {
  return String(title || '').replace(/^\s*(?:已售|交易中|已预订|Sold|Pending|Reserved)\s*[·・:-]\s*/i, '').trim();
}

export function bindWatchlist({ root, fetchJson, onOpenListing = () => {}, canWrite = () => true }) {
  watchState.configure(fetchJson);
  if (!root) return { setActive() {} };
  let active = false;
  let timer = null;
  let lastSig = '';
  let items = [];
  let checks = null;
  const openEvents = new Set();

  // the section head, as the other pages: a label, a line on what this is, the actions
  const card = el('div', 'card watchlist-card');
  const header = el('div', 'process-header watchlist-header');
  const intro = el('div');
  intro.append(el('div', 'label', 'Watchlist'),
    el('div', 'process-meta', 'Listings you follow. Each is re-checked on its own: sooner after a change, less often while it stays the same. What changed is marked until you look at it.'));
  const headActions = el('div', 'watchlist-head-actions');
  const seenAll = button('Mark all seen');
  const refreshButton = button('Refresh');
  headActions.append(seenAll, refreshButton);
  header.append(intro, headActions);
  const summary = el('p', 'process-meta watchlist-summary');
  summary.setAttribute('role', 'status');
  // which schedule does the checking (Tasks page), and whether it runs
  const checksLine = el('p', 'process-meta watchlist-checks');
  const table = el('table', 'watchlist-table');
  table.setAttribute('aria-label', 'Watchlist');
  const thead = el('thead');
  const headRow = el('tr');
  for (const name of ['Listing', 'Price', 'Target', 'Status', 'Note', 'Checks', '']) headRow.append(el('th', '', name));
  thead.append(headRow);
  const tbody = el('tbody');
  table.append(thead, tbody);
  const wrap = el('div', 'tablewrap watchlist-tablewrap');
  wrap.append(table);
  const empty = el('p', 'empty-state watchlist-empty', 'Nothing watched yet. Open a listing and press ☆ Watch.');
  card.append(header, summary, checksLine, wrap, empty);
  root.replaceChildren(card);

  const api = (route, method = 'GET', body) => fetchJson(route, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });

  async function load({ force = false } = {}) {
    try {
      const payload = await api('/api/watchlist');
      items = payload.items || [];
      checks = payload.checks || null;
      watchState.ids = new Set(items.map((item) => item.listingId));
      watchState.counts = payload.counts || watchState.counts;
      watchState.notify();
      render({ force });
    } catch (error) {
      summary.textContent = `Could not load the watchlist. ${error.message}`;
    }
  }

  // the chips: changed, the listing's state, the price since added, the target met
  function chips(item) {
    const out = [];
    if (item.unseen) out.push(el('span', 'status error', 'changed'));
    const state = String(item.listingStatus || '').toLowerCase();
    if (state === 'sold') out.push(el('span', 'status sold', 'sold'));
    else if (state === 'removed') out.push(el('span', 'status failed', 'removed'));
    else if (state === 'pending_sale') out.push(el('span', 'status pending_sale', 'pending sale'));
    if (Number.isFinite(item.targetPrice) && Number.isFinite(item.amount) && item.amount <= item.targetPrice && !['sold', 'removed'].includes(state)) {
      out.push(el('span', 'status done', 'at target'));
    }
    if (item.status && item.status !== 'watching') out.push(el('span', `status ${item.status === 'bought' ? 'done' : item.status === 'passed' ? 'sold' : 'processing'}`, item.status));
    return out;
  }

  function priceChange(item) {
    if (!Number.isFinite(item.baselineAmount) || !Number.isFinite(item.amount) || item.amount === item.baselineAmount) return null;
    const pct = Math.round(((item.amount - item.baselineAmount) / item.baselineAmount) * 100);
    return el('span', `watchlist-change ${pct < 0 ? 'is-down' : 'is-up'}`, `${pct < 0 ? '↓' : '↑'} ${Math.abs(pct)}% since added (${item.baselinePrice})`);
  }

  // why the checking stopped: the listing ended, or the person stopped following it
  function endedReason(item) {
    const state = String(item.listingStatus || '').toLowerCase();
    if (state === 'sold' || state === 'removed') return state === 'sold' ? 'Sold' : 'Removed';
    if (item.status === 'bought' || item.status === 'passed') return item.status === 'bought' ? 'Bought' : 'Passed';
    return '';
  }

  function scheduleLine(item) {
    if (item.autoChecked === false) return 'Not re-checked on its own (eBay)';
    if (item.endedAt || !item.nextCheckAt) {
      const reason = endedReason(item);
      const stopped = reason ? `${reason}: checks stopped` : 'Checks stopped';
      return item.lastCheckedAt ? `${stopped} · last checked ${relative(item.lastCheckedAt)}` : stopped;
    }
    const last = item.lastCheckedAt ? `Checked ${relative(item.lastCheckedAt)}` : 'Not checked yet';
    return `${last} · next ${relative(item.nextCheckAt, { future: true })}`;
  }

  async function saveField(item, patch, control) {
    control.disabled = true;
    try {
      const { item: updated } = await api(`/api/watchlist/${encodeURIComponent(item.listingId)}`, 'PATCH', patch);
      Object.assign(item, updated);
      render({ force: true });
    } catch (error) {
      summary.textContent = error.message;
    } finally {
      control.disabled = !canWrite();
    }
  }

  const cell = (label, className = '') => {
    const td = el('td', className);
    td.dataset.label = label;   // the column name, shown beside the value when rows stack on a phone
    return td;
  };

  function rowNodes(item) {
    const writable = canWrite();
    const ended = Boolean(item.endedAt) || Boolean(endedReason(item));
    const row = el('tr', `watchlist-item${item.unseen ? ' has-changes' : ''}${ended ? ' is-ended' : ''}`);
    row.dataset.listingId = item.listingId;

    const listing = cell('Listing', 'watchlist-listing');
    const open = button(cleanTitle(item.title) || `Listing ${item.listingId}`, 'link-button watchlist-item-title');
    open.addEventListener('click', () => onOpenListing(item.listingId));
    const meta = el('div', 'process-meta', [item.location.replace(/\s+(保存|Save)$/, ''), `added ${relative(item.addedAt)}`].filter(Boolean).join(' · '));
    const chipRow = el('div', 'watchlist-chips');
    chipRow.append(...chips(item));
    listing.append(open, meta, chipRow);

    const price = cell('Price', 'watchlist-item-price');
    price.append(el('strong', '', item.price || '—'));
    const change = priceChange(item);
    if (change) price.append(change);

    const target = Object.assign(el('input'), { type: 'number', min: 0, step: 1, inputMode: 'numeric', placeholder: '—', value: item.targetPrice ?? '' });
    target.setAttribute('aria-label', 'Target price');
    target.disabled = !writable;
    target.addEventListener('change', () => saveField(item, { targetPrice: target.value === '' ? null : Number(target.value) }, target));
    const targetCell = cell('Target');
    targetCell.append(target);

    const status = el('select');
    status.setAttribute('aria-label', 'Status');
    for (const [value, label] of STATUSES) status.append(new Option(label, value));
    status.value = item.status;
    status.disabled = !writable;
    status.addEventListener('change', () => saveField(item, { status: status.value }, status));
    const statusCell = cell('Status');
    statusCell.append(status);

    const note = Object.assign(el('input'), { type: 'text', maxLength: 500, placeholder: '—', value: item.note || '' });
    note.setAttribute('aria-label', 'Note');
    note.disabled = !writable;
    note.addEventListener('change', () => saveField(item, { note: note.value }, note));
    const noteCell = cell('Note', 'watchlist-note');
    noteCell.append(note);

    const checksCell = cell('Checks', 'process-meta watchlist-schedule');
    checksCell.textContent = scheduleLine(item);

    const actionsCell = cell('', 'watchlist-actions');
    const history = button(openEvents.has(item.listingId) ? 'Hide history' : 'History');
    history.setAttribute('aria-expanded', String(openEvents.has(item.listingId)));
    const check = button('Check soon');
    check.disabled = !writable || Boolean(item.endedAt) || item.autoChecked === false;
    check.title = 'Re-check it at the next round of the watchlist schedule';
    const remove = button('Remove');
    remove.disabled = !writable;
    actionsCell.append(history, check, remove);

    row.append(listing, price, targetCell, statusCell, noteCell, checksCell, actionsCell);

    const historyRow = el('tr', 'watchlist-history-row');
    historyRow.hidden = !openEvents.has(item.listingId);
    const historyCell = el('td');
    historyCell.colSpan = 7;
    const events = el('ol', 'watchlist-events');
    historyCell.append(events);
    historyRow.append(historyCell);

    history.addEventListener('click', async () => {
      if (openEvents.has(item.listingId)) openEvents.delete(item.listingId);
      else openEvents.add(item.listingId);
      if (openEvents.has(item.listingId) && item.unseen && writable) {
        await api('/api/watchlist/seen', 'POST', { listingId: item.listingId }).catch(() => {});
        item.unseen = 0;
        watchState.counts = { ...watchState.counts, changed: Math.max(0, watchState.counts.changed - 1) };
        watchState.notify();
      }
      render({ force: true });
    });
    check.addEventListener('click', async () => {
      check.disabled = true;
      try {
        const { item: updated } = await api(`/api/watchlist/${encodeURIComponent(item.listingId)}/check`, 'POST');
        Object.assign(item, updated);
        summary.textContent = 'It will be checked at the next round of the watchlist schedule.';
        render({ force: true });
      } catch (error) {
        summary.textContent = error.message;
        check.disabled = false;
      }
    });
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        await watchState.toggle(item.listingId);
        items = items.filter((candidate) => candidate.listingId !== item.listingId);
        render({ force: true });
      } catch (error) {
        summary.textContent = error.message;
        remove.disabled = false;
      }
    });
    if (openEvents.has(item.listingId)) void fillEvents(item, events);
    return [row, historyRow];
  }

  async function fillEvents(item, target) {
    try {
      const { events = [] } = await api(`/api/watchlist/${encodeURIComponent(item.listingId)}/events`);
      target.replaceChildren(...events.map((event) => {
        const row = el('li');
        const what = EVENT_LABELS[event.kind] || event.kind;
        const change = event.from && event.to ? `${event.from} → ${event.to}` : event.to || '';
        row.append(el('span', 'watchlist-event-kind', what), el('span', '', [change, event.detail].filter(Boolean).join(' · ')),
          el('time', 'process-meta', relative(event.at)));
        return row;
      }));
      if (!events.length) target.replaceChildren(el('li', 'process-meta', 'No history yet.'));
    } catch (error) {
      target.replaceChildren(el('li', 'process-meta', `Could not load the history. ${error.message}`));
    }
  }

  // Redraw only when something changed, and never under a field being typed in.
  function render({ force = false } = {}) {
    const sig = JSON.stringify(items.map((item) => [item.listingId, item.price, item.listingStatus, item.status, item.targetPrice, item.note, item.unseen, item.nextCheckAt, item.lastCheckedAt]))
      + [...openEvents].join(',') + JSON.stringify(checks && [checks.ref, checks.enabled, checks.intervalMs])
      + (canWrite() ? ' w' : ' r');   // redrawn when write access becomes known
    if (!force && sig === lastSig) {
      for (const line of tbody.querySelectorAll('.watchlist-schedule')) {
        const item = items.find((candidate) => candidate.listingId === line.closest('.watchlist-item')?.dataset.listingId);
        if (item) line.textContent = scheduleLine(item);
      }
      return;
    }
    if (!force && tbody.contains(document.activeElement) && document.activeElement.matches('input, select')) return;
    lastSig = sig;
    const changed = items.filter((item) => item.unseen).length;
    const isEnded = (item) => Boolean(item.endedAt) || Boolean(endedReason(item));
    const endedCount = items.filter(isEnded).length;
    summary.textContent = items.length
      ? [`${items.length} watched`, changed && `${changed} changed`, endedCount && `${endedCount} ended`].filter(Boolean).join(' · ')
      : '';
    seenAll.disabled = !changed || !canWrite();
    // the ones still being followed first; ended ones (sold, removed, bought, passed) after
    const ordered = [...items.filter((item) => !isEnded(item)), ...items.filter(isEnded)];
    tbody.replaceChildren(...ordered.flatMap(rowNodes));
    wrap.hidden = !items.length;
    empty.hidden = items.length > 0;
    renderChecks();
  }

  // The checks are a repeating schedule on the Tasks page: its interval is how often it asks
  // which listings are due, not how often each one is checked.
  function renderChecks() {
    checksLine.replaceChildren();
    checksLine.hidden = !items.length;
    checksLine.classList.remove('is-off');
    if (!items.length) return;
    if (!checks) {
      checksLine.classList.add('is-off');
      checksLine.append('Checks are off: there is no watchlist schedule. ');
      const make = button('Make the schedule');
      make.disabled = !canWrite();
      make.addEventListener('click', async () => {
        make.disabled = true;
        try {
          checks = (await api('/api/watchlist/schedule', 'POST', {})).checks;
          renderChecks();
        } catch (error) {
          summary.textContent = error.message;
          make.disabled = false;
        }
      });
      checksLine.append(make);
      return;
    }
    const minutes = Math.round((checks.intervalMs || 0) / 60_000);
    if (!checks.enabled) checksLine.classList.add('is-off');
    checksLine.append(checks.enabled
      ? `Checked by the schedule ${checks.ref}: every ${minutes} min it queues the due listings (up to ${checks.maxItems}) as resolve tasks. `
      : `Checks are paused: the schedule ${checks.ref} is turned off. `);
    checksLine.append(Object.assign(el('a', '', 'Open in Tasks'), { href: '#/tasks' }));
  }

  seenAll.addEventListener('click', async () => {
    seenAll.disabled = true;
    await api('/api/watchlist/seen', 'POST', {}).catch(() => {});
    await load({ force: true });
  });
  refreshButton.addEventListener('click', () => { void load({ force: true }); });

  function schedule() {
    clearTimeout(timer);
    if (!active) return;
    timer = setTimeout(async () => {
      if (!document.hidden) await load();
      schedule();
    }, POLL_MS);
  }

  return {
    setActive(next) {
      if (next === active) return;
      active = next;
      if (active) {
        void load({ force: true });
        schedule();
      } else {
        clearTimeout(timer);
      }
    },
    reload: () => load({ force: true }),
  };
}

// The tab's count of watched listings that changed, kept fresh in the background.
export function bindWatchlistBadge({ badge, fetchJson }) {
  watchState.configure(fetchJson);
  if (!badge) return;
  const paint = () => {
    const { changed } = watchState.counts;
    badge.textContent = changed ? String(changed) : '';
    badge.hidden = !changed;
    badge.title = changed ? `${changed} watched listing${changed === 1 ? '' : 's'} changed` : '';
  };
  watchState.onChange(paint);
  void watchState.load();
  setInterval(() => { if (!document.hidden) void watchState.load(true); }, BADGE_POLL_MS);
}
