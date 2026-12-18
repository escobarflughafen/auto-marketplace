const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');

const { createServer } = require('../scripts/serve-marketplace-homepage');
const { openMarketplaceHomepageDatabase, closeMarketplaceHomepageDatabase, upsertHomepageListing } = require('../scripts/marketplace-homepage-db');

// A schedule edit is checked before it is saved (PATCH with dryRun: what changes, what is wrong,
// what it would cover), and a task that could not run is refused wherever it is saved.
test('a schedule edit is checked first: its changes, its facts, and a query that cannot run refused', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-edit-check-'));
  const dbPath = path.join(dir, 'marketplace.db');
  const { db } = openMarketplaceHomepageDatabase(dbPath);
  try {
    for (const [id, title, keyword] of [['5001', 'Pentax 67 body', 'pentax 67'], ['5002', 'Pentax 67 105mm lens', 'pentax 67'], ['5003', 'Mamiya 7 80mm', 'mamiya 7']]) {
      upsertHomepageListing(db, { listingId: id, href: `https://www.facebook.com/marketplace/item/${id}/`, title, text: `CA$ 900 | ${title} | Vancouver, BC`, rank: 1, source: 'search' }, { source: 'search', sourceKeyword: keyword });
    }
  } finally {
    closeMarketplaceHomepageDatabase(db);
  }
  const server = createServer({ dbPath, adminToken: 'admin', readOnlyToken: 'reader', workerToken: 'worker', ebayTaskWorker: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body) => {
    const response = await fetch(base + route, { method, headers: { authorization: 'Bearer admin', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const resolveBody = { kind: 'resolve_query', marketplace: 'resolve', operation: 'query', query: 'listings | where title contains "pentax"', scope: 'unresolved', maxItems: 40, label: 'Pentax backlog', intervalSeconds: 14400 };

  const created = await call('POST', '/api/task-schedules', { id: 'rq-pentax', ...resolveBody });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const stored = (await call('GET', '/api/task-schedules')).body.schedules.find((s) => s.id === 'rq-pentax');
  assert.equal(stored.task.payload.workflowLabel, 'Pentax backlog');

  // the check: field by field, and what the new query covers; nothing saved
  const checked = await call('PATCH', '/api/task-schedules/rq-pentax', { ...resolveBody, query: 'listings | where title contains "pentax 67"', intervalSeconds: 86400, dryRun: true });
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.equal(checked.body.ok, true);
  assert.deepEqual(checked.body.changes, [
    { field: 'every', from: '4h', to: '1d' },
    { field: 'query', from: 'listings | where title contains "pentax"', to: 'listings | where title contains "pentax 67"' },
  ]);
  assert.match(checked.body.facts.join(' '), /The query matches 2 listings\. A run now would resolve 2 not yet resolved \(up to 40 a run\)\./);
  let schedules = (await call('GET', '/api/task-schedules')).body.schedules;
  assert.equal(schedules.find((s) => s.id === 'rq-pentax').task.payload.query, 'listings | where title contains "pentax"', 'a check saves nothing');

  // a query that cannot run: shown by the check, refused by the save
  const broken = { ...resolveBody, query: 'listings | where nosuch == 1' };
  const badCheck = await call('PATCH', '/api/task-schedules/rq-pentax', { ...broken, dryRun: true });
  assert.equal(badCheck.body.ok, false);
  assert.match(badCheck.body.errors[0], /Unknown field "nosuch"/);
  const badSave = await call('PATCH', '/api/task-schedules/rq-pentax', broken);
  assert.equal(badSave.status, 400);
  assert.match(badSave.body.error, /Unknown field "nosuch"/);
  assert.equal((await call('POST', '/api/task-schedules', { id: 'rq-broken', ...broken })).status, 400, 'nor made');
  assert.equal((await call('POST', '/api/tasks', { ...broken, intervalSeconds: undefined })).status, 400, 'nor queued');
  const yaml = 'version: 1\nschedules:\n  - key: rq-yaml\n    kind: resolve_query\n    every: 4h\n    scope: unresolved\n    query: "listings | where nosuch == 1"\n';
  const yamlCheck = await call('POST', '/api/task-schedules/import', { yaml, dryRun: true });
  assert.equal(yamlCheck.status, 400);
  assert.match(yamlCheck.body.error, /rq-yaml.*Unknown field "nosuch"/);

  // the save keeps the label, and the new query
  const saved = await call('PATCH', '/api/task-schedules/rq-pentax', { ...resolveBody, query: 'listings | where title contains "pentax 67"' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  schedules = (await call('GET', '/api/task-schedules')).body.schedules;
  const pentax = schedules.find((s) => s.id === 'rq-pentax');
  assert.equal(pentax.task.payload.query, 'listings | where title contains "pentax 67"');
  assert.equal(pentax.task.payload.workflowLabel, 'Pentax backlog');

  // a search: what its keywords have collected so far
  await call('POST', '/api/task-schedules', { id: 'fe-1', kind: 'facebook_explore', marketplace: 'facebook', operation: 'explore', query: 'pentax 67, mamiya 7', intervalSeconds: 3600 });
  const explore = await call('PATCH', '/api/task-schedules/fe-1', { kind: 'facebook_explore', marketplace: 'facebook', operation: 'explore', query: 'pentax 67, mamiya 7', intervalSeconds: 7200, dryRun: true });
  assert.deepEqual(explore.body.changes, [{ field: 'every', from: '1h', to: '2h' }]);
  assert.deepEqual(explore.body.facts, ['"pentax 67": 2 collected listings mention it so far.', '"mamiya 7": 1 collected listing mentions it so far.']);
  // a default the schedule never stored (the Facebook area) is not a change
  assert.equal(explore.body.changes.some((change) => change.field === 'area'), false);

  // a keyword with quotes or a trailing backslash is counted as written, not pasted into the query
  await call('POST', '/api/task-schedules', { id: 'fs-odd', kind: 'facebook_search', marketplace: 'facebook', operation: 'search', query: 'pentax "67', intervalSeconds: 3600 });
  const odd = await call('PATCH', '/api/task-schedules/fs-odd', { kind: 'facebook_search', marketplace: 'facebook', operation: 'search', query: 'mamiya 7\\', intervalSeconds: 3600, dryRun: true });
  assert.equal(odd.status, 200, JSON.stringify(odd.body));
  assert.deepEqual(odd.body.facts, ['"mamiya 7\\": 0 collected listings mention it so far.']);

  // no query (Resolve filtered on the Listings page, nothing typed) covers every listing
  const everything = await call('POST', '/api/task-schedules', { id: 'rq-all', kind: 'resolve_query', marketplace: 'resolve', operation: 'query', query: '', scope: 'unresolved', maxItems: 10, label: 'Resolve filtered (10)', intervalSeconds: 3600 });
  assert.equal(everything.status, 201, JSON.stringify(everything.body));
  const allCheck = await call('PATCH', '/api/task-schedules/rq-all', { kind: 'resolve_query', marketplace: 'resolve', operation: 'query', query: '', scope: 'unresolved', maxItems: 20, intervalSeconds: 3600, dryRun: true });
  assert.equal(allCheck.body.ok, true, JSON.stringify(allCheck.body));
  assert.match(allCheck.body.facts[0], /No query: it covers every listing \(3 listings\)/);

  // the watchlist scope needs no query
  const watch = await call('POST', '/api/task-schedules', { id: 'wl', kind: 'resolve_query', marketplace: 'resolve', operation: 'query', scope: 'watchlist', maxItems: 20, intervalSeconds: 900 });
  assert.equal(watch.status, 201, JSON.stringify(watch.body));
  const watchCheck = await call('PATCH', '/api/task-schedules/wl', { kind: 'resolve_query', marketplace: 'resolve', operation: 'query', scope: 'watchlist', maxItems: 10, intervalSeconds: 900, dryRun: true });
  assert.equal(watchCheck.body.ok, true);
  assert.match(watchCheck.body.facts[0], /0 watched listings, 0 due for a check now \(up to 10 a round\)/);
});
