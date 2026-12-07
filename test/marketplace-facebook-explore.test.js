'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const {
  parseSeedQueries,
  normalizeFacebookArea,
  parseRandomWalksBetweenSeeds,
  cleanExplorerTitle,
  extractRandomWalkCandidates,
  buildFacebookExploreAdapterArgs,
  chooseNextExploreRound,
} = require('../scripts/marketplace-facebook-explorer');
const { parseKeywordTargets, buildMarketplaceKeywordSearchUrl } = require('../scripts/collect-marketplace-homepage');
const { openMarketplaceTaskStore } = require('../scripts/marketplace-task-store');

test('parseSeedQueries splits comma, semicolon, and newline lists and deduplicates case-insensitively', () => {
  assert.deepEqual(
    parseSeedQueries('Pentax 67, nikon fm2; PENTAX 67\nLeica M6'),
    ['Pentax 67', 'nikon fm2', 'Leica M6'],
  );
});

test('normalizeFacebookArea maps known locations and validates raw area slugs', () => {
  assert.equal(normalizeFacebookArea('Vancouver, BC'), 'vancouver');
  assert.equal(normalizeFacebookArea('Ottawa, Ontario'), 'ottawa');
  assert.equal(normalizeFacebookArea('seattle'), 'seattle');
  assert.equal(normalizeFacebookArea(''), '');
  assert.throws(() => normalizeFacebookArea('bad/area?x=1'), /Area must be/);
});

test('parseRandomWalksBetweenSeeds validates bounds and defaults to 1', () => {
  assert.equal(parseRandomWalksBetweenSeeds(''), 1);
  assert.equal(parseRandomWalksBetweenSeeds(0), 0);
  assert.equal(parseRandomWalksBetweenSeeds(3), 3);
  assert.throws(() => parseRandomWalksBetweenSeeds(-1), /between 0 and 20/);
  assert.throws(() => parseRandomWalksBetweenSeeds(25), /between 0 and 20/);
});

test('cleanExplorerTitle and extractRandomWalkCandidates filter noise and prices', () => {
  assert.equal(cleanExplorerTitle('CA$ 925'), '');
  assert.equal(cleanExplorerTitle('Just listed'), '');
  assert.equal(cleanExplorerTitle('Canon EF 70-200mm f/2.8L IS Lens'), 'Canon EF 70-200mm f/2.8L IS Lens');
  assert.deepEqual(
    extractRandomWalkCandidates([
      { title: 'CA$ 500' },
      { title: 'Nikon FM2 Film Camera' },
      { title: 'nikon fm2 film camera' },
      { title: 'Pentax 67 105mm f2.4' },
    ]),
    ['Nikon FM2 Film Camera', 'Pentax 67 105mm f2.4'],
  );
});

test('buildFacebookExploreAdapterArgs + buildMarketplaceKeywordSearchUrl produces area URL without filters', () => {
  const args = buildFacebookExploreAdapterArgs({ query: 'Pentax 67', area: 'seattle', maxItems: 50 });
  const targetsIndex = args.indexOf('--keyword-targets');
  assert.ok(targetsIndex >= 0);
  const targets = parseKeywordTargets(args[targetsIndex + 1]);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].area, 'seattle');
  assert.equal(
    buildMarketplaceKeywordSearchUrl(targets[0]),
    'https://www.facebook.com/marketplace/seattle/search?query=Pentax+67&exact=false',
  );
});

test('chooseNextExploreRound alternates round-robin seeds with random walks from previous titles or bag fallback', () => {
  const seeds = ['Pentax 67', 'Nikon FM2'];

  // Round 1: first seed
  const r1 = chooseNextExploreRound({ seedQueries: seeds, randomWalksBetweenSeeds: 2, state: {}, rng: () => 0 });
  assert.equal(r1.query, 'Pentax 67');
  assert.equal(r1.querySource, 'seed_round_robin');
  assert.equal(r1.nextState.seedIndex, 1);
  assert.equal(r1.nextState.randomWalksRemaining, 2);

  // Round 2: first random walk from collected titles
  const r2 = chooseNextExploreRound({
    seedQueries: seeds,
    randomWalksBetweenSeeds: 2,
    state: { ...r1.nextState, randomWalkCandidates: ['Mamiya 7 II Body', 'Hasselblad 500C/M'] },
    rng: () => 0.6,
  });
  assert.equal(r2.query, 'Hasselblad 500C/M');
  assert.equal(r2.querySource, 'round_random_walk');
  assert.equal(r2.nextState.randomWalksRemaining, 1);

  // Round 3: second random walk falls back to title bag when candidates empty
  const r3 = chooseNextExploreRound({
    seedQueries: seeds,
    randomWalksBetweenSeeds: 2,
    state: { ...r2.nextState, randomWalkCandidates: [] },
    bagKeyword: 'Contax G2 Planar 45mm',
    rng: () => 0,
  });
  assert.equal(r3.query, 'Contax G2 Planar 45mm');
  assert.equal(r3.querySource, 'round_random_walk_bag_fallback');
  assert.equal(r3.nextState.randomWalksRemaining, 0);

  // Round 4: advances to second seed
  const r4 = chooseNextExploreRound({
    seedQueries: seeds,
    randomWalksBetweenSeeds: 2,
    state: r3.nextState,
    rng: () => 0,
  });
  assert.equal(r4.query, 'Nikon FM2');
  assert.equal(r4.querySource, 'seed_round_robin');
  assert.equal(r4.nextState.seedIndex, 0);
  assert.equal(r4.nextState.randomWalksRemaining, 2);
});

test('marketplace-task-store persists facebook_explore seeding, random-walk candidates, and bag fallback across runs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-explore-store-'));
  const dbPath = path.join(dir, 'tasks.db');
  let now = Date.parse('2026-12-07T00:00:00.000Z');
  const projected = [];

  // Seed a search_title_bag table in the same SQLite DB for fallback testing
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE search_title_bag (
      normalized_keyword TEXT PRIMARY KEY,
      keyword TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      times_seen INTEGER NOT NULL DEFAULT 1,
      last_source_keyword TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO search_title_bag (normalized_keyword, keyword, first_seen_at, last_seen_at, times_seen, last_source_keyword)
    VALUES ('leica m6 ttl', 'Leica M6 TTL', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 2, 'seed');
  `);
  rawDb.close();

  const store = await openMarketplaceTaskStore({
    dbPath,
    clock: () => now,
    rng: () => 0,
    scheduleJitterRatio: 0,
    projectTaskResults: async (_client, _task, _worker, observations) => {
      projected.push(observations);
      return { newCount: observations.length, updatedCount: 0, unchangedCount: 0 };
    },
  });

  try {
    await store.createSchedule({
      id: 'fb-exp-1',
      intervalMs: 60_000,
      firstRunAt: new Date(now).toISOString(),
      task: {
        exchangeType: 'task',
        schemaVersion: 'remote-worker-task@1',
        taskId: 'fb-exp-1',
        taskSource: 'marketplace-workflow',
        taskType: 'collect_search_results',
        workerType: 'collector',
        strategy: 'facebook_explore',
        dedupeKey: 'facebook_explore:test',
        entityType: 'workflow_run',
        entityId: 'facebook_explore',
        payload: {
          kind: 'facebook_explore',
          workflowLabel: 'Facebook explore',
          source: 'search',
          query: 'Pentax 67',
          seedQueries: ['Pentax 67', 'Nikon FM2'],
          area: 'vancouver',
          randomWalksBetweenSeeds: 1,
          maxItems: 40,
          adapterArgs: buildFacebookExploreAdapterArgs({ query: 'Pentax 67', area: 'vancouver', maxItems: 40 }),
        },
      },
    });

    const hosts = [{
      profileId: 'fb-1',
      workerId: 'w-1',
      site: 'facebook',
      readiness: 'ready',
      capabilities: [{ workerType: 'collector', strategy: 'facebook_explore' }],
      publicCapabilities: [],
    }];

    // Run 1: JIT claim materializes seed #1 ("Pentax 67") in vancouver
    const run1 = await store.claim({ sessionId: 's-1', worker: { id: 'w-1' }, hosts });
    assert.ok(run1);
    assert.equal(run1.ref.startsWith('FE-'), true);
    assert.equal(run1.task.payload.query, 'Pentax 67');
    assert.equal(run1.task.payload.querySource, 'seed_round_robin');
    assert.equal(run1.task.payload.area, 'vancouver');
    await store.start({ sessionId: 's-1', taskId: run1.task.taskId, leaseId: run1.leaseId });
    await store.sync({ sessionId: 's-1', taskId: run1.task.taskId, leaseId: run1.leaseId });
    await store.finish(
      { sessionId: 's-1', taskId: run1.task.taskId, leaseId: run1.leaseId },
      {
        result: { count: 2, stopReason: 'stable_results' },
        observations: [
          { listingId: '1000001', query: 'Pentax 67', title: 'Mamiya RB67 Pro S Kit', text: 'CA$ 850 | Mamiya RB67 Pro S Kit', rank: 1 },
          { listingId: '1000002', query: 'Pentax 67', title: 'CA$ 400', text: 'CA$ 400', rank: 2 },
        ],
        worker: { worker_id: 'w-1', capabilities_json: '{}' },
      },
    );

    // Run 2: random walk picks cleaned title from Run 1 ("Mamiya RB67 Pro S Kit")
    now += 61_000;
    const run2 = await store.claim({ sessionId: 's-1', worker: { id: 'w-1' }, hosts });
    assert.ok(run2);
    assert.equal(run2.task.payload.query, 'Mamiya RB67 Pro S Kit');
    assert.equal(run2.task.payload.querySource, 'round_random_walk');
    const targets2 = parseKeywordTargets(run2.task.payload.adapterArgs[1]);
    assert.equal(targets2[0].area, 'vancouver');
    await store.start({ sessionId: 's-1', taskId: run2.task.taskId, leaseId: run2.leaseId });
    await store.sync({ sessionId: 's-1', taskId: run2.task.taskId, leaseId: run2.leaseId });
    await store.finish(
      { sessionId: 's-1', taskId: run2.task.taskId, leaseId: run2.leaseId },
      { result: { count: 0, stopReason: 'stable_results' }, observations: [], worker: { worker_id: 'w-1', capabilities_json: '{}' } },
    );

    // Run 3: advances to seed #2 ("Nikon FM2")
    now += 61_000;
    const run3 = await store.claim({ sessionId: 's-1', worker: { id: 'w-1' }, hosts });
    assert.ok(run3);
    assert.equal(run3.task.payload.query, 'Nikon FM2');
    assert.equal(run3.task.payload.querySource, 'seed_round_robin');
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openMarketplaceHomepageDatabase honors explicit sqlite dialect even when MARKETPLACE_DB_DIALECT=postgres', () => {
  const { openMarketplaceHomepageDatabase, closeMarketplaceHomepageDatabase } = require('../scripts/marketplace-homepage-db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-sqlite-override-'));
  const dbPath = path.join(dir, 'scratch.db');
  const prev = process.env.MARKETPLACE_DB_DIALECT;
  process.env.MARKETPLACE_DB_DIALECT = 'postgres';
  try {
    const opened = openMarketplaceHomepageDatabase({ dbPath, dialect: 'sqlite' });
    assert.equal(opened.dialect, 'sqlite');
    assert.equal(typeof opened.db.prepare, 'function');
    closeMarketplaceHomepageDatabase(opened.db);
  } finally {
    if (prev === undefined) delete process.env.MARKETPLACE_DB_DIALECT;
    else process.env.MARKETPLACE_DB_DIALECT = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
