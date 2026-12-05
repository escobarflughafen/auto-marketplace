const test = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const {
  buildGoofishSearchUrl,
  canonicalizeGoofishItemUrl,
  classifyGoofishAccessStatus,
  extractGoofishApiItems,
  goofishItemIdFromUrl,
  goofishListingId,
  parseArgs,
  runGoofishSearchTask,
  shouldRetryGoofishSearchViaHomepage,
} = require('../scripts/collect-goofish-search-explorer');

test('Goofish search explorer builds search URL params', () => {
  assert.equal(
    buildGoofishSearchUrl('pentax 67', {
      page: 2,
      minPrice: 2000,
      maxPrice: 8000,
    }),
    'https://www.goofish.com/search?q=pentax+67&page=2&minPrice=2000&maxPrice=8000',
  );
});

test('Goofish item URLs canonicalize to stable item IDs', () => {
  const url = 'https://www.goofish.com/item?spm=a21ybx.search&id=1057648990425&categoryId=126864790';
  assert.equal(goofishItemIdFromUrl(url), '1057648990425');
  assert.equal(
    canonicalizeGoofishItemUrl(url),
    'https://www.goofish.com/item?id=1057648990425&categoryId=126864790',
  );
  assert.equal(goofishListingId('', url), 'goofish:1057648990425');
});

test('Goofish search explorer defaults to homepage DOM submission', () => {
  const options = parseArgs(['--query', 'pentax 67', '--once', '--headed']);
  assert.equal(options.preferHomepageSearch, true);
  assert.equal(options.headless, false);
  assert.equal(options.browserMode, 'headed');
  assert.equal(options.query, 'pentax 67');
  assert.equal(options.once, true);
});

test('Goofish search explorer supports cross-platform GUI browser mode', () => {
  const gui = parseArgs(['--query', 'pentax 67', '--browser-mode', 'gui']);
  assert.equal(gui.browserMode, 'gui');
  assert.equal(gui.headless, false);

  const xvfb = parseArgs(['--query', 'pentax 67', '--xvfb', '--xvfb-screen', '1600x1000x24']);
  assert.equal(xvfb.browserMode, 'xvfb');
  assert.equal(xvfb.headless, false);
  assert.equal(xvfb.xvfbScreen, '1600x1000x24');

  const headless = parseArgs(['--query', 'pentax 67', '--browser-mode', 'headless']);
  assert.equal(headless.browserMode, 'headless');
  assert.equal(headless.headless, true);
});

test('Goofish access status classifies Xianyu illegal browser interstitial as blocked', () => {
  const status = classifyGoofishAccessStatus({
    url: 'https://www.goofish.com/search?q=%E7%9B%B8%E6%9C%BA',
    title: '相机_闲鱼',
    text: '非法访问 为了保障您的体验，请使用正常浏览器访问闲鱼~ 关闭 反馈问题',
    hasItemLink: false,
  });

  assert.equal(status.isAccessBlocked, true);
  assert.equal(status.isChallenge, true);
  assert.equal(status.isLoadingOnly, false);
});

test('Goofish search explorer parses query targets', () => {
  const targets = JSON.stringify([
    { keyword: 'pentax 67', minPrice: '2000', maxPrice: '8000' },
    { keyword: '宾得67' },
  ]);
  const options = parseArgs(['--query-targets', targets, '--max-items', '10']);
  assert.deepEqual(options.seedQueries, ['pentax 67', '宾得67']);
  assert.equal(options.seedQueryTargets[0].minPrice, 2000);
  assert.equal(options.seedQueryTargets[0].maxPrice, 8000);
  assert.equal(options.collectAll, false);
  assert.equal(options.maxItems, 10);
});

test('Goofish search explorer extracts MTop search cards', () => {
  const payload = {
    data: {
      resultList: [
        {
          data: {
            item: {
              main: {
                clickParam: {
                  args: {
                    item_id: '1057648990425',
                    cCatId: '126864790',
                    displayPrice: '6880',
                    publishTime: '1781236484000',
                  },
                },
                exContent: {
                  area: '上海',
                  itemId: '1057648990425',
                  picUrl: 'https://img.example/item.jpg',
                  picWidth: 164,
                  picHeight: 218,
                  detailParams: {
                    itemId: '1057648990425',
                    userNick: '宾得67发烧友',
                    soldPrice: '6880',
                    title: 'SS级宾得67后期单机身',
                  },
                  fishTags: {
                    r2: { tagList: [{ data: { content: '几乎全新' } }, { data: { content: 'Pentax/宾得' } }] },
                    r3: { tagList: [{ data: { content: '8人想要' } }] },
                    r5: { tagList: [{ data: { content: 'nfrIcon' } }] },
                  },
                },
                targetUrl: 'fleamarket://item?id=1057648990425',
              },
            },
          },
        },
      ],
    },
  };

  const items = extractGoofishApiItems(payload);
  assert.equal(items.length, 1);
  assert.equal(items[0].listingId, 'goofish:1057648990425');
  assert.equal(items[0].href, 'https://www.goofish.com/item?id=1057648990425&categoryId=126864790');
  assert.equal(items[0].title, 'SS级宾得67后期单机身');
  assert.equal(items[0].price, '¥6880');
  assert.equal(items[0].location, '上海');
  assert.equal(items[0].seller, '宾得67发烧友');
  assert.equal(items[0].wants, '8人想要');
  assert.deepEqual(items[0].tags, ['几乎全新', 'Pentax/宾得']);
  assert.equal(items[0].photos[0].source, 'goofish_search_card');
});

test('Goofish search explorer retries loading-only direct pages through homepage search', () => {
  assert.equal(shouldRetryGoofishSearchViaHomepage({ isLoadingOnly: true, isChallenge: false }, 1), true);
  assert.equal(shouldRetryGoofishSearchViaHomepage({ isErrorPage: true, isChallenge: false }, 1), true);
  assert.equal(shouldRetryGoofishSearchViaHomepage({ isLoadingOnly: true, isChallenge: true }, 1), false);
  assert.equal(shouldRetryGoofishSearchViaHomepage({ isLoadingOnly: true, isChallenge: false }, 2), false);
});

test('search pages keep real results and drop the 猜你喜欢 recommendations', () => {
  const { searchResultItemsFromDom } = require('../scripts/collect-goofish-search-explorer');
  const found = searchResultItemsFromDom({
    noResults: false,
    items: [
      { listingId: 'goofish:111111111', title: 'Pentax 67 105mm', recommended: false },
      { listingId: 'goofish:222222222', title: '猕猴桃干', recommended: true },
    ],
  });
  assert.deepEqual(found.items.map((item) => item.listingId), ['goofish:111111111']);
  assert.equal(found.recommendedSkipped, 1);
  assert.equal('recommended' in found.items[0], false);

  const none = searchResultItemsFromDom({
    noResults: true,
    items: [{ listingId: 'goofish:333333333', title: '平衡车', recommended: true }],
  });
  assert.deepEqual(none.items, [], 'a "no items found" page yields no results');
  assert.equal(none.noResults, true);
  assert.deepEqual(searchResultItemsFromDom(undefined).items, []);
});

test('Goofish collection leaves its operator page open and removes the response listener', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goofish-operator-page-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const args = parseArgs([
    '--query', 'camera', '--direct-search', '--max-pages', '1', '--db-path', path.join(dir, 'marketplace.db'),
    '--log-file', path.join(dir, 'collector.log'), '--snapshot-file', path.join(dir, 'snapshot.json'),
  ]);
  let currentUrl;
  let closed = false;
  const page = Object.assign(new EventEmitter(), {
    goto: async (url) => { currentUrl = url; },
    url: () => currentUrl,
    isClosed: () => closed,
    close: async () => { closed = true; },
    waitForSelector: async () => {},
    waitForTimeout: async () => {},
    mouse: { wheel: async () => {} },
    evaluate: async (_fn, pattern) => pattern
      ? { items: [], noResults: true }
      : { url: currentUrl, text: '登录后可以更懂你', hasLoginInput: true },
  });
  const context = { pages: () => [page], newPage: async () => page };

  const { cycleSummary } = await runGoofishSearchTask(context, args);
  assert.equal(cycleSummary.collectionStats.stopReason, 'no_results_signed_out');
  assert.equal(page.isClosed(), false, 'the operator can still inspect the search tab');
  assert.equal(page.listenerCount('response'), 0);
});

test('persistent Goofish executor reuses its profile browser and recovers after a crash', async () => {
  const { createGoofishTaskExecutor } = require('../scripts/goofish-task-executor');
  const contexts = [];
  const closed = [];
  const calls = [];
  const worker = createGoofishTaskExecutor({
    profile: '/worker/profile',
    launch: async (options) => {
      assert.equal(options.userDataDir, '/worker/profile');
      const context = {};
      contexts.push(context);
      return { context, close: async () => closed.push(context) };
    },
    runTask: async (context, options) => {
      calls.push([context, options.query]);
      return { cycleSummary: { collectionStats: {
        stopReason: { crash: 'browser_crashed', signin: 'no_results_signed_out' }[options.query] || 'max_pages',
      } } };
    },
  });

  try {
    await worker.run(['--query', 'Leica']);
    await worker.run(['--query', 'Pentax']);
    assert.equal(contexts.length, 1);
    assert.deepEqual(calls, [[contexts[0], 'Leica'], [contexts[0], 'Pentax']]);
    await assert.rejects(worker.run(['--query', 'crash']), /browser_crashed/);
    assert.deepEqual(closed, [contexts[0]]);
    await worker.run(['--query', 'Nikon']);
    assert.equal(contexts.length, 2);
    // A sign-in page stays open for the operator to clear in the Live browser.
    await assert.rejects(worker.run(['--query', 'signin']), /no_results_signed_out/);
    assert.deepEqual(closed, [contexts[0]]);
    await worker.run(['--query', 'Fuji']);
    assert.equal(contexts.length, 2, 'the same browser serves the next task');
  } finally {
    await worker.close();
  }
  assert.deepEqual(closed, contexts);
});

test('the browser executor resolves listings in one kept tab and closes the extras', async () => {
  const { createMarketplaceBrowserTaskExecutor } = require('../scripts/goofish-task-executor');
  const makePage = (name) => ({
    name, closed: false, isClosed() { return this.closed; }, async close() { this.closed = true; },
    async screenshot(options) { assert.equal(options.type, 'jpeg'); assert.equal(options.quality, 60); return Buffer.from(`shot of ${name}`); },
  });
  const pages = [makePage('first')];
  const context = {
    pages: () => pages.filter((page) => !page.closed),
    newPage: async () => { const page = makePage(`new-${pages.length}`); pages.push(page); return page; },
  };
  const used = [];
  const worker = createMarketplaceBrowserTaskExecutor({
    profile: '/worker/profile',
    profileInUse: () => false,
    launch: async () => ({ context, close: async () => {} }),
    capture: async (_context, page, listing) => {
      used.push(page.name);
      if (listing.listing_id === 'popup') await context.newPage();   // a stray tab the site opened
      return { page, detailRecord: { title: listing.listing_id, listingContent: {} } };
    },
  });
  try {
    const first = await worker.resolve({ listing_id: 'one', href: 'https://www.goofish.com/item?id=100000001' });
    assert.equal(first.title, 'one');
    assert.deepEqual(first.screenshot, { contentType: 'image/jpeg', data: Buffer.from('shot of first').toString('base64') },
      'the page picture travels with the detail');
    await worker.resolve({ listing_id: 'popup', href: 'https://www.goofish.com/item?id=100000002' });
    await worker.resolve({ listing_id: 'two', href: 'https://www.goofish.com/item?id=100000003' });
    assert.deepEqual(used, ['first', 'first', 'first'], 'every listing opens in the same tab');
    assert.deepEqual(context.pages().map((page) => page.name), ['first'], 'the listing stays on screen; extras are closed');
  } finally {
    await worker.close();
  }
});
