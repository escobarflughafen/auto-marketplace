const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createMarketplaceTaskBrowser } = require('../scripts/marketplace-browser-jobs');
const { attachOfferedBrowser, currentAttachment, offeredBrowser, offerBrowser, reserveBrowser } = require('../scripts/marketplace-browser-handoff');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-browser-handoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = path.join(dir, 'profile');
  const heartbeat = path.join(dir, 'heartbeat');
  fs.mkdirSync(profile);
  fs.writeFileSync(heartbeat, '');
  fs.symlinkSync(`${os.hostname()}-${process.pid}`, path.join(profile, 'SingletonLock'));
  fs.writeFileSync(path.join(profile, 'DevToolsActivePort'), '9222\n/devtools/browser/abcdef-0123\n');
  return { dir, profile, heartbeat };
}

test('an open Chrome profile is reusable only when the operator offers that browser', async (t) => {
  const { dir, profile, heartbeat } = fixture(t);
  let disconnected = 0;
  let attached = 0;
  const context = { signedIn: true };
  const host = createMarketplaceTaskBrowser({
    profile,
    handoffDir: dir,
    launch: () => assert.fail('the existing browser should be reused'),
    attachBrowser: (root, userDataDir) => attachOfferedBrowser(root, userDataDir, {
      installPause: () => {},
      connect: async (endpoint) => {
        assert.equal(endpoint, 'ws://127.0.0.1:9222/devtools/browser/abcdef-0123');
        attached++;
        return { contexts: () => [context], close: async () => { disconnected++; } };
      },
    }),
    parseArgs: () => ({}),
    runTask: async (activeContext) => {
      assert.equal(activeContext, context);
      assert.equal(currentAttachment(dir, profile).pid, process.pid);
      return { cycleSummary: { collectionStats: { stopReason: 'max_pages' } } };
    },
  });
  t.after(() => host.close());
  const job = { kind: 'collect_search_results', args: [] };

  assert.equal(host.profileBusy(), true);
  await assert.rejects(host.run(job), { code: 'CHROME_PROFILE_BUSY' });
  assert.equal(offerBrowser(dir, profile, heartbeat), true);
  assert.equal(host.profileBusy(), false);
  assert.equal((await host.run(job)).cycleSummary.collectionStats.stopReason, 'max_pages');
  assert.equal(attached, 1);
  assert.equal(disconnected, 1);
  assert.equal(currentAttachment(dir, profile), null);
  assert.equal(offeredBrowser(dir, profile).port, 9222);

  reserveBrowser(dir, profile);
  assert.equal(host.profileBusy(), true, 'taking control makes the profile unavailable');
  await assert.rejects(host.run(job), { code: 'CHROME_PROFILE_BUSY' });
  assert.equal(attached, 1);
});

test('offered profiles reject a second attachment and stale DevTools identity', async (t) => {
  const { dir, profile, heartbeat } = fixture(t);
  offerBrowser(dir, profile, heartbeat);
  const options = {
    installPause: () => {},
    connect: async () => ({ contexts: () => [{}], close: async () => {} }),
  };
  const browser = await attachOfferedBrowser(dir, profile, options);
  t.after(() => browser.close());
  await assert.rejects(attachOfferedBrowser(dir, profile, options), { code: 'CHROME_PROFILE_BUSY' });
  await browser.close();
  fs.writeFileSync(path.join(profile, 'DevToolsActivePort'), '9223\n/devtools/browser/1234\n');
  assert.equal(offeredBrowser(dir, profile), null);
  assert.equal(await attachOfferedBrowser(dir, profile, { connect: () => assert.fail('stale browser offered') }), null);
});
