const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const { createServer } = require('../scripts/serve-marketplace-homepage');
const { RemoteWorkerRuntime } = require('../scripts/remote-worker-runtime');
const { openMarketplaceHomepageDatabase, upsertHomepageListingWithStatus } = require('../scripts/marketplace-homepage-db');

test('Facebook detail Resolve queues for an eligible persistent profile and saves one result', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leased-facebook-'));
  const dbPath = path.join(root, 'marketplace.db');
  const listingId = '1234567890123';
  const href = `https://www.facebook.com/marketplace/item/${listingId}/`;
  const { db } = openMarketplaceHomepageDatabase(dbPath);
  upsertHomepageListingWithStatus(db, { listingId, href, title: 'Camera', source: 'homepage' });
  db.close();

  const server = createServer({ dbPath, adminToken: 'admin', workerToken: 'worker' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const createRuntime = () => new RemoteWorkerRuntime({
    hostUrl: base, workerToken: 'worker', workerId: 'facebook-resolver',
    workerType: 'worker_endpoint', strategy: 'endpoint',
    localDbPath: path.join(root, 'worker.db'),
    persistentFacebookProfile: path.join(root, 'facebook-profile'),
  });
  let worker = createRuntime();
  t.after(async () => {
    worker.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function post(route, token, data) {
    const response = await fetch(base + route, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    return { status: response.status, body: await response.json() };
  }
  const payload = { listingId, mode: 'listing' };
  const { status, body } = await post('/api/listings/resolve', 'admin', payload);
  assert.equal(status, 202);
  assert.equal(body.task.status, 'queued');
  assert.equal(body.task.task.strategy, 'facebook_detail');
  assert.equal(body.process, undefined);
  const repeated = await post('/api/listings/resolve', 'admin', payload);
  assert.equal(repeated.body.task.task.taskId, body.task.task.taskId);

  const goofish = await post('/api/v2/remote-workers/sessions', 'worker', {
    workerId: 'goofish', workerType: 'worker_endpoint', strategy: 'endpoint',
    capabilities: { leasedGoofish: true, leasedGoofishResolve: true },
  });
  const wrongWorker = await post(`/api/v2/remote-workers/sessions/${goofish.body.sessionId}/task-queue`, 'worker', {
    workerId: 'goofish', readiness: 'ready',
  });
  assert.equal(wrongWorker.body.attempt, null);

  let calls = 0;
  const executor = {
    run: async ({ kind, listing }) => {
      assert.equal(kind, 'resolve_backlog_listing');
      calls++;
      assert.equal(listing.href, href);
      return {
        title: 'Camera with lens', listingContent: {
          site: 'facebook', itemId: listingId, price: 'CA$100', availabilityStatus: 'available',
          photos: [{ url: 'https://scontent.example.com/marketplace.jpg' }],
        },
      };
    },
  };
  worker.hostForSite('facebook').host = executor;
  const result = await worker.runOnce();
  assert.equal(result.taskResult.status, 'succeeded');
  assert.equal(calls, 1);

  const control = `/api/remote-workers/${worker.sessionId}/commands`;
  assert.equal((await post(control, 'admin', { commandType: 'drain' })).status, 202);
  const pending = await post('/api/listings/resolve', 'admin', payload);
  const drained = await worker.runOnce();
  assert.equal(drained.drainRequested, true);
  assert.equal(drained.taskResult, null);
  worker.close();
  worker = createRuntime();
  worker.hostForSite('facebook').host = executor;
  assert.equal((await worker.runOnce()).taskResult, null, 'the worker stays drained after restart');
  assert.equal((await post(control, 'admin', { commandType: 'resume' })).status, 202);
  const resumed = await worker.runOnce();
  assert.equal(resumed.drainRequested, false);
  assert.equal(resumed.taskResult.task.taskId, pending.body.task.task.taskId);
  assert.equal(resumed.taskResult.status, 'succeeded');
  assert.equal(calls, 2);


  const detailDb = openMarketplaceHomepageDatabase(dbPath).db;
  try {
    const saved = detailDb.prepare('SELECT detail_title, detail_status FROM homepage_listings WHERE listing_id = ?').get(listingId);
    assert.equal(saved.detail_title, 'Camera with lens');
    assert.equal(saved.detail_status, 'done');
    assert.equal(detailDb.prepare('SELECT COUNT(*) AS count FROM listing_events WHERE workflow_run_id = ? AND listing_id = ?')
      .get(body.task.task.taskId, listingId).count, 1);
  } finally {
    detailDb.close();
  }
});
