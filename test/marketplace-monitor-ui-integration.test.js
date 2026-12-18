const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const { createMockMarketplaceMonitorServer } = require('./helpers/marketplace-monitor-ui-mock-server');

async function waitForRequestCount(mockServer, count) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (mockServer.state.startRequests.length >= count) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${count} workflow start request(s)`);
}

test('worker config query mode submits mutually exclusive search explorer args', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.locator('#legacyTaskSetup > summary').click();
    await page.locator('#workerControlTypeSelect').waitFor({ timeout: 10_000 });
    await page.selectOption('#workerExecutionTargetSelect', 'local');

    await page.selectOption('#workflowField-queryMode', 'list');
    await page.locator('input[data-search-target-name="keyword"]').first().fill('leica');
    await page.locator('input[data-search-target-name="minPrice"]').first().fill('1000');
    await page.locator('input[data-search-target-name="maxPrice"]').first().fill('4000');
    await page.getByRole('button', { name: 'Add keyword' }).click();
    await page.locator('input[data-search-target-name="keyword"]').nth(1).fill('nikon');
    await page.locator('input[data-search-target-name="minPrice"]').nth(1).fill('200');
    await page.locator('input[data-search-target-name="maxPrice"]').nth(1).fill('1200');
    await page.locator('#workerFinetune > summary').click();   // fine-tuning settings are folded away
    await page.locator('#workflowField-randomWalksBetweenSeeds').fill('2');
    await page.locator('#workflowField-daysSinceListed').fill('30');
    await page.locator('#workflowField-itemCondition').fill('used_like_new');
    await page.getByRole('button', { name: 'Start' }).click();
    await waitForRequestCount(mockServer, 1);

    assert.equal(mockServer.state.startRequests.length, 1);
    assert.equal(mockServer.state.startRequests[0].workflowId, 'search-explore');
    assert.equal(mockServer.state.startRequests[0].executionTarget, 'local');
    assert.equal(mockServer.state.startRequests[0].remoteTargetSessionId, '');
    assert.deepEqual(mockServer.state.startRequests[0].args, [
      '--headless',
      '--query-targets',
      JSON.stringify([
        { keyword: 'leica', minPrice: '1000', maxPrice: '4000' },
        { keyword: 'nikon', minPrice: '200', maxPrice: '1200' },
      ]),
      '--random-walks-between-seeds',
      '2',
      '--days-since-listed',
      '30',
      '--item-condition',
      'used_like_new',
      '--collect-all',
      '--max-runtime-seconds',
      '60',
      '--worker-screenshot-format',
      'jpeg',
      '--worker-screenshot-quality',
      '55',
    ]);
    assert.equal(mockServer.state.startRequests[0].args.includes('--query'), false);

    await page.selectOption('#workflowField-queryMode', 'single');
    await page.locator('#workflowField-query').fill('pentax 67');
    await page.locator('#workflowField-minPrice').fill('1500');
    await page.locator('#workflowField-maxPrice').fill('5000');
    await page.getByRole('button', { name: 'Start' }).click();
    await waitForRequestCount(mockServer, 2);

    assert.equal(mockServer.state.startRequests.length, 2);
    assert.equal(mockServer.state.startRequests[1].executionTarget, 'local');
    assert.equal(mockServer.state.startRequests[1].remoteTargetSessionId, '');
    assert.deepEqual(mockServer.state.startRequests[1].args, [
      '--headless',
      '--query',
      'pentax 67',
      '--min-price',
      '1500',
      '--max-price',
      '5000',
      '--days-since-listed',
      '30',
      '--item-condition',
      'used_like_new',
      '--collect-all',
      '--max-runtime-seconds',
      '60',
      '--worker-screenshot-format',
      'jpeg',
      '--worker-screenshot-quality',
      '55',
    ]);
    assert.equal(mockServer.state.startRequests[1].args.includes('--queries'), false);
    assert.equal(mockServer.state.startRequests[1].args.includes('--query-targets'), false);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('worker config can assign a normal workflow to a healthy remote endpoint', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.locator('#legacyTaskSetup > summary').click();
    await page.locator('#workerControlWorkflowSelect').waitFor({ timeout: 10_000 });
    await page.getByText('Task Overview', { exact: true }).waitFor({ timeout: 5_000 });
    await page.getByText('Task setup', { exact: true }).waitFor({ timeout: 5_000 });
    assert.equal(await page.locator('#workerControlStartButton').innerText(), 'Assign task');

    await page.selectOption('#workerExecutionTargetSelect', 'local');
    await page.locator('#remoteWorkerAssignmentSelect').waitFor({ state: 'detached', timeout: 5_000 });
    assert.equal(await page.locator('#workerControlStartButton').innerText(), 'Start');

    await page.selectOption('#workerExecutionTargetSelect', 'remote');
    await page.locator('#remoteWorkerAssignmentSelect').waitFor({ timeout: 5_000 });
    assert.equal(await page.locator('#workerControlStartButton').innerText(), 'Assign task');

    const remoteOptions = await page.locator('#remoteWorkerAssignmentSelect option').evaluateAll((options) => (
      options.map((option) => ({ value: option.value, text: option.textContent || '' }))
    ));
    assert.equal(remoteOptions.some((option) => option.value === 'remote-session-healthy-1'), true);
    assert.equal(remoteOptions.some((option) => option.value === 'remote-session-working-1'), false);

    await page.selectOption('#remoteWorkerAssignmentSelect', 'remote-session-healthy-1');
    await page.getByRole('button', { name: 'Assign task' }).click();
    await waitForRequestCount(mockServer, 1);

    const request = mockServer.state.startRequests[0];
    assert.equal(request.workflowId, 'search-explore');
    assert.equal(request.executionTarget, 'remote');
    assert.equal(request.remoteTargetSessionId, 'remote-session-healthy-1');
    assert.ok(request.args.includes('--query'));
    await page.waitForFunction(() => document.querySelector('#workerControlStartButton')?.textContent === 'Assign task');
    await expectTextIncludes(page, '#workerConfigStatus', 'Assigned Search Explorer task');
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('resolver mode can assign work to a healthy remote endpoint', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.locator('#legacyTaskSetup > summary').click();
    await page.locator('#workerControlWorkflowSelect').waitFor({ timeout: 10_000 });
    await page.selectOption('#workerControlTypeSelect', 'resolver');
    await page.locator('#workerExecutionTargetSelect').waitFor({ timeout: 5_000 });
    await page.selectOption('#workerExecutionTargetSelect', 'remote');
    await page.selectOption('#remoteWorkerAssignmentSelect', 'remote-session-healthy-1');

    await page.getByRole('button', { name: 'Assign task' }).click();
    await waitForRequestCount(mockServer, 1);

    const request = mockServer.state.startRequests[0];
    assert.equal(request.workflowId, 'backlog-resolve');
    assert.equal(request.executionTarget, 'remote');
    assert.equal(request.remoteTargetSessionId, 'remote-session-healthy-1');
    assert.ok(request.args.includes('--drain'));
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('homepage collector submits per-keyword target settings', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.locator('#legacyTaskSetup > summary').click();
    await page.locator('#workerControlWorkflowSelect').waitFor({ timeout: 10_000 });
    await page.selectOption('#workerControlWorkflowSelect', 'home-collect');
    await page.selectOption('#workerExecutionTargetSelect', 'local');
    await page.selectOption('#workflowField-collectionMode', 'keywords');

    await page.locator('[data-keyword-target-name="keyword"]').first().fill('leica m6');
    await page.locator('[data-keyword-target-name="location"]').first().fill('Sydney, NSW');
    await page.locator('[data-keyword-target-name="minPrice"]').first().fill('1000');
    await page.locator('[data-keyword-target-name="maxPrice"]').first().fill('4000');
    await page.locator('[data-keyword-target-name="daysSinceListed"]').first().fill('30');
    await page.locator('[data-keyword-target-name="itemCondition"]').first().fill('used_like_new');
    await page.locator('[data-keyword-target-name="maxItems"]').first().fill('12');

    await page.getByRole('button', { name: 'Add keyword' }).click();
    await page.locator('[data-keyword-target-name="keyword"]').nth(1).fill('nikon f3');
    await page.locator('[data-keyword-target-name="maxPrice"]').nth(1).fill('900');

    await page.getByRole('button', { name: 'Start' }).click();
    await waitForRequestCount(mockServer, 1);

    const request = mockServer.state.startRequests[0];
    assert.equal(request.workflowId, 'home-collect');
    assert.equal(request.executionTarget, 'local');
    assert.equal(request.remoteTargetSessionId, '');
    const targetArgIndex = request.args.indexOf('--keyword-targets');
    assert.notEqual(targetArgIndex, -1);
    const targets = JSON.parse(request.args[targetArgIndex + 1]);
    assert.deepEqual(targets, [
      {
        keyword: 'leica m6',
        location: 'Sydney, NSW',
        minPrice: '1000',
        maxPrice: '4000',
        daysSinceListed: '30',
        itemCondition: 'used_like_new',
        maxItems: '12',
      },
      {
        keyword: 'nikon f3',
        location: '',
        minPrice: '',
        maxPrice: '900',
        daysSinceListed: '',
        itemCondition: '',
        maxItems: '',
      },
    ]);
    assert.ok(request.args.includes('--collect-all'));
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('price reviewer separates currency charts and filters by currency', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(5_000);
  const listingsQueries = [];
  try {
    await page.route(/\/api\/listings\?/, async (route) => {
      listingsQueries.push(new URL(route.request().url()).searchParams.get('q'));
      const response = await route.fetch();
      const data = await response.json();
      return route.fulfill({ response, json: { ...data, stats: { ...data.stats, resultStatsDeferred: true } } });
    });
    await page.route(/\/api\/listings\/stats\?/, (route) => route.fulfill({
      json: { resultStats: {
        pricedCount: 2,
        priceByCurrency: [
          { currency: 'CAD', priceMin: 200, priceMax: 200, priceMedian: 200, priceAverage: 200, priceHistogram: [{ min: 200, max: 200, count: 1 }] },
          { currency: 'CNY', priceMin: 800, priceMax: 800, priceMedian: 800, priceAverage: 800, priceHistogram: [{ min: 800, max: 800, count: 1 }] },
        ],
      } },
    }));
    await page.goto(baseUrl + '/?token=test-token');
    await page.locator('#queryResultMetaButton').click();
    await page.getByText('CAD price distribution').waitFor();
    await page.getByText('CNY price distribution').waitFor();
    const queryRequest = page.waitForRequest((req) => new URL(req.url()).searchParams.get('q')?.includes('currency == "CNY"'));
    await page.getByRole('button', { name: /Filter to CNY\s+800/ }).click();
    await queryRequest;
    assert.ok(listingsQueries.some((query) => query?.includes('currency == "CNY"')));
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('listing table freezes title and opens detail from visible row content', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

  try {
    await page.goto(`${baseUrl}/?token=test-token`);
    await page.locator('#listingsTable .tabulator-row').first().waitFor({ timeout: 10_000 });

    const firstHeaderTitle = await page.locator('#listingsTable .tabulator-col-title').first().innerText();
    assert.equal(firstHeaderTitle.trim().toLowerCase(), 'title');

    const firstHeaderClasses = await page.locator('#listingsTable .tabulator-col').first().getAttribute('class');
    assert.match(firstHeaderClasses || '', /tabulator-frozen/);

    assert.equal(await page.locator('#listingsTable .tabulator-row input[type="checkbox"]').count(), 0);
    assert.equal(await page.locator('#listingsTable .table-detail-link').count(), 0);

    const firstTitle = page.locator('#listingsTable .title-cell').first();
    const lineClamp = await firstTitle.evaluate((node) => getComputedStyle(node).webkitLineClamp);
    assert.equal(lineClamp, '2');

    await firstTitle.click();
    await page.locator('#snapshotPanel:not([hidden])').waitFor({ timeout: 5_000 });
    await expectTextIncludes(page, '#snapshotTitle', 'Pentax 67');

    const siteLink = page.locator('#snapshotPanel').getByRole('link', { name: 'site ↗', exact: true });
    assert.equal(await siteLink.getAttribute('href', { timeout: 5_000 }),
      'https://www.facebook.com/marketplace/item/1');
    assert.equal(await siteLink.getAttribute('target'), '_blank');

    // Selecting text inside item detail raises the floating title-filter helper.
    await page.evaluate(() => {
      const titleNode = document.getElementById('snapshotTitle')?.firstChild;
      const range = document.createRange();
      range.setStart(titleNode, 0);
      range.setEnd(titleNode, Math.min(9, titleNode.textContent.length));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    const filterBtn = page.locator('#selectionFilterHelper:not([hidden]) button[data-selection-action="replace"]');
    await filterBtn.waitFor({ timeout: 3_000 });
    await filterBtn.click();
    await page.waitForFunction(() => document.getElementById('queryEditor')?.value.includes('where title contains "Pentax 67"'), { timeout: 3_000 });
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('Resolve follows its task, asks Live to show the page, and refreshes the listing when done', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

  try {
    await page.goto(`${baseUrl}/?token=test-token`);
    await page.locator('#listingsTable .title-cell').first().click();
    await page.locator('#snapshotPanel:not([hidden])').waitFor({ timeout: 5_000 });
    await expectTextIncludes(page, '#snapshotMeta', 'pending');

    await page.locator('#snapshotPanel .snapshot-resolve-button').click();
    await page.waitForFunction(() => localStorage.getItem('marketplaceLiveFollow'), null, { timeout: 5_000 });
    assert.equal(mockServer.state.resolveRequests[0].listingId, 'mock-listing-01');
    const follow = JSON.parse(await page.evaluate(() => localStorage.getItem('marketplaceLiveFollow')));
    assert.equal(follow.listingId, 'mock-listing-01');

    // the pane's banner and the tray both show the task while it waits
    await page.waitForFunction(() => document.querySelector('#snapshotResolveStatus')?.textContent.includes('Waiting for a worker'), null, { timeout: 5_000 });
    await page.locator('.resolve-tray .resolve-tray-item[data-tone="processing"]').waitFor({ timeout: 5_000 });
    // the tray does not depend on the pane: it stays after the pane closes, on another tab
    await page.keyboard.press('Escape');
    await page.locator('#snapshotPanel').waitFor({ state: 'hidden', timeout: 5_000 });
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.locator('.resolve-tray .resolve-tray-item').waitFor({ timeout: 5_000 });
    assert.match(await page.locator('.resolve-tray').innerText(), /Waiting for a worker/);

    Object.assign(mockServer.listings[0], { detail_status: 'done' });
    mockServer.state.taskStatus = 'succeeded';
    await page.locator('.resolve-tray .resolve-tray-item[data-tone="done"]').waitFor({ timeout: 10_000 });
    assert.match(await page.locator('.resolve-tray').innerText(), /Resolved/);
    // a click on the tray opens the listing
    await page.locator('.resolve-tray .resolve-tray-open').click();
    await page.locator('#snapshotPanel:not([hidden])').waitFor({ timeout: 5_000 });
    await page.waitForFunction(() => document.querySelector('#snapshotMeta')?.textContent.includes('done'), null, { timeout: 10_000 });
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

async function expectTextIncludes(page, selector, expected) {
  const text = await page.locator(selector).innerText();
  assert.match(text, new RegExp(expected));
}


test('the header monitor shows running work on every page, not only Tasks', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: {
      tasks: [{ ref: 'FD-ABC123', label: 'Resolve Facebook listing', status: 'running', startedAt: new Date().toISOString(), task: { strategy: 'facebook_detail' } }],
      schedules: [],
      workers: [{ readiness: 'ready' }],
    } }));
    await page.goto(`${baseUrl}/?token=test-token#/listings`);
    const monitor = page.locator('#heroWorkStatus');
    await monitor.waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await monitor.getAttribute('data-state'), 'working');
    assert.match(await monitor.innerText(), /FD-ABC123/);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('Tasks and Workers separate task setup from worker lifecycle controls', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  try {
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.locator('#legacyTaskSetup > summary').click();
    await page.locator('#workerControlWorkflowSelect').waitFor();
    assert.equal(await page.locator('#workerFleet').isVisible(), false);

    await page.getByRole('button', { name: 'Workers', exact: true }).click();
    await page.locator('#workerFleet').getByRole('row').filter({ hasText: 'healthy-endpoint-1' }).waitFor();
    assert.equal(await page.locator('#workerControl').isVisible(), false);
    assert.match(page.url(), /#\/workers$/);

    await page.getByRole('button', { name: 'Tasks', exact: true }).click();
    await page.locator('#workerControlWorkflowSelect').waitFor();
    assert.equal(await page.locator('#workerFleet').isVisible(), false);
    assert.match(page.url(), /#\/tasks$/);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('Tasks page queues and schedules every kind, edits and deletes schedules, and opens a task', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const schedules = [];
  const submissions = [];
  const queued = [];
  const edits = [];
  try {
    await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
    const tasks = [{
      ref: 'FD-ABC123', label: 'Resolve Facebook camera',
      task: { taskId: 'facebook-task', taskType: 'resolve_backlog_listing', strategy: 'facebook_detail', payload: { listingTitle: 'Facebook camera' } },
      status: 'queued',
    }];
    const timeline = { attempts: [{
      taskId: 'facebook-task', ref: 'FD-ABC123', label: 'Resolve Facebook camera', strategy: 'facebook_detail', sessionId: 's1',
      workerId: 'fb-worker', marketplace: 'facebook', startedAt: new Date(Date.now() - 600_000).toISOString(),
      endedAt: new Date(Date.now() - 590_000).toISOString(), outcome: 'failed',
    }] };
    await page.route(/\/api\/tasks\?/, (route) => {
      if (route.request().method() === 'POST') {
        queued.push(route.request().postDataJSON());
        return route.fulfill({ status: 201, json: { task: {} } });
      }
      return route.fulfill({ json: { tasks, schedules, timeline, workers: [], canWrite: true } });
    });
    const runQueries = [];
    await page.route(/\/api\/task-runs\?/, (route) => {
      const params = new URL(route.request().url()).searchParams;
      runQueries.push(Object.fromEntries(params));
      const words = (params.get('q') || '').toLowerCase();
      const found = tasks.filter((task) => !words || task.label.toLowerCase().includes(words));
      return route.fulfill({ json: { tasks: found, total: found.length, page: 1, lastPage: 1, size: 25, canWrite: true } });
    });
    await page.route(/\/api\/tasks\/facebook-task\/cancel\?/, (route) => {
      tasks[0].status = 'cancelled';
      return route.fulfill({ json: { task: tasks[0] } });
    });
    await page.route(/\/api\/tasks\/facebook-task\?/, (route) => route.fulfill({ json: {
      task: { ...tasks[0], createdAt: '2026-12-04T20:00:00Z' },
      attempts: [{ attempt: 1, workerId: 'fb-worker', startedAt: '2026-12-04T20:00:01Z', endedAt: '2026-12-04T20:00:03Z', outcome: 'succeeded' }],
      events: [
        { event_type: 'detail_capture_succeeded', listing_id: '1234567890', detail_title: 'Facebook camera body', detail_price: '$900', event_at: '2026-12-04T20:00:03Z' },
        ...Array.from({ length: 30 }, (_, n) => ({ event_type: 'listing_seen', listing_id: `9${n}`, detail_title: `Seen lens ${n}`, event_at: '2026-12-04T20:00:02Z' })),
      ],
    } }));
    await page.route(/\/api\/task-schedules(?:\/[^?]+)?\?/, (route) => {
      const method = route.request().method();
      const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3] || '');
      if (method === 'DELETE') {
        schedules.splice(schedules.findIndex((schedule) => schedule.id === id), 1);
        return route.fulfill({ json: { deleted: true } });
      }
      const body = route.request().postDataJSON();
      if (method === 'PATCH') {
        const schedule = schedules.find((entry) => entry.id === id);
        if (typeof body.enabled === 'boolean') schedule.enabled = body.enabled;
        else if (body.dryRun) {
          // the edit's check: nothing saved
          return route.fulfill({ json: { ok: true, dryRun: true, errors: [], facts: [], changes: [{ field: 'query', from: schedule.task.payload.query, to: body.query }] } });
        } else {
          edits.push(body);
          Object.assign(schedule, { intervalMs: body.intervalSeconds * 1000, label: body.query, task: { strategy: body.kind, payload: { query: body.query } } });
        }
        return route.fulfill({ json: { updated: true } });
      }
      submissions.push(body);
      schedules.push({
        id: body.id, ref: 'S-XYZ789', label: body.query || 'Facebook homepage', task: { strategy: body.kind, payload: { query: body.query || '' } },
        intervalMs: body.intervalSeconds * 1000, nextRunAt: new Date(Date.now() + 3_600_000).toISOString(), enabled: true, latestTask: { status: 'queued' },
      });
      return route.fulfill({ status: 201, json: { schedule: schedules.at(-1) } });
    });
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.getByText('No Goofish worker ready. Work will wait in the queue.').waitFor();
    assert.equal(await page.locator('#workerControl').isVisible(), false);

    // a scheduled Goofish search
    await page.getByLabel('Search keywords').fill('Pentax 67');
    await page.getByLabel('Schedule', { exact: true }).selectOption('300');
    await page.getByRole('button', { name: 'Save schedule' }).click();
    const row = page.getByRole('table', { name: 'Schedules' }).getByRole('row').filter({ hasText: 'Pentax 67' });
    await row.waitFor();
    assert.match(await row.innerText(), /Every 5 min/);
    await row.getByText('Goofish', { exact: true }).waitFor();
    await row.getByText('Search', { exact: true }).waitFor();
    assert.match(await row.innerText(), /S-XYZ789/);
    assert.equal(await row.getByRole('button', { name: 'Run now' }).isDisabled(), true);
    assert.deepEqual(submissions.map(({ kind, marketplace, operation, query, intervalSeconds }) => ({ kind, marketplace, operation, query, intervalSeconds })),
      [{ kind: 'goofish_search', marketplace: 'goofish', operation: 'search', query: 'Pentax 67', intervalSeconds: 300 }]);
    await row.getByRole('button', { name: 'Pause schedule' }).click();
    await row.getByText(/^Paused · /).waitFor();
    await row.getByRole('button', { name: 'Resume schedule' }).waitFor();

    // edit it into a Facebook search every 15 minutes
    await row.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('heading', { name: 'Edit schedule S-XYZ789' }).waitFor();
    assert.equal(await page.getByLabel('Search keywords').inputValue(), 'Pentax 67');
    await page.locator('#taskQueue form.task-queue-form').getByLabel('Site').selectOption('facebook');
    await page.getByLabel('Search keywords').fill('Mamiya 7');
    await page.getByLabel('Schedule', { exact: true }).selectOption('custom');
    await page.getByLabel('Repeat every').fill('2');
    await page.getByLabel('Interval unit').selectOption('604800');
    await page.getByLabel('Next run', { exact: true }).fill('2030-06-01T10:15');
    const runAt = await page.evaluate(() => new Date('2030-06-01T10:15').toISOString());
    // checked first, then saved
    await page.getByRole('button', { name: 'Check changes' }).click();
    await page.locator('.task-edit-changes').waitFor();
    assert.equal(edits.length, 0, 'a check saves nothing');
    await page.getByRole('button', { name: 'Save changes' }).click();
    const edited = page.getByRole('table', { name: 'Schedules' }).getByRole('row').filter({ hasText: 'Mamiya 7' });
    await edited.waitFor();
    await edited.getByText('Facebook', { exact: true }).waitFor();
    await edited.getByText('Search', { exact: true }).waitFor();
    await edited.getByText('Every 2 wk').waitFor();
    assert.equal(await edited.getByRole('button', { name: 'Run now' }).isDisabled(), true);
    assert.deepEqual(edits, [{ kind: 'facebook_search', marketplace: 'facebook', operation: 'search', query: 'Mamiya 7', intervalSeconds: 1209600, runAt }]);
    await page.getByRole('heading', { name: 'New task' }).waitFor();
    schedules[0].latestTask = { status: 'succeeded', endedAt: '2027-01-02T15:16:17.000Z' };
    await page.reload();
    await edited.getByText(/^Completed · /).waitFor();
    assert.equal(await edited.getByRole('button', { name: 'Run now' }).isEnabled(), true);

    // a Facebook homepage run, queued once: no keywords needed
    await page.locator('#taskQueue form.task-queue-form').getByLabel('Site').selectOption('facebook');
    await page.locator('#taskQueue form.task-queue-form').getByLabel('Kind').selectOption('homepage');
    assert.equal(await page.getByLabel('Search keywords').isVisible(), false);
    await page.getByLabel('Max listings').fill('40');
    await page.getByRole('button', { name: 'Queue task' }).click();
    await page.getByText('Task queued.').waitFor();
    assert.deepEqual(queued.map(({ kind, marketplace, operation, maxItems }) => ({ kind, marketplace, operation, maxItems })), [{ kind: 'facebook_homepage', marketplace: 'facebook', operation: 'homepage', maxItems: 40 }]);

    // delete the schedule
    page.once('dialog', (dialog) => dialog.accept());
    await edited.getByRole('button', { name: 'Delete' }).click();
    await page.getByText('Schedule deleted.').waitFor();
    assert.equal(schedules.length, 0);

    // the timetable shows the worker and its run
    await page.getByRole('tab', { name: 'Timetable' }).click();
    await page.locator('[data-task-timetable] svg').getByText('Facebook · fb-worker').waitFor();
    assert.equal(await page.locator('[data-task-timetable] .timeline-run').count(), 1);

    // a task opens with its attempts and the listings it touched in Task History
    await page.getByRole('tab', { name: 'Task History' }).click();
    const taskTable = page.getByRole('table', { name: 'Tasks' });
    const facebookTask = taskTable.getByRole('row').filter({ hasText: 'Facebook camera' });
    await facebookTask.getByText('Next available Facebook worker').waitFor();
    assert.match(await facebookTask.innerText(), /FD-ABC123/);
    assert.equal(runQueries[0].page, '1');
    assert.equal(runQueries[0].size, '25');

    // the table is searched on the server
    const filters = page.locator('[data-task-run-filters]');
    await filters.getByLabel('Search', { exact: true }).fill('nothing like it');
    await page.getByText('No tasks match.').first().waitFor();
    assert.equal(await facebookTask.count(), 0);
    const [filtered] = await Promise.all([
      page.waitForRequest((request) => request.url().includes('/api/task-runs?') && request.url().includes('status=failed')),
      filters.getByLabel('Status').selectOption('failed'),
    ]);
    assert.equal(new URL(filtered.url()).searchParams.get('q'), 'nothing like it');
    const [cleared] = await Promise.all([
      page.waitForRequest((request) => request.url().includes('/api/task-runs?') && !request.url().includes('status=')),
      filters.getByRole('button', { name: 'Clear' }).click(),
    ]);
    assert.equal(new URL(cleared.url()).searchParams.get('q'), null);
    await facebookTask.waitFor();
    await facebookTask.getByText('Resolve Facebook camera').click();
    const details = page.getByRole('dialog', { name: 'Task details' });
    await details.getByText('FD-ABC123 Resolve Facebook camera').waitFor();
    await details.getByText('fb-worker').waitFor();
    await details.getByRole('columnheader', { name: 'Ended' }).waitFor();
    assert.match(await details.getByRole('link', { name: 'Facebook camera body' }).getAttribute('href'), /open=1234567890/);
    // 31 events: a page of 25, then the rest
    await details.getByText('1–25 of 31 · page 1 of 2').waitFor();
    assert.equal(await details.locator('.task-details-events li').count(), 25);
    await details.getByRole('button', { name: 'Next ›' }).click();
    await details.getByText('26–31 of 31 · page 2 of 2').waitFor();
    assert.equal(await details.locator('.task-details-events li').count(), 6);
    await details.getByLabel('Find a listing').fill('lens 17');
    await details.getByText('1–1 of 1 · page 1 of 1').waitFor();
    await details.getByLabel('Find a listing').fill('');
    await details.getByRole('button', { name: 'Close' }).click();

    await facebookTask.getByRole('button', { name: 'Cancel task' }).click();
    await facebookTask.getByText('Cancelled', { exact: true }).waitFor();
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('a running task opens its assigned profile directly in Live View', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  const profileId = 'b'.repeat(64);
  const task = {
    task: { taskId: 'active-task', strategy: 'goofish_search', payload: { query: 'Pentax 67' } },
    sessionId: 's1', status: 'running', attempt: 1, browserProfileId: profileId,
  };
  const workers = [];
  try {
    await context.route(/\/api\/live-browsers(?:\?|$)/, (route) => route.fulfill({ json: {
      profiles: ['other-profile', 'goofish-search-explorer'],
      browsers: [
        { id: 'other-profile', profileId: 'a'.repeat(64), pages: [] },
        { id: 'goofish-search-explorer', profileId, pages: [] },
      ],
      canControl: false,
      canCollect: false,
    } }));
    await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: { tasks: [task], workers, canWrite: false } }));
    await page.route(/\/api\/task-runs\?/, (route) => route.fulfill({ json: { tasks: [task], total: 1, page: 1, lastPage: 1, size: 25, canWrite: false } }));
    await page.route(/\/api\/tasks\/active-task\?/, (route) => route.fulfill({ json: { task } }));
    await page.goto(baseUrl + '/?token=read-token#/tasks');
    await page.getByRole('tab', { name: 'Task History' }).click();
    const row = page.getByRole('row').filter({ hasText: 'Pentax 67' });
    const link = row.getByRole('link', { name: 'Go to Live View' });
    await link.waitFor();
    const [live] = await Promise.all([page.waitForEvent('popup'), link.click()]);
    await live.waitForFunction(() => document.querySelector('#browserSel')?.value === 'goofish-search-explorer', { timeout: 5_000 });
    const liveUrl = new URL(live.url());
    assert.equal(liveUrl.searchParams.get('token'), 'read-token');
    assert.equal(liveUrl.searchParams.get('profile'), profileId);
    assert.deepEqual(await live.locator('#browserSel option').allTextContents(), ['goofish-search-explorer (0 pages)']);
    await live.locator('#browserList [data-browser-id="goofish-search-explorer"]').waitFor();
    await page.getByRole('button', { name: 'Browsers', exact: true }).waitFor();
    // Clicking Show all reveals all running browser instances in the management list and preserves existing DOM nodes across refreshes.
    await live.evaluate(() => { window.__gfRow = document.querySelector('#browserList [data-browser-id="goofish-search-explorer"]'); });
    await live.getByRole('button', { name: 'Show all' }).click();
    await live.locator('#browserList [data-browser-id="other-profile"]').waitFor();
    assert.equal(await live.evaluate(() => window.__gfRow === document.querySelector('#browserList [data-browser-id="goofish-search-explorer"]')), true);
    assert.equal(await page.getByRole('dialog', { name: 'Task details' }).isVisible(), false);
    await row.getByText('Pentax 67').click();
    const taskDialog = page.getByRole('dialog', { name: 'Task details' });
    await taskDialog.getByRole('link', { name: 'Go to Live View' }).waitFor();
    // Clicking outside the modal closes it.
    await page.mouse.click(4, 4);
    await taskDialog.waitFor({ state: 'hidden', timeout: 3_000 });
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('Workers page starts a local worker with chosen profiles and ends it', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(5_000);
  const workers = [];
  const starts = [];
  const stops = [];
  try {
    await page.route(/\/api\/local-workers(?:\/[^?]+)?\?/, (route) => {
      const request = route.request();
      const parts = new URL(request.url()).pathname.split('/');
      if (request.method() === 'GET' && parts[4] === 'log') return route.fulfill({ json: { log: 'registered session s-1\n' } });
      if (request.method() === 'GET') {
        return route.fulfill({ json: { enabled: true, canWrite: true, profiles: ['facebook-marketplace', 'goofish-search-explorer'], workers } });
      }
      if (parts[4] === 'stop') {
        stops.push(decodeURIComponent(parts[3]));
        workers[0].running = false;
        workers[0].stoppedAt = new Date().toISOString();
        return route.fulfill({ status: 202, json: { worker: workers[0] } });
      }
      const body = request.postDataJSON();
      starts.push(body);
      workers.push({ id: body.workerId || 'local-worker-01', pid: 4242, running: true, stopping: false, startedAt: new Date().toISOString(),
        goofishProfile: body.goofishProfile, facebookProfile: body.facebookProfile });
      return route.fulfill({ status: 201, json: { worker: workers.at(-1) } });
    });
    await page.goto(`${baseUrl}/?token=test-token#/workers`);
    // one Workers list: the registered workers and the ones started here, side by side
    const list = page.locator('#workerFleet');
    await list.getByRole('row').filter({ hasText: 'healthy-endpoint-1' }).getByText('Remote', { exact: true }).waitFor();
    const add = page.locator('#localWorkers');
    await add.getByText('Add a worker on this server').click();
    // defaults to shared dynamic profile pool unless a profile is explicitly pinned
    assert.equal(await add.getByLabel('Goofish profile').inputValue(), '');
    assert.equal(await add.getByLabel('Facebook profile').inputValue(), '');
    await add.getByLabel('Goofish profile').selectOption('goofish-search-explorer');
    await add.getByRole('button', { name: 'Start worker' }).click();
    const row = list.getByRole('row').filter({ hasText: 'local-worker-01' });
    await row.getByText('starting', { exact: true }).waitFor();
    await row.getByText('Local', { exact: true }).waitFor();
    assert.deepEqual(starts, [{ workerId: '', goofishProfile: 'goofish-search-explorer', facebookProfile: '' }]);

    await row.getByText('local-worker-01', { exact: true }).click();
    const actions = page.locator('#workerActions');
    await actions.getByRole('button', { name: 'Output' }).click();
    await add.getByText('registered session s-1').waitFor();

    page.once('dialog', (dialog) => dialog.accept());
    await actions.getByRole('button', { name: 'Stop' }).click();
    await row.getByText('ended', { exact: true }).waitFor();
    assert.deepEqual(stops, ['local-worker-01']);
    await actions.getByRole('button', { name: 'Start again' }).waitFor();
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('Worker timeline keeps Overview and offers Detailed timetable with range controls and inline schedule edit', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(5_000);
  const now = Date.now();
  const schedule = {
    id: 'sched-tt-1',
    ref: 'GS-TT0001',
    label: 'Leica M6',
    enabled: true,
    intervalMs: 3_600_000,
    nextRunAt: new Date(now + 30 * 60_000).toISOString(),
    task: { taskId: 'sched-tt-1', strategy: 'goofish_search', taskType: 'collect_search_results', payload: { query: 'Leica M6', maxItems: 40 } },
  };
  const requestedUrls = [];
  const patches = [];
  try {
    await page.route(/\/api\/tasks(?:\?|$)/, (route) => {
      const url = route.request().url();
      requestedUrls.push(url);
      return route.fulfill({
        json: {
          canWrite: true,
          workers: [{ sessionId: 's-1', workerId: 'worker-01', marketplace: 'goofish', readiness: 'ready' }],
          schedules: [schedule],
          tasks: [],
          timeline: {
            from: new Date(now - 6 * 3_600_000).toISOString(),
            to: new Date(now).toISOString(),
            attempts: [{
              taskId: 't-run-1', ref: 'GS-RUN001', label: 'Leica M6', strategy: 'goofish_search',
              scheduleId: 'sched-tt-1', attempt: 1, sessionId: 's-1', workerId: 'worker-01',
              marketplace: 'goofish', startedAt: new Date(now - 90 * 60_000).toISOString(),
              endedAt: new Date(now - 85 * 60_000).toISOString(), outcome: 'succeeded',
            }],
          },
        },
      });
    });
    await page.route(/\/api\/task-schedules\/sched-tt-1(?:\?|$)/, (route) => {
      if (route.request().method() === 'PATCH') {
        const body = route.request().postDataJSON();
        patches.push(body);
        schedule.intervalMs = (body.intervalSeconds || 3600) * 1000;
        if (body.runAt) schedule.nextRunAt = body.runAt;
        if (typeof body.enabled === 'boolean') schedule.enabled = body.enabled;
        return route.fulfill({ json: { schedule } });
      }
      return route.continue();
    });

    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    // Schedules sub-tab is active by default; Timetable and Task History are hidden
    assert.equal(await page.locator('[data-timeline-panel="schedules"]').isHidden(), false);
    assert.equal(await page.locator('[data-timeline-panel="timetable"]').isHidden(), true);
    assert.equal(await page.locator('[data-timeline-panel="history"]').isHidden(), true);

    // Switch to full-page Timetable sub-tab
    await page.getByRole('tab', { name: 'Timetable' }).click();
    await page.locator('[data-task-timetable] svg[aria-label="Detailed worker timetable"]').waitFor();
    assert.equal(await page.locator('[data-timeline-panel="schedules"]').isHidden(), true);

    // Change range preset to 24h -> triggers /api/tasks?timelineFrom=...&timelineTo=...
    await page.locator('[data-tt-preset="24h"]').click();
    await page.waitForFunction(() => document.querySelector('[data-tt-preset="24h"]')?.classList.contains('is-active'));
    assert.ok(requestedUrls.some((u) => u.includes('timelineFrom=') && u.includes('timelineTo=')));

    // Open inline quick editor from agenda Edit button and save a new interval
    const agendaRow = page.locator('[data-tt-agenda-body] tr').filter({ hasText: 'GS-TT0001' }).first();
    await agendaRow.getByRole('button', { name: 'Edit' }).click();
    const editor = page.locator('[data-tt-editor]');
    await editor.getByText('Edit schedule GS-TT0001').waitFor();
    await editor.locator('input[type="number"]').fill('2');
    await editor.getByRole('button', { name: 'Save schedule' }).click();
    await page.waitForFunction(() => document.querySelector('[data-tt-editor]')?.hidden === true);
    assert.equal(patches.length, 1);
    assert.equal(patches[0].intervalSeconds, 7200);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('Task History shows Resolve all for collection tasks in both list and modal, not resolve tasks', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  const now = new Date().toISOString();
  const collectRun = {
    ref: 'GS-COL001',
    label: 'Pentax 67',
    status: 'succeeded',
    createdAt: now,
    startedAt: now,
    endedAt: now,
    result: { count: 4 },
    task: {
      taskId: 'collect-1',
      workerType: 'collector',
      taskType: 'collect_search_results',
      strategy: 'goofish_search',
      payload: { query: 'Pentax 67' },
    },
  };
  const resolveRun = {
    ref: 'GD-RES001',
    label: 'Resolve Pentax 67 body',
    status: 'succeeded',
    createdAt: now,
    startedAt: now,
    endedAt: now,
    result: { ok: true },
    task: {
      taskId: 'resolve-1',
      workerType: 'resolver',
      taskType: 'resolve_backlog_listing',
      strategy: 'goofish_detail',
      entityId: 'gf-1',
      payload: { listingTitle: 'Pentax 67 body' },
    },
  };
  const resolveCalls = [];
  try {
    await page.route(/\/api\/tasks(?:\?.*)?$/, (route) => route.fulfill({
      json: { tasks: [collectRun, resolveRun], schedules: [], workers: [], timeline: { attempts: [] }, canWrite: true },
    }));
    await page.route(/\/api\/task-runs(?:\?.*)?$/, (route) => route.fulfill({
      json: { tasks: [collectRun, resolveRun], total: 2, page: 1, lastPage: 1, size: 25, canWrite: true },
    }));
    await page.route(/\/api\/tasks\/collect-1\?details=1/, (route) => route.fulfill({
      json: {
        task: collectRun,
        attempts: [{ attempt: 1, workerId: 'local-1', startedAt: now, endedAt: now, outcome: 'succeeded' }],
        events: [{ event_type: 'listing_observed', listing_id: 'gf-1', detail_title: 'Pentax 67 body', event_at: now }],
      },
    }));
    await page.route(/\/api\/tasks\/resolve-1\?details=1/, (route) => route.fulfill({
      json: { task: resolveRun, attempts: [], events: [] },
    }));
    await page.route(/\/api\/tasks\/collect-1\/resolve-collected(?:\?|$)/, (route) => {
      resolveCalls.push(route.request().postDataJSON());
      return route.fulfill({
        status: 202,
        json: { groupId: 'RG-COL001', listingCount: 3, totalCollected: 4, skipped: [] },
      });
    });

    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.getByRole('tab', { name: 'Task History' }).click();
    const taskTable = page.getByRole('table', { name: 'Tasks' });
    const collectRow = taskTable.getByRole('row').filter({ hasText: 'GS-COL001' });
    const resolveRow = taskTable.getByRole('row').filter({ hasText: 'GD-RES001' });
    await collectRow.getByRole('button', { name: 'Resolve all' }).waitFor();
    assert.equal(await resolveRow.getByRole('button', { name: 'Resolve all' }).count(), 0);

    // Click Resolve all from the Task History list row
    await collectRow.getByRole('button', { name: 'Resolve all' }).click();
    await page.locator('[data-task-status]').getByText('Queued 3 resolve tasks (RG-COL001).').waitFor();
    assert.equal(resolveCalls.length, 1);
    assert.equal(resolveCalls[0].scope, 'unresolved');

    // Open collection task modal -> Resolve all button appears and triggers endpoint
    await collectRow.getByText('Pentax 67').click();
    const dialog = page.getByRole('dialog', { name: 'Task details' });
    await dialog.getByRole('button', { name: 'Resolve all' }).click();
    await dialog.locator('.view-progress-banner').getByText('Queued 3 resolve tasks (RG-COL001).').waitFor();
    assert.equal(resolveCalls.length, 2);
    await dialog.getByRole('button', { name: 'Close' }).click();

    // Open resolve task modal -> no Resolve all button
    await resolveRow.getByText('Resolve Pentax 67 body').click();
    await dialog.getByText('GD-RES001 Resolve Pentax 67 body').waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Resolve all' }).count(), 0);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('opening and closing an item, or a resolve finishing, keeps the listings on the same page', async () => {
  const mockServer = createMockMarketplaceMonitorServer({ listingCount: 60 });
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(5_000);
  const offsets = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/listings') offsets.push(Number(url.searchParams.get('offset') || 0));
  });
  try {
    await page.goto(`${baseUrl}/?token=test-token#/listings`);
    await page.locator('#listingsTable .tabulator-row').first().waitFor();
    await page.locator('#listingsTable .tabulator-page[data-page="2"]').click();
    await page.locator('#listingsTable .tabulator-row', { hasText: 'listing title 26 ' }).first().waitFor();
    const currentPage = () => page.locator('#listingsTable .tabulator-page.active').textContent();
    assert.equal(await currentPage(), '2');

    // the resolve tray's link opens an item by its address; closing it goes back
    await page.evaluate(() => { window.location.hash = '#/listings/mock-26'; });
    await page.evaluate(() => { window.location.hash = '#/listings'; });
    assert.equal(await currentPage(), '2', 'still on page 2');
    assert.equal(offsets.at(-1), 25, 'the reload fetched page 2, not page 1');
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('the Columns panel shows, hides and orders listing columns, and remembers them', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.setDefaultTimeout(5_000);
  const headers = () => page.locator('#listingsTable .tabulator-col:visible .tabulator-col-title').allTextContents();
  try {
    await page.goto(`${baseUrl}/?token=test-token#/listings`);
    await page.locator('#listingsTable .tabulator-row').first().waitFor();
    assert.ok(!(await headers()).includes('Location'), 'extra columns start hidden');

    await page.locator('#columnsToggleButton').click();
    const panel = page.locator('#columnsPopover');
    await panel.getByLabel('Seller', { exact: true }).uncheck();
    // room for Location beside the docked actions column: narrow tables drop the last columns
    await panel.getByLabel('Seen', { exact: true }).uncheck();
    await panel.getByLabel('Completed', { exact: true }).uncheck();
    await panel.getByLabel('Location', { exact: true }).check();
    await panel.getByRole('button', { name: 'Move Status up' }).click();
    let shown = await headers();
    assert.ok(!shown.includes('Seller'));
    assert.ok(shown.includes('Location'));
    assert.deepEqual(shown.slice(0, 3), ['Title', 'Status', 'Price']);

    await page.reload();
    await page.locator('#listingsTable .tabulator-row').first().waitFor();
    shown = await headers();
    assert.deepEqual(shown.slice(0, 3), ['Title', 'Status', 'Price'], 'the order is remembered');
    assert.ok(!shown.includes('Seller') && shown.includes('Location'), 'so is what shows');

    await page.locator('#columnsToggleButton').click();
    await panel.getByRole('button', { name: 'Reset to default' }).click();
    shown = await headers();
    assert.deepEqual(shown.slice(0, 3), ['Title', 'Price', 'Status']);
    assert.ok(shown.includes('Seller') && !shown.includes('Location'));
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('while selecting, a click anywhere on a row marks it instead of opening it', async () => {
  const mockServer = createMockMarketplaceMonitorServer({ listingCount: 30 });
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.setDefaultTimeout(5_000);
  try {
    await page.goto(`${baseUrl}/?token=test-token#/listings`);
    await page.locator('#listingsTable .tabulator-row').first().waitFor();
    await page.locator('#toggleSelectModeButton').click();
    const row = page.locator('#listingsTable .tabulator-row').nth(2);
    const box = row.locator('.listing-row-checkbox');
    const count = () => page.locator('#selectedListingsCount').textContent();

    // the title cell, another cell, and the row's checkbox all mark the same way
    const checked = row.locator('.listing-row-checkbox:checked');
    const counted = (text) => page.waitForFunction((want) => document.querySelector('#selectedListingsCount')?.textContent === want, text);
    await row.locator('.title-cell').click();
    await checked.waitFor();   // the title click marks the row
    await counted('1 selected');
    await row.locator('.tabulator-cell[tabulator-field="numeric_price"]').click();
    await checked.waitFor({ state: 'detached' });   // a second click on another cell unmarks it
    await box.click();
    await checked.waitFor();   // the checkbox marks it too
    await counted('1 selected');
    assert.equal(await box.isChecked(), true);
    assert.equal(await count(), '1 selected');
    assert.equal(await page.locator('#snapshotPanel').isHidden(), true, 'no row opened while selecting');

    // done selecting: a click opens the listing again
    await page.locator('#toggleSelectModeButton').click();
    await row.locator('.title-cell').click();
    await page.locator('#snapshotPanel:not([hidden])').waitFor();
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('moving columns keeps the Columns panel (and the phone drawer) open; a highlighted row stays opaque under its frozen title', async () => {
  const mockServer = createMockMarketplaceMonitorServer({ listingCount: 30 });
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 780 } });
  page.setDefaultTimeout(5_000);
  const headers = () => page.locator('#listingsTable .tabulator-col .tabulator-col-title').allTextContents();
  try {
    await page.goto(`${baseUrl}/?token=test-token#/listings`);
    await page.locator('#listingsTable .tabulator-row').first().waitFor();
    await page.locator('#resultsBulkHandle').click();
    await page.locator('#columnsToggleButton').click();
    const panel = page.locator('#columnsPopover');
    await panel.getByRole('button', { name: 'Move Status down' }).click();
    await panel.getByRole('button', { name: 'Move Status down' }).click();
    assert.equal(await panel.isVisible(), true, 'the Columns panel stays open');
    assert.equal(await page.locator('#resultsBulkBar').evaluate((el) => el.classList.contains('is-open')), true, 'the drawer stays open');
    const order = await headers();
    assert.ok(order.indexOf('Status') > order.indexOf('Source'), `Status moved down: ${order.join(',')}`);
    await page.locator('#resultsBulkHandle').click();   // the tab folds the drawer
    await page.waitForFunction(() => !document.getElementById('resultsBulkBar').classList.contains('is-open'));

    // open a listing, come back: its row is highlighted, with an opaque frozen title and no strip
    await page.locator('#listingsTable .tabulator-row').nth(1).locator('.title-cell').click();
    await page.locator('#snapshotPanel:not([hidden])').waitFor();
    await page.locator('#snapshotPanel').getByRole('button', { name: 'Close' }).first().click();
    const row = page.locator('#listingsTable .tabulator-row.is-last-opened');
    await row.waitFor();
    const look = await row.evaluate((el) => ({
      strip: getComputedStyle(el).boxShadow,
      frozenBg: getComputedStyle(el.querySelector('.tabulator-cell.tabulator-frozen')).backgroundImage,
      frozenColor: getComputedStyle(el.querySelector('.tabulator-cell.tabulator-frozen')).backgroundColor,
    }));
    assert.equal(look.strip, 'none', 'no side strip');
    assert.match(look.frozenBg, /gradient/, 'highlight laid over a solid colour');
    assert.doesNotMatch(look.frozenColor, /rgba\(.*, 0(\.\d+)?\)$/, `frozen cell is opaque: ${look.frozenColor}`);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('Task History supports preset pills, grouped RG- rows, and Resolve Group modal drill-down', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  const now = new Date().toISOString();
  const groupRow = {
    isGroup: true,
    groupId: 'RG-SOLD99',
    ref: 'RG-SOLD99',
    label: 'Sold check (absent): pentax 67',
    status: 'succeeded',
    createdAt: now,
    startedAt: now,
    endedAt: now,
    workerId: 'local-1',
    task: {
      taskId: 'group:RG-SOLD99',
      workerType: 'resolver',
      taskType: 'resolve_group',
      strategy: 'facebook_detail',
      payload: { groupId: 'RG-SOLD99', groupLabel: 'Sold check (absent): pentax 67' },
    },
    groupSummary: {
      groupId: 'RG-SOLD99',
      label: 'Sold check (absent): pentax 67',
      total: 3,
      queued: 0,
      running: 0,
      succeeded: 2,
      failed: 1,
      cancelled: 0,
    },
  };
  const childOk = {
    ref: 'FD-OK0001',
    label: 'Resolve Pentax 67 ok',
    status: 'succeeded',
    createdAt: now,
    workerId: 'local-1',
    task: { taskId: 'child-ok', workerType: 'resolver', taskType: 'resolve_backlog_listing', strategy: 'facebook_detail', entityId: '1', payload: { listingTitle: 'Pentax 67 ok' } },
  };
  const childFail = {
    ref: 'FD-FAIL01',
    label: 'Resolve Pentax 67 fail',
    status: 'failed',
    lastError: 'LISTING_UNAVAILABLE',
    createdAt: now,
    workerId: 'local-1',
    task: { taskId: 'child-fail', workerType: 'resolver', taskType: 'resolve_backlog_listing', strategy: 'facebook_detail', entityId: '2', payload: { listingTitle: 'Pentax 67 fail' } },
  };
  const seenQueries = [];
  try {
    await page.route(/\/api\/tasks(?:\?.*)?$/, (route) => route.fulfill({
      json: { tasks: [], schedules: [], workers: [], timeline: { attempts: [] }, canWrite: true },
    }));
    await page.route(/\/api\/task-runs(?:\?.*)?$/, (route) => {
      const url = new URL(route.request().url());
      seenQueries.push(Object.fromEntries(url.searchParams.entries()));
      if (url.searchParams.get('groupId') === 'RG-SOLD99') {
        return route.fulfill({ json: { tasks: [childOk, childFail], total: 2, page: 1, lastPage: 1, size: 200, grouped: false, canWrite: true } });
      }
      return route.fulfill({ json: { tasks: [groupRow], total: 1, page: 1, lastPage: 1, size: 25, grouped: true, canWrite: true } });
    });

    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.getByRole('tab', { name: 'Task History' }).click();
    const taskTable = page.getByRole('table', { name: 'Tasks' });
    const row = taskTable.getByRole('row').filter({ hasText: 'RG-SOLD99' });
    await row.getByText('2/3 done · 1 failed').waitFor();
    await row.getByRole('button', { name: 'Retry failed' }).waitFor();
    assert.equal(seenQueries[0].grouped, '1');

    // Preset pill + 24h window send expected params
    await page.locator('[data-task-preset="sold_checks"]').click();
    await page.waitForFunction(() => document.querySelector('[data-task-preset="sold_checks"]')?.classList.contains('is-active'));
    await page.locator('[data-task-since="24h"]').click();
    await page.waitForFunction(() => document.querySelector('[data-task-since="24h"]')?.classList.contains('is-active'));
    assert.ok(seenQueries.some((q) => q.preset === 'sold_checks' && q.since === '24h' && q.grouped === '1'));

    // Clicking the grouped RG- row opens the Resolve Group modal with Failed only filter
    await row.getByText('Sold check (absent): pentax 67').click();
    const dialog = page.getByRole('dialog', { name: 'Task details' });
    await dialog.getByText('RG-SOLD99 Sold check (absent): pentax 67').waitFor();
    assert.equal(await dialog.locator('.task-group-children-table tbody tr').count(), 2);
    await dialog.getByRole('button', { name: 'Failed only (1)' }).click();
    assert.equal(await dialog.locator('.task-group-children-table tbody tr').count(), 1);
    await dialog.getByText('FD-FAIL01').waitFor();
    await dialog.getByRole('button', { name: 'Close' }).click();
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('editing a schedule on a wide screen opens a dialog with its next run, marks its row, shows the load, and sends only what changed', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5_000);
  const nextRunAt = new Date(Date.now() + 2 * 3_600_000);
  nextRunAt.setSeconds(0, 0);
  const schedules = [{
    id: 's-van', ref: 'FE-VANC01', label: 'pentax 67, mamiya 7',
    task: { strategy: 'facebook_explore', payload: { query: 'pentax 67, mamiya 7', seedQueries: ['pentax 67', 'mamiya 7'], area: 'vancouver', randomWalksBetweenSeeds: 1 } },
    intervalMs: 900_000, nextRunAt: nextRunAt.toISOString(), enabled: true, latestTask: { status: 'succeeded' },
  }];
  const patches = [];
  try {
    await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
    await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: { tasks: [], schedules, timeline: { attempts: [] }, workers: [], canWrite: true } }));
    await page.route(/\/api\/task-runs\?/, (route) => route.fulfill({ json: { tasks: [], total: 0, page: 1, lastPage: 1, size: 25, canWrite: true } }));
    const checks = [];
    await page.route(/\/api\/task-schedules(?:\/[^?]+)?\?/, (route) => {
      const body = route.request().postDataJSON();
      if (body.dryRun) {
        checks.push(body);
        return route.fulfill({ json: { ok: true, dryRun: true, errors: [], facts: ['"pentax 67": 1,234 collected listings mention it so far.'],
          changes: [{ field: 'walks', from: 1, to: 0 }, { field: 'every', from: '15m', to: '1h' }] } });
      }
      patches.push(body);
      return route.fulfill({ json: { updated: true } });
    });
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    const row = page.getByRole('table', { name: 'Schedules' }).getByRole('row').filter({ hasText: 'FE-VANC01' });
    await row.getByRole('button', { name: 'Edit' }).click();

    const dialog = page.locator('[data-schedule-dialog]');
    await dialog.getByRole('heading', { name: /Edit schedule FE-VANC01/ }).waitFor();
    assert.equal(await dialog.locator('form.task-queue-form').count(), 1, 'the form moved into the dialog');
    assert.equal(await row.evaluate((el) => el.classList.contains('is-editing')), true, 'the edited row is marked');
    const shown = await dialog.getByLabel('Next run', { exact: true }).inputValue();
    assert.equal(shown, await page.evaluate((iso) => {
      const d = new Date(iso); const p = (v) => String(v).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    }, nextRunAt.toISOString()), 'the next run is filled in');

    const load = dialog.locator('[data-task-load]');
    assert.match(await load.textContent(), /About 4 searches per run · about 384 a day/);
    await dialog.getByLabel('Random walks / seed').fill('0');
    assert.match(await load.textContent(), /About 2 searches per run · about 192 a day/);
    assert.equal(await load.evaluate((el) => el.classList.contains('is-heavy')), false);
    await dialog.getByLabel('Schedule', { exact: true }).selectOption('300');
    assert.equal(await load.evaluate((el) => el.classList.contains('is-heavy')), true, 'heavy Facebook load is flagged');
    await dialog.getByLabel('Schedule', { exact: true }).selectOption('3600');

    // an edit is checked before it is saved: what changes, and what it covers
    await dialog.getByRole('button', { name: 'Check changes' }).click();
    const preview = dialog.locator('.task-edit-preview');
    await preview.locator('.task-edit-changes').waitFor();
    assert.match(await preview.innerText(), /2 changes[\s\S]*Related-title walks: 1 → 0[\s\S]*Repeats: 15m → 1h[\s\S]*1,234 collected listings mention it/);
    assert.equal(checks.length, 1);
    assert.equal(patches.length, 0, 'a check saves nothing');
    // a change after the check asks for a new one
    await dialog.getByLabel('Schedule', { exact: true }).selectOption('14400');
    await dialog.getByRole('button', { name: 'Check changes' }).waitFor();
    assert.match(await preview.innerText(), /Changed since the check/);
    await dialog.getByLabel('Schedule', { exact: true }).selectOption('3600');
    await dialog.getByRole('button', { name: 'Check changes' }).click();
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await page.waitForFunction(() => !document.querySelector('[data-schedule-dialog]').open);
    assert.equal(patches.length, 1);
    assert.equal(patches[0].intervalSeconds, 3600);
    assert.equal(patches[0].randomWalksBetweenSeeds, 0);
    assert.equal('runAt' in patches[0], false, 'an untouched next run is not sent');
    assert.equal(await page.locator('#taskQueue > div [data-task-form-title]').isVisible(), true);
    assert.equal(await page.locator('[data-schedule-dialog] form').count(), 0, 'the form went back');

    // Esc ends an edit without saving
    await row.getByRole('button', { name: 'Edit' }).click();
    await dialog.getByRole('heading', { name: /Edit schedule FE-VANC01/ }).waitFor();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-schedule-dialog]').open);
    assert.equal(patches.length, 1);
    assert.equal(await row.evaluate((el) => el.classList.contains('is-editing')), false);
    assert.equal(await page.getByRole('button', { name: 'Queue task' }).isVisible(), true, 'back to a new-task form');
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('a task shows where it came from, and leads back to the schedule that made it', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5_000);
  const schedule = {
    id: 'sched-van', ref: 'S-VAN001', label: 'pentax 67, mamiya 7',
    task: { strategy: 'facebook_explore', payload: { query: 'pentax 67, mamiya 7', area: 'vancouver' } },
    intervalMs: 900_000, nextRunAt: new Date(Date.now() + 600_000).toISOString(), enabled: true, latestTask: { status: 'succeeded' },
  };
  const run = (taskId, label, origin, extra = {}) => ({
    ref: `T-${taskId.toUpperCase()}`, label, status: 'succeeded', createdAt: '2026-12-09T08:00:00Z', origin,
    task: { taskId, taskType: 'collect_search_results', strategy: 'facebook_explore', payload: { query: label } }, ...extra,
  });
  const tasks = [
    run('auto1', 'Scheduled pentax run', { kind: 'schedule', scheduleId: 'sched-van', scheduleRef: 'S-VAN001', label: 'pentax 67, mamiya 7' }, { scheduleId: 'sched-van' }),
    run('hand1', 'Run now pentax', { kind: 'schedule_run_now', scheduleId: 'sched-van', scheduleRef: 'S-VAN001' }, { scheduleId: 'sched-van' }),
    run('hook1', 'Resolve sold camera', { kind: 'hook', hook: 'sold-tracker', groupId: 'RG-SOLD01', groupLabel: 'Sold check (absent): pentax 67' }),
    run('page1', 'Queued leica', { kind: 'tasks_page' }),
    run('gone1', 'Old schedule run', { kind: 'schedule', scheduleId: 'sched-gone', scheduleRef: 'S-GONE01', derived: true }, { scheduleId: 'sched-gone' }),
  ];
  try {
    await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
    await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: { tasks: [], schedules: [schedule], timeline: { attempts: [] }, workers: [], canWrite: true } }));
    await page.route(/\/api\/task-runs\?/, (route) => route.fulfill({ json: { tasks, total: tasks.length, page: 1, lastPage: 1, size: 25, canWrite: true } }));
    await page.route(/\/api\/tasks\/auto1\?/, (route) => route.fulfill({ json: { task: tasks[0], attempts: [], events: [] } }));
    await page.route(/\/api\/tasks\/gone1\?/, (route) => route.fulfill({ json: { task: tasks[4], attempts: [], events: [] } }));
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.getByRole('table', { name: 'Schedules' }).getByRole('row').filter({ hasText: 'S-VAN001' }).waitFor();
    await page.getByRole('tab', { name: 'Task History' }).click();

    const history = page.getByRole('table', { name: 'Tasks' });
    const originOf = (text) => history.getByRole('row').filter({ hasText: text }).locator('.task-origin').textContent();
    await history.getByRole('row').filter({ hasText: 'Scheduled pentax run' }).waitFor();
    assert.equal(await originOf('Scheduled pentax run'), 'Schedule S-VAN001');
    assert.equal(await originOf('Run now pentax'), 'Run now · S-VAN001');
    assert.equal(await originOf('Resolve sold camera'), 'Hook · Sold tracker');
    assert.equal(await originOf('Queued leica'), 'Tasks page');
    assert.match(await history.getByRole('row').filter({ hasText: 'Scheduled pentax run' }).locator('.task-origin').getAttribute('title'), /S-VAN001 · “pentax 67, mamiya 7” · every 15 min/);

    // a deleted schedule is named, with nothing to jump to
    await history.getByRole('row').filter({ hasText: 'Old schedule run' }).getByText('Old schedule run').click();
    const details = page.getByRole('dialog', { name: 'Task details' });
    await details.getByText(/Schedule S-GONE01 · schedule deleted/).waitFor();
    assert.equal(await details.getByRole('button', { name: 'Show schedule' }).count(), 0);
    await page.keyboard.press('Escape');
    await details.waitFor({ state: 'hidden' });

    // from a scheduled run to its schedule
    await history.getByRole('row').filter({ hasText: 'Scheduled pentax run' }).getByText('Scheduled pentax run').click();
    await details.getByText(/Schedule S-VAN001 · “pentax 67, mamiya 7” · every 15 min/).waitFor();
    await details.getByRole('button', { name: 'Show schedule' }).click();
    await details.waitFor({ state: 'hidden' });
    const scheduleRow = page.getByRole('table', { name: 'Schedules' }).getByRole('row').filter({ hasText: 'S-VAN001' });
    await scheduleRow.waitFor();
    assert.equal(await scheduleRow.evaluate((element) => element.classList.contains('is-flash')), true, 'the schedule is marked');
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('a collect report shows new, updated and same as tiles and chips that narrow its events', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    const run = {
      ref: 'FE-7Q2K1D', label: 'pentax 67', status: 'succeeded', createdAt: '2026-12-10T06:13:00Z', endedAt: '2026-12-10T06:16:40Z',
      task: { taskId: 'collect-task', taskType: 'collect_search_results', strategy: 'facebook_search', payload: { query: 'pentax 67' } },
      result: { count: 6, newCount: 2, updatedCount: 1, unchangedCount: 3, stopReason: 'max_items' },
    };
    const events = ['new', 'new', 'existing_updated', 'existing_same', 'existing_same', 'existing_same'].map((outcome, n) => ({
      event_type: 'listing_observed', outcome, listing_id: `55${n}`, card_title: `Pentax lens ${n}`, event_at: '2026-12-10T06:15:00Z',
    }));
    await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
    await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: { tasks: [run], schedules: [], timeline: { attempts: [] }, workers: [], canWrite: true } }));
    await page.route(/\/api\/task-runs\?/, (route) => route.fulfill({ json: { tasks: [run], total: 1, page: 1, lastPage: 1, size: 25, canWrite: true } }));
    await page.route(/\/api\/tasks\/collect-task\?/, (route) => route.fulfill({ json: { task: run, attempts: [], events } }));
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.getByRole('tab', { name: 'Task History' }).click();
    const row = page.getByRole('table', { name: 'Tasks' }).getByRole('row').filter({ hasText: 'FE-7Q2K1D' });

    // the Result cell's chip opens the task with its events narrowed to that outcome
    await row.getByRole('button', { name: '1 updated' }).click();
    const details = page.getByRole('dialog', { name: 'Task details' });
    const tiles = details.getByRole('group', { name: 'Listings found' });
    await tiles.waitFor();
    assert.equal(await tiles.getByRole('button', { name: /^updated\s*1$/i }).getAttribute('aria-pressed'), 'true');
    const outcomes = details.getByRole('group', { name: 'Listing outcome' });
    assert.equal(await outcomes.getByRole('button', { name: 'Updated 1' }).getAttribute('aria-pressed'), 'true');
    await details.getByText('1–1 of 1 · page 1 of 1').waitFor();
    // the counts sit in the tiles, not repeated in the facts; the stop reason stays
    await details.getByText('max items', { exact: true }).waitFor();

    // a tile narrows the events, and the pills follow
    await tiles.getByRole('button', { name: /^same\s*3$/i }).click();
    await details.getByText('1–3 of 3 · page 1 of 1').waitFor();
    assert.equal(await outcomes.getByRole('button', { name: 'Same 3' }).getAttribute('aria-pressed'), 'true');
    // and a pill moves the tiles
    await outcomes.getByRole('button', { name: 'All 6' }).click();
    await details.getByText('1–6 of 6 · page 1 of 1').waitFor();
    assert.equal(await tiles.getByRole('button', { name: /^listings\s*6$/i }).getAttribute('aria-pressed'), 'true');

    // search, event type and page size share one row instead of stacking
    const boxes = await Promise.all([details.getByLabel('Find a listing'), details.getByLabel('Event type'), details.getByLabel('Events per page')]
      .map((control) => control.boundingBox()));
    assert.ok(boxes.every((box) => Math.abs(box.y - boxes[0].y) < 4), `filters on one row: ${JSON.stringify(boxes.map((box) => box.y))}`);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('a task and a resolve batch have their own address, and a batch task leads back to its batch', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5_000);
  const now = new Date().toISOString();
  const groupRow = {
    isGroup: true, groupId: 'RG-6PR9OR', ref: 'RG-6PR9OR', label: 'Filtered (2)', status: 'succeeded', createdAt: now,
    task: { taskId: 'group:RG-6PR9OR', taskType: 'resolve_backlog_listing', strategy: 'facebook_detail', payload: { groupId: 'RG-6PR9OR', groupLabel: 'Filtered (2)' } },
    groupSummary: { groupId: 'RG-6PR9OR', label: 'Filtered (2)', total: 2, queued: 0, running: 0, succeeded: 2, failed: 0, cancelled: 0 },
  };
  const child = (n, title) => ({
    ref: `FD-QZ000${n}`, label: `Resolve ${title}`, status: 'succeeded', createdAt: now, workerId: 'generic-staging-remote-worker-01',
    task: { taskId: `child-${n}`, taskType: 'resolve_backlog_listing', strategy: 'facebook_detail', entityId: `18${n}`, payload: { listingTitle: title, groupId: 'RG-6PR9OR', groupLabel: 'Filtered (2)' } },
    result: { availability: 'unknown', detailRecord: { listingContent: { price: 'CA$ 75' } } },
  });
  const children = [child(1, 'Mamiya ZE-2 Quartz'), child(2, 'Vintage Olympus OM-1 35mm Film SLR Camera with a very long title that wraps')];
  try {
    await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
    await page.route(/\/api\/tasks(?:\?.*)?$/, (route) => route.fulfill({ json: { tasks: [], schedules: [], workers: [], timeline: { attempts: [] }, canWrite: true } }));
    await page.route(/\/api\/task-runs(?:\?.*)?$/, (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get('groupId') === 'RG-6PR9OR') return route.fulfill({ json: { tasks: children, total: 2, page: 1, lastPage: 1, size: 200, canWrite: true } });
      if (params.get('q') === 'fd-qz0001') return route.fulfill({ json: { tasks: [children[0]], total: 1, page: 1, lastPage: 1, size: 25, canWrite: true } });
      return route.fulfill({ json: { tasks: [groupRow], total: 1, page: 1, lastPage: 1, size: 25, grouped: true, canWrite: true } });
    });
    await page.route(/\/api\/tasks\/child-\d\?/, (route) => {
      const found = children.find((entry) => route.request().url().includes(`/api/tasks/${entry.task.taskId}?`));
      return route.fulfill({ json: { task: found, attempts: [], events: [] } });
    });
    const details = page.getByRole('dialog', { name: 'Task details' });

    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.getByRole('tab', { name: 'Task History' }).click();
    await page.getByRole('table', { name: 'Tasks' }).getByText('Filtered (2)').first().click();
    await details.getByText('RG-6PR9OR Filtered (2)').waitFor();
    await page.waitForFunction(() => location.hash === '#/tasks/batches/RG-6PR9OR');
    // the ref keeps its own column: nothing spills into the task title
    const ref = details.locator('.task-group-children-table tbody tr td:first-child').first();
    assert.ok(await ref.evaluate((cell) => cell.scrollWidth <= cell.clientWidth), 'ref fits its column');
    await details.locator('.task-group-children-table').getByText('Captured · CA$ 75').first().waitFor();

    // a task of the batch: its own address, and a way back to the batch
    await details.getByText('FD-QZ0001').click();
    await details.getByText('FD-QZ0001 Resolve Mamiya ZE-2 Quartz').waitFor();
    await page.waitForFunction(() => location.hash === '#/tasks/FD-QZ0001');
    await details.getByText('Resolve batch RG-6PR9OR · Filtered (2) (from Listings)').waitFor();
    await details.getByRole('button', { name: 'Back to resolve batch RG-6PR9OR' }).click();
    await details.getByText('RG-6PR9OR Filtered (2)').waitFor();
    await page.waitForFunction(() => location.hash === '#/tasks/batches/RG-6PR9OR');

    // the browser's Back does the same
    await details.getByText('FD-QZ0002').click();
    await details.getByText(/^FD-QZ0002 Resolve Vintage Olympus/).waitFor();
    await page.goBack();
    await details.getByText('RG-6PR9OR Filtered (2)').waitFor();
    // closing leaves the address where it was before the batch
    await details.getByRole('button', { name: 'Close' }).click();
    await page.waitForFunction(() => location.hash === '#/tasks');
    await details.waitFor({ state: 'hidden' });

    // the addresses open on their own: a task by its ref, and a batch
    await page.goto(`${baseUrl}/?token=test-token#/tasks/FD-QZ0001`);
    await details.getByText('FD-QZ0001 Resolve Mamiya ZE-2 Quartz').waitFor();
    await details.getByRole('button', { name: 'Close' }).click();
    await page.waitForFunction(() => location.hash === '#/tasks');
    await page.goto(`${baseUrl}/?token=test-token#/tasks/batches/RG-6PR9OR`);
    await details.getByText('RG-6PR9OR').first().waitFor();
    await details.locator('.task-group-children-table tbody tr').nth(1).waitFor();
    assert.equal(await details.locator('.task-group-children-table tbody tr').count(), 2);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('a failed resolve says what became of the listing and shows the page the browser ended on', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5_000);
  const now = new Date().toISOString();
  const failed = {
    ref: 'FD-GONE01', label: 'Resolve Leica M6 Classic', status: 'failed', createdAt: now, workerId: 'local-worker-01',
    lastError: 'Listing details are not accessible: Facebook showed /marketplace/toronto/ instead of the listing', lastErrorCode: 'detail_inaccessible',
    task: { taskId: 'gone-1', taskType: 'resolve_backlog_listing', strategy: 'facebook_detail', entityId: '2165153150952040', payload: { listingTitle: 'Leica M6 Classic' } },
    result: { failure: {
      errorCode: 'detail_inaccessible', outcome: 'gone', daysOutOfSearch: 224.4, listedDays: 3.1,
      finalUrl: 'https://www.facebook.com/marketplace/toronto/', pageTitle: 'Marketplace',
      screenshot: '/files/artifacts/marketplace-homepage/task-screenshots/2165153150952040/lease.jpg',
    } },
  };
  try {
    await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
    await page.route(/\/api\/tasks(?:\?.*)?$/, (route) => route.fulfill({ json: { tasks: [], schedules: [], workers: [], timeline: { attempts: [] }, canWrite: true } }));
    await page.route(/\/api\/task-runs(?:\?.*)?$/, (route) => route.fulfill({ json: { tasks: [failed], total: 1, page: 1, lastPage: 1, size: 25, canWrite: true } }));
    await page.route(/\/api\/tasks\/gone-1\?/, (route) => route.fulfill({ json: { task: failed, attempts: [], events: [] } }));
    await page.route(/\/files\/artifacts\/.*\.jpg$/, (route) => route.fulfill({ contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) }));
    const details = page.getByRole('dialog', { name: 'Task details' });

    await page.goto(`${baseUrl}/?token=test-token#/tasks/gone-1`);
    await details.getByText('FD-GONE01 Resolve Leica M6 Classic').waitFor();
    await details.getByText('Gone, sold or withdrawn · no search has shown it for 224 days · in searches for 3 days').waitFor();
    await details.getByText(/^Listing not shown — /).waitFor();
    const shown = details.getByRole('link', { name: 'Marketplace' });
    assert.equal(await shown.getAttribute('href'), 'https://www.facebook.com/marketplace/toronto/');
    await details.getByText('· /marketplace/toronto/').waitFor();
    const shot = details.getByRole('img', { name: 'The page the browser showed' });
    assert.equal(await shot.getAttribute('src'), failed.result.failure.screenshot);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('the Workers page shows what each browser can do, and Check now queues a check on that browser', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5_000);
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const health = {
    canWrite: true,
    browsers: [{
      workerId: 'local-worker-01', profileId: '82bf6bde44ca8606', profileName: 'goofish-main', sites: ['goofish', 'facebook'], online: true, reportedAt: iso(0), browserState: 'idle',
      cells: [
        { strategy: 'facebook_search', label: 'Facebook search', status: 'ok', reason: '', lastAt: iso(5), lastOkAt: iso(5), counts: { ok: 3, degraded: 0, blocked: 0 } },
        { strategy: 'facebook_detail', label: 'Facebook resolve', status: 'degraded', reason: 'Listing not shown', lastAt: iso(30), lastOkAt: iso(120), counts: { ok: 2, degraded: 1, blocked: 0 } },
        { strategy: 'goofish_search', label: 'Goofish search', status: 'blocked', reason: 'Signed out', lastAt: iso(60), lastOkAt: '', counts: { ok: 0, degraded: 0, blocked: 1 } },
        { strategy: 'goofish_detail', label: 'Goofish resolve', status: 'unknown', reason: 'Not run recently', lastAt: '', lastOkAt: '', counts: { ok: 0, degraded: 0, blocked: 0 } },
      ],
    }],
  };
  const posted = [];
  try {
    await page.route(/\/api\/browser-health(?:\?.*)?$/, (route) => route.fulfill({ json: health }));
    await page.route(/\/api\/browser-health\/check(?:\?.*)?$/, (route) => {
      posted.push(route.request().postDataJSON());
      return route.fulfill({ status: 201, json: { profileId: 'goofish-main', queued: [{ strategy: 'goofish_search', ref: 'GS-AB12CD' }, { strategy: 'facebook_search', ref: 'FS-EF34GH' }], skipped: [] } });
    });
    await page.goto(`${baseUrl}/?token=test-token#/workers`);
    const cells = page.getByRole('list', { name: 'What goofish-main can do' });
    await cells.waitFor();
    const text = (await cells.locator('li').allInnerTexts()).map((entry) => entry.replace(/\s+/g, ' ').trim());
    assert.match(text[0], /^Facebook search OK 5 min ago$/i);
    assert.match(text[1], /^Facebook resolve Trouble 30 min ago · Listing not shown$/i);
    assert.match(text[2], /^Goofish search Blocked 1 h ago · Signed out$/i);
    assert.match(text[3], /^Goofish resolve Not run lately Not run recently$/i);
    await page.getByRole('button', { name: 'Check now' }).click();
    await page.getByText('Queued on this browser: GS-AB12CD, FS-EF34GH.', { exact: false }).waitFor();
    assert.deepEqual(posted, [{ profileId: '82bf6bde44ca8606', workerId: 'local-worker-01' }]);
    await page.getByText('Goofish (闲鱼) + Facebook · local-worker-01 · idle').waitFor();
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('task history polls without redrawing rows that did not change, and new tasks do not move the row being read', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 700 } });
  const run = (n, status = 'succeeded') => ({
    ref: `T-${String(n).padStart(5, '0')}`, label: `pentax run ${n}`, status, createdAt: new Date(Date.UTC(2026, 11, 10, 0, n)).toISOString(), origin: { kind: 'tasks_page' },
    task: { taskId: `task-${n}`, taskType: 'collect_search_results', strategy: 'facebook_search', payload: { query: `pentax ${n}` } },
  });
  let tasks = Array.from({ length: 25 }, (_, i) => run(100 - i));
  try {
    await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
    // the history reloads when the tasks summary moves, as it does while tasks run
    let polls = 0;
    await page.route(/\/api\/tasks(?:\?.*)?$/, (route) => route.fulfill({ json: { tasks: [], schedules: [], timeline: { attempts: [] }, workers: [], canWrite: true, poll: polls++ } }));
    await page.route(/\/api\/task-runs\?/, (route) => route.fulfill({ json: { tasks, total: 200 + Number(tasks[0].ref.slice(2)) - 75, page: 1, lastPage: 9, size: 25, canWrite: true } }));
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.getByRole('tab', { name: 'Task History' }).click();
    const history = page.getByRole('table', { name: 'Tasks' });
    await history.getByRole('row').filter({ hasText: 'pentax run 100' }).waitFor();

    // read from the middle of the list
    const reading = history.getByRole('row').filter({ hasText: 'pentax run 85' });
    await reading.evaluate((row) => row.scrollIntoView({ block: 'center' }));
    const before = await reading.evaluate((row) => { window.__readRow = row; window.__otherRow = row.nextElementSibling; return row.getBoundingClientRect().top; });

    // a poll with one status changed: only that row is redrawn
    tasks = tasks.map((task) => (task.ref === 'T-00090' ? { ...task, status: 'failed' } : task));
    await history.getByRole('row').filter({ hasText: 'pentax run 90' }).filter({ hasText: 'Failed' }).waitFor({ timeout: 12_000 });
    assert.equal(await reading.evaluate((row) => row === window.__readRow && window.__otherRow.isConnected), true, 'unchanged rows are kept');

    // two new tasks on top: the row being read stays where it was on screen
    tasks = [run(102, 'queued'), run(101, 'queued'), ...tasks.slice(0, 23)];
    await history.getByRole('row').filter({ hasText: 'pentax run 102' }).waitFor({ state: 'attached', timeout: 12_000 });
    await page.waitForTimeout(100);
    const after = await reading.evaluate((row) => row.getBoundingClientRect().top);
    assert.ok(Math.abs(after - before) < 2, `the row being read moved ${after - before}px`);
    assert.equal(await reading.evaluate((row) => row === window.__readRow), true, 'the row being read is the same element');
    assert.equal(await history.getByRole('row').filter({ hasText: 'pentax run 77' }).count(), 0, 'rows pushed off the page are gone');
    assert.match(await page.locator('[data-task-runs] .tabulator-page-counter').textContent(), /227/);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('the Tasks form queues an eBay search or explore, with a max price and no Facebook area', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const posted = [];
  try {
    await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
    await page.route(/\/api\/tasks(?:\?.*)?$/, (route) => {
      if (route.request().method() === 'POST') {
        posted.push(route.request().postDataJSON());
        return route.fulfill({ status: 201, json: { task: { ref: 'ES-ABC123', task: { taskId: 'e1', strategy: 'ebay_search' } } } });
      }
      return route.fulfill({ json: { tasks: [], schedules: [], timeline: { attempts: [] }, workers: [], canWrite: true } });
    });
    await page.route(/\/api\/task-runs\?/, (route) => route.fulfill({ json: { tasks: [], total: 0, page: 1, lastPage: 1, size: 25, canWrite: true } }));
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    const form = page.locator('form.task-queue-form');
    await form.locator('select[name=marketplace]').waitFor();
    await page.waitForFunction(() => !document.querySelector('form.task-queue-form select[name=marketplace]').disabled);

    await form.locator('select[name=marketplace]').selectOption('ebay');
    assert.equal(await form.locator('input[name=maxPrice]').isVisible(), true, 'eBay has a max price');
    assert.equal(await form.locator('input[name=area]').isVisible(), false, 'no Facebook area for eBay');
    assert.equal(await form.locator('select[name=kind] option[value="homepage"]').evaluate((option) => option.disabled), true, 'eBay has no feed');
    await form.locator('[name=query]').fill('mamiya rz67');
    await form.locator('input[name=maxPrice]').fill('1500');
    await form.locator('button[type=submit]').click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual({ ...posted[0], id: undefined }, { id: undefined, kind: 'ebay_search', marketplace: 'ebay', operation: 'search', query: 'mamiya rz67', maxPrice: 1500 });

    await form.locator('select[name=kind]').selectOption('explore');
    assert.equal(await form.locator('input[name=randomWalksBetweenSeeds]').isVisible(), true);
    await form.locator('[name=query]').fill('pentax 67, mamiya 7');
    await form.locator('input[name=randomWalksBetweenSeeds]').fill('2');
    await form.locator('button[type=submit]').click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(posted[1].kind, 'ebay_explore');
    assert.equal(posted[1].query, 'pentax 67, mamiya 7');
    assert.equal(posted[1].randomWalksBetweenSeeds, 2);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('the overview shows its tiles at once and fills each saved view when its own count finishes', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  const summaryUrls = [];
  try {
    await page.route(/\/api\/summary/, (route) => {
      summaryUrls.push(route.request().url());
      return route.fulfill({ json: {
        totalRows: 430165,
        queueCounts: { pending: 398599, processing: 6, done: 23390, error: 7432, sold: 681, pending_sale: 57 },
        resolveQueueCounts: {},
        workerStats: { working: 0 },
        countsDeferred: true,
        savedQueryCards: [
          { id: 'fast', label: 'Nikon F6', query: 'listings | where title contains "f6"', showInOverview: true, value: null, pending: true, error: '' },
          { id: 'slow', label: 'Leica M6', query: 'title contains "m6"', showInOverview: true, value: null, pending: true, error: '' },
        ],
        auth: { role: 'admin', canWrite: true },
      } });
    });
    await page.route(/\/api\/query\/count\?/, async (route) => {
      const q = new URL(route.request().url()).searchParams.get('q');
      if (q.includes('m6')) {
        await slowGate;
        return route.fulfill({ json: { query: q, value: 19, error: '', elapsedMs: 3700 } });
      }
      return route.fulfill({ json: { query: q, value: 2, error: '', elapsedMs: 200 } });
    });
    await page.goto(`${baseUrl}/?token=test-token#/listings`);
    const value = (key) => page.locator(`[data-summary-key="${key}"] .value`);
    await page.waitForFunction(() => document.querySelector('[data-summary-key="saved:fast"] .value')?.textContent === '2', null, { timeout: 10_000 });
    // the built-in tiles and the fast card are in while the slow count is still running
    assert.equal(await value('builtin:done').innerText(), '23,390');
    assert.equal(await value('saved:slow').innerText(), '…');
    assert.match(summaryUrls[0], /counts=deferred/);
    releaseSlow();
    await page.waitForFunction(() => document.querySelector('[data-summary-key="saved:slow"] .value')?.textContent === '19', null, { timeout: 10_000 });
    assert.equal(await value('saved:fast').innerText(), '2');
  } finally {
    releaseSlow();
    await browser.close();
    await mockServer.close();
  }
});

test('a listing pane queues a search or explore for its item, and a task becomes a schedule from its details', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5_000);
  const row = {
    listing_id: '1409996804518692', title: 'Pentax 67II body with AE finder', card_title: 'Pentax 67II body with AE finder', detail_title: '',
    detail_status: 'pending', source: 'search', last_seen_rank: 1, numeric_price: 2000, detail_price: '$2000', detail_attempts: 0,
    last_seen_at: '2026-12-13T08:00:00.000Z', href: 'https://www.facebook.com/marketplace/item/1409996804518692/',
  };
  const sent = [];
  const queuedTask = {
    ref: 'FE-ABC123', label: 'pentax 67ii', status: 'succeeded', createdAt: '2026-12-13T08:00:00Z',
    origin: { kind: 'listing', listingId: row.listing_id, label: row.title, operation: 'explore' },
    task: { taskId: 'fe1', taskType: 'collect_search_results', strategy: 'facebook_explore',
      payload: { query: 'pentax 67ii', seedQueries: ['pentax 67ii'], area: 'victoria', maxItems: 20, randomWalksBetweenSeeds: 2 } },
  };
  try {
    await page.route(/\/api\/listings\?/, (route) => route.fulfill({ json: { rows: [row], total: 1, stats: { offset: 0, elapsedMs: 1 }, sort: '', sortDirection: '' } }));
    await page.route(/\/api\/facebook-areas/, (route) => route.fulfill({ json: { defaultArea: 'vancouver', areas: [{ area: 'vancouver', label: 'Vancouver, British Columbia' }, { area: 'victoria', label: 'Victoria, British Columbia' }] } }));
    await page.route(/\/api\/listings\/tasks/, (route) => {
      const body = JSON.parse(route.request().postData());
      sent.push(body);
      if (body.preview) return route.fulfill({ json: { query: 'Pentax 67II body AE', kind: body.kind } });
      return route.fulfill({ status: 201, json: { task: queuedTask, query: body.query } });
    });
    await page.goto(`${baseUrl}/?token=test-token#/listings`);
    await page.locator('#listingsTable .title-cell').first().click();
    await page.locator('#snapshotPanel:not([hidden])').waitFor();

    await page.getByRole('button', { name: 'Explore from this' }).click();
    const dialog = page.getByRole('dialog', { name: 'Explore from this item' });
    const keywords = dialog.getByLabel('Keywords');
    await page.waitForFunction(() => document.querySelector('.item-task-dialog input[name="query"]')?.value === 'Pentax 67II body AE');
    assert.equal(sent[0].preview, true);
    assert.equal(sent[0].kind, 'facebook_explore');
    await keywords.fill('pentax 67ii');
    await dialog.getByLabel('Area').selectOption('victoria');
    await dialog.getByLabel('Max listings').fill('20');
    await dialog.getByLabel('Related-title walks per seed').fill('2');
    await dialog.getByRole('button', { name: 'Queue explore' }).click();
    await dialog.getByText('Queued FE-ABC123.').waitFor();
    assert.deepEqual(sent[1], { listingId: row.listing_id, kind: 'facebook_explore', query: 'pentax 67ii', area: 'victoria', maxItems: 20, randomWalksBetweenSeeds: 2 });
    await dialog.getByRole('button', { name: 'Close' }).click();

    // a search is the same dialog with no walks
    await page.getByRole('button', { name: 'Search similar' }).click();
    const searchDialog = page.getByRole('dialog', { name: 'Search for this item' });
    await searchDialog.getByRole('button', { name: 'Queue search' }).waitFor();
    assert.equal(await searchDialog.getByLabel('Related-title walks per seed').count(), 0);
    await searchDialog.getByRole('button', { name: 'Close' }).click();

    // the task says it came from the listing, and makes a schedule from itself
    await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: { tasks: [], schedules: [], timeline: { attempts: [] }, workers: [], canWrite: true } }));
    await page.route(/\/api\/task-runs\?/, (route) => route.fulfill({ json: { tasks: [queuedTask], total: 1, page: 1, lastPage: 1, size: 25, canWrite: true } }));
    await page.route(/\/api\/tasks\/fe1\?/, (route) => route.fulfill({ json: { task: queuedTask, attempts: [], events: [] } }));
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.getByRole('tab', { name: 'Task History' }).click();
    const history = page.getByRole('table', { name: 'Tasks' });
    await history.getByRole('row').filter({ hasText: 'pentax 67ii' }).waitFor();
    assert.equal(await history.getByRole('row').filter({ hasText: 'pentax 67ii' }).locator('.task-origin').textContent(), 'Listing Explore');
    await history.getByRole('row').filter({ hasText: 'pentax 67ii' }).getByText('pentax 67ii').first().click();
    const details = page.getByRole('dialog', { name: 'Task details' });
    await details.getByText(/Explore from a listing · “Pentax 67II body with AE finder”/).waitFor();
    assert.equal(await details.getByRole('link', { name: 'Open item' }).getAttribute('href'), `#/listings/${row.listing_id}`);
    await details.getByRole('button', { name: 'Make a schedule' }).click();
    await details.waitFor({ state: 'hidden' });
    const form = page.locator('form.task-queue-form');
    assert.equal(await form.locator('select[name="marketplace"]').inputValue(), 'facebook');
    assert.equal(await form.locator('select[name="kind"]').inputValue(), 'explore');
    assert.equal(await form.locator('[name="query"]').inputValue(), 'pentax 67ii');
    assert.equal(await form.locator('input[name="maxItems"]').inputValue(), '20');
    assert.equal(await form.locator('select[name="frequency"]').inputValue(), '86400', 'starts daily');
    assert.equal(await form.locator('button[type="submit"]').textContent(), 'Save schedule');
    assert.match(await page.locator('[data-task-status]').textContent(), /New schedule from FE-ABC123/);
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('on a phone, the actions are a drawer over the list with a full-height bar to fold it, and closing an item\'s dialog keeps the item open', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(5_000);
  const row = {
    listing_id: '994724306728290', title: 'Pentax 67 and lenses', card_title: 'Pentax 67 and lenses', detail_status: 'pending', source: 'search',
    last_seen_rank: 1, numeric_price: 1060, detail_price: 'CA$1,060', detail_attempts: 0, last_seen_at: '2026-12-14T08:00:00.000Z',
    href: 'https://www.facebook.com/marketplace/item/994724306728290/',
  };
  try {
    await page.route(/\/api\/listings\?/, (route) => route.fulfill({ json: { rows: [row], total: 1, stats: { offset: 0, elapsedMs: 1 }, sort: '', sortDirection: '' } }));
    await page.route(/\/api\/listings\/tasks/, (route) => route.fulfill({ json: { query: 'Pentax 67 and lenses', kind: 'facebook_search' } }));
    await page.route(/\/api\/facebook-areas/, (route) => route.fulfill({ json: { defaultArea: 'vancouver', areas: [{ area: 'vancouver', label: 'Vancouver, British Columbia' }] } }));
    await page.goto(`${baseUrl}/?token=test-token#/listings`);
    await page.locator('#listingsTable .tabulator-row').first().waitFor();

    // folded: a small tab floating over the list at the right edge, taking no room
    const tab = await page.locator('#resultsBulkHandle').boundingBox();
    assert.equal(Math.round(tab.x + tab.width), 390);
    assert.ok(tab.height < 200, `a small tab, ${tab.height}px tall`);
    const table = await page.locator('#listingsTable').boundingBox();
    assert.ok(table.x + table.width > 370, 'the list keeps the full width');
    // open: the tab becomes a full-height bar at the drawer's right edge
    await page.locator('#resultsBulkHandle').tap();
    const bar = await page.locator('#resultsBulkHandle').boundingBox();
    assert.equal(Math.round(bar.x + bar.width), 390);
    assert.equal(Math.round(bar.height), 844, 'the whole height');
    // the drawer slides in (0.2 s): measure it once it has stopped
    await page.waitForFunction((barX) => Math.abs(document.getElementById('resultsBulkBar').getBoundingClientRect().right - barX) < 1, bar.x);
    const drawer = await page.locator('#resultsBulkBar').boundingBox();
    assert.equal(Math.round(drawer.x + drawer.width), Math.round(bar.x), 'the drawer ends where the bar starts');
    assert.equal(await page.locator('#resultsBulkClose').isVisible(), false, 'no separate close button');
    await page.locator('#resultsBulkHandle').tap();
    await page.waitForFunction(() => !document.getElementById('resultsBulkBar').classList.contains('is-open'));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, 'no sideways scroll');

    await page.locator('#listingsTable .title-cell').first().tap();
    await page.locator('#snapshotPanel:not([hidden])').waitFor();
    await page.getByRole('button', { name: 'Search similar' }).tap();
    const dialog = page.getByRole('dialog', { name: 'Search for this item' });
    await page.waitForFunction(() => document.querySelector('.item-task-dialog input[name="query"]')?.value === 'Pentax 67 and lenses');
    await dialog.getByRole('button', { name: 'Close' }).tap();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await page.locator('#snapshotPanel').isHidden(), false, 'Close shuts the dialog, not the item');

    await page.getByRole('button', { name: 'Explore from this' }).tap();
    await page.getByRole('dialog', { name: 'Explore from this item' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'Explore from this item' }).waitFor({ state: 'detached' });
    assert.equal(await page.locator('#snapshotPanel').isHidden(), false, 'Escape shuts the dialog, not the item');
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('a task\'s details head leaves the title its width on a phone and a wide screen, folds a long description, and shrinks to one line when scrolled', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const seeds = ['pentax 67', 'mamiya rz67', 'mamiya rb67', 'mamiya 7'];
  const run = {
    ref: 'FE-4OJ5R0', label: seeds.join(', '), status: 'succeeded', createdAt: '2026-12-14T06:13:00Z', endedAt: '2026-12-14T06:30:00Z',
    task: { taskId: 'explore-task', taskType: 'collect_search_results', strategy: 'facebook_explore',
      payload: { query: seeds.join(', '), seedQueries: seeds, area: 'vancouver', maxItems: 40, randomWalksBetweenSeeds: 1 } },
    result: { count: 60, newCount: 20, updatedCount: 10, unchangedCount: 30 },
  };
  const events = Array.from({ length: 60 }, (_, n) => ({
    event_type: 'listing_observed', outcome: 'new', listing_id: `77${n}`, card_title: `Medium format camera ${n}`, event_at: '2026-12-14T06:20:00Z',
  }));
  const groupRow = {
    isGroup: true, groupId: 'RG-LONG01', ref: 'RG-LONG01', label: 'Listings matching title contains "mamiya" and price under 2000 (40)', status: 'succeeded', createdAt: run.createdAt,
    task: { taskId: 'group:RG-LONG01', taskType: 'resolve_backlog_listing', strategy: 'facebook_detail', payload: { groupId: 'RG-LONG01' } },
    groupSummary: { groupId: 'RG-LONG01', label: 'Listings matching title contains "mamiya" and price under 2000 (40)', total: 1, queued: 0, running: 0, succeeded: 0, failed: 1, cancelled: 0 },
  };
  const groupChild = {
    ref: 'FD-LONG001', label: 'Resolve Mamiya 7', status: 'failed', createdAt: run.createdAt,
    task: { taskId: 'group-child', taskType: 'resolve_backlog_listing', strategy: 'facebook_detail', entityId: '1801', payload: { listingTitle: 'Mamiya 7', groupId: 'RG-LONG01' } },
  };
  // the title's share of the head, the head's height, and words cut in two
  const measure = (details) => details.evaluate((dialog) => {
    const head = dialog.querySelector('.modal-head');
    const title = head.querySelector('.modal-title');
    const brokenWords = [];
    for (const node of head.querySelectorAll('h2, .modal-description')) {
      const text = node.firstChild;
      if (!text || text.nodeType !== 3) continue;
      for (const match of text.data.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(text, match.index);
        range.setEnd(text, match.index + match[0].length);
        const lines = new Set([...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top)));
        if (lines.size > 1) brokenWords.push(match[0]);
      }
    }
    const lineHeight = parseFloat(getComputedStyle(head.querySelector('h2')).lineHeight) || 20;
    return {
      titleShare: title.getBoundingClientRect().width / head.getBoundingClientRect().width,
      headHeight: head.getBoundingClientRect().height,
      titleLines: Math.round(head.querySelector('h2').getBoundingClientRect().height / lineHeight),
      brokenWords,
    };
  });
  try {
  for (const viewport of [{ width: 390, height: 844, isMobile: true, hasTouch: true, maxHead: 240 }, { width: 1280, height: 640, maxHead: 170 }]) {
    const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height }, isMobile: viewport.isMobile, hasTouch: viewport.hasTouch });
    page.setDefaultTimeout(5_000);
    try {
      await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
      await page.route(/\/api\/tasks(?:\?.*)?$/, (route) => route.fulfill({ json: { tasks: [run], schedules: [], timeline: { attempts: [] }, workers: [], canWrite: true } }));
      await page.route(/\/api\/task-runs(?:\?.*)?$/, (route) => {
        const params = new URL(route.request().url()).searchParams;
        if (params.get('groupId') === 'RG-LONG01') return route.fulfill({ json: { tasks: [groupChild], total: 1, page: 1, lastPage: 1, size: 200, canWrite: true } });
        return route.fulfill({ json: { tasks: [run], total: 1, page: 1, lastPage: 1, size: 25, canWrite: true } });
      });
      await page.route(/\/api\/tasks\/explore-task\?/, (route) => route.fulfill({ json: { task: run, attempts: [], events } }));
      await page.goto(`${baseUrl}/?token=test-token#/tasks/FE-4OJ5R0`);
      const details = page.getByRole('dialog', { name: 'Task details' });
      const head = details.locator('.modal-head');
      // the title names two seeds; every seed is in the facts
      await head.getByText('FE-4OJ5R0 pentax 67, mamiya rz67 +2 more').waitFor();
      assert.equal(await head.locator('h2').getAttribute('title'), `FE-4OJ5R0 ${seeds.join(', ')}`);
      await details.locator('.task-details-meta').getByText(seeds.join(', '), { exact: true }).waitFor();
      await head.getByRole('button', { name: 'Make a schedule' }).waitFor();
      await head.getByRole('button', { name: 'Resolve all' }).waitFor();

      const shape = await measure(details);
      assert.ok(shape.titleShare > 0.7, `${viewport.width}px: the title has ${Math.round(shape.titleShare * 100)}% of the head`);
      assert.ok(shape.headHeight < viewport.maxHead, `${viewport.width}px: the head is ${Math.round(shape.headHeight)}px tall`);
      assert.ok(shape.titleLines <= 2, `${viewport.width}px: the title is ${shape.titleLines} lines`);
      assert.deepEqual(shape.brokenWords, [], `${viewport.width}px: no word is cut in two`);
      // the actions sit on one row under the title
      const buttons = await head.locator('.modal-actions button').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().top)));
      assert.equal(new Set(buttons).size, 1, `${viewport.width}px: actions on one row: ${buttons}`);

      // a description cut off at two lines opens with More
      const more = head.getByRole('button', { name: 'More' });
      if (viewport.width < 600) {
        await more.click();
        const description = head.locator('.modal-description');
        assert.ok(await description.evaluate((node) => node.scrollHeight <= node.clientHeight + 1), 'the whole description shows');
        await head.getByRole('button', { name: 'Less' }).click();
      }

      // scrolled down, the head is one line: title, (status,) Close
      await details.evaluate((dialog) => { dialog.scrollTop = 600; });
      await page.waitForFunction(() => document.querySelector('.task-details-dialog .modal-head')?.classList.contains('is-compact'));
      const compact = await head.boundingBox();
      assert.ok(compact.height < 64, `${viewport.width}px: the scrolled head is ${Math.round(compact.height)}px tall`);
      const close = await head.getByRole('button', { name: 'Close' }).boundingBox();
      const title = await head.locator('h2').boundingBox();
      assert.ok(Math.abs((close.y + close.height / 2) - (title.y + title.height / 2)) < 12, 'Close beside the title');
      await details.evaluate((dialog) => { dialog.scrollTop = 0; });
      await page.waitForFunction(() => !document.querySelector('.task-details-dialog .modal-head')?.classList.contains('is-compact'));

      // scrolled slowly through the fold, a pixel at a time each way: the head changes form
      // once each way (no flip-flop at the edge), and what is under it never moves
      const sweep = await details.evaluate(async (dialog) => {
        const headNode = dialog.querySelector('.modal-head');
        const body = headNode.nextElementSibling;
        const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const flips = [];
        const jumps = [];
        let was = headNode.classList.contains('is-compact');
        const end = Math.min(260, dialog.scrollHeight - dialog.clientHeight + 1);
        const positions = [...Array.from({ length: end }, (_, i) => i), ...Array.from({ length: end }, (_, i) => end - 1 - i)];
        for (const top of positions) {
          dialog.scrollTop = top;
          dialog.dispatchEvent(new Event('scroll'));
          await frame();
          const now = headNode.classList.contains('is-compact');
          if (now !== was) flips.push(top);
          was = now;
          // where the content sits in the scrolled page: the same folded or not
          const offset = body.getBoundingClientRect().top - dialog.getBoundingClientRect().top + dialog.scrollTop;
          jumps.push(Math.round(offset));
          if (dialog.scrollTop !== top) return { flips, jumps: [...new Set(jumps)], scrolled: dialog.scrollTop, asked: top };
        }
        return { flips, jumps: [...new Set(jumps)], end };
      });
      assert.equal(sweep.scrolled, undefined, `${viewport.width}px: the scroll stays where it was put (${sweep.asked} → ${sweep.scrolled})`);
      assert.equal(sweep.flips.length, 2, `${viewport.width}px: folds once and opens once, at ${sweep.flips} (scrolled to ${sweep.end - 1})`);
      assert.equal(sweep.jumps.length, 1, `${viewport.width}px: the content never moves (${sweep.jumps})`);
      await details.evaluate((dialog) => { dialog.scrollTop = 0; });
      await head.getByRole('button', { name: 'Close' }).click();
      // closing writes #/tasks; let it land so it cannot close the batch opened next
      await page.waitForFunction(() => location.hash === '#/tasks');
      await details.waitFor({ state: 'hidden' });

      // a resolve batch with a long name: the same head
      await page.goto(`${baseUrl}/?token=test-token#/tasks/batches/RG-LONG01`);
      await details.locator('.task-group-children-table').getByText('FD-LONG001').waitFor({ timeout: 15_000 });
      const batch = await measure(details);
      assert.ok(batch.titleShare > 0.7, `${viewport.width}px: the batch title has ${Math.round(batch.titleShare * 100)}% of the head`);
      assert.ok(batch.titleLines <= 2, `${viewport.width}px: the batch title is ${batch.titleLines} lines`);
      await head.getByRole('button', { name: 'Retry failed' }).waitFor();
    } finally {
      await page.close();
    }
  }
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('the saved views open as YAML from the overview, are checked before applying, and the tiles refresh after', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const yaml = [
    'version: 1',
    'queries:',
    '  - key: saved-pentax-67',
    '    label: PENTAX 67',
    '    pinned: true',
    '    query: |',
    '      listings | where title contains "pentax 67"',
    '',
  ].join('\n');
  const posts = [];
  let summaries = 0;
  let savedListReads = 0;
  try {
    await page.route(/\/api\/summary/, (route) => {
      summaries += 1;
      return route.fulfill({ json: {
        totalRows: 10,
        queueCounts: {},
        resolveQueueCounts: {},
        workerStats: { working: 0 },
        savedQueryCards: [{ id: 'saved-pentax-67', label: 'PENTAX 67', query: 'listings | where title contains "pentax 67"', showInOverview: true, value: 3, error: '' }],
        auth: { role: 'admin', capabilities: { canWrite: true } },
      } });
    });
    await page.route(/\/api\/saved-queries(\?|$)/, (route) => {
      savedListReads += 1;
      return route.fulfill({ json: { queries: [] } });
    });
    await page.route(/\/api\/saved-queries\/yaml/, (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { yaml, count: 1 } });
      const body = route.request().postDataJSON();
      posts.push(body);
      if (body.yaml.includes('nosuch')) {
        return route.fulfill({ status: 400, json: { ok: false, error: 'Line 9 (saved-contax-g): Unknown field "nosuch" for listings. | Line 12: unknown field "pinnd" (use key, label, pinned, query).' } });
      }
      const plan = { create: [{ key: 'saved-contax-g', label: 'Contax G', pinned: true }], update: [], unchanged: ['saved-pentax-67'], prune: [], order: null };
      if (body.dryRun) return route.fulfill({ json: { ok: true, dryRun: true, plan } });
      return route.fulfill({ json: { ok: true, dryRun: false, applied: { created: 1, updated: 0, pruned: 0, reordered: false }, plan } });
    });
    await page.goto(`${baseUrl}/?token=test-token#/listings`);
    await page.locator('[data-summary-action="edit-saved-queries-yaml"]').click();
    const dialog = page.locator('dialog.saved-queries-yaml-dialog');
    const editor = dialog.locator('textarea');
    await editor.waitFor();
    assert.equal(await editor.inputValue(), yaml);
    assert.match(await dialog.locator('h2').innerText(), /Saved views YAML \(1\)/);
    const apply = dialog.getByRole('button', { name: 'Apply' });
    assert.equal(await apply.isDisabled(), true, 'nothing to apply before a check');

    const contax = '  - key: saved-contax-g\n    label: Contax G\n    pinned: true\n    query: title contains "contax g"\n';
    await editor.fill(yaml + contax);
    await dialog.getByRole('button', { name: 'Check' }).click();
    await page.waitForFunction(() => !document.querySelector('dialog.saved-queries-yaml-dialog .schedules-yaml-diff')?.hidden);
    assert.match(await dialog.locator('.schedules-yaml-diff').innerText(), /\+ add\s+saved-contax-g\s+"Contax G" · pinned/);
    assert.match(await dialog.locator('[role="status"]').innerText(), /1 to add/);
    assert.equal(await apply.isDisabled(), false);
    assert.equal(posts.at(-1).dryRun, true);

    // an edit after the check needs a new check
    await editor.press('End');
    await editor.type(' ');
    assert.equal(await apply.isDisabled(), true);
    assert.match(await dialog.locator('[role="status"]').innerText(), /Check again/);

    // a document the server cannot take lists every problem
    await editor.fill(`${yaml}  - key: saved-contax-g\n    label: Contax G\n    query: listings | where nosuch == 1\n  - key: x\n    pinnd: true\n`);
    await dialog.getByRole('button', { name: 'Check' }).click();
    await page.waitForFunction(() => /2 problems/.test(document.querySelector('dialog.saved-queries-yaml-dialog [role="status"]')?.textContent || ''));
    const problems = await dialog.locator('.schedules-yaml-diff').innerText();
    assert.match(problems, /Unknown field "nosuch"/);
    assert.match(problems, /unknown field "pinnd"/);
    assert.equal(await apply.isDisabled(), true);

    await editor.fill(yaml + contax);
    await dialog.getByRole('button', { name: 'Check' }).click();
    await page.waitForFunction(() => /1 to add/.test(document.querySelector('dialog.saved-queries-yaml-dialog [role="status"]')?.textContent || ''));
    const summariesBefore = summaries;
    await apply.click();
    await page.waitForFunction(() => /Applied: 1 added/.test(document.querySelector('dialog.saved-queries-yaml-dialog [role="status"]')?.textContent || ''));
    assert.equal(posts.at(-1).dryRun, false);
    assert.equal(posts.at(-1).yaml, yaml + contax, 'the apply sends the checked document');
    assert.equal(posts.at(-1).prune, false);
    for (let tries = 0; tries < 50 && summaries <= summariesBefore; tries += 1) await page.waitForTimeout(100);
    assert.ok(summaries > summariesBefore, 'the tiles reload after the apply');
    assert.ok(savedListReads >= 1, 'the saved views held by the page reload too');
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

// Every modal is the one shell (modal-shell.js): a frame of the same border and padding, a
// head that names the dialog, Close beside the title (✕ alone on a phone), the focus on the
// first field rather than on Close, and nothing wider than the screen. A new dialog that
// drifts from it fails here.
test('every modal has the same frame and head, names itself, starts on its first field, and fits a phone', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const yaml = 'version: 1\nqueries:\n  - key: saved-a\n    label: A\n    pinned: true\n    query: |\n      listings | where title contains "a"\n';
  const check = () => {
    const dialog = [...document.querySelectorAll('dialog')].find((node) => node.open);
    if (!dialog) return { missing: true };
    const style = getComputedStyle(dialog);
    const head = dialog.querySelector('.modal-head');
    const heading = head?.querySelector('.modal-title h2');
    const close = head?.querySelector('.modal-close');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    const name = dialog.getAttribute('aria-label') || (labelledBy && document.getElementById(labelledBy)?.textContent.trim()) || '';
    const box = dialog.getBoundingClientRect();
    const mid = (node) => { const rect = node.getBoundingClientRect(); return rect.top + rect.height / 2; };
    const fields = [...dialog.querySelectorAll('input:not([type="hidden"]), select, textarea')].filter((node) => !node.closest('.modal-head') && !node.disabled && node.offsetParent !== null);
    return {
      frame: dialog.classList.contains('modal'),
      border: style.borderTopWidth,
      name,
      headingIsName: Boolean(heading) && (dialog.hasAttribute('aria-label') || labelledBy === heading.id),
      closeLabel: close?.getAttribute('aria-label') || '',
      closeBeside: Boolean(heading && close) && Math.abs(mid(close) - mid(heading)) < 14,
      closeWordShown: Boolean(close?.querySelector('.modal-close-word')?.offsetParent),
      sticky: head ? getComputedStyle(head).position === 'sticky' : false,
      focusOnClose: document.activeElement === close,
      hasField: fields.length > 0,
      fits: box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth,
    };
  };
  const htmlDialogs = ['historyItemDialog', 'manualListingDialog', 'historyImportDialog', 'historyManageDialog', 'historyEditDialog',
    'recommendationDetailDialog', 'recommendationActionDialog', 'auditDetailDialog', 'queryResultDetailDialog'];
  try {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      const phone = viewport.width < 720;
      const page = await browser.newPage({ viewport });
      page.setDefaultTimeout(8_000);
      await page.route(/\/api\/listings\/tasks/, (route) => route.fulfill({ json: { query: 'Pentax 67II body AE' } }));
      await page.route(/\/api\/saved-queries\/yaml/, (route) => route.fulfill({ json: { yaml, count: 1 } }));
      await page.route(/\/api\/task-schedules\/export/, (route) => route.fulfill({ json: { yaml: 'version: 1\nschedules: []\n', count: 0 } }));
      const results = {};
      const take = async (label) => {
        await page.waitForTimeout(150);
        results[label] = await page.evaluate(check);
        await page.getByRole('dialog').getByRole('button', { name: 'Close' }).first().click();
        await page.waitForFunction(() => ![...document.querySelectorAll('dialog')].some((node) => node.open));
      };
      await page.goto(`${baseUrl}/?token=test-token#/listings`);
      await page.locator('#listingsTable .tabulator-row').first().waitFor();
      for (const id of htmlDialogs) {
        await page.evaluate((dialogId) => document.getElementById(dialogId).showModal(), id);
        await take(id);
      }
      await page.evaluate(async () => {
        const { openItemTaskDialog } = await import('/app/item-task-dialog.js?v=modals-20261216');
        const fetchJson = async (url, options) => (await fetch(`${url}${url.includes('?') ? '&' : '?'}token=test-token`, options)).json();
        openItemTaskDialog({ fetchJson, listing: { listing_id: '1409996804518692', title: 'Pentax 67II body with AE finder' }, operation: 'explore' });
      });
      await page.locator('dialog.item-task-dialog input[name="query"]:focus').waitFor();
      await take('itemTask');
      await page.locator('[data-summary-action="edit-saved-queries-yaml"]').click();
      await page.locator('dialog.saved-queries-yaml-dialog textarea').waitFor();
      await take('savedViewsYaml');
      await page.goto(`${baseUrl}/?token=test-token#/tasks`);
      await page.locator('[data-open-schedules-yaml]').click();
      await page.locator('dialog.schedules-yaml-dialog textarea').waitFor();
      await take('schedulesYaml');
      // the schedule editor lives on the Tasks page (the task form moves into it)
      await page.evaluate(() => document.querySelector('[data-schedule-dialog]').showModal());
      await take('scheduleEdit');

      for (const [label, result] of Object.entries(results)) {
        const where = `${viewport.width}px ${label}`;
        assert.equal(result.missing, undefined, `${where}: opened`);
        assert.ok(result.frame, `${where}: a .modal`);
        assert.equal(result.border, '1px', `${where}: the modal frame`);
        assert.ok(result.name, `${where}: has a name`);
        assert.ok(result.headingIsName, `${where}: named by its heading`);
        assert.equal(result.closeLabel, 'Close', `${where}: Close is labelled`);
        assert.ok(result.closeBeside, `${where}: Close beside the title`);
        assert.equal(result.closeWordShown, !phone, `${where}: ${phone ? '✕ alone on a phone' : 'the word on a wide screen'}`);
        assert.ok(result.sticky, `${where}: the head stays at the top`);
        if (result.hasField) assert.equal(result.focusOnClose, false, `${where}: starts on its first field, not Close`);
        assert.ok(result.fits, `${where}: fits the screen`);
      }
      await page.close();
    }
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('a listing is watched from its pane, and the Watchlist shows what changed, its status, target and history', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  try {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      const page = await browser.newPage({ viewport });
      page.setDefaultTimeout(8_000);
      const now = Date.now();
      const item = {
        listingId: 'mock-listing-01', title: 'Nikon Z7 II body', href: '', location: 'Burnaby, BC', listingStatus: 'done',
        addedAt: new Date(now - 86_400_000).toISOString(), note: '', status: 'watching', targetPrice: 1800,
        baselinePrice: 'CA$ 2,000', baselineAmount: 2000, price: 'CA$ 1,700', amount: 1700,
        lastCheckedAt: new Date(now - 3_600_000).toISOString(), nextCheckAt: new Date(now + 3_600_000).toISOString(),
        intervalS: 7200, unseen: 1, endedAt: '', updatedAt: new Date(now).toISOString(),
      };
      const watched = new Set();
      const calls = [];
      await page.route(/\/api\/watchlist/, async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const body = request.postDataJSON?.() || null;
        calls.push({ method: request.method(), path: url.pathname, body });
        if (url.pathname === '/api/watchlist/ids') return route.fulfill({ json: { ids: [...watched], counts: { total: watched.size, changed: watched.size ? 1 : 0 } } });
        if (url.pathname === '/api/watchlist' && request.method() === 'POST') { watched.add(body.listingId); return route.fulfill({ status: 201, json: { item } }); }
        if (url.pathname === '/api/watchlist' && request.method() === 'GET') {
          return route.fulfill({ json: { items: watched.size ? [item] : [], counts: { total: watched.size, changed: item.unseen },
            checks: { scheduleId: 'wl', ref: 'S-WATCH1', enabled: true, intervalMs: 900_000, maxItems: 20 } } });
        }
        if (/\/events$/.test(url.pathname)) {
          return route.fulfill({ json: { events: [
            { kind: 'at_target', from: 'CA$ 2,000', to: 'CA$ 1,700', detail: 'target 1800', at: new Date(now - 3_600_000).toISOString() },
            { kind: 'price_drop', from: 'CA$ 2,000', to: 'CA$ 1,700', detail: '-15%', at: new Date(now - 3_600_000).toISOString() },
            { kind: 'added', from: '', to: 'CA$ 2,000', detail: '', at: item.addedAt },
          ] } });
        }
        if (url.pathname === '/api/watchlist/seen') { item.unseen = 0; return route.fulfill({ json: { counts: { total: 1, changed: 0 } } }); }
        if (request.method() === 'PATCH') { Object.assign(item, body); return route.fulfill({ json: { item } }); }
        if (request.method() === 'DELETE') { watched.delete('mock-listing-01'); return route.fulfill({ json: { removed: item } }); }
        return route.fulfill({ status: 404, json: { error: 'unexpected' } });
      });

      // the pane's Watch button follows the listing
      await page.goto(`${baseUrl}/?token=test-token#/listings/mock-listing-01`);
      const watch = page.locator('#snapshotPanel [data-watch-toggle]');
      await watch.waitFor();
      assert.equal(await watch.innerText(), '☆ Watch');
      await watch.click();
      await page.waitForFunction(() => document.querySelector('#snapshotPanel [data-watch-toggle]')?.textContent === '★ Watching');
      assert.deepEqual(calls.find((call) => call.method === 'POST' && call.path === '/api/watchlist').body, { listingId: 'mock-listing-01' });

      // the Watchlist page: the change since added, the target met, the schedule
      await page.goto(`${baseUrl}/?token=test-token#/watchlist`);
      const card = page.locator('.watchlist-item[data-listing-id="mock-listing-01"]');
      await card.waitFor();
      const price = await card.locator('.watchlist-item-price').innerText();
      assert.match(price, /1,700/);
      assert.match(price, /↓ 15% since added \(CA\$ 2,000\)/);
      const chipsText = await card.locator('.watchlist-chips').innerText();
      assert.match(chipsText, /changed/);
      assert.match(chipsText, /at target/);
      assert.match(await card.locator('.watchlist-schedule').innerText(), /Checked 1h ago · next in 1h/);
      assert.equal(await card.locator('.watchlist-chips .status').first().getAttribute('class'), 'status error', 'the app\'s own status chips');
      assert.ok(await card.evaluate((node) => node.classList.contains('has-changes')));
      // the checks are the Tasks page's schedule, named and linked
      assert.match(await page.locator('.watchlist-checks').innerText(), /Checked by the schedule S-WATCH1: every 15 min it queues the due listings \(up to 20\) as resolve tasks\. Open in Tasks/);

      // status and target save on change
      await card.getByLabel('Status').selectOption('contacted');
      await page.waitForFunction(() => document.querySelector('.watchlist-item select')?.value === 'contacted');
      assert.deepEqual(calls.filter((call) => call.method === 'PATCH').at(-1).body, { status: 'contacted' });

      // the history: what changed, and looking at it marks it seen
      await card.getByRole('button', { name: 'History' }).click();
      await page.locator('.watchlist-events li').first().waitFor();
      const history = await page.locator('.watchlist-events').innerText();
      assert.match(history, /At your target/);
      assert.match(history, /Price drop\s+CA\$ 2,000 → CA\$ 1,700 · -15%/);
      assert.ok(calls.some((call) => call.path === '/api/watchlist/seen' && call.body?.listingId === 'mock-listing-01'));
      await page.waitForFunction(() => !document.querySelector('.watchlist-item')?.classList.contains('has-changes'));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${viewport.width}px: fits`);

      // Remove takes it off the list
      await card.getByRole('button', { name: 'Remove' }).click();
      await page.locator('.watchlist-empty:not([hidden])').waitFor();
      await page.close();
      item.unseen = 1;
      item.status = 'watching';
    }
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

test('a resolve query schedule opens in the editor with its own KQL and label, on a phone as on a wide screen', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const kql = 'listings | where title contains "pentax"\n  and status == "pending"\n| sort by first_seen_at desc';
  const schedules = [{
    id: 's-rq', ref: 'RQ-QUER01', label: 'Pentax lenses backlog',
    task: { strategy: 'resolve_query', taskType: 'resolve_backlog_listing', payload: { kind: 'resolve_query', query: kql, scope: 'unresolved', maxItems: 40, workflowLabel: 'Pentax lenses backlog' } },
    intervalMs: 14_400_000, nextRunAt: new Date(Date.now() + 7_200_000).toISOString(), enabled: true, latestTask: { status: 'succeeded' },
  }, {
    // its label is the automatic one, which follows the query
    id: 's-auto', ref: 'RQ-AUTO01', label: 'Resolve: status == "pending"',
    task: { strategy: 'resolve_query', taskType: 'resolve_backlog_listing', payload: { kind: 'resolve_query', query: 'status == "pending"', scope: 'unresolved', maxItems: 40, workflowLabel: 'Resolve: status == "pending"' } },
    intervalMs: 14_400_000, nextRunAt: new Date(Date.now() + 7_200_000).toISOString(), enabled: true, latestTask: { status: 'succeeded' },
  }];
  try {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const page = await browser.newPage({ viewport });
      page.setDefaultTimeout(6_000);
      const sent = [];
      await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
      await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: { tasks: [], schedules, timeline: { attempts: [] }, workers: [], canWrite: true } }));
      await page.route(/\/api\/task-runs\?/, (route) => route.fulfill({ json: { tasks: [], total: 0, page: 1, lastPage: 1, size: 25, canWrite: true } }));
      await page.route(/\/api\/task-schedules\/s-rq/, (route) => {
        const body = route.request().postDataJSON();
        sent.push(body);
        if (body.dryRun) return route.fulfill({ json: { ok: false, dryRun: true, changes: [{ field: 'query', from: kql, to: body.query }], errors: ['The query: Unknown field "nosuch" for listings.'], facts: [] } });
        return route.fulfill({ json: { updated: true } });
      });
      await page.goto(`${baseUrl}/?token=test-token#/tasks`);
      await page.getByRole('table', { name: 'Schedules' }).getByRole('row').filter({ hasText: 'RQ-QUER01' }).getByRole('button', { name: 'Edit' }).click();
      const dialog = page.locator('[data-schedule-dialog]');
      const query = dialog.getByLabel('KQL query');
      await query.waitFor();
      assert.equal(await query.inputValue(), kql, `${viewport.width}px: its own query, every line`);
      assert.equal(await dialog.getByLabel('Label').inputValue(), 'Pentax lenses backlog');
      assert.equal(await dialog.evaluate((node) => node.open), true, `${viewport.width}px: edited in the dialog`);
      // a query that cannot run is shown by the check, and there is nothing to save
      await query.fill('listings | where nosuch == 1');
      await dialog.getByRole('button', { name: 'Check changes' }).click();
      await dialog.locator('.task-edit-error').waitFor();
      assert.match(await dialog.locator('.task-edit-error').innerText(), /Unknown field "nosuch"/);
      assert.equal(await dialog.getByRole('button', { name: 'Check changes' }).isVisible(), true, 'still Check, not Save');
      assert.equal(sent.filter((body) => !body.dryRun).length, 0);
      assert.equal(sent[0].label, 'Pentax lenses backlog', 'the label goes with the edit');
      assert.ok(await page.evaluate(() => {
        const node = document.querySelector('[data-schedule-dialog]');
        return node.getBoundingClientRect().right <= innerWidth && node.scrollWidth <= node.clientWidth + 1;
      }), `${viewport.width}px: the editor fits`);
      await page.close();
    }

    // an automatic label is left empty (so it follows an edited query), and a check that
    // fails says so instead of staying on "Checking…"
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(6_000);
    const sent = [];
    await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
    await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: { tasks: [], schedules, timeline: { attempts: [] }, workers: [], canWrite: true } }));
    await page.route(/\/api\/task-runs\?/, (route) => route.fulfill({ json: { tasks: [], total: 0, page: 1, lastPage: 1, size: 25, canWrite: true } }));
    await page.route(/\/api\/task-schedules\/s-auto/, (route) => {
      sent.push(route.request().postDataJSON());
      return route.fulfill({ status: 404, json: { error: 'Schedule not found.' } });
    });
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.getByRole('table', { name: 'Schedules' }).getByRole('row').filter({ hasText: 'RQ-AUTO01' }).getByRole('button', { name: 'Edit' }).click();
    const dialog = page.locator('[data-schedule-dialog]');
    await dialog.getByLabel('KQL query').waitFor();
    assert.equal(await dialog.getByLabel('Label').inputValue(), '', 'the automatic label is not written into the box');
    await dialog.getByLabel('KQL query').fill('status == "error"');
    await dialog.getByRole('button', { name: 'Check changes' }).click();
    await dialog.getByText('The check did not run.').waitFor();
    assert.match(await dialog.locator('.task-edit-error').innerText(), /Schedule not found/);
    assert.equal(await dialog.getByText('Checking…').count(), 0);
    assert.equal(sent[0].label, undefined, 'no stale label sent');
    await page.close();
  } finally {
    await browser.close();
    await mockServer.close();
  }
});
