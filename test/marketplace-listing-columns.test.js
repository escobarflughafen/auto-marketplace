const assert = require('node:assert/strict');
const test = require('node:test');

const load = () => import('../frontend/marketplace-monitor/listing-columns.js');
const COLUMNS = [
  { field: 'title', title: 'Title' },
  { field: 'price', title: 'Price' },
  { field: 'status', title: 'Status' },
  { field: 'seller', title: 'Seller' },
  { field: 'location', title: 'Location', defaultHidden: true },
];

test('no saved choice means the default order with the extra columns off', async () => {
  const { normalizeColumnPrefs, applyColumnPrefs } = await load();
  const prefs = normalizeColumnPrefs(COLUMNS, null);
  assert.deepEqual(prefs.order, ['title', 'price', 'status', 'seller', 'location']);
  const applied = applyColumnPrefs(COLUMNS, prefs);
  assert.deepEqual(applied.map((column) => [column.field, column.visible]), [['title', true], ['price', true], ['status', true], ['seller', true], ['location', false]]);
  assert.equal('defaultHidden' in applied[4], false, 'the table is not handed the private flag');
});

test('a saved choice keeps its order, hidden columns and widths; Title stays first and shown', async () => {
  const { normalizeColumnPrefs, applyColumnPrefs } = await load();
  const prefs = normalizeColumnPrefs(COLUMNS, {
    order: ['seller', 'title', 'location', 'price', 'status', 'gone'],
    hidden: ['title', 'status', 'gone'],
    widths: { price: 120, seller: 5, gone: 90 },
  });
  assert.deepEqual(prefs.order, ['title', 'seller', 'location', 'price', 'status']);
  assert.deepEqual([...prefs.hidden], ['status']);
  assert.deepEqual(prefs.widths, { price: 120 }, 'unknown columns and silly widths are dropped');
  const applied = applyColumnPrefs(COLUMNS, prefs);
  assert.equal(applied.find((column) => column.field === 'price').width, 120);
  assert.deepEqual(applied.map((column) => column.responsive), [0, 1, 2, 3, 4], 'narrow screens drop columns from the end of the chosen order');
});

test('a column added after the choice was saved appears next to its neighbour, with its default visibility', async () => {
  const { normalizeColumnPrefs } = await load();
  const prefs = normalizeColumnPrefs(COLUMNS, { order: ['title', 'status', 'price'], hidden: [] });
  assert.deepEqual(prefs.order, ['title', 'status', 'seller', 'location', 'price'], 'seller follows status, as by default');
  assert.deepEqual([...prefs.hidden], ['location']);
});

test('moving and hiding columns, and keeping them in the browser', async () => {
  const { normalizeColumnPrefs, moveColumn, setColumnShown, saveColumnPrefs, loadColumnPrefs, clearColumnPrefs } = await load();
  let prefs = normalizeColumnPrefs(COLUMNS, null);
  prefs = moveColumn(prefs, 'status', -1);
  assert.deepEqual(prefs.order.slice(0, 3), ['title', 'status', 'price']);
  assert.equal(moveColumn(prefs, 'status', -1), prefs, 'nothing goes before Title');
  assert.equal(moveColumn(prefs, 'title', 1), prefs, 'Title does not move');
  prefs = setColumnShown(prefs, 'location', true);
  prefs = setColumnShown(prefs, 'seller', false);
  assert.equal(setColumnShown(prefs, 'title', false), prefs);

  const memory = new Map();
  const storage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v), removeItem: (k) => memory.delete(k) };
  saveColumnPrefs(prefs, storage);
  const again = loadColumnPrefs(COLUMNS, storage);
  assert.deepEqual(again.order, prefs.order);
  assert.deepEqual([...again.hidden], ['seller']);
  clearColumnPrefs(storage);
  assert.deepEqual(loadColumnPrefs(COLUMNS, storage).order, ['title', 'price', 'status', 'seller', 'location']);
  const broken = { getItem: () => { throw new Error('blocked'); } };
  assert.deepEqual(loadColumnPrefs(COLUMNS, broken).order.length, 5, 'blocked storage means the defaults');
});
