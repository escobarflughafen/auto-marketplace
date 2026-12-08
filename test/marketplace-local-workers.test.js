const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const { createLocalWorkers } = require('../scripts/marketplace-local-workers');
const { createServer } = require('../scripts/serve-marketplace-homepage');

// A stand-in for remote-worker-runtime.js: records how it was started, ends on SIGTERM.
const FAKE_RUNTIME = `
const fs = require('node:fs');
fs.writeFileSync(process.env.FAKE_OUT, JSON.stringify({ argv: process.argv.slice(2), token: process.env.MARKETPLACE_REMOTE_WORKER_TOKEN,
  admin: process.env.MARKETPLACE_ADMIN_TOKEN || '', goofish: process.env.REMOTE_WORKER_GOOFISH_PROFILE || '',
  facebook: process.env.REMOTE_WORKER_FACEBOOK_PROFILE || '',
  profilesDir: process.env.REMOTE_WORKER_PROFILES_DIR || '',
  excludeProfiles: process.env.REMOTE_WORKER_EXCLUDE_PROFILES || '' }));
process.on('SIGTERM', () => { console.log('stopping'); process.exit(0); });
setInterval(() => {}, 1000);
`;

function fixture(t, { token = 'worker-secret', stopGraceMs = 2000 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-workers-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'profiles', 'goofish-a'), { recursive: true });
  fs.mkdirSync(path.join(root, 'profiles', 'facebook-a'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'remote-worker-runtime.js'), FAKE_RUNTIME);
  const out = path.join(root, 'started.json');
  let held = null;
  const workers = createLocalWorkers({
    rootDir: root,
    hostUrl: () => 'http://127.0.0.1:9',
    workerToken: () => token,
    profileInUse: (dir) => (held && dir.endsWith(held) ? { id: 'live-1' } : null),
    env: { ...process.env, FAKE_OUT: out, MARKETPLACE_ADMIN_TOKEN: 'admin-secret' },
    stopGraceMs,
  });
  t.after(() => {
    for (const worker of workers.list()) if (worker.running) { try { process.kill(-worker.pid, 'SIGKILL'); } catch {} }
    workers.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, out, workers, hold: (name) => { held = name; } };
}

async function waitFor(check, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out');
}

test('a local worker starts with its profiles and the worker token only, and ends on request', async (t) => {
  const { out, workers, hold } = fixture(t);
  assert.deepEqual(workers.profiles(), ['facebook-a', 'goofish-a']);
  assert.throws(() => workers.start({ goofishProfile: '../etc' }), { statusCode: 400 });
  hold('goofish-a');
  assert.throws(() => workers.start({ goofishProfile: 'goofish-a' }), { statusCode: 409 }, 'a Live browser holds the profile');
  hold(null);

  const started = workers.start({ goofishProfile: 'goofish-a', facebookProfile: 'facebook-a' });
  assert.equal(started.id, 'local-worker-01');
  const seen = await waitFor(() => fs.existsSync(out) && JSON.parse(fs.readFileSync(out, 'utf8')));
  assert.equal(seen.token, 'worker-secret');
  assert.equal(seen.admin, '', 'the dashboard tokens are not passed on');
  assert.ok(!seen.argv.includes('worker-secret'), 'the token is not on the command line');
  assert.ok(seen.goofish.endsWith(path.join('profiles', 'goofish-a')));
  assert.ok(seen.facebook.endsWith(path.join('profiles', 'facebook-a')));
  assert.deepEqual(seen.argv.slice(seen.argv.indexOf('--worker-id'), seen.argv.indexOf('--worker-id') + 2), ['--worker-id', 'local-worker-01']);
  assert.equal(workers.list()[0].running, true);
  assert.throws(() => workers.start({ workerId: 'other', goofishProfile: 'goofish-a' }), { statusCode: 409 }, 'one worker per profile');
  assert.throws(() => workers.start({ workerId: 'local-worker-01', goofishProfile: 'x' }), { statusCode: 409 });
  assert.throws(() => workers.remove('local-worker-01'), { statusCode: 409 }, 'a running worker is ended first');

  assert.equal(workers.stop('local-worker-01').stopping, true);
  await waitFor(() => !workers.list()[0].running);
  assert.match(workers.log('local-worker-01'), /stopping/);
  assert.equal(workers.remove('local-worker-01'), true);
  assert.deepEqual(workers.list(), []);
});

test('a worker that ignores SIGTERM is killed after the grace period', async (t) => {
  const { root, workers } = fixture(t, { stopGraceMs: 300 });
  fs.writeFileSync(path.join(root, 'scripts', 'remote-worker-runtime.js'), "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);");
  workers.start({ workerId: 'stubborn', facebookProfile: 'facebook-a' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  workers.stop('stubborn');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(workers.list()[0].running, true, 'still given time to finish');
  await waitFor(() => !workers.list()[0].running);
});

test('without a worker token nothing starts', (t) => {
  const { workers } = fixture(t, { token: '' });
  assert.equal(workers.enabled(), false);
  assert.throws(() => workers.start({ goofishProfile: 'goofish-a' }), { statusCode: 409 });
});

test('the local worker and task history APIs need the right token', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-workers-api-'));
  const server = createServer({ dbPath: path.join(dir, 'marketplace.db'), adminToken: 'admin', readOnlyToken: 'reader' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (route, token, body) => {
    const response = await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      headers: { ...(token && { authorization: `Bearer ${token}` }), 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await call('/api/local-workers')).status, 401);
  const listed = await call('/api/local-workers', 'reader');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.canWrite, false);
  assert.ok(Array.isArray(listed.body.workers));
  assert.equal((await call('/api/local-workers', 'reader', { goofishProfile: 'x' })).status, 403);
  assert.equal((await call('/api/local-workers/x/log', 'reader')).status, 403);

  for (const query of ['Pentax 67', 'Leica M6', 'Pentax 6x7']) {
    assert.equal((await call('/api/tasks', 'admin', { kind: 'goofish_search', marketplace: 'goofish', operation: 'search', query })).status, 201);
  }
  const page = await call('/api/task-runs?q=pentax&size=1&page=2', 'reader');
  assert.equal(page.status, 200);
  assert.equal(page.body.total, 2);
  assert.equal(page.body.lastPage, 2);
  assert.equal(page.body.tasks.length, 1);
  assert.equal((await call('/api/task-runs?status=bogus', 'reader')).status, 400);
  assert.equal((await call('/api/task-runs?site=goofish&kind=search&status=queued', 'reader')).body.total, 3);
});

test('a local worker can start with no profile selected in dynamic shared profile pool mode', async (t) => {
  const { root, out, workers, hold } = fixture(t);
  hold('facebook-a');
  const started = workers.start({ workerId: 'pool-worker-01' });
  assert.equal(started.id, 'pool-worker-01');
  assert.equal(started.poolMode, true);
  assert.equal(started.goofishProfile, '');
  assert.equal(started.facebookProfile, '');
  const recorded = await waitFor(() => fs.existsSync(out) && JSON.parse(fs.readFileSync(out, 'utf8')));
  assert.ok(recorded.argv.includes('--profiles-dir'));
  assert.equal(recorded.argv[recorded.argv.indexOf('--profiles-dir') + 1], path.join(root, 'profiles'));
  assert.equal(recorded.profilesDir, path.join(root, 'profiles'));
  assert.equal(recorded.excludeProfiles, 'facebook-a');
  assert.ok(recorded.argv.includes('--exclude-profiles'));
  assert.equal(recorded.argv[recorded.argv.indexOf('--exclude-profiles') + 1], 'facebook-a');

  // Only one pool worker can run at a time, and pinned workers cannot conflict with a running pool worker.
  assert.throws(() => workers.start({ workerId: 'pool-worker-02' }), { statusCode: 409 });
  assert.throws(() => workers.start({ workerId: 'pinned-01', goofishProfile: 'goofish-a' }), { statusCode: 409 });

  workers.stop('pool-worker-01');
  await waitFor(() => !workers.list().find((w) => w.id === 'pool-worker-01')?.running);
});

test('a profile another registered worker has open is not used, pinned or pooled', async (t) => {
  const { out, workers } = fixture(t);
  const heldElsewhere = new Map([['goofish-a', 'generic-staging-remote-worker-01']]);
  assert.throws(() => workers.start({ workerId: 'pinned-01', goofishProfile: 'goofish-a' }, { heldElsewhere }),
    { statusCode: 409, message: /generic-staging-remote-worker-01 already uses the profile goofish-a/ });
  workers.start({ workerId: 'pool-01' }, { heldElsewhere });
  const recorded = await waitFor(() => fs.existsSync(out) && JSON.parse(fs.readFileSync(out, 'utf8')));
  assert.equal(recorded.excludeProfiles, 'goofish-a');
  workers.stop('pool-01');
  await waitFor(() => !workers.list()[0].running);
});

test('a worker that went away without being ended reads as exited, one ended here does not', async (t) => {
  const { workers } = fixture(t);
  const started = workers.start({ workerId: 'crashy', facebookProfile: 'facebook-a' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  process.kill(-started.pid, 'SIGKILL');
  await waitFor(() => !workers.list()[0].running);
  assert.equal(workers.list()[0].exited, true);
  assert.equal(workers.list()[0].stoppedAt, null);

  workers.start({ workerId: 'crashy', facebookProfile: 'facebook-a' });
  workers.stop('crashy');
  await waitFor(() => !workers.list()[0].running);
  assert.equal(workers.list()[0].exited, false);
});
