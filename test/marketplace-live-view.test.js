'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { attachOfferedBrowser, offeredBrowser } = require('../scripts/marketplace-browser-handoff');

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
  // type dispatches real keyDown/keyUp per ASCII char (with VK codes for punctuation) and char events for non-ASCII (e.g. `，`)
  const typed = inputCommands({ type: 'type', text: 'a,，' }, {});
  assert.deepEqual(typed.map(([m, p]) => [m, p.type, p.key || p.text, p.windowsVirtualKeyCode || 0]), [
    ['Input.dispatchKeyEvent', 'keyDown', 'a', 65],
    ['Input.dispatchKeyEvent', 'keyUp', 'a', 65],
    ['Input.dispatchKeyEvent', 'keyDown', ',', 188],
    ['Input.dispatchKeyEvent', 'keyUp', ',', 188],
    ['Input.dispatchKeyEvent', 'char', '，', 0],
  ]);
  // macOS Cmd+A maps to Ctrl+A on Linux Chrome
  const linuxCmdA = inputCommands({ type: 'key', key: 'a', modifiers: 4 }, {}, { platform: 'linux' });
  assert.equal(linuxCmdA[0][1].modifiers, 2);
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

function call(api, method, url, access, body) {
  const out = {};
  const helpers = {
    writeJson: (response, status, body) => { out.status = status; out.body = body; },
    writeAuthError: (response, a) => { out.status = a.role ? 403 : 401; },
  };
  const request = { method, headers: {}, socket: { setNoDelay() {} }, [Symbol.asyncIterator]: async function* () { if (body) yield Buffer.from(JSON.stringify(body)); } };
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

test('taking control asks the worker to pause; release and shutdown let it go; input needs control', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-ctl-'));
  const devtools = await fakeDevTools();
  t.after(() => { devtools.close(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'profiles', 'fb'), { recursive: true });
  fs.writeFileSync(path.join(root, 'profiles', 'fb', 'DevToolsActivePort'), `${devtools.address().port}\n/x`);
  const pauseDir = path.join(root, 'live-view');
  const pauseFor = path.join(pauseDir, 'pause-4242.json');
  const api = createLiveViewApi({
    rootDir: root,
    pauseDir,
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
  const lease = JSON.parse(fs.readFileSync(pauseFor, 'utf8'));
  assert.equal(lease.holder, 'A');
  assert.ok(Date.parse(lease.expiresAt) > Date.now(), 'pause file carries the lease expiry');
  assert.equal(take.body.control.workerWaiting, false, 'not confirmed until the worker writes paused-<pid>.json');
  fs.writeFileSync(path.join(pauseDir, 'paused-4242.json'), JSON.stringify({ before: 'page.goto' }));
  const renew = await post('/api/live-browsers/fb/control', { action: 'renew', holder: 'A' });
  assert.equal(renew.body.control.workerWaiting, true);
  assert.equal(renew.body.control.waitingBefore, 'page.goto');

  assert.equal((await post('/api/live-browsers/fb/control', { action: 'take', holder: 'B' })).status, 409, 'one controller at a time');
  assert.equal((await post('/api/live-browsers/fb/control', { action: 'release', holder: 'B' })).status, 409, 'others cannot release it');

  const released = await post('/api/live-browsers/fb/control', { action: 'release', holder: 'A' });
  assert.equal(released.status, 200);
  assert.equal(released.body.control.held, false);
  assert.equal(fs.existsSync(pauseFor), false, 'release removes the pause file');

  await post('/api/live-browsers/fb/control', { action: 'take', holder: 'C' });
  assert.equal(fs.existsSync(pauseFor), true);
  api.close();
  assert.equal(fs.existsSync(pauseFor), false, 'server shutdown never leaves a worker paused');
});

// ---- worker side: the pause gate
const { createPauseGate, wrapPrototype } = require('../scripts/marketplace-operator-pause');

test('pause gate holds wrapped Playwright calls until the pause file goes away', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gate = createPauseGate({ dir, pid: 77, pollMs: 20 });
  t.after(() => gate.stop());
  class FakePage { constructor() { this.calls = []; } async goto(url) { this.calls.push(url); return url; } url() { return 'sync'; } }
  wrapPrototype(FakePage.prototype, ['goto'], 'page', gate);
  const page = new FakePage();

  assert.equal(await page.goto('a'), 'a', 'no pause: call goes straight through');
  assert.equal(page.url(), 'sync', 'unlisted sync methods are untouched');

  fs.writeFileSync(path.join(dir, 'pause-77.json'), JSON.stringify({ expiresAt: new Date(Date.now() + 60000).toISOString() }));
  await new Promise((r) => setTimeout(r, 60));
  let done = false;
  const pending = page.goto('b').then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(done, false, 'held while paused');
  assert.deepEqual(page.calls, ['a']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'paused-77.json'), 'utf8')).before, 'page.goto', 'worker reports where it waits');

  fs.rmSync(path.join(dir, 'pause-77.json'));
  await pending;
  assert.deepEqual(page.calls, ['a', 'b'], 'runs after release');
  assert.equal(fs.existsSync(path.join(dir, 'paused-77.json')), false);
});

test('a pause file whose lease has expired is ignored', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'pause-78.json'), JSON.stringify({ expiresAt: new Date(Date.now() - 1000).toISOString() }));
  const gate = createPauseGate({ dir, pid: 78, pollMs: 20 });
  t.after(() => gate.stop());
  assert.equal(gate.isPaused(), false, 'a crashed server cannot leave a worker waiting forever');
});

test('recordings and saved sessions are reachable, and only with the admin token', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-routes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = createLiveViewApi({ rootDir: root, log: () => {} }, { MARKETPLACE_LIVE_VIEW: '1' });
  for (const url of ['/api/live-recordings', '/api/live-sessions']) {
    const admin = await call(api, 'GET', url, { role: 'admin', canWrite: true });
    assert.equal(admin.handled, true, `${url} is handled by the live view`);
    assert.equal(admin.status, 200);
    assert.equal((await call(api, 'GET', url, { role: 'readonly', canWrite: false })).status, 403, `${url} needs the admin token`);
  }
  // "../.." is collapsed by URL parsing before routing, so it never reaches the live view…
  assert.equal((await call(api, 'GET', '/api/live-recordings/../../secrets', { role: 'admin', canWrite: true })).handled, false);
  // …and an encoded one is not a valid recording id
  assert.equal((await call(api, 'GET', '/api/live-recordings/%2E%2E%2F%2E%2E%2Fsecrets', { role: 'admin', canWrite: true })).status, 404);
  assert.equal((await call(api, 'GET', '/api/live-recordings/rec-20260101-000000-abcdef/file?name=../../secrets/sessions/x.json', { role: 'admin', canWrite: true })).status, 404, 'only files inside a recording');
});

test('a browser that misses one probe stays listed for a moment, then goes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-view-grace-'));
  const devtools = await fakeDevTools();
  t.after(() => { devtools.close(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'profiles', 'busy'), { recursive: true });
  fs.writeFileSync(path.join(root, 'profiles', 'busy', 'DevToolsActivePort'), `${devtools.address().port}\n/devtools/browser/x`);
  const api = createLiveViewApi({ rootDir: root }, { MARKETPLACE_LIVE_VIEW: '1' });
  assert.deepEqual((await api.listBrowsers()).map((b) => b.id), ['busy']);
  await new Promise((resolve) => devtools.close(resolve));            // the port stops answering
  assert.deepEqual((await api.listBrowsers()).map((b) => b.id), ['busy'], 'one missed probe: still listed');
  const realNow = Date.now;
  Date.now = () => realNow() + 11000;
  try {
    assert.deepEqual(await api.listBrowsers(), [], 'still not answering after the grace period: gone');
  } finally { Date.now = realNow; }
  api.close();
});

test('opening a browser on a profile locked by another machine says so before starting Chrome', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-view-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profiles', 'facebook-marketplace');
  fs.mkdirSync(profile, { recursive: true });
  fs.symlinkSync('gone-container-288', path.join(profile, 'SingletonLock'));   // Chrome's lock format: host-pid

  const api = createLiveViewApi({ rootDir: root, log: () => {} }, { MARKETPLACE_LIVE_VIEW: '1' });
  const opened = await call(api, 'POST', '/api/live-browsers/open', { role: 'admin', canWrite: true });
  assert.equal(opened.status, 409);
  assert.match(opened.body.error, /locked by Chrome on another machine or container \(gone-container, pid 288\)/);
  assert.match(opened.body.error, /delete .*SingletonLock/);
  assert.equal(fs.existsSync(path.join(root, 'artifacts', 'live-view', 'operator-facebook-marketplace.log')), false, 'Chrome was not started');
});

test('operator release offers the same browser, and taking control waits for the attached worker', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-handoff-'));
  const profileDir = path.join(root, 'profiles', 'goofish');
  const pauseDir = path.join(root, 'pause');
  const devtools = await fakeDevTools();
  let api;
  t.after(() => {
    api?.close();
    devtools.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  api = createLiveViewApi({
    rootDir: root, pauseDir, log: () => {},
    spawnOperator: () => {
      fs.mkdirSync(profileDir, { recursive: true });
      fs.symlinkSync(os.hostname() + '-' + process.pid, path.join(profileDir, 'SingletonLock'));
      fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), devtools.address().port + '\n/devtools/browser/abcdef\n');
      return Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, kill() { this.exitCode = 0; this.emit('exit', 0); } });
    },
  }, { MARKETPLACE_LIVE_VIEW: '1' });
  const admin = { role: 'admin', canWrite: true };
  const action = (action, body) => call(api, 'POST', '/api/live-browsers/goofish/' + action + '?target=T1', admin, body);
  const control = (actionName) => action('control', { action: actionName, holder: 'operator' });

  await api.openOperatorBrowser('goofish', 'https://www.goofish.com/', 600);
  assert.equal(offeredBrowser(pauseDir, profileDir), null);
  assert.equal((await control('take')).status, 200);
  assert.equal((await control('release')).status, 200);
  assert.equal((await api.listBrowsers())[0].operator.availableToWorkers, true);
  const browser = await attachOfferedBrowser(pauseDir, profileDir, {
    installPause: () => {},
    connect: async () => ({ contexts: () => [{}], close: async () => {} }),
  });
  try {
    const taken = await control('take');
    assert.equal(taken.body.control.workerPaused, true);
    assert.equal(offeredBrowser(pauseDir, profileDir), null);
    assert.equal(fs.existsSync(path.join(pauseDir, 'pause-' + process.pid + '.json')), true);
    assert.equal((await action('input', { type: 'click', holder: 'operator', x: 0.5, y: 0.5 })).status, 409);
    assert.equal((await control('release')).status, 200);
    assert.equal(fs.existsSync(path.join(pauseDir, 'pause-' + process.pid + '.json')), false);
    assert.equal((await api.listBrowsers())[0].operator.availableToWorkers, true);
  } finally {
    await browser.close();
  }
});
