// Shared by the detail views (Item Detail, recommendation detail, audit entry, inventory
// edit): Left/Right arrow keys step to the previous/next row of the table or list the
// view was opened from, and the seller's description is loaded for listing views.

const EDITABLE_TARGET = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
const ARROW_STEP = { ArrowLeft: -1, ArrowRight: 1 };

// One document listener per view. isOpen() says whether this view is the one on top;
// step(delta) moves and returns false when there is nowhere to go.
export function bindArrowNavigation({ isOpen, step }) {
  document.addEventListener('keydown', (event) => {
    const delta = ARROW_STEP[event.key];
    if (!delta || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    if (event.target?.closest?.(EDITABLE_TARGET)) return;
    if (!isOpen()) return;
    event.preventDefault();
    Promise.resolve(step(delta)).catch(() => {});
  });
}

// The dialog is the topmost open modal (a dialog opened over it takes the keys).
export function isTopDialog(dialog) {
  if (!dialog?.open) return false;
  const open = [...document.querySelectorAll('dialog[open]')];
  return open[open.length - 1] === dialog;
}

export function anyDialogOpen() {
  return Boolean(document.querySelector('dialog[open]'));
}

// Next/previous row of a Tabulator table in its current sort and filter, crossing into
// the next or previous page when the row is the last or first one shown. Returns the
// row's data, or null at either end.
export async function stepTableRow(table, isCurrent, delta) {
  if (!table?.getRows) return null;
  let rows = table.getRows('active');
  const index = rows.findIndex((row) => isCurrent(row.getData()));
  if (index < 0) return null;
  let target = rows[index + delta] || null;
  const remote = table.options?.pagination && table.options?.paginationMode === 'remote';
  if (!target && remote) {
    const page = Number(table.getPage?.()) || 1;
    const max = Number(table.getPageMax?.()) || 1;
    const nextPage = page + delta;
    if (nextPage < 1 || nextPage > max) return null;
    await table.setPage(nextPage);
    rows = table.getRows('active');
    target = delta > 0 ? rows[0] : rows[rows.length - 1];
  }
  if (!target) return null;
  if (table.options?.pagination && !remote) await table.setPageToRow?.(target)?.catch?.(() => {});
  table.scrollToRow?.(target, 'nearest', false)?.catch?.(() => {});
  return target.getData();
}

// Next/previous item of a plain list; null at either end.
export function stepListItem(items, isCurrent, delta) {
  const list = Array.isArray(items) ? items : [];
  const index = list.findIndex(isCurrent);
  if (index < 0) return null;
  return list[index + delta] || null;
}

// The seller's description from the resolved detail page, cached per resolve.
const descriptionCache = new Map();

export async function fetchListingDescription(fetchJson, listingId, completedAt = '') {
  const id = String(listingId || '').trim();
  if (!id) return '';
  const key = `${id}@${completedAt || ''}`;
  if (descriptionCache.has(key)) return descriptionCache.get(key);
  const pending = fetchJson(`/api/listings/${encodeURIComponent(id)}/description`)
    .then((payload) => String(payload?.description || ''))
    .catch((error) => {
      descriptionCache.delete(key);
      throw error;
    });
  descriptionCache.set(key, pending);
  return pending;
}
