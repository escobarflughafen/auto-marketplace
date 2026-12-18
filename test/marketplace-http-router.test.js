const assert = require('node:assert/strict');
const test = require('node:test');

const { createRouter } = require('../scripts/marketplace-http-router');

const ctxFor = (method, pathname) => ({ request: { method }, response: {}, requestUrl: new URL(`http://host${pathname}`) });

test('routes answer in the order they were added; the first match wins', async () => {
  const router = createRouter();
  const seen = [];
  router.get('/api/listings', () => { seen.push('exact'); });
  router.get(/^\/api\/listings\/([^/]+)$/, ({ match }) => { seen.push(`one:${match[1]}`); });
  router.get(/^\/api\/listings\/(.+)$/, () => { seen.push('later'); });
  assert.equal(await router.handle(ctxFor('GET', '/api/listings')), true);
  assert.equal(await router.handle(ctxFor('GET', '/api/listings/42')), true);
  assert.deepEqual(seen, ['exact', 'one:42']);
});

test('a route whose method does not match is skipped, and nothing matching is not handled', async () => {
  const router = createRouter();
  const seen = [];
  router.post('/api/saved-queries', () => { seen.push('post'); });
  router.on(['GET', 'POST'], '/api/saved-queries/yaml', ({ request }) => { seen.push(`yaml:${request.method}`); });
  router.any('/api/summary', ({ request }) => { seen.push(`summary:${request.method}`); });
  assert.equal(await router.handle(ctxFor('GET', '/api/saved-queries')), false, 'no 405: the 404 answers');
  assert.equal(await router.handle(ctxFor('DELETE', '/api/saved-queries/yaml')), false);
  await router.handle(ctxFor('get', '/api/saved-queries/yaml'));
  await router.handle(ctxFor('PATCH', '/api/summary'));
  assert.deepEqual(seen, ['yaml:get', 'summary:PATCH'], 'a lower-case method still matches');
});

test('a mounted handler decides for itself, in its place in the order', async () => {
  const router = createRouter();
  const seen = [];
  router.use(({ requestUrl }) => { seen.push('mount'); return requestUrl.pathname.startsWith('/api/tasks'); });
  router.use(({ requestUrl, response }) => {   // a gate: no token, no /api
    if (!requestUrl.pathname.startsWith('/api/')) return false;
    response.refused = true;
    return true;
  });
  router.get('/api/summary', () => { seen.push('summary'); });
  router.get((pathname) => pathname.startsWith('/files/'), () => { seen.push('file'); });
  assert.equal(await router.handle(ctxFor('GET', '/api/tasks')), true);
  const gated = ctxFor('GET', '/api/summary');
  assert.equal(await router.handle(gated), true);
  assert.equal(gated.response.refused, true, 'the gate answered before the route');
  assert.equal(await router.handle(ctxFor('GET', '/files/a.png')), true);
  assert.deepEqual(seen, ['mount', 'mount', 'mount', 'file']);
});

test('the route list, and bad registrations refused', () => {
  const router = createRouter();
  router.get('/healthz', () => {});
  router.on(['GET', 'POST'], /^\/x\/(\d+)$/, () => {});
  router.use(() => false);
  assert.deepEqual(router.routes(), [
    { methods: ['GET'], path: '/healthz' },
    { methods: ['GET', 'POST'], path: '/^\\/x\\/(\\d+)$/' },
  ]);
  assert.throws(() => router.get('/x'), /needs a handler/);
  assert.throws(() => router.on([], '/x', () => {}), /at least one method/);
  assert.throws(() => router.get(42, () => {}), /string, a RegExp or a function/);
});
