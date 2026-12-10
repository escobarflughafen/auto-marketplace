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

test('a resolve that fails keeps the page it ended on: address, title and a small screenshot', async () => {
  const { resolveListing } = require('../scripts/marketplace-browser-host');
  const shots = [];
  const page = {
    isClosed: () => false,
    url: () => 'https://www.facebook.com/marketplace/toronto/',
    title: async () => 'Marketplace',
    screenshot: async (options) => { shots.push(options); return Buffer.from([0xff, 0xd8, 0xff, 0xd9]); },
    close: async () => {},
  };
  const context = { pages: () => [page], newPage: async () => page };
  const capture = async () => {
    throw Object.assign(new Error('Listing details are not accessible: Facebook showed /marketplace/toronto/ instead of the listing'), { code: 'DETAIL_INACCESSIBLE' });
  };
  const error = await resolveListing(context, { href: 'https://www.facebook.com/marketplace/item/1/' }, capture).catch((caught) => caught);
  assert.equal(error.code, 'DETAIL_INACCESSIBLE');
  assert.equal(error.evidence.finalUrl, 'https://www.facebook.com/marketplace/toronto/');
  assert.equal(error.evidence.pageTitle, 'Marketplace');
  assert.equal(error.evidence.screenshot.data, Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'));
  assert.equal(shots[0].quality, 40, 'small');

  // a page that has gone leaves no evidence, and the error is unchanged
  page.isClosed = () => true;
  const bare = await resolveListing(context, { href: 'https://www.facebook.com/marketplace/item/1/' }, capture).catch((caught) => caught);
  assert.equal(bare.evidence, null);
  assert.equal(bare.code, 'DETAIL_INACCESSIBLE');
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

test('a Goofish host runs a public Facebook search with the Facebook collector', async (t) => {
  const ran = [];
  const { host } = setup(t, {
    runTask: async () => { ran.push('goofish'); return successfulSearch; },
    collectors: {
      facebook: {
        parseArgs: (args) => args,
        runTask: async (_context, args) => {
          ran.push(['facebook', args]);
          return { cycleSummary: { collectionStats: { stopReason: args.includes('wall') ? 'auth_required' : 'max_items' } } };
        },
      },
    },
  });
  assert.deepEqual(await host.run({ ...search, site: 'facebook' }), successfulSearch);
  await host.run(search);
  assert.deepEqual(ran, [['facebook', search.args], 'goofish']);
  // a sign-in wall on Facebook stops the job and names the site
  await assert.rejects(host.run({ kind: 'collect_search_results', site: 'facebook', args: ['wall'] }),
    (error) => /Facebook Marketplace collect stopped: auth_required/.test(error.message) && error.collectorStopReason === 'auth_required');
  await assert.rejects(host.run({ ...search, site: 'ebay' }), /Unsupported marketplace browser job/);
});

test('a hung browser close times out during recycle instead of wedging the host in draining', async (t) => {
  let launches = 0;
  let killed = false;
  const warnings = [];
  const host = createMarketplaceBrowserHost({
    profile: '/profiles/hung-close-host',
    maxJobs: 1,
    closeTimeoutMs: 40,
    profileInUse: () => false,
    warn: (message) => warnings.push(message),
    prepareJob: () => async () => 'ok',
    launch: async () => {
      launches += 1;
      const hangClose = launches === 1;
      return {
        context: { browser: () => ({ process: () => ({ kill: (sig) => { if (sig === 'SIGKILL') killed = true; } }) }) },
        close: () => (hangClose ? new Promise(() => {}) : Promise.resolve()),
      };
    },
  });
  t.after(() => host.close());
  assert.equal(await host.run({ kind: 'collect_search_results' }), 'ok');
  // Second job hits maxJobs=1 recycle; first browser's close() hangs forever but times out in 40ms.
  assert.equal(await host.run({ kind: 'collect_search_results' }), 'ok');
  assert.equal(launches, 2);
  assert.equal(killed, true);
  assert.equal(host.health().state, 'idle');
  assert.ok(warnings.some((line) => /close timed out/i.test(line)));
});

test('keepWarm host launches proactively via ensureReady, records debug events, and stays warm across idle', async (t) => {
  let launches = 0;
  const host = createMarketplaceBrowserHost({
    profile: '/tmp/test-warm-profile',
    site: 'goofish',
    keepWarm: true,
    idleMs: 10,
    prepareJob: () => async () => 'done',
    profileInUse: () => false,
    launch: async () => {
      launches += 1;
      return { context: { pages: () => [] }, async close() {} };
    },
  });
  t.after(() => host.close());

  const warmed = await host.ensureReady();
  assert.equal(launches, 1);
  assert.equal(warmed.state, 'idle');
  assert.ok(warmed.recentEvents.some((e) => e.type === 'warm_ready'));

  // Stays warm past idleMs when keepWarm is true.
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(host.health().state, 'idle');

  // Running a job reuses the already-warm browser without a second launch.
  assert.equal(await host.run({ kind: 'collect_search_results' }), 'done');
  assert.equal(launches, 1);
  assert.ok(host.health().recentEvents.some((e) => e.type === 'job_succeeded'));
});
