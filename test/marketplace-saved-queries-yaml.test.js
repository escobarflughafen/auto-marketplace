const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');

const {
  exportSavedQueriesYaml,
  parseSavedQueriesYaml,
  planSavedQueryDiff,
  planHasChanges,
} = require('../scripts/marketplace-saved-queries-yaml');
const { createServer } = require('../scripts/serve-marketplace-homepage');
const {
  openMarketplaceHomepageDatabase,
  closeMarketplaceHomepageDatabase,
  upsertSavedQuery,
  listSavedQueries,
} = require('../scripts/marketplace-homepage-db');

const PENTAX = {
  id: 'saved-pentax-67',
  label: 'PENTAX 67',
  showInOverview: true,
  query: 'listings | where (title contains "pentax 67" or title contains "pentax 6x7")\nand title !contains "for pentax" and title !contains "#67 kit"',
};
const M6 = { id: 'saved-leica-m6', label: 'Leica M6', showInOverview: false, query: '(title contains "leica") and title contains "m6"' };

test('saved views export as YAML that reads back to the same views, multi-line queries intact', () => {
  const yaml = exportSavedQueriesYaml([PENTAX, M6]);
  assert.match(yaml, /^version: 1$/m);
  assert.match(yaml, /^ {4}query: \|$/m);
  const parsed = parseSavedQueriesYaml(yaml);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.queries, [
    { key: 'saved-pentax-67', label: 'PENTAX 67', pinned: true, query: PENTAX.query },
    { key: 'saved-leica-m6', label: 'Leica M6', pinned: false, query: M6.query },
  ]);
  assert.equal(exportSavedQueriesYaml([]).trim().split('\n').pop(), 'queries: []');
});

test('a document with mistakes names each one by line, and an unrunnable KQL query is one', () => {
  const { queries, errors } = parseSavedQueriesYaml([
    'version: 1',
    'queries:',
    '  - key: Bad Key',
    '    label: x',
    '    query: title contains "x"',
    '  - key: ok-one',
    '    label: One',
    '    query: title contains "one"',
    '  - key: ok-one',
    '    label: Again',
    '    query: title contains "two"',
    '  - key: no-label',
    '    query: title contains "x"',
    '  - key: broken-kql',
    '    label: Broken',
    '    query: listings | where (title contains "a"',
    '  - key: typo',
    '    label: Typo',
    '    pinnd: true',
    '    query: title contains "a"',
    '  - key: pin-word',
    '    label: Pin',
    '    pinned: yes',
    '    query: title contains "a"',
  ].join('\n'));
  assert.deepEqual(queries.map((entry) => entry.key), ['ok-one', 'typo']);
  assert.equal(errors.length, 6, errors.join('\n'));
  assert.match(errors.join('\n'), /Line 3.*key must be/);
  assert.match(errors.join('\n'), /Line 9 \(ok-one\).*used twice/);
  assert.match(errors.join('\n'), /no-label.*needs a label/);
  assert.match(errors.join('\n'), /broken-kql.*closing/);
  assert.match(errors.join('\n'), /unknown field "pinnd"/);
  assert.match(errors.join('\n'), /pin-word.*true or false/);
  assert.match(parseSavedQueriesYaml('version: 1').errors[0], /No "queries:"/);
});

test('the plan lists new, changed and pruned views, and the order only when it moved', () => {
  const existing = [PENTAX, M6, { id: 'saved-nikon-f6', label: 'Nikon F6', showInOverview: true, query: 'title contains "f6"' }];
  const same = parseSavedQueriesYaml(exportSavedQueriesYaml(existing)).queries;
  const unchanged = planSavedQueryDiff(existing, same);
  assert.equal(planHasChanges(unchanged), false);
  assert.deepEqual(unchanged.unchanged, ['saved-pentax-67', 'saved-leica-m6', 'saved-nikon-f6']);

  const edited = [
    { key: 'saved-contax-g', label: 'Contax G', pinned: true, query: 'title contains "contax g"' },
    { key: 'saved-leica-m6', label: 'Leica M6', pinned: true, query: M6.query },
    { key: 'saved-pentax-67', label: 'Pentax 67', pinned: true, query: PENTAX.query },
  ];
  const kept = planSavedQueryDiff(existing, edited);
  assert.deepEqual(kept.create, [{ key: 'saved-contax-g', label: 'Contax G', pinned: true }]);
  assert.deepEqual(kept.update, [
    { key: 'saved-leica-m6', label: 'Leica M6', changes: [{ field: 'pinned', from: false, to: true }] },
    { key: 'saved-pentax-67', label: 'Pentax 67', changes: [{ field: 'label', from: 'PENTAX 67', to: 'Pentax 67' }] },
  ]);
  assert.deepEqual(kept.prune, [], 'a view left out stays unless pruned');
  assert.deepEqual(kept.positions, ['saved-contax-g', 'saved-leica-m6', 'saved-pentax-67', 'saved-nikon-f6']);
  assert.deepEqual(kept.order, {
    from: ['saved-pentax-67', 'saved-leica-m6', 'saved-nikon-f6'],
    to: ['saved-leica-m6', 'saved-pentax-67', 'saved-nikon-f6'],
  });

  const pruned = planSavedQueryDiff(existing, edited, { prune: true });
  assert.deepEqual(pruned.prune, [{ key: 'saved-nikon-f6', label: 'Nikon F6' }]);
  assert.deepEqual(pruned.positions, ['saved-contax-g', 'saved-leica-m6', 'saved-pentax-67']);
});

test('the overview views are checked, then applied: new ones, edits, the tile order and a prune', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-saved-yaml-'));
  const dbPath = path.join(dir, 'marketplace.db');
  const { db } = openMarketplaceHomepageDatabase(dbPath);
  try {
    upsertSavedQuery(db, { ...M6, updatedAt: '2026-12-01T00:00:00.000Z' });
    upsertSavedQuery(db, { ...PENTAX, updatedAt: '2026-12-02T00:00:00.000Z' });
    upsertSavedQuery(db, { id: 'saved-nikon-f6', label: 'Nikon F6', showInOverview: true, query: 'title contains "f6"', updatedAt: '2026-12-03T00:00:00.000Z' });
  } finally {
    closeMarketplaceHomepageDatabase(db);
  }
  const server = createServer({ dbPath, adminToken: 'admin', readOnlyToken: 'reader', workerToken: 'worker', ebayTaskWorker: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const call = async (token, body) => {
    const response = await fetch(`${base}/api/saved-queries/yaml`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  const exported = await call('reader');
  assert.equal(exported.status, 200);
  assert.equal(exported.body.count, 3);
  assert.deepEqual(
    parseSavedQueriesYaml(exported.body.yaml).queries.map((entry) => entry.key),
    ['saved-nikon-f6', 'saved-pentax-67', 'saved-leica-m6'],
    'before any order is set, the newest first, as the tiles were',
  );

  const yaml = exportSavedQueriesYaml([
    { id: 'saved-pentax-67', label: 'PENTAX 67', showInOverview: true, query: PENTAX.query },
    { id: 'saved-contax-g', label: 'Contax G', showInOverview: true, query: 'title contains "contax g"' },
    { id: 'saved-leica-m6', label: 'Leica M6', showInOverview: true, query: M6.query },
  ]);
  assert.equal((await call('reader', { yaml })).status, 403, 'read-only cannot check or apply');

  const checked = await call('admin', { yaml, prune: true });
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.equal(checked.body.dryRun, true);
  assert.deepEqual(checked.body.plan.create.map((item) => item.key), ['saved-contax-g']);
  assert.deepEqual(checked.body.plan.prune.map((item) => item.key), ['saved-nikon-f6']);
  const reread = openMarketplaceHomepageDatabase(dbPath).db;
  assert.equal(listSavedQueries(reread).length, 3, 'a check writes nothing');
  closeMarketplaceHomepageDatabase(reread);

  const bad = await call('admin', { yaml: yaml.replace('title contains "contax g"', 'listings | where nosuch == 1'), dryRun: false });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /saved-contax-g.*Unknown field "nosuch"/);

  const applied = await call('admin', { yaml, prune: true, dryRun: false });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual(applied.body.applied, { created: 1, updated: 1, pruned: 1, reordered: false });

  const after = parseSavedQueriesYaml((await call('reader')).body.yaml).queries;
  assert.deepEqual(after.map((entry) => [entry.key, entry.pinned]), [
    ['saved-pentax-67', true], ['saved-contax-g', true], ['saved-leica-m6', true],
  ], 'the tiles follow the document order, and stay in it');
  const again = await call('admin', { yaml, prune: true });
  assert.equal(planHasChanges(again.body.plan), false, 'applying the same document again changes nothing');

  const swapped = exportSavedQueriesYaml([
    { id: 'saved-leica-m6', label: 'Leica M6', showInOverview: true, query: M6.query },
    { id: 'saved-pentax-67', label: 'PENTAX 67', showInOverview: true, query: PENTAX.query },
  ]);
  const moved = await call('admin', { yaml: swapped, dryRun: false });
  assert.deepEqual(moved.body.applied, { created: 0, updated: 0, pruned: 0, reordered: true }, 'only the order changed');
  assert.deepEqual(
    parseSavedQueriesYaml((await call('reader')).body.yaml).queries.map((entry) => entry.key),
    ['saved-leica-m6', 'saved-pentax-67', 'saved-contax-g'],
    'a view left out of the document keeps its place after the listed ones',
  );

  const summary = await fetch(`${base}/api/summary`, { headers: { authorization: 'Bearer reader' } }).then((r) => r.json());
  assert.deepEqual((summary.savedQueryCards || []).map((card) => card.id), ['saved-leica-m6', 'saved-pentax-67', 'saved-contax-g']);
});
