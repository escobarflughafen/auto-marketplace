'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { Readable } = require('node:stream');

const {
  formatDuration,
  parseDurationSeconds,
  exportSchedulesYaml,
  parseSchedulesYaml,
  scheduleEntryToApiBody,
  planScheduleDiff,
} = require('../scripts/marketplace-schedules-yaml');
const { openMarketplaceTaskStore } = require('../scripts/marketplace-task-store');
const { createMarketplaceTaskApi } = require('../scripts/marketplace-task-api');

test('formatDuration and parseDurationSeconds round-trip human intervals', () => {
  assert.equal(formatDuration(300_000), '5m');
  assert.equal(formatDuration(14_400_000), '4h');
  assert.equal(formatDuration(86_400_000), '1d');
  assert.equal(formatDuration(604_800_000), '1w');

  assert.equal(parseDurationSeconds('5m'), 300);
  assert.equal(parseDurationSeconds('4h'), 14400);
  assert.equal(parseDurationSeconds('1d'), 86400);
  assert.equal(parseDurationSeconds('1w'), 604800);
  assert.equal(parseDurationSeconds(900), 900);
  assert.equal(parseDurationSeconds('bogus'), null);
});

test('exportSchedulesYaml and parseSchedulesYaml round-trip all schedule kinds including multiline KQL', () => {
  const existing = [
    {
      id: 'fb-explore-mf',
      enabled: true,
      intervalMs: 7_200_000,
      task: {
        strategy: 'facebook_explore',
        payload: {
          seedQueries: ['mamiya', 'pentax 67', 'hasselblad'],
          randomWalksBetweenSeeds: 0,
          area: 'vancouver',
          radiusKm: 65,
          maxItems: 60,
        },
      },
    },
    {
      id: 'rq-fb-latest-100',
      enabled: false,
      intervalMs: 14_400_000,
      task: {
        strategy: 'resolve_query',
        payload: {
          scope: 'unresolved',
          workflowLabel: 'FB newest 100',
          maxItems: 100,
          query: 'listings | where (source == "search" or source == "homepage") and status == "pending" | sort by first_seen_at desc | take 100',
        },
      },
    },
    {
      id: 'fb-home-van',
      enabled: true,
      intervalMs: 21_600_000,
      task: {
        strategy: 'facebook_homepage',
        payload: { area: 'vancouver', maxItems: 60 },
      },
    },
    {
      id: 'ebay-rz67',
      enabled: true,
      intervalMs: 21_600_000,
      task: {
        strategy: 'ebay_search',
        payload: { query: 'mamiya rz67', maxPrice: 1500, maxItems: 50 },
      },
    },
  ];

  const yaml = exportSchedulesYaml(existing);
  assert.match(yaml, /version: 1/);
  assert.match(yaml, /every: 4h/);
  assert.match(yaml, /query: \|/);

  const parsed = parseSchedulesYaml(yaml);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.schedules.length, 4);

  // Round-trip diff should be 100% unchanged!
  const diff = planScheduleDiff(existing, parsed.schedules);
  assert.deepEqual(diff.create, []);
  assert.deepEqual(diff.update, []);
  assert.deepEqual(diff.prune, []);
  assert.equal(diff.unchanged.length, 4);

  // scheduleEntryToApiBody maps resolve_query cleanly
  const rqBody = scheduleEntryToApiBody(parsed.schedules[1]);
  assert.equal(rqBody.kind, 'resolve_query');
  assert.equal(rqBody.marketplace, 'resolve');
  assert.equal(rqBody.operation, 'query');
  assert.equal(rqBody.scope, 'unresolved');
  assert.equal(rqBody.intervalSeconds, 14400);
  assert.equal(rqBody.enabled, false);
});

test('parseSchedulesYaml reports validation errors and planScheduleDiff detects create/update/prune', () => {
  const bad = parseSchedulesYaml(`
version: 1
schedules:
  - key: dup-1
    kind: facebook_search
    every: 1h
    query: pentax 67
  - key: dup-1
    kind: bogus_kind
    every: nope
`);
  assert.ok(bad.errors.some((e) => /duplicate schedule key/i.test(e)));

  const existing = [
    { id: 'keep-me', enabled: true, intervalMs: 3_600_000, task: { strategy: 'goofish_search', payload: { query: 'leica' } } },
    { id: 'remove-me', enabled: true, intervalMs: 3_600_000, task: { strategy: 'goofish_search', payload: { query: 'old' } } },
  ];
  const parsed = parseSchedulesYaml(`
version: 1
schedules:
  - key: keep-me
    kind: goofish_search
    enabled: false
    every: 4h
    query: leica
  - key: brand-new
    kind: resolve_query
    enabled: true
    every: 1d
    scope: recheck
    maxItems: 40
    query: |
      listings | where title contains "rz67"
`);
  assert.deepEqual(parsed.errors, []);
  const diff = planScheduleDiff(existing, parsed.schedules, { prune: true });
  assert.equal(diff.create.length, 1);
  assert.equal(diff.create[0].key, 'brand-new');
  assert.equal(diff.update.length, 1);
  assert.equal(diff.update[0].key, 'keep-me');
  assert.deepEqual(diff.update[0].changes.map((c) => c.field).sort(), ['enabled', 'every']);
  assert.equal(diff.prune.length, 1);
  assert.equal(diff.prune[0].key, 'remove-me');
});

test('GET /api/task-schedules/export and POST /api/task-schedules/import check & apply end-to-end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-yaml-api-'));
  const dbPath = path.join(dir, 'tasks.sqlite');
  const store = await openMarketplaceTaskStore({ dbPath });
  const api = createMarketplaceTaskApi({
    getStore: async () => store,
    readJson: async (req) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    },
    writeJson: (res, status, payload) => {
      res.statusCode = status;
      res.body = payload;
    },
    writeAuthError: (res) => { res.statusCode = 401; },
    buildTask: (id, def) => {
      const { kind, marketplace: _m, operation: _o, id: _id, intervalSeconds: _i, enabled: _e, args, ...rest } = def;
      const payload = { ...(args && typeof args === 'object' ? args : {}), ...rest };
      return {
        taskId: id,
        taskSource: 'operator',
        taskType: kind === 'resolve_query' ? 'resolve_backlog_listing' : 'collect_search_results',
        workerType: kind === 'resolve_query' ? 'resolver' : 'collector',
        strategy: kind,
        payload,
      };
    },
  });

  async function callApi(method, urlPath, body) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    const res = {
      statusCode: 0,
      headers: {},
      body: null,
      writeHead(code, hdrs) { this.statusCode = code; this.headers = hdrs || {}; },
      end(data) { this.rawBody = data; },
    };
    const handled = await api(req, res, new URL(`http://localhost${urlPath}`), { role: 'operator', canWrite: true });
    assert.equal(handled, true);
    return res;
  }

  try {
    // 1. Seed one schedule via API
    const created = await callApi('POST', '/api/task-schedules', {
      id: 'fb-home-van',
      kind: 'facebook_homepage',
      intervalSeconds: 21600,
      args: { area: 'vancouver', maxItems: 60 },
    });
    assert.equal(created.statusCode, 201);

    // 2. Export as JSON & raw YAML
    const expJson = await callApi('GET', '/api/task-schedules/export');
    assert.equal(expJson.statusCode, 200);
    assert.equal(expJson.body.count, 1);
    assert.match(expJson.body.yaml, /key: fb-home-van/);

    const expRaw = await callApi('GET', '/api/task-schedules/export?format=yaml');
    assert.equal(expRaw.statusCode, 200);
    assert.match(expRaw.rawBody, /key: fb-home-van/);

    // 3. Dry-run check with an update + a new resolve_query schedule
    const nextYaml = [
      'version: 1',
      'schedules:',
      '  - key: fb-home-van',
      '    kind: facebook_homepage',
      '    enabled: false',
      '    every: 4h',
      '    area: vancouver',
      '    maxItems: 40',
      '  - key: rq-fb-100',
      '    kind: resolve_query',
      '    enabled: true',
      '    every: 4h',
      '    scope: unresolved',
      '    maxItems: 100',
      '    query: |',
      '      listings | where status == "pending" | take 100',
      '',
    ].join('\n');

    const checkRes = await callApi('POST', '/api/task-schedules/import', { yaml: nextYaml, dryRun: true });
    assert.equal(checkRes.statusCode, 200);
    assert.equal(checkRes.body.ok, true);
    assert.equal(checkRes.body.dryRun, true);
    assert.equal(checkRes.body.plan.create.length, 1);
    assert.equal(checkRes.body.plan.update.length, 1);

    // Dry-run must NOT mutate the store
    assert.equal((await store.list()).schedules.length, 1);

    // 4. Apply the checked YAML
    const applyRes = await callApi('POST', '/api/task-schedules/import', { yaml: nextYaml, dryRun: false });
    assert.equal(applyRes.statusCode, 200);
    assert.equal(applyRes.body.ok, true);
    assert.deepEqual(applyRes.body.applied, { created: 1, updated: 1, pruned: 0 });

    const { schedules: after } = await store.list();
    assert.equal(after.length, 2);
    const home = after.find((s) => s.id === 'fb-home-van');
    const rq = after.find((s) => s.id === 'rq-fb-100');
    assert.equal(home.enabled, false);
    assert.equal(home.intervalMs, 14_400_000);
    assert.equal(rq.task.strategy, 'resolve_query');
    assert.equal(rq.task.payload.maxItems, 100);

    // 5. Re-checking the same YAML now reports 0 changes
    const recheck = await callApi('POST', '/api/task-schedules/import', { yaml: nextYaml, dryRun: true });
    assert.equal(recheck.body.plan.create.length, 0);
    assert.equal(recheck.body.plan.update.length, 0);
    assert.equal(recheck.body.plan.unchanged.length, 2);

    // 6. Prune removes omitted schedule
    const pruneYaml = 'version: 1\nschedules:\n  - key: rq-fb-100\n    kind: resolve_query\n    enabled: true\n    every: 4h\n    scope: unresolved\n    maxItems: 100\n    query: |\n      listings | where status == "pending" | take 100\n';
    const pruneRes = await callApi('POST', '/api/task-schedules/import', { yaml: pruneYaml, dryRun: false, prune: true });
    assert.equal(pruneRes.statusCode, 200);
    assert.deepEqual(pruneRes.body.applied, { created: 0, updated: 0, pruned: 1 });
    assert.equal((await store.list()).schedules.length, 1);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
