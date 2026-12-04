const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { chromiumProfileInUse } = require('../scripts/chromium-profile-availability');
const { createGoofishTaskExecutor } = require('../scripts/goofish-task-executor');

test('Chrome profile check preserves active and stale singleton locks', (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-profile-check-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const singleton = path.join(profile, 'SingletonLock');
  assert.equal(chromiumProfileInUse(profile), false);
  fs.symlinkSync(`${os.hostname()}-${process.pid}`, singleton);
  assert.equal(chromiumProfileInUse(profile), true);
  assert.equal(chromiumProfileInUse(profile, {
    checkPid() { throw Object.assign(new Error('Process exited'), { code: 'ESRCH' }); },
  }), false);
  assert.equal(fs.readlinkSync(singleton), `${os.hostname()}-${process.pid}`);
});

test('leased executor waits before launch and recognizes a race at launch', async (t) => {
  let inUse = true;
  let attempts = 0;
  const worker = createGoofishTaskExecutor({
    profile: '/profiles/goofish',
    profileInUse: () => inUse,
    launch: async () => {
      attempts++;
      if (attempts === 1) throw new Error('Failed to create a ProcessSingleton for your profile directory.');
      return { context: {}, close: async () => {} };
    },
    runTask: async () => ({ cycleSummary: { collectionStats: { stopReason: 'max_pages' } } }),
  });
  t.after(() => worker.close());
  await assert.rejects(worker.run(['--query', 'camera']), { code: 'CHROME_PROFILE_BUSY' });
  assert.equal(attempts, 0);
  inUse = false;
  await assert.rejects(worker.run(['--query', 'camera']), { code: 'CHROME_PROFILE_BUSY' });
  await worker.run(['--query', 'camera']);
  inUse = true;
  assert.equal(worker.profileBusy(), false, 'the executor can reuse the browser it owns');
  assert.equal(attempts, 2);
});
