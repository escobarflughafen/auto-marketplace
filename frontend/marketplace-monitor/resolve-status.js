// Every resolve this tab starts, shown in one tray that stays on screen whatever view,
// pane or dialog is open. Views ask it for a listing's status to draw their own banner,
// and listen for changes; none of them owns the polling.
import {
  RESOLVE_TASK_DONE,
  resolveTaskText,
  resolveTaskTone,
} from './listing-components.js?v=resolve-status-20261207';
import { t } from './i18n.js';

const STORAGE_KEY = 'marketplaceResolveTasks';
const DONE_LINGER_MS = 8000;
const GIVE_UP_MS = 60 * 60_000;

const entries = new Map();        // listingId -> { listingId, title, taskId, ref, text, tone, busy, startedAt, doneAt }
const timers = new Map();         // taskId -> timeout
const listeners = new Set();
let config = { fetchJson: null, onOpen: null };
let tray = null;

export function configureResolveStatus(options = {}) {
  config = { ...config, ...options };
  restore();
  render();
}

export function resolveStatusFor(listingId) {
  return entries.get(String(listingId || '')) || null;
}

export function onResolveStatus(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// A status with no task yet: "Sending to a worker…", or an error from queueing.
export function setResolveStatus(listingId, { text, tone = 'processing', busy = true, title = '' } = {}) {
  const id = String(listingId || '');
  if (!id) return;
  const previous = entries.get(id) || {};
  update(id, {
    ...previous,
    listingId: id,
    title: title || previous.title || '',
    text,
    tone,
    busy,
    startedAt: previous.startedAt || Date.now(),
    doneAt: busy ? 0 : Date.now(),
  });
}

// Follow one queued task until it ends; onDone runs once, with the final task.
export function trackResolveTask(taskId, { listingId, title = '', ref = '', onDone = null } = {}) {
  const id = String(listingId || '');
  if (!taskId || !id) return;
  const previous = entries.get(id) || {};
  update(id, {
    listingId: id,
    title: title || previous.title || '',
    taskId,
    ref: ref || '',
    text: `${ref ? `${ref} ` : ''}${t('resolve.task.waiting')}`,
    tone: 'processing',
    busy: true,
    startedAt: Date.now(),
    doneAt: 0,
  });
  poll(taskId, id, onDone, 0);
}

// The task records a batch submit returns: { task: { taskId, payload }, ref }.
export function trackResolveTasks(records = [], options = {}) {
  for (const record of records) {
    const task = record?.task || {};
    trackResolveTask(task.taskId, {
      listingId: task.payload?.listing?.listing_id || task.entityId,
      title: task.payload?.listingTitle || '',
      ref: record.ref || '',
      ...options,
    });
  }
}

function poll(taskId, listingId, onDone, failures) {
  clearTimeout(timers.get(taskId));
  const delay = failures ? 2000 : (document.hidden ? 8000 : 1000);
  timers.set(taskId, setTimeout(async () => {
    const entry = entries.get(listingId);
    if (!entry || entry.taskId !== taskId) { timers.delete(taskId); return; }
    let task = null;
    try {
      task = (await config.fetchJson(`/api/tasks/${encodeURIComponent(taskId)}`)).task;
    } catch (_error) {
      if (failures + 1 >= 5) {   // a short host restart is fine; a task that is gone is not
        timers.delete(taskId);
        update(listingId, { ...entry, text: t('resolve.task.lost'), tone: 'error', busy: false, doneAt: Date.now() });
        return;
      }
      poll(taskId, listingId, onDone, failures + 1);
      return;
    }
    const done = RESOLVE_TASK_DONE.includes(task?.status);
    update(listingId, {
      ...entry,
      ref: task?.ref || entry.ref,
      text: task ? resolveTaskText(task, Date.now() - entry.startedAt) : entry.text,
      tone: task ? resolveTaskTone(task) : entry.tone,
      busy: !done,
      doneAt: done ? Date.now() : 0,
    });
    if (done) {
      timers.delete(taskId);
      try { await onDone?.(task); } catch (_error) {}
      return;
    }
    if (Date.now() - entry.startedAt > GIVE_UP_MS) { timers.delete(taskId); return; }
    poll(taskId, listingId, onDone, 0);
  }, delay));
}

function update(listingId, entry) {
  entries.set(listingId, entry);
  if (!entry.busy && entry.tone === 'done') {
    setTimeout(() => {
      const current = entries.get(listingId);
      if (current && current.doneAt === entry.doneAt && !current.busy) remove(listingId);
    }, DONE_LINGER_MS);
  }
  save();
  render();
  for (const listener of listeners) {
    try { listener(listingId, entry); } catch (_error) {}
  }
}

function remove(listingId) {
  if (!entries.delete(listingId)) return;
  save();
  render();
  for (const listener of listeners) {
    try { listener(listingId, null); } catch (_error) {}
  }
}

// Keep running tasks across a reload, so the tray picks them up again.
function save() {
  try {
    const running = [...entries.values()].filter((entry) => entry.busy && entry.taskId);
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(running));
  } catch (_error) {}
}

function restore() {
  if (!config.fetchJson) return;
  let saved = [];
  try { saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '[]'); } catch (_error) {}
  for (const entry of Array.isArray(saved) ? saved : []) {
    if (!entry?.taskId || !entry.listingId || entries.has(entry.listingId)) continue;
    entries.set(entry.listingId, entry);
    poll(entry.taskId, entry.listingId, null, 0);
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function ensureTray() {
  if (tray) return tray;
  tray = document.createElement('section');
  tray.className = 'resolve-tray';
  tray.setAttribute('role', 'status');
  tray.setAttribute('aria-live', 'polite');
  tray.setAttribute('aria-label', t('resolve.tray.label'));
  tray.hidden = true;
  tray.addEventListener('click', (event) => {
    const close = event.target.closest('[data-resolve-dismiss]');
    if (close) { remove(close.dataset.resolveDismiss); return; }
    const open = event.target.closest('[data-resolve-open]');
    if (open) config.onOpen?.(open.dataset.resolveOpen);
  });
  document.body.appendChild(tray);
  return tray;
}

function render() {
  if (typeof document === 'undefined' || !document.body) return;
  const element = ensureTray();
  const list = [...entries.values()].sort((a, b) => b.startedAt - a.startedAt);
  element.hidden = list.length === 0;
  if (!list.length) { element.innerHTML = ''; return; }
  const running = list.filter((entry) => entry.busy).length;
  const head = running ? t('resolve.tray.running', { count: running }) : t('resolve.tray.title');
  const finished = list.length > running ? ` · ${t('resolve.tray.finished', { count: list.length - running })}` : '';
  element.innerHTML = `<div class="resolve-tray-head">${escapeHtml(head + finished)}</div>`
    + list.slice(0, 6).map((entry) => (
      `<div class="resolve-tray-item" data-tone="${escapeHtml(entry.tone)}">`
      + `<button type="button" class="resolve-tray-open" data-resolve-open="${escapeHtml(entry.listingId)}" title="${escapeHtml(t('resolve.tray.openListing', { id: entry.listingId }))}">`
      + `<span class="resolve-tray-title">${escapeHtml(entry.title || t('resolve.tray.listing', { id: entry.listingId }))}</span>`
      + `<span class="resolve-tray-text">${escapeHtml(entry.text)}</span>`
      + '</button>'
      + (entry.busy ? '' : `<button type="button" class="resolve-tray-dismiss" data-resolve-dismiss="${escapeHtml(entry.listingId)}" aria-label="${escapeHtml(t('resolve.tray.dismiss'))}">×</button>`)
      + '</div>'
    )).join('')
    + (list.length > 6 ? `<div class="resolve-tray-more">${escapeHtml(t('resolve.tray.more', { count: list.length - 6 }))}</div>` : '');
}
