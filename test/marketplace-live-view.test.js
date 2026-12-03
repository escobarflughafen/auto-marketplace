'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createLiveViewApi, inputCommands, liveViewChromiumArgs, liveViewEnabled } = require('../scripts/marketplace-live-view');
const { buildChromiumLaunchOptions } = require('../scripts/marketplace-utils');

test('live view is off unless MARKETPLACE_LIVE_VIEW is set', () => {
  assert.equal(liveViewEnabled({}), false);
  assert.equal(liveViewEnabled({ MARKETPLACE_LIVE_VIEW: '1' }), true);
  assert.deepEqual(liveViewChromiumArgs({}), []);
  const args = buildChromiumLaunchOptions({}, { MARKETPLACE_LIVE_VIEW: 'true' }).args;
  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'), 'DevTools must only listen on loopback');
  assert.ok(!buildChromiumLaunchOptions({}, {}).args.some((a) => a.startsWith('--remote-debugging')));
});

test('inputCommands maps picture fractions to page coordinates', () => {
  const cmds = inputCommands({ type: 'click', x: 0.5, y: 0.25 }, { width: 1440, height: 1200 });
  assert.deepEqual(cmds.map(([m, p]) => [m, p.type, p.x, p.y]), [
    ['Input.dispatchMouseEvent', 'mouseMoved', 720, 300],
    ['Input.dispatchMouseEvent', 'mousePressed', 720, 300],
    ['Input.dispatchMouseEvent', 'mouseReleased', 720, 300],
  ]);
  const [[, wheel]] = inputCommands({ type: 'wheel', x: 2, y: -1, deltaY: 99999 }, { width: 100, height: 100 });
  assert.deepEqual([wheel.x, wheel.y, wheel.deltaY], [100, 0, 3000], 'clamped to the picture and a sane delta');
  assert.equal(inputCommands({ type: 'key', key: 'Enter' }, {})[0][1].text, '\r');
  assert.deepEqual(inputCommands({ type: 'text', text: 'hi' }, {}), [['Input.insertText', { text: 'hi' }]]);
});

test('inputCommands rejects unsafe or unknown input', () => {
  assert.throws(() => inputCommands({ type: 'navigate', url: 'javascript:alert(1)' }, {}), /http and https/);
  assert.throws(() => inputCommands({ type: 'navigate', url: 'file:///etc/passwd' }, {}), /http and https/);
  assert.throws(() => inputCommands({ type: 'key', key: 'F12' }, {}), /Unsupported key/);
  assert.throws(() => inputCommands({ type: 'evaluate' }, {}), /Unsupported input type/);
  assert.throws(() => inputCommands({ type: 'text', text: 'x'.repeat(501) }, {}), /1-500/);
  assert.throws(() => inputCommands({ type: 'click', x: 'a', y: 0 }, {}), /numbers/);
});

function fakeDevTools() {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/json/version') return res.end(JSON.stringify({ Browser: 'HeadlessChrome/145' }));
    if (req.url === '/json/list') return res.end(JSON.stringify([
      { id: 'T1', type: 'page', url: 'https://www.facebook.com/marketplace/', title: 'Marketplace', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/T1' },
      { id: 'W1', type: 'service_worker', url: 'https://x/sw.js', title: '' },
    ]));
    res.statusCode = 404; res.end('{}');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function call(api, method, url, access) {
  const out = {};
  const helpers = {
    writeJson: (response, status, body) => { out.status = status; out.body = body; },
    writeAuthError: (response, a) => { out.status = a.role ? 403 : 401; },
  };
  const request = { method, headers: {}, socket: { setNoDelay() {} }, [Symbol.asyncIterator]: async function* () {} };
  return api.handle(request, {}, new URL(url, 'http://x'), access, helpers).then((handled) => ({ handled, ...out }));
}

test('lists running browsers from DevToolsActivePort files and skips stale ones', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-view-'));
  const devtools = await fakeDevTools();
  t.after(() => { devtools.close(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'profiles', 'facebook-marketplace'), { recursive: true });
  fs.writeFileSync(path.join(root, 'profiles', 'facebook-marketplace', 'DevToolsActivePort'), `${devtools.address().port}\n/devtools/browser/x`);
  fs.mkdirSync(path.join(root, 'profiles', 'old-run'));
  fs.writeFileSync(path.join(root, 'profiles', 'old-run', 'DevToolsActivePort'), '1\n/devtools/browser/y'); // nothing listens on port 1
  fs.mkdirSync(path.join(root, 'profiles', 'never-started'));

  const api = createLiveViewApi({ rootDir: root }, { MARKETPLACE_LIVE_VIEW: '1' });
  const browsers = await api.listBrowsers();
  assert.equal(browsers.length, 1);
  assert.equal(browsers[0].id, 'facebook-marketplace');
  assert.deepEqual(browsers[0].pages.map((p) => p.targetId), ['T1'], 'only page targets are listed');

  const reader = await call(api, 'GET', '/api/live-browsers', { role: 'readonly', canWrite: false });
  assert.equal(reader.status, 200);
  assert.equal(reader.body.canControl, false);
  assert.equal(reader.body.browsers[0].pages[0].webSocketDebuggerUrl, undefined, 'DevTools URLs are not handed to the browser');

  const denied = await call(api, 'POST', '/api/live-browsers/facebook-marketplace/input', { role: 'readonly', canWrite: false });
  assert.equal(denied.status, 403, 'read-only tokens cannot drive the browser');
  const anon = await call(api, 'GET', '/api/live-browsers', { role: '', canWrite: false });
  assert.equal(anon.status, 401);
  const missing = await call(api, 'GET', '/api/live-browsers/nope/stream', { role: 'admin', canWrite: true });
  assert.equal(missing.status, 404);
  const traversal = await call(api, 'GET', '/api/live-browsers/..%2F..%2Fetc/stream', { role: 'admin', canWrite: true });
  assert.equal(traversal.status, 404);
});

test('API answers 404 with a hint when live view is off', async () => {
  const api = createLiveViewApi({ rootDir: os.tmpdir() }, {});
  const r = await call(api, 'GET', '/api/live-browsers', { role: 'admin', canWrite: true });
  assert.equal(r.status, 404);
  assert.match(r.body.error, /MARKETPLACE_LIVE_VIEW=1/);
});
