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
  } finally {
    await browser.close();
    await mockServer.close();
  }
});

async function expectTextIncludes(page, selector, expected) {
  const text = await page.locator(selector).innerText();
  assert.match(text, new RegExp(expected));
}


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
    await page.getByText('Remote Worker Health', { exact: true }).waitFor();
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

test('Explore scheduling does not require choosing or waiting for a worker', async () => {
  const mockServer = createMockMarketplaceMonitorServer();
  const baseUrl = await mockServer.start();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const schedules = [];
  const submissions = [];
  try {
    await page.route(/\/api\/remote-workers\?/, (route) => route.fulfill({ json: { workers: [] } }));
    const tasks = [{
      task: { taskId: 'facebook-task', taskType: 'resolve_backlog_listing', strategy: 'facebook_detail', payload: { listingTitle: 'Facebook camera' } },
      status: 'queued',
    }];
    await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: { tasks, schedules, canWrite: true } }));
    await page.route(/\/api\/tasks\/facebook-task\/cancel\?/, (route) => {
      tasks[0].status = 'cancelled';
      return route.fulfill({ json: { task: tasks[0] } });
    });
    await page.route(/\/api\/task-schedules(?:\/[^?]+)?\?/, (route) => {
      const body = route.request().postDataJSON();
      if (route.request().method() === 'PATCH') {
        schedules[0].enabled = body.enabled;
        return route.fulfill({ json: { updated: true } });
      }
      submissions.push(body);
      schedules.push({
        id: body.id, task: { payload: { adapterArgs: body.args } }, intervalMs: body.intervalSeconds * 1000,
        nextRunAt: '2026-12-04T20:00:00Z', enabled: true, latestTask: { status: 'queued' },
      });
      return route.fulfill({ status: 201, json: { schedule: schedules[0] } });
    });
    await page.goto(`${baseUrl}/?token=test-token#/tasks`);
    await page.getByText('No Goofish worker ready. Work will wait in the queue.').waitFor();
    assert.equal(await page.locator('#workerControl').isVisible(), false);
    await page.getByLabel('Search keywords').fill('Pentax 67');
    await page.getByLabel('Schedule', { exact: true }).selectOption('300');
    await page.getByRole('button', { name: 'Save schedule' }).click();
    const row = page.getByRole('table', { name: 'Explore schedules' }).getByRole('row').filter({ hasText: 'Pentax 67' });
    await row.waitFor();
    assert.match(await row.innerText(), /Every 5 min/);
    assert.match(await row.innerText(), /Queued/);
    assert.deepEqual(submissions.map(({ args, intervalSeconds }) => ({ args, intervalSeconds })),
      [{ args: ['--query', 'Pentax 67'], intervalSeconds: 300 }]);
    await row.getByRole('button', { name: 'Pause schedule' }).click();
    await row.getByText('Paused', { exact: true }).waitFor();
    await row.getByRole('button', { name: 'Resume schedule' }).waitFor();
    const facebookTask = page.getByRole('table', { name: 'Recent queued tasks' }).getByRole('row').filter({ hasText: 'Facebook camera' });
    await facebookTask.getByText('Next available Facebook worker').waitFor();
    await facebookTask.getByRole('button', { name: 'Cancel task' }).click();
    await facebookTask.getByText('Cancelled', { exact: true }).waitFor();
  } finally {
    await browser.close();
    await mockServer.close();
  }
});
