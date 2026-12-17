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

function money(amount, like = '') {
  if (!Number.isFinite(amount)) return like || '—';
  const prefix = (String(like).match(/^[^\d\s]+/) || ['CA$'])[0];
  return `${prefix} ${amount.toLocaleString()}`;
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
export function bindWatchlist({ root, fetchJson, onOpenListing = () => {}, canWrite = () => true }) {
  watchState.configure(fetchJson);
  if (!root) return { setActive() {} };
  let active = false;
  let timer = null;
  let lastSig = '';
  let items = [];
  const openEvents = new Set();

  const head = el('div', 'watchlist-head');
  const title = el('h2', 'watchlist-title', 'Watchlist');
  const summary = el('p', 'process-meta watchlist-summary');
  summary.setAttribute('role', 'status');
  const seenAll = button('Mark all seen');
  const refreshButton = button('Refresh');
  const headActions = el('div', 'watchlist-head-actions');
  headActions.append(seenAll, refreshButton);
  const titleBlock = el('div');
  titleBlock.append(title, summary);
  head.append(titleBlock, headActions);
  // which schedule does the checking (Tasks page), and whether it runs
  const checksLine = el('p', 'watchlist-checks');
  const list = el('ul', 'watchlist-items');
  const empty = el('p', 'empty-state watchlist-empty', 'Nothing watched yet. Open a listing and press ☆ Watch: it is then re-checked on its own, sooner after a change and less often while it stays the same.');
  root.replaceChildren(head, checksLine, list, empty);
  let checks = null;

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

  function changeLine(item) {
    const parts = [];
    if (Number.isFinite(item.baselineAmount) && Number.isFinite(item.amount) && item.amount !== item.baselineAmount) {
      const pct = Math.round(((item.amount - item.baselineAmount) / item.baselineAmount) * 100);
      parts.push({ text: `${pct < 0 ? '↓' : '↑'} ${Math.abs(pct)}% since added (${item.baselinePrice})`, tone: pct < 0 ? 'good' : 'bad' });
    }
    if (Number.isFinite(item.targetPrice) && Number.isFinite(item.amount) && item.amount <= item.targetPrice) {
      parts.push({ text: 'at or under your target', tone: 'good' });
    }
    return parts;
  }

  function statusChip(item) {
    const status = String(item.listingStatus || '').toLowerCase();
    if (status === 'sold') return el('span', 'watchlist-chip is-bad', 'Sold');
    if (status === 'removed') return el('span', 'watchlist-chip is-bad', 'Removed');
    if (status === 'pending_sale') return el('span', 'watchlist-chip is-warn', 'Pending sale');
    return null;
  }

  function scheduleLine(item) {
    if (item.autoChecked === false) return 'Not re-checked on its own (eBay listings are not opened by a browser)';
    if (item.endedAt || !item.nextCheckAt) {
      return item.lastCheckedAt ? `Checked ${relative(item.lastCheckedAt)} · no more checks` : 'No more checks';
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

  function itemNode(item) {
    const writable = canWrite();
    const node = el('li', `watchlist-item${item.unseen ? ' has-changes' : ''}${item.endedAt ? ' is-ended' : ''}`);
    node.dataset.listingId = item.listingId;

    const top = el('div', 'watchlist-item-top');
    const open = button(item.title || `Listing ${item.listingId}`, 'link-button watchlist-item-title');
    open.addEventListener('click', () => onOpenListing(item.listingId));
    const price = el('div', 'watchlist-item-price', item.price || '—');
    top.append(open, price);

    const facts = el('div', 'watchlist-item-facts');
    if (item.unseen) facts.append(el('span', 'watchlist-chip is-new', 'Changed'));
    const chip = statusChip(item);
    if (chip) facts.append(chip);
    for (const part of changeLine(item)) facts.append(el('span', `watchlist-chip is-${part.tone}`, part.text));
    if (item.location) facts.append(el('span', 'process-meta', item.location));
    facts.append(el('span', 'process-meta watchlist-schedule', scheduleLine(item)));

    const controls = el('div', 'watchlist-item-controls');
    const status = el('select');
    status.setAttribute('aria-label', 'Status');
    for (const [value, label] of STATUSES) status.append(new Option(label, value));
    status.value = item.status;
    status.disabled = !writable;
    status.addEventListener('change', () => saveField(item, { status: status.value }, status));
    const target = Object.assign(el('input'), { type: 'number', min: 0, step: 1, inputMode: 'numeric', placeholder: 'Target', value: item.targetPrice ?? '' });
    target.setAttribute('aria-label', 'Target price');
    target.disabled = !writable;
    target.addEventListener('change', () => saveField(item, { targetPrice: target.value === '' ? null : Number(target.value) }, target));
    const note = Object.assign(el('input'), { type: 'text', maxLength: 500, placeholder: 'Note', value: item.note || '' });
    note.setAttribute('aria-label', 'Note');
    note.disabled = !writable;
    note.addEventListener('change', () => saveField(item, { note: note.value }, note));
    const statusLabel = el('label', 'watchlist-field', 'Status');
    statusLabel.append(status);
    const targetLabel = el('label', 'watchlist-field', 'Target');
    targetLabel.append(target);
    const noteLabel = el('label', 'watchlist-field watchlist-note', 'Note');
    noteLabel.append(note);
    controls.append(statusLabel, targetLabel, noteLabel);

    const actions = el('div', 'watchlist-item-actions');
    const history = button(openEvents.has(item.listingId) ? 'Hide history' : 'History');
    history.setAttribute('aria-expanded', String(openEvents.has(item.listingId)));
    const check = button('Check soon');
    check.disabled = !writable || Boolean(item.endedAt);
    check.title = 'Re-check this listing at the next round (within a few minutes)';
    const remove = button('Remove');
    remove.disabled = !writable;
    actions.append(history, check, remove);

    const events = el('ol', 'watchlist-events');
    events.hidden = !openEvents.has(item.listingId);
    history.addEventListener('click', async () => {
      if (openEvents.has(item.listingId)) openEvents.delete(item.listingId);
      else openEvents.add(item.listingId);
      if (openEvents.has(item.listingId)) {
        await fillEvents(item, events);
        if (item.unseen && writable) {
          await api('/api/watchlist/seen', 'POST', { listingId: item.listingId }).catch(() => {});
          item.unseen = 0;
          watchState.counts = { ...watchState.counts, changed: Math.max(0, watchState.counts.changed - 1) };
          watchState.notify();
        }
      }
      render({ force: true });
    });
    check.addEventListener('click', async () => {
      check.disabled = true;
      try {
        const { item: updated } = await api(`/api/watchlist/${encodeURIComponent(item.listingId)}/check`, 'POST');
        Object.assign(item, updated);
        summary.textContent = 'It will be checked within a few minutes.';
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

    node.append(top, facts, controls, actions, events);
    return node;
  }

  async function fillEvents(item, target) {
    try {
      const { events = [] } = await api(`/api/watchlist/${encodeURIComponent(item.listingId)}/events`);
      target.replaceChildren(...events.map((event) => {
        const row = el('li');
        const what = EVENT_LABELS[event.kind] || event.kind;
        const change = event.kind === 'status' ? `${event.from} → ${event.to}`
          : (event.from && event.to ? `${event.from} → ${event.to}` : event.to || '');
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
      + [...openEvents].join(',') + JSON.stringify(checks && [checks.ref, checks.enabled, checks.intervalMs]);
    if (!force && sig === lastSig) {
      for (const line of list.querySelectorAll('.watchlist-schedule')) {
        const item = items.find((candidate) => candidate.listingId === line.closest('.watchlist-item')?.dataset.listingId);
        if (item) line.textContent = scheduleLine(item);
      }
      return;
    }
    if (!force && list.contains(document.activeElement) && document.activeElement.matches('input, select')) return;
    lastSig = sig;
    const changed = items.filter((item) => item.unseen).length;
    summary.textContent = items.length
      ? `${items.length} watched${changed ? ` · ${changed} changed` : ''} · each is re-checked on its own: sooner after a change, less often while quiet`
      : '';
    seenAll.disabled = !changed || !canWrite();
    list.replaceChildren(...items.map(itemNode));
    empty.hidden = items.length > 0;
    renderChecks();
  }

  // The checks are a repeating schedule on the Tasks page: its interval is how often it asks
  // which listings are due, not how often each one is checked.
  function renderChecks() {
    checksLine.replaceChildren();
    checksLine.hidden = !items.length;
    if (!items.length) return;
    if (!checks) {
      checksLine.className = 'watchlist-checks is-off';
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
    checksLine.className = `watchlist-checks${checks.enabled ? '' : ' is-off'}`;
    checksLine.append(checks.enabled
      ? `Checked by the schedule ${checks.ref}: every ${minutes} min it queues the due listings (up to ${checks.maxItems}) as resolve tasks. `
      : `Checks are paused: the schedule ${checks.ref} is turned off. `);
    const link = Object.assign(el('a', '', 'Open in Tasks'), { href: '#/tasks' });
    checksLine.append(link);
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
