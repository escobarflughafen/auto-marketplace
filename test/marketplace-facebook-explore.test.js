'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseSeedQueries,
  normalizeFacebookArea,
  parseRandomWalksBetweenSeeds,
  cleanExplorerTitle,
  extractRandomWalkCandidates,
  buildFacebookExploreAdapterArgs,
  runExploreCycle,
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

// a fake browser: what each search shows
function fakeSearches(results) {
  const searched = [];
  return {
    searched,
    runRound: async (query) => {
      searched.push(query);
      const found = results[query];
      if (found instanceof Error) throw found;
      return (found || []).map(([listingId, title]) => ({ listingId, title, text: title }));
    },
  };
}

test('one explore run searches every seed, each followed by its random walks, in order', async () => {
  const browser = fakeSearches({
    'Pentax 67': [['1001', 'Mamiya RB67 Pro S Kit'], ['1002', 'CA$ 400']],
    'Mamiya RB67 Pro S Kit': [['1003', 'Mamiya 7 II Body'], ['1001', 'Mamiya RB67 Pro S Kit']],
    'Mamiya 7 II Body': [['1004', 'Hasselblad 500C/M']],
    'Nikon FM2': [['2001', 'Nikon FM2 Black Body']],
    'Nikon FM2 Black Body': [],
  });
  const cycle = await runExploreCycle({
    seedQueries: ['Pentax 67', 'Nikon FM2'], randomWalksBetweenSeeds: 2, runRound: browser.runRound, rng: () => 0,
  });
  // the walk goes on from each search's titles; a search that found nothing ends nothing
  // early but has no titles to walk on, and a title already searched is not searched again
  assert.deepEqual(browser.searched, ['Pentax 67', 'Mamiya RB67 Pro S Kit', 'Mamiya 7 II Body', 'Nikon FM2', 'Nikon FM2 Black Body']);
  assert.equal(cycle.stopReason, 'completed');
  assert.deepEqual(cycle.observations.map((o) => [o.listingId, o.querySource, o.round, o.query]), [
    ['1001', 'seed_round_robin', 1, 'Pentax 67'],
    ['1002', 'seed_round_robin', 1, 'Pentax 67'],
    ['1003', 'round_random_walk', 2, 'Mamiya RB67 Pro S Kit'],
    ['1004', 'round_random_walk', 3, 'Mamiya 7 II Body'],
    ['2001', 'seed_round_robin', 4, 'Nikon FM2'],
  ], 'each listing once, credited to the search that first found it');
  assert.deepEqual(cycle.rounds.map((r) => [r.round, r.querySource, r.count, r.added]), [
    [1, 'seed_round_robin', 2, 2], [2, 'round_random_walk', 2, 1], [3, 'round_random_walk', 1, 1],
    [4, 'seed_round_robin', 1, 1], [5, 'round_random_walk', 0, 0],
  ]);

  const seedsOnly = fakeSearches({ A1234: [['1', 'Some long title']], B1234: [] });
  await runExploreCycle({ seedQueries: ['A1234', 'B1234'], randomWalksBetweenSeeds: 0, runRound: seedsOnly.runRound });
  assert.deepEqual(seedsOnly.searched, ['A1234', 'B1234']);
});

test('a failed search is skipped, a blocked browser ends the run but keeps what it found', async () => {
  const flaky = fakeSearches({ 'Seed one': new Error('Timeout 30000ms exceeded'), 'Seed two': [['3001', 'Leica M6 TTL Body']] });
  const cycle = await runExploreCycle({ seedQueries: ['Seed one', 'Seed two'], randomWalksBetweenSeeds: 0, runRound: flaky.runRound });
  assert.deepEqual(cycle.observations.map((o) => o.listingId), ['3001']);
  assert.match(cycle.rounds[0].error, /Timeout/);

  const signedOut = Object.assign(new Error('Facebook collect stopped: no_results_signed_out'), { collectorStopReason: 'no_results_signed_out' });
  const blocked = fakeSearches({ 'Seed one': [['4001', 'Contax G2 Planar 45mm']], 'Contax G2 Planar 45mm': signedOut, 'Seed two': [['4002', 'x']] });
  const partial = await runExploreCycle({ seedQueries: ['Seed one', 'Seed two'], randomWalksBetweenSeeds: 1, runRound: blocked.runRound });
  assert.equal(partial.blocked, true);
  assert.equal(partial.stopReason, 'no_results_signed_out');
  assert.deepEqual(blocked.searched, ['Seed one', 'Contax G2 Planar 45mm'], 'nothing more is searched once blocked');
  assert.deepEqual(partial.observations.map((o) => o.listingId), ['4001']);

  const blockedFirst = fakeSearches({ 'Seed one': signedOut });
  await assert.rejects(runExploreCycle({ seedQueries: ['Seed one'], runRound: blockedFirst.runRound }), /no_results_signed_out/);
  const allFailed = fakeSearches({ 'Seed one': new Error('net::ERR_CONNECTION_RESET') });
  await assert.rejects(runExploreCycle({ seedQueries: ['Seed one'], runRound: allFailed.runRound }), /ERR_CONNECTION_RESET/);
});

test('an explore run stops at the observation cap', async () => {
  const many = (prefix) => Array.from({ length: 6 }, (_, i) => [`${prefix}${i}`, `Title number ${prefix}${i}`]);
  const browser = fakeSearches({ 'Seed one': many('1'), 'Seed two': many('2') });
  const cycle = await runExploreCycle({ seedQueries: ['Seed one', 'Seed two'], randomWalksBetweenSeeds: 0, runRound: browser.runRound, maxObservations: 4 });
  assert.equal(cycle.observations.length, 4);
  assert.equal(cycle.stopReason, 'observation_cap');
  assert.deepEqual(browser.searched, ['Seed one']);

  // a stopping worker ends the run before its next search
  let stopping = false;
  const stoppable = fakeSearches({ 'Seed one': many('3'), 'Seed two': many('4') });
  const stopped = await runExploreCycle({
    seedQueries: ['Seed one', 'Seed two'], randomWalksBetweenSeeds: 3, rng: () => 0,
    runRound: async (query) => { stopping = true; return stoppable.runRound(query); },
    shouldStop: () => stopping,
  });
  assert.equal(stopped.stopReason, 'stopped');
  assert.deepEqual(stoppable.searched, ['Seed one']);
  assert.equal(stopped.observations.length, 6);
});

test('each scheduled facebook_explore run is a whole new cycle with the full seed list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-explore-store-'));
  const dbPath = path.join(dir, 'tasks.db');
  let now = Date.parse('2026-12-07T00:00:00.000Z');
  const store = await openMarketplaceTaskStore({
    dbPath, clock: () => now, rng: () => 0, scheduleJitterRatio: 0,
    projectTaskResults: async (_client, _task, _worker, observations) => ({ newCount: observations.length }),
  });
  try {
    const payload = {
      kind: 'facebook_explore', workflowLabel: 'Facebook explore', source: 'search', query: 'Pentax 67, Nikon FM2',
      seedQueries: ['Pentax 67', 'Nikon FM2'], area: 'vancouver', randomWalksBetweenSeeds: 2, maxItems: 40,
      adapterArgs: buildFacebookExploreAdapterArgs({ query: 'Pentax 67', area: 'vancouver', maxItems: 40 }),
    };
    await store.createSchedule({
      id: 'fb-exp-1', intervalMs: 60_000, firstRunAt: new Date(now).toISOString(),
      task: {
        exchangeType: 'task', schemaVersion: 'remote-worker-task@1', taskId: 'fb-exp-1', taskSource: 'marketplace-workflow',
        taskType: 'collect_search_results', workerType: 'collector', strategy: 'facebook_explore',
        dedupeKey: 'facebook_explore:test', entityType: 'workflow_run', entityId: 'facebook_explore', payload,
      },
    });
    const hosts = [{
      profileId: 'fb-1', workerId: 'w-1', site: 'facebook', readiness: 'ready',
      capabilities: [{ workerType: 'collector', strategy: 'facebook_explore' }], publicCapabilities: [],
    }];
    for (const cycleNumber of [1, 2]) {
      const run = await store.claim({ sessionId: 's-1', worker: { id: 'w-1' }, hosts });
      assert.ok(run);
      assert.deepEqual(run.task.payload.seedQueries, ['Pentax 67', 'Nikon FM2']);
      assert.equal(run.task.payload.randomWalksBetweenSeeds, 2);
      assert.equal(run.task.payload.cycleNumber, cycleNumber);
      assert.equal(run.task.payload.querySource, undefined, 'the task is not one search of the cycle');
      const lease = { sessionId: 's-1', taskId: run.task.taskId, leaseId: run.leaseId };
      await store.start(lease);
      await store.sync(lease);
      await store.finish(lease, {
        result: { count: 1, stopReason: 'completed' },
        observations: [{ listingId: `100000${cycleNumber}`, query: 'Pentax 67', querySource: 'seed_round_robin', round: 1, title: 'Mamiya RB67' }],
        worker: { worker_id: 'w-1', capabilities_json: '{}' },
      });
      now += 61_000;
    }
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
