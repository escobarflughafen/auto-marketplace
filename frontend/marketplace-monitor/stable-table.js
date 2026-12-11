// Refreshing a Tabulator table without the page jumping.
//
// A poll used to replace every row (replaceData, or setPage for a remote page): the rows were
// rebuilt even when nothing had changed, hover and text selection were lost, and the table could
// collapse for a frame while the new page loaded. Here only the rows that changed are touched,
// new rows are slotted in where they belong, and when rows are added or removed above what the
// reader is looking at the page scrolls by the same amount, so the row they were reading stays put.

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function scrollHolder(element) {
  const holder = element?.querySelector?.('.tabulator-tableholder');
  return holder && holder.scrollHeight > holder.clientHeight + 1 ? holder : null;
}

// The first row the reader can see, and where it is, so it can be put back in the same place.
function captureAnchor(element, keyOf) {
  if (!element?.getBoundingClientRect) return null;
  const holder = scrollHolder(element);
  const viewTop = holder ? holder.getBoundingClientRect().top : 0;
  // the top of the table is in view: rows arriving at the top are expected to push the rest down
  if (!holder && element.getBoundingClientRect().top >= 0) return null;
  if (holder && holder.scrollTop <= 0) return null;
  for (const rowEl of element.querySelectorAll('.tabulator-row')) {
    const rect = rowEl.getBoundingClientRect();
    if (rect.bottom > viewTop) {
      const key = keyOf(rowEl);
      return key == null ? null : { key, top: rect.top, holder };
    }
  }
  return null;
}

function restoreAnchor(anchor, findRowEl) {
  if (!anchor) return;
  const rowEl = findRowEl(anchor.key);
  if (!rowEl) return;
  const delta = rowEl.getBoundingClientRect().top - anchor.top;
  if (Math.abs(delta) < 1) return;
  if (anchor.holder) anchor.holder.scrollTop += delta;
  else window.scrollBy(0, delta);
}

// Make the table's rows equal `rows` (in order), touching only what changed.
// Returns false when it could not (rows moved around): the caller reloads the page instead.
export async function patchRows(table, rows, { key = 'id' } = {}) {
  const current = table.getRows('active');
  const byKey = new Map(current.map((row) => [row.getData()?.[key], row]));
  const wanted = new Set(rows.map((row) => row[key]));
  if (wanted.size !== rows.length || byKey.size !== current.length) return false;   // duplicate keys
  // existing rows that stay must already be in the right order relative to each other
  const kept = current.map((row) => row.getData()[key]).filter((id) => wanted.has(id));
  const keptWanted = rows.map((row) => row[key]).filter((id) => byKey.has(id));
  if (!same(kept, keptWanted)) return false;

  for (const row of current) if (!wanted.has(row.getData()[key])) await row.delete();
  let previous = null;
  for (const data of rows) {
    const existing = byKey.get(data[key]);
    if (existing) {
      const old = existing.getData();
      if (!same(old, data)) {
        // update() merges: clear fields the new data no longer has
        const cleared = Object.fromEntries(Object.keys(old).filter((name) => !(name in data)).map((name) => [name, undefined]));
        await existing.update({ ...cleared, ...data });
      }
      previous = existing;
    } else {
      const next = rows.slice(rows.indexOf(data) + 1).map((row) => byKey.get(row[key])).find(Boolean);
      previous = previous
        ? await table.addRow(data, false, previous)
        : await table.addRow(data, true, next);   // before the first kept row, or on top
    }
  }
  return same(table.getRows('active').map((row) => row.getData()[key]), rows.map((row) => row[key]));
}

function rowElementFinder(table, key) {
  return (value) => table.getRows('active').find((row) => row.getData()?.[key] === value)?.getElement() || null;
}
function rowKeyReader(table, key) {
  return (rowEl) => table.getRows('active').find((row) => row.getElement() === rowEl)?.getData()?.[key];
}

// Hold the table at its height while its rows are swapped, so the page below does not jump up.
async function holdingHeight(element, work) {
  const previous = element.style.minHeight;
  element.style.minHeight = `${element.offsetHeight}px`;
  try {
    return await work();
  } finally {
    element.style.minHeight = previous;
  }
}

// A table that holds its own data (not paged by the server).
export async function refreshLocalRows(table, element, rows, { key = 'id' } = {}) {
  const anchor = captureAnchor(element, rowKeyReader(table, key));
  const winX = window.scrollX;
  const holder = element?.querySelector?.('.tabulator-tableholder');
  const left = holder?.scrollLeft || 0;
  const patched = await patchRows(table, rows, { key }).catch(() => false);
  if (!patched) await holdingHeight(element, () => Promise.resolve(table.replaceData(rows)));
  if (holder) holder.scrollLeft = left;
  if (window.scrollX !== winX) window.scrollTo(winX, window.scrollY);
  restoreAnchor(anchor, rowElementFinder(table, key));
}

// A table paged by the server (paginationMode 'remote'): fetch the page in view with the
// table's own request function and patch it in. `request(url, config, params)` returns
// { data, last_page, last_row }, as for ajaxRequestFunc.
export async function refreshRemotePage(table, element, request, { key = 'id' } = {}) {
  const page = table.getPage() || 1;
  const sort = (table.getSorters?.() || []).map(({ field, dir }) => ({ field, dir }));
  const payload = await request(null, {}, { page, size: table.getPageSize(), sort });
  if (!payload || !Array.isArray(payload.data)) return;
  const anchor = captureAnchor(element, rowKeyReader(table, key));
  const pager = table.modules?.page;
  if (pager && Number(payload.last_page) >= page) {
    pager.remoteRowCountEstimate = payload.last_row ?? pager.remoteRowCountEstimate;
    pager.max = Math.max(1, Number(payload.last_page) || 1);
  }
  const patched = Number(payload.last_page) >= page
    && await patchRows(table, payload.data, { key }).catch(() => false);
  if (patched) {
    pager?._setPageButtons?.();
    pager?._setPageCounter?.();
  } else {
    const winY = window.scrollY;
    await holdingHeight(element, () => Promise.resolve(table.setPage(page)).catch(() => {}));
    if (!anchor && window.scrollY !== winY) window.scrollTo(window.scrollX, winY);
  }
  restoreAnchor(anchor, rowElementFinder(table, key));
}

// Lists drawn from HTML strings (one string per item, keyed): replace only the items whose
// HTML changed, keep the rest (and their focus, hover and selection), and keep the order.
export function patchKeyedHtml(container, items, { attr = 'data-key' } = {}) {
  const existing = new Map();
  for (const child of [...container.children]) {
    const key = child.getAttribute(attr);
    if (key == null || existing.has(key)) child.remove();
    else existing.set(key, child);
  }
  const wanted = new Set(items.map((item) => item.key));
  for (const [key, child] of existing) if (!wanted.has(key)) { child.remove(); existing.delete(key); }
  let cursor = container.firstElementChild;
  for (const { key, html } of items) {
    let node = existing.get(key);
    if (!node || node.__html !== html) {
      const template = document.createElement('template');
      template.innerHTML = html.trim();
      const fresh = template.content.firstElementChild;
      fresh.setAttribute(attr, key);
      fresh.__html = html;
      if (node) {
        // keep keyboard focus on the same control when its row is redrawn
        const focused = node.contains(document.activeElement) ? document.activeElement : null;
        const focusSel = focused?.getAttribute('data-focus-key');
        node.replaceWith(fresh);
        if (focusSel) fresh.querySelector(`[data-focus-key="${CSS.escape(focusSel)}"]`)?.focus({ preventScroll: true });
        if (cursor === node) cursor = fresh;
      }
      node = fresh;
    }
    if (node !== cursor) container.insertBefore(node, cursor);
    else cursor = cursor.nextElementSibling;
  }
}
