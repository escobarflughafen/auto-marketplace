const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { createMarketplaceBrowserHost } = require('../scripts/marketplace-browser-host');
const { createMarketplaceTaskBrowser } = require('../scripts/marketplace-browser-jobs');
const { browserProfileId } = require('../scripts/marketplace-task-profile');

const search = { kind: 'collect_search_results', args: ['--query', 'camera'] };
const successfulSearch = { cycleSummary: { collectionStats: { stopReason: 'max_items' } } };

function defer() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}

function setup(t, options = {}) {
  const launches = [];
  const closes = [];
  const profile = '/profiles/test-browser-host';
  const host = createMarketplaceTaskBrowser({
    profile,
    profileInUse: () => false,
    parseArgs: (args) => args,
    runTask: async () => successfulSearch,
    launch: async (settings) => {
      const number = launches.push(settings);
      return {
        context: { number },
        close: async () => closes.push(number),
        describe: () => ({ egressStats: { allowed: number } }),
      };
    },
    ...options,
  });
  t.after(() => host.close());
  return { host, launches, closes, profile };
}

test('host launches lazily, reports health, and stops after being idle', async (t) => {
  const { host, launches, closes, profile } = setup(t, { idleMs: 5, now: () => 0 });
  assert.deepEqual(host.health(), {
    profileId: browserProfileId(profile), site: 'goofish', state: 'stopped', jobs: 0,
    launchedAt: null, lastJobAt: null, lastError: null, egressStats: null, operatorReleasedAt: null,
  });
  assert.equal(launches.length, 0);
  assert.deepEqual(await host.run(search), successfulSearch);
  assert.equal(launches[0].userDataDir, profile);
  assert.equal(launches[0].launchOptions.acceptDownloads, false);
  assert.equal(host.health().state, 'idle');
  assert.equal(host.health().jobs, 1);
  assert.equal(host.health().lastJobAt, '1970-01-01T00:00:00.000Z');
  assert.deepEqual(host.health().egressStats, { allowed: 1 });
  await delay(20);
  assert.deepEqual(closes, [1]);
  assert.equal(host.health().state, 'stopped');
  assert.equal(host.health().launchedAt, null);
});

test('host recycles between jobs at the job and age limits', async (t) => {
  let time = 0;
  const { host, launches, closes } = setup(t, { maxJobs: 2, maxAgeMs: 50, now: () => time });
  await host.run(search);
  await host.run(search);
  assert.equal(launches.length, 1);
  await host.run(search);
  assert.deepEqual(closes, [1]);
  time = 50;
  await host.run(search);
  assert.deepEqual(closes, [1, 2]);
  assert.equal(launches.length, 3);
  assert.equal(host.health().jobs, 4);
});

test('host holds new jobs while paused and finishes its active job', async (t) => {
  const started = defer();
  const finish = defer();
  let runs = 0;
  const { host, closes } = setup(t, {
    idleMs: 5,
    runTask: async () => {
      if (++runs === 1) {
        started.resolve();
        await finish.promise;
      }
      return successfulSearch;
    },
  });
  const first = host.run(search);
  await started.promise;
  host.pause();
  assert.equal(host.health().state, 'busy');
  finish.resolve();
  await first;
  assert.equal(host.health().state, 'paused');
  const next = host.run(search);
  await delay(20);
  assert.equal(runs, 1);
  assert.deepEqual(closes, []);
  host.resume();
  await next;
  assert.equal(runs, 2);
  assert.equal(host.health().state, 'idle');
});

test('operator stops keep the browser open and browser crashes release it', async (t) => {
  let failure;
  const { host, closes, launches } = setup(t, {
    maxJobs: 1,
    runTask: async () => {
      if (failure instanceof Error) throw failure;
      return { cycleSummary: { collectionStats: { stopReason: failure } } };
    },
  });
  for (const reason of ['challenge', 'access_blocked', 'auth_required', 'no_results_signed_out']) {
    failure = reason;
    await assert.rejects(host.run(search), { collectorStopReason: reason });
    assert.equal(host.health().state, 'idle');
    assert.equal(host.health().lastError.code, reason);
  }
  assert.equal(launches.length, 1, 'recycling preserves the operator page');
  failure = Object.assign(new Error('Verification needed'), { stopsRun: true });
  await assert.rejects(host.run(search), /Verification needed/);
  assert.deepEqual(closes, []);
  failure = Object.assign(new Error('Browser crashed during verification'), { stopsRun: true, collectorStopReason: 'challenge,browser_crashed' });
  await assert.rejects(host.run(search), /Browser crashed/);
  assert.deepEqual(closes, [1]);
  assert.equal(host.health().state, 'stopped');
  failure = new Error('Ordinary task failure');
  await assert.rejects(host.run(search), /Ordinary task failure/);
  assert.deepEqual(closes, [1, 2]);
  assert.ok(host.health().lastJobAt);
});

test('host rejects unsafe and unrelated listing URLs before launching Chromium', async (t) => {
  const { host, launches } = setup(t);
  for (const href of ['file:///tmp/page', 'http://127.0.0.1/item', 'https://example.com/item', 'https://www.facebook.com/marketplace/']) {
    await assert.rejects(host.run({ kind: 'resolve_backlog_listing', listing: { href } }), { code: 'DETAIL_INACCESSIBLE' });
  }
  await assert.rejects(host.run({ kind: 'other' }), /Unsupported marketplace browser job/);
  assert.equal(launches.length, 0);
});

test('closing a paused host rejects held work without opening Chrome', async (t) => {
  const { host, launches } = setup(t);
  host.pause();
  const running = assert.rejects(host.run(search), /Browser host is closed/);
  await host.close();
  await running;
  assert.equal(host.health().state, 'stopped');
  assert.equal(launches.length, 0);
});


test('the same browser host runs prepared jobs without site-specific launch logic', async (t) => {
  const profile = '/profiles/unified-browser-host';
  let launches = 0;
  const context = {};
  const host = createMarketplaceBrowserHost({
    profile,
    profileInUse: () => false,
    prepareJob: ({ kind, marketplace }) => (activeContext) => {
      assert.equal(activeContext, context);
      return { kind, marketplace };
    },
    launch: async (options) => {
      launches++;
      assert.equal(options.userDataDir, profile);
      return { context, close: async () => {} };
    },
  });
  t.after(() => host.close());
  const job = { kind: 'collect_search_results' };
  assert.equal((await host.run({ ...job, marketplace: 'goofish' })).marketplace, 'goofish');
  assert.equal((await host.run({ ...job, marketplace: 'facebook' })).marketplace, 'facebook');
  assert.equal(launches, 1);
});
