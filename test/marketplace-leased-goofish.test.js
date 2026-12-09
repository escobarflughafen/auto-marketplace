const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../scripts/serve-marketplace-homepage');
const { RemoteWorkerRuntime } = require('../scripts/remote-worker-runtime');
const { openMarketplaceHomepageDatabase, upsertHomepageListingWithStatus, appendListingEvent } = require('../scripts/marketplace-homepage-db');

// These workers run on stand-in browser hosts. A warm-by-default host would start a real
// browser in the background as the worker starts, hold the profile, and send the task
// back to the queue as "profile busy": no real browsers in these tests.
process.env.MARKETPLACE_BROWSER_KEEP_WARM = '0';

test('persistent Goofish runtime claims, syncs and publishes scheduled results once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leased-goofish-'));
  const dbPath = path.join(dir, 'marketplace.db');
  const server = createServer({ dbPath, adminToken: 'admin', workerToken: 'worker' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  let worker;
  function startWorker() {
    worker = new RemoteWorkerRuntime({
      hostUrl: base, workerToken: 'worker', workerId: 'goofish-worker',
      workerType: 'worker_endpoint', strategy: 'endpoint',
      localDbPath: path.join(dir, 'worker.db'),
      persistentGoofishProfile: path.resolve('profiles', 'goofish-search-explorer'),
    });
  }
  startWorker();
  t.after(async () => {
    worker.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(path.join('artifacts', 'marketplace-homepage', 'task-screenshots', 'goofish_123456789'), { recursive: true, force: true });
  });
  const schedule = await fetch(base + '/api/task-schedules', {
    method: 'POST',
    headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'explore', args: ['--query', 'Pentax 67'], intervalSeconds: 60 }),
  });
  assert.equal(schedule.status, 201);
  const listingId = 'goofish:123456789';
  let runs = 0;
  const execute = async ({ kind, args }) => {
    assert.equal(kind, 'collect_search_results');
    runs += 1;
    assert.equal(args[args.indexOf('--query') + 1], 'Pentax 67');
    const { db } = openMarketplaceHomepageDatabase(args[args.indexOf('--db-path') + 1]);
    try {
      const href = 'https://www.goofish.com/item?id=123456789';
      upsertHomepageListingWithStatus(db, { listingId, href, title: 'Pentax 67', source: 'goofish', sourceKeyword: 'Pentax 67' });
      appendListingEvent(db, {
        workflowRunId: args[args.indexOf('--worker-id') + 1],
        eventType: 'listing_observed', listingId,
        content: { listingId, href, cardTitle: 'Pentax 67', source: 'goofish', sourceKeyword: 'Pentax 67' },
      });
    } finally {
      db.close();
    }
    return { cycleSummary: { totalCollected: 1, collectionStats: { stopReason: 'max_pages' } } };
  };
  worker.hostForSite('goofish').host = { run: execute };
  const send = worker.api.taskLease.bind(worker.api);
  worker.api.taskLease = async (...args) => {
    const reply = await send(...args);
    if (args[3] === 'finish') throw Object.assign(new Error('Response lost'), { code: 'ECONNRESET' });
    return reply;
  };

  await assert.rejects(worker.runOnce(), /Response lost/);
  worker.close();
  startWorker();
  worker.hostForSite('goofish').host = { run: execute };
  const idle = await worker.runOnce();
  assert.equal(idle.taskResult, null);
  assert.equal(runs, 1);
  const view = await fetch(base + '/api/tasks', { headers: { authorization: 'Bearer admin' } }).then((r) => r.json());
  assert.equal(view.tasks[0].status, 'succeeded');
  assert.equal(view.tasks[0].result.count, 1);
  async function post(url, token, body = {}) {
    return fetch(base + url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  assert.equal((await post('/api/tasks', 'admin', { id: 'cancelled-search', args: ['--query', 'cancelled'] })).status, 201);
  const { attempt: cancelled } = await worker.taskLease();
  await worker.taskLease(cancelled, 'start');
  await worker.taskLease(cancelled, 'sync');
  assert.equal((await post('/api/tasks/cancelled-search/cancel', 'admin')).status, 200);
  const cancelledListing = 'goofish:987654321';
  await assert.rejects(worker.taskLease(cancelled, 'finish', {
    observations: [{ listingId: cancelledListing, title: 'Late result' }],
  }), { status: 409 });

  const queueResolve = () => post('/api/listings/resolve', 'admin', { listingId, mode: 'listing' });
  const submissions = await Promise.all([queueResolve(), queueResolve()]);
  assert.deepEqual(submissions.map((reply) => reply.status), [202, 202]);
  const [queued, duplicate] = await Promise.all(submissions.map((reply) => reply.json()));
  assert.equal(queued.task.task.taskId, duplicate.task.task.taskId);
  assert.equal(queued.task.status, 'queued');
  assert.equal(queued.process, undefined);
  assert.equal(queued.task.task.entityId, listingId);
  // A different ready worker polls first. The profile that observed this
  // listing has recently reported good access, so it keeps first refusal.
  const backup = await post('/api/v2/remote-workers/sessions', 'worker', {
    workerId: 'backup', workerType: 'worker_endpoint', strategy: 'endpoint',
    capabilities: { leasedGoofish: true, leasedGoofishResolve: true, goofishProfileId: 'backup-profile' },
  }).then((reply) => reply.json());
  async function claimBackup() {
    return post(`/api/v2/remote-workers/sessions/${backup.sessionId}/task-queue`, 'worker', {
      workerId: 'backup', readiness: 'ready',
    }).then((reply) => reply.json());
  }
  assert.equal((await claimBackup()).attempt, null);
  worker.hostForSite('goofish').host.run = async ({ kind, listing }) => {
    assert.equal(kind, 'resolve_backlog_listing');
    assert.equal(listing.href, 'https://www.goofish.com/item?id=123456789');
    return {
      title: 'Pentax 67 with lens',
      listingContent: {
        site: 'goofish', itemId: '123456789', availabilityStatus: 'available', price: '¥1200',
        photos: [{ url: 'https://img.alicdn.com/sample.jpg', artifactPath: '/private/worker-only.jpg' }],
      },
      screenshot: { contentType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64') },
    };
  };
  const resolved = await worker.runOnce();
  assert.equal(resolved.taskResult.status, 'succeeded');
  assert.equal(resolved.taskResult.task.taskId, queued.task.task.taskId);

  // The worker's screenshot is stored here and served; the photos come from the site.
  const media = await fetch(`${base}/api/listings/media?listingId=${encodeURIComponent(listingId)}`, {
    headers: { authorization: 'Bearer admin' },
  }).then((reply) => reply.json());
  assert.deepEqual(media.items.map((item) => item.url), ['https://img.alicdn.com/sample.jpg']);

  // Manual captures predating task provenance identify the local Live View profile.
  const manualId = 'goofish:456789123';
  const manual = openMarketplaceHomepageDatabase(dbPath).db;
  try {
    const href = 'https://www.goofish.com/item?id=456789123';
    upsertHomepageListingWithStatus(manual, { listingId: manualId, href, title: 'Manual capture', source: 'goofish' });
    appendListingEvent(manual, {
      workerId: 'live-view:goofish-search-explorer', eventType: 'listing_observed', listingId: manualId,
    });
  } finally {
    manual.close();
  }
  const manualTask = await post('/api/listings/resolve', 'admin', { listingId: manualId, mode: 'listing' }).then((reply) => reply.json());
  assert.equal((await claimBackup()).attempt, null);
  assert.equal((await worker.taskLease()).attempt.task.taskId, manualTask.task.task.taskId);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT 1 FROM homepage_listings WHERE listing_id = ?').get(cancelledListing), undefined);
    assert.equal(db.prepare('SELECT card_title FROM homepage_listings WHERE listing_id = ?').get(listingId).card_title, 'Pentax 67');
    const saved = db.prepare('SELECT detail_title, detail_status, detail_json, screenshot_path FROM homepage_listings WHERE listing_id = ?').get(listingId);
    assert.match(saved.screenshot_path, /task-screenshots\/goofish_123456789\/.+\.jpg$/);
    assert.deepEqual([...fs.readFileSync(saved.screenshot_path).subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.equal(saved.detail_title, 'Pentax 67 with lens');
    assert.equal(saved.detail_status, 'done');
    assert.equal(JSON.parse(saved.detail_json).listingContent.photos[0].artifactPath, undefined);
    assert.equal(db.prepare("SELECT event_type FROM listing_events WHERE workflow_run_id = ? AND listing_id = ?")
      .get(queued.task.task.taskId, listingId).event_type, 'detail_capture_succeeded');
    assert.equal(db.prepare('SELECT count(*) AS count FROM listing_events WHERE listing_id = ? AND workflow_run_id = ?')
      .get(listingId, view.tasks[0].task.taskId).count, 1);
  } finally {
    db.close();
  }
});

test('a Goofish worker that hits a sign-in page still runs the public Facebook resolve it is handed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leased-goofish-public-fb-'));
  const dbPath = path.join(dir, 'marketplace.db');
  const server = createServer({ dbPath, adminToken: 'admin', workerToken: 'worker' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const worker = new RemoteWorkerRuntime({
    hostUrl: base, workerToken: 'worker', workerId: 'goofish-worker',
    workerType: 'worker_endpoint', strategy: 'endpoint',
    localDbPath: path.join(dir, 'worker.db'),
    persistentGoofishProfile: path.join(dir, 'goofish-profile'),   // not a real, possibly open, profile
  });
  t.after(async () => {
    worker.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(path.join('artifacts', 'marketplace-homepage', 'task-screenshots', '2149531935914104'), { recursive: true, force: true });
  });
  const post = (route, body) => fetch(base + route, {
    method: 'POST', headers: { authorization: 'Bearer admin', 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then((reply) => reply.json());

  await post('/api/task-schedules', { id: 'explore', args: ['--query', 'Pentax 67'], intervalSeconds: 600 });
  const href = 'https://www.facebook.com/marketplace/item/2149531935914104/';
  await post('/api/listings/manual', { url: href, title: 'Contax 645 body' });
  // The resolve is queued while the search runs, so only the readiness report after the
  // search's sign-in stop can hand it over (the case that used to strand its lease).
  let queued;
  worker.hostForSite('goofish').host.run = async ({ kind, listing }) => {
    if (kind === 'collect_search_results') {
      queued = await post('/api/listings/resolve', { listingId: '2149531935914104', mode: 'listing' });
      throw Object.assign(new Error('Goofish collect stopped: no_results_signed_out'), { collectorStopReason: 'no_results_signed_out' });
    }
    assert.equal(kind, 'resolve_backlog_listing');
    assert.equal(listing.href, href);
    return { title: 'Contax 645 body', listingContent: { site: 'facebook', itemId: '2149531935914104', availabilityStatus: 'available', price: 'CA$ 1,900' } };
  };
  const round = await worker.runOnce();
  assert.equal(round.taskResult.status, 'succeeded');
  assert.equal(round.taskResult.task.taskId, queued.task.task.taskId);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT detail_status FROM homepage_listings WHERE listing_id = ?').get('2149531935914104').detail_status, 'done');
    assert.equal(db.prepare("SELECT count(*) AS n FROM marketplace_tasks WHERE status IN ('leased', 'running')").get().n, 0, 'no lease left behind');
  } finally {
    db.close();
  }
});
