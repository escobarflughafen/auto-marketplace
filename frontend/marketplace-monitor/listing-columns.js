// The listings table's columns as each viewer likes them: which show, in what order, how
// wide. Kept in this browser (a per-viewer convenience); a missing or broken record means
// the defaults. Columns are named by their field; Title always shows and stays first.

export const COLUMN_PREFS_KEY = 'marketplace.listingColumns.v1';
const LOCKED = new Set(['title']);

// columns: the table's column definitions, in default order; a definition with
// defaultHidden: true starts hidden. saved: { order, hidden, widths } as stored.
// -> { order: [field], hidden: Set(field), widths: { field: px } }
export function normalizeColumnPrefs(columns, saved = null) {
  const known = columns.map((column) => column.field);
  const knownSet = new Set(known);
  const defaults = {
    order: known,
    hidden: new Set(columns.filter((column) => column.defaultHidden).map((column) => column.field)),
    widths: {},
  };
  if (!saved || typeof saved !== 'object') return defaults;
  const savedOrder = Array.isArray(saved.order) ? saved.order.filter((field) => knownSet.has(field)) : [];
  const order = [...new Set(savedOrder)];
  // a column added since this was saved: put it where it sits by default, after its neighbour
  for (const field of known) {
    if (order.includes(field)) continue;
    const before = known.slice(0, known.indexOf(field)).reverse().find((other) => order.includes(other));
    order.splice(before ? order.indexOf(before) + 1 : 0, 0, field);
  }
  for (const field of LOCKED) {
    if (order.includes(field)) order.splice(order.indexOf(field), 1);
    order.unshift(field);
  }
  const savedHidden = Array.isArray(saved.hidden) ? saved.hidden : [];
  const savedFields = new Set(Array.isArray(saved.order) ? saved.order : []);
  const hidden = new Set([
    ...savedHidden.filter((field) => knownSet.has(field) && !LOCKED.has(field)),
    // new columns keep their default visibility
    ...[...defaults.hidden].filter((field) => !savedFields.has(field)),
  ]);
  const widths = {};
  for (const [field, width] of Object.entries(saved.widths || {})) {
    const px = Math.round(Number(width));
    if (knownSet.has(field) && Number.isFinite(px) && px >= 40 && px <= 1200) widths[field] = px;
  }
  return { order, hidden, widths };
}

export function serializeColumnPrefs(prefs) {
  return { order: [...prefs.order], hidden: [...prefs.hidden], widths: { ...prefs.widths } };
}

// The definitions to give the table: in the chosen order, hidden ones marked invisible,
// saved widths applied. On a narrow screen columns drop from the end of the chosen order.
export function applyColumnPrefs(columns, prefs) {
  const byField = new Map(columns.map((column) => [column.field, column]));
  return prefs.order.map((field, index) => {
    const { defaultHidden: _defaultHidden, ...column } = byField.get(field);
    return {
      ...column,
      visible: !prefs.hidden.has(field),
      ...(prefs.widths[field] ? { width: prefs.widths[field] } : {}),
      responsive: LOCKED.has(field) ? 0 : index,
    };
  });
}

export function isLockedColumn(field) {
  return LOCKED.has(field);
}

// Move a column one place up or down the order (Title stays first).
export function moveColumn(prefs, field, step) {
  const order = [...prefs.order];
  const from = order.indexOf(field);
  const to = from + step;
  if (from < 0 || LOCKED.has(field) || to < 0 || to >= order.length || LOCKED.has(order[to])) return prefs;
  [order[from], order[to]] = [order[to], order[from]];
  return { ...prefs, order };
}

export function setColumnShown(prefs, field, shown) {
  if (LOCKED.has(field)) return prefs;
  const hidden = new Set(prefs.hidden);
  if (shown) hidden.delete(field);
  else hidden.add(field);
  return { ...prefs, hidden };
}

export function loadColumnPrefs(columns, storage = globalThis.localStorage) {
  try {
    return normalizeColumnPrefs(columns, JSON.parse(storage?.getItem(COLUMN_PREFS_KEY) || 'null'));
  } catch (_error) {
    return normalizeColumnPrefs(columns, null);
  }
}

export function saveColumnPrefs(prefs, storage = globalThis.localStorage) {
  try { storage?.setItem(COLUMN_PREFS_KEY, JSON.stringify(serializeColumnPrefs(prefs))); } catch (_error) { /* private mode */ }
}

export function clearColumnPrefs(storage = globalThis.localStorage) {
  try { storage?.removeItem(COLUMN_PREFS_KEY); } catch (_error) { /* private mode */ }
}
