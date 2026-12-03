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

// ---- operator control pauses the worker
const { findWorkerForProfile } = require('../scripts/marketplace-live-view');

function fakeProcs(table) {
  const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'procs-'));
  for (const pid of Object.keys(table)) fs.mkdirSync(path.join(procRoot, pid));
  return { procRoot, procReader: (pid) => (table[pid] ? { pid: Number(pid), state: 'S', ...table[pid] } : null) };
}

test('findWorkerForProfile picks the node parent of the profile browser, only under this server', () => {
  const profile = '/srv/app/profiles/facebook-marketplace';
  const { procRoot, procReader } = fakeProcs({
    100: { ppid: 1, cmdline: ['node', 'serve-marketplace-homepage.js'] },
    200: { ppid: 100, cmdline: ['sh', '-c', 'node scripts/collect-marketplace-homepage.js'] },
    201: { ppid: 200, cmdline: ['/usr/bin/node', 'scripts/collect-marketplace-homepage.js', '--once'] },
    // Chromium rewrites its title: the whole command line arrives as one string
    300: { ppid: 201, cmdline: [`/x/chrome-headless-shell --headless --user-data-dir=${profile} --remote-debugging-pipe about:blank`] },
    // a profile whose path only starts the same must not match
    310: { ppid: 201, cmdline: [`/x/chrome --user-data-dir=${profile}-staging --remote-debugging-pipe`] },
    301: { ppid: 300, cmdline: ['/x/chrome-headless-shell', '--type=renderer', `--user-data-dir=${profile}`] },
    // a browser on the same profile started by someone else must never be touched
    900: { ppid: 1, cmdline: ['/usr/bin/node', 'other.js'] },
    901: { ppid: 900, cmdline: ['/x/chrome', '--user-data-dir=/other/profile'] },
  });
  const found = findWorkerForProfile(profile, { procRoot, procReader, serverPid: 100 });
  assert.equal(found.workerPid, 201);
  assert.equal(found.browserPid, 300);
  assert.equal(findWorkerForProfile(profile, { procRoot, procReader, serverPid: 555 }), null, 'not our descendant -> not ours to pause');
  assert.equal(findWorkerForProfile('/other/profile', { procRoot, procReader, serverPid: 100 }), null);
  fs.rmSync(procRoot, { recursive: true, force: true });
});

test('taking control pauses the worker, release and shutdown resume it, input needs control', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-ctl-'));
  const devtools = await fakeDevTools();
  t.after(() => { devtools.close(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'profiles', 'fb'), { recursive: true });
  fs.writeFileSync(path.join(root, 'profiles', 'fb', 'DevToolsActivePort'), `${devtools.address().port}\n/x`);
  const signals = [];
  const api = createLiveViewApi({
    rootDir: root,
    signal: (pid, sig) => signals.push(`${sig}:${pid}`),
    findWorker: () => ({ workerPid: 4242, browserPid: 4243, command: 'scripts/collect.js' }),
    log: () => {},
  }, { MARKETPLACE_LIVE_VIEW: '1' });
  const admin = { role: 'admin', canWrite: true };
  const post = (url, body, access = admin) => {
    const out = {};
    const request = { method: 'POST', headers: {}, socket: { setNoDelay() {} }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
    return api.handle(request, {}, new URL(url, 'http://x'), access, {
      writeJson: (r, status, b) => { out.status = status; out.body = b; },
      writeAuthError: (r, a) => { out.status = a.role ? 403 : 401; },
    }).then(() => out);
  };

  assert.equal((await post('/api/live-browsers/fb/input', { type: 'text', text: 'x', holder: 'A' })).status, 409, 'no input without control');
  assert.equal((await post('/api/live-browsers/fb/control', { action: 'take', holder: 'A' }, { role: 'readonly', canWrite: false })).status, 403);

  const take = await post('/api/live-browsers/fb/control', { action: 'take', holder: 'A' });
  assert.equal(take.status, 200);
  assert.equal(take.body.control.workerPaused, true);
  assert.deepEqual(signals, ['SIGSTOP:4242']);
  assert.equal((await post('/api/live-browsers/fb/control', { action: 'take', holder: 'B' })).status, 409, 'one controller at a time');
  assert.equal((await post('/api/live-browsers/fb/control', { action: 'take', holder: 'A' })).status, 200, 'retaking by the holder is harmless');
  assert.deepEqual(signals, ['SIGSTOP:4242'], 'worker is not stopped twice');
  assert.equal((await post('/api/live-browsers/fb/control', { action: 'release', holder: 'B' })).status, 409, 'others cannot release it');

  const released = await post('/api/live-browsers/fb/control', { action: 'release', holder: 'A' });
  assert.equal(released.status, 200);
  assert.equal(released.body.control.held, false);
  assert.deepEqual(signals, ['SIGSTOP:4242', 'SIGCONT:4242']);

  // server shutdown never leaves a worker frozen
  await post('/api/live-browsers/fb/control', { action: 'take', holder: 'C' });
  api.close();
  assert.deepEqual(signals.slice(-2), ['SIGSTOP:4242', 'SIGCONT:4242']);
});
