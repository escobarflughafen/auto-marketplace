const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');

const { createServer } = require('../scripts/serve-marketplace-homepage');

// The server's routes go through one router (scripts/marketplace-http-router.js) in a fixed
// order; these are the answers that order has to keep.
test('the server answers through its router: health, pages, the /api gate, a wrong method, the 404', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-routes-'));
  const server = createServer({ dbPath: path.join(dir, 'marketplace.db'), adminToken: 'admin', readOnlyToken: 'reader', workerToken: 'worker', ebayTaskWorker: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, token, body) => {
    const response = await fetch(base + route, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
    });
    const type = response.headers.get('content-type') || '';
    return { status: response.status, type, body: type.includes('json') ? await response.json() : await response.text() };
  };

  assert.deepEqual((await call('GET', '/healthz')).body, { ok: true, service: 'marketplace-homepage-monitor' });
  for (const page of ['/', '/listings/123']) {
    const answer = await call('GET', page);
    assert.equal(answer.status, 200, page);
    assert.match(answer.type, /text\/html/, page);
  }
  // no token: every /api route behind the gate is refused, before its own code runs
  assert.equal((await call('GET', '/api/summary')).status, 401);
  assert.equal((await call('GET', '/api/listings')).status, 401);
  // a route that exists, asked with a method it does not take: no route answers (404)
  assert.equal((await call('DELETE', '/api/saved-queries', 'admin')).status, 404);
  assert.equal((await call('GET', '/api/no-such-thing', 'admin')).status, 404);
  assert.deepEqual((await call('GET', '/no-such-page', 'admin')).body, { error: 'Not found' });
  // a regex route: its match reaches the handler
  assert.equal((await call('GET', '/api/listings/does-not-exist', 'reader')).status, 404);
  // routes answered by the mounted APIs, ahead of the gate
  assert.equal((await call('GET', '/api/watchlist', 'reader')).status, 200);
  assert.equal((await call('GET', '/api/task-schedules', 'reader')).status, 200);
  // a write route refuses the read-only token itself
  assert.equal((await call('POST', '/api/saved-queries', 'reader', { name: 'x', query: 'listings' })).status, 403);
});
