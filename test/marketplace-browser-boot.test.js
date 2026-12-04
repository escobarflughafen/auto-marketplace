'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  acceptLanguageFor,
  applyBrowserBootArg,
  browserBootDefaults,
  DEFAULT_USER_AGENT,
  buildNormalChromeIdentity,
  chromeBrandList,
  finalizeBrowserBootOptions,
  isBrowserBootArg,
  launchWorkerBrowser,
  resolveBrowserChannel,
} = require('../scripts/marketplace-browser-boot');

function parse(argv, base = {}) {
  const options = browserBootDefaults(base);
  for (let index = 0; index < argv.length; index += 1) {
    assert.ok(isBrowserBootArg(argv[index]), `not a browser flag: ${argv[index]}`);
    index += applyBrowserBootArg(options, argv, index) - 1;
  }
  return finalizeBrowserBootOptions(options);
}

function fakeChromium({ fail = false, version = '145.0.7632.6' } = {}) {
  const calls = [];
  const overrides = [];
  return {
    calls,
    overrides,
    async launchPersistentContext(userDataDir, launchOptions) {
      calls.push({ userDataDir, launchOptions });
      if (fail) throw new Error('launch failed');
      const listeners = [];
      const makePage = (name) => ({ name, url: () => 'about:blank' });
      const pages = [makePage('first')];
      const context = {
        closed: 0,
        async close() { context.closed += 1; },
        browser: () => ({ version: () => version }),
        pages: () => pages,
        on: (event, fn) => { if (event === 'page') listeners.push(fn); },
        async newPage() { const page = makePage(`page${pages.length}`); pages.push(page); listeners.forEach((fn) => fn(page)); return page; },
        async newCDPSession(page) {
          return { async send(method, params) { overrides.push({ page: page.name, method, params }); }, async detach() {} };
        },
      };
      return context;
    },
  };
}

function fakeDisplay({ managed = false } = {}) {
  const state = { started: null, stopped: 0 };
  const startDisplay = async (options) => {
    state.started = options;
    const headless = options.browserMode === 'headless';
    return {
      browserMode: options.browserMode,
      headless,
      useManagedXvfb: managed,
      display: managed ? ':99' : '',
      xvfbScreen: options.xvfbScreen,
      stop: async () => { state.stopped += 1; },
    };
  };
  return { state, startDisplay };
}

function tempProfile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-boot-')), 'profile');
}

test('browser flags set mode and headless together', () => {
  assert.deepEqual(
    [parse([]), parse(['--headed']), parse(['--gui']), parse(['--xvfb']), parse(['--browser-mode', 'gui']), parse(['--headed', '--headless'])]
      .map((o) => [o.browserMode, o.headless]),
    [['headless', true], ['headed', false], ['gui', false], ['xvfb', false], ['gui', false], ['headless', true]],
  );
  assert.equal(parse(['--xvfb', '--xvfb-screen', '1600x1000x24']).xvfbScreen, '1600x1000x24');
});

test('non-browser flags are left for the worker parser', () => {
  const options = browserBootDefaults();
  assert.equal(isBrowserBootArg('--db-path'), false);
  assert.equal(applyBrowserBootArg(options, ['--db-path', 'x'], 0), 0);
});

test('bad browser flag values are rejected', () => {
  assert.throws(() => parse(['--browser-mode', 'kiosk']), /Unsupported browser mode/);
  assert.throws(() => parse(['--browser-mode']), /Missing value/);
});

test('legacy headless=false without a mode means headed', () => {
  const options = finalizeBrowserBootOptions({ headless: false });
  assert.equal(options.browserMode, 'headed');
  assert.equal(options.headless, false);
});

test('launchWorkerBrowser creates the profile and applies shared launch options', async () => {
  const chromium = fakeChromium();
  const { state, startDisplay } = fakeDisplay();
  const userDataDir = tempProfile();
  const browser = await launchWorkerBrowser(
    { userDataDir, browserMode: 'headed', locale: 'zh-CN' },
    { chromium, startDisplay, env: { AUTO_BROWSER_CHROMIUM_ARGS: '--lang=zh-CN --proxy-server=http://10.0.0.9:3128' }, exists: () => true },
  );

  assert.ok(fs.existsSync(userDataDir));
  assert.equal(chromium.calls.length, 1);
  const { launchOptions } = chromium.calls[0];
  assert.equal(chromium.calls[0].userDataDir, userDataDir);
  assert.equal(launchOptions.headless, false);
  assert.equal(launchOptions.locale, 'zh-CN');
  assert.deepEqual(launchOptions.viewport, { width: 1440, height: 1200 });
  assert.ok(launchOptions.args.includes('--lang=zh-CN'));
  assert.ok(launchOptions.args.includes('--disable-blink-features=AutomationControlled'));
  // internet only: one proxy, the egress guard's, with no loopback bypass
  const proxies = launchOptions.args.filter((arg) => arg.startsWith('--proxy-server='));
  assert.equal(proxies.length, 1, 'a proxy from the environment cannot replace the guard');
  assert.match(proxies[0], /^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(launchOptions.args.includes('--proxy-bypass-list=<-loopback>'));
  assert.ok(launchOptions.args.includes('--disable-quic'));
  assert.equal(launchOptions.userAgent, DEFAULT_USER_AGENT);
  assert.equal(launchOptions.channel, 'chrome');
  assert.equal(state.started.browserMode, 'headed');
  assert.deepEqual(browser.describe(), {
    userDataDir,
    headless: false,
    browserMode: 'headed',
    display: '',
    managedXvfb: false,
    browserChannel: 'chrome',
    browserVersion: '145.0.7632.6',
    userAgent: launchOptions.userAgent,
    egressGuard: 'on',
    egressStats: { allowed: 0, blocked: 0 },
    userAgentMode: 'normal-chrome',
  });

  await browser.close();
  await browser.close();
  assert.equal(browser.context.closed, 1);
  assert.equal(state.stopped, 1);
});

test('launchWorkerBrowser stops Xvfb when Chromium fails to start', async () => {
  const chromium = fakeChromium({ fail: true });
  const { state, startDisplay } = fakeDisplay({ managed: true });
  const lines = [];
  await assert.rejects(
    launchWorkerBrowser({ userDataDir: tempProfile(), browserMode: 'xvfb', log: (line) => lines.push(line) }, { chromium, startDisplay, env: {} }),
    /launch failed/,
  );
  assert.equal(state.stopped, 1);
  assert.match(lines[0], /browser_xvfb_started display=:99/);
});

test('launchWorkerBrowser requires a profile folder', async () => {
  await assert.rejects(launchWorkerBrowser({}, { chromium: fakeChromium(), startDisplay: fakeDisplay().startDisplay }), /userDataDir/);
});

test('Chrome brand lists match what real Chrome sends', () => {
  // captured from real Chrome 158 and Chromium 145 on this project's probe page
  assert.deepEqual(chromeBrandList('158.0.8127.108').brands, [
    { brand: 'Chromium', version: '158' }, { brand: 'Not.A/Brand', version: '24' }, { brand: 'Google Chrome', version: '158' },
  ]);
  assert.deepEqual(chromeBrandList('145.0.7632.6', 'HeadlessChrome').brands, [
    { brand: 'Not:A-Brand', version: '99' }, { brand: 'HeadlessChrome', version: '145' }, { brand: 'Chromium', version: '145' },
  ]);
  assert.deepEqual(chromeBrandList('158.0.8127.108').fullVersionList.map((b) => b.version), ['158.0.8127.108', '24.0.0.0', '158.0.8127.108']);
});

test('every session presents the Chrome 158 macOS User-Agent with matching hints', () => {
  assert.equal(DEFAULT_USER_AGENT, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36');
  const onMac = buildNormalChromeIdentity({ platform: 'darwin', arch: 'arm64', osRelease: '23.5.0', locale: 'zh-CN' });
  assert.equal(onMac.userAgent, DEFAULT_USER_AGENT);
  assert.equal(onMac.platform, 'MacIntel');
  assert.equal(onMac.acceptLanguage, 'zh-CN,zh');
  // exactly what real Google Chrome 158 on macOS sends
  assert.deepEqual(onMac.userAgentMetadata.brands.map((b) => `${b.brand}/${b.version}`), ['Chromium/158', 'Not.A/Brand/24', 'Google Chrome/158']);
  assert.deepEqual(onMac.userAgentMetadata.fullVersionList.map((b) => b.version), ['158.0.8127.108', '24.0.0.0', '158.0.8127.108']);
  assert.equal(onMac.userAgentMetadata.platform, 'macOS');
  assert.equal(onMac.userAgentMetadata.platformVersion, '14.5.0');
  assert.equal(onMac.userAgentMetadata.architecture, 'arm');
  assert.ok(!JSON.stringify(onMac).includes('Headless'));

  // a Linux host (Docker) still claims the macOS Chrome of the UA, consistently
  const onLinux = buildNormalChromeIdentity({ platform: 'linux', arch: 'x64', osRelease: '6.8.0-45-generic' });
  assert.equal(onLinux.userAgent, DEFAULT_USER_AGENT);
  assert.equal(onLinux.platform, 'MacIntel');
  assert.equal(onLinux.userAgentMetadata.platform, 'macOS');
  assert.equal(onLinux.userAgentMetadata.platformVersion, '15.5.0');
  assert.equal(acceptLanguageFor(), 'en-US,en');

  // another Chrome UA gets hints for its own version and OS
  const win = buildNormalChromeIdentity({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36' });
  assert.equal(win.platform, 'Win32');
  assert.equal(win.userAgentMetadata.platform, 'Windows');
  assert.ok(win.userAgentMetadata.brands.some((b) => b.brand === 'Google Chrome' && b.version === '150'));
  assert.throws(() => buildNormalChromeIdentity({ userAgent: 'Firefox/1' }), /Not a Chrome User-Agent/);
});

test('launchWorkerBrowser overrides every page with the Chrome 158 identity, whatever runs underneath', async () => {
  const chromium = fakeChromium({ version: '145.0.7632.6' });
  const browser = await launchWorkerBrowser(
    { userDataDir: tempProfile(), browserMode: 'headless' },
    { chromium, startDisplay: fakeDisplay().startDisplay, env: {} },
  );
  await browser.context.newPage();
  assert.deepEqual(chromium.overrides.map((o) => [o.page, o.method]), [
    ['first', 'Emulation.setUserAgentOverride'],
    ['page1', 'Emulation.setUserAgentOverride'],
  ]);
  const { params } = chromium.overrides[0];
  assert.equal(params.userAgent, DEFAULT_USER_AGENT);
  assert.ok(params.userAgentMetadata.brands.some((b) => b.brand === 'Google Chrome' && b.version === '158'));
  assert.equal(browser.describe().userAgent, DEFAULT_USER_AGENT);
});

test('a --user-agent in AUTO_BROWSER_CHROMIUM_ARGS or userAgent:false keeps the browser UA', async () => {
  for (const [options, env] of [[{}, { AUTO_BROWSER_CHROMIUM_ARGS: '--user-agent=Custom/1.0' }], [{ userAgent: false }, {}]]) {
    const chromium = fakeChromium();
    const browser = await launchWorkerBrowser({ userDataDir: tempProfile(), ...options }, { chromium, startDisplay: fakeDisplay().startDisplay, env });
    assert.equal(chromium.calls[0].launchOptions.userAgent, undefined);
    assert.equal(chromium.overrides.length, 0);
    assert.equal(browser.describe().userAgentMode, 'browser');
  }
  const chromium = fakeChromium();
  const browser = await launchWorkerBrowser({ userDataDir: tempProfile(), userAgent: 'Custom/2.0' }, { chromium, startDisplay: fakeDisplay().startDisplay, env: {} });
  assert.equal(chromium.calls[0].launchOptions.userAgent, 'Custom/2.0');
  assert.equal(chromium.overrides.length, 0);
  assert.equal(browser.describe().userAgentMode, 'custom');
});

test('the installed Google Chrome is preferred, with new-headless Chromium as fallback', () => {
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  assert.equal(resolveBrowserChannel(undefined, { env: {}, platform: 'darwin', exists: (f) => f === mac }), 'chrome');
  assert.equal(resolveBrowserChannel(undefined, { env: {}, platform: 'darwin', exists: () => false }), 'chromium');
  assert.equal(resolveBrowserChannel(undefined, { env: {}, platform: 'linux', exists: (f) => f === '/opt/google/chrome/chrome' }), 'chrome');
  assert.equal(resolveBrowserChannel(undefined, { env: { AUTO_BROWSER_CHANNEL: 'bundled' }, exists: () => true }), 'bundled');
  assert.equal(resolveBrowserChannel('chromium', { env: { AUTO_BROWSER_CHANNEL: 'chrome' }, exists: () => true }), 'chromium');
  assert.throws(() => resolveBrowserChannel('firefox', { env: {} }), /Unsupported browser channel/);
});

test('launchWorkerBrowser passes the channel, keeps a caller executable, and flags a version mismatch', async () => {
  const run = async (options, deps) => {
    const chromium = fakeChromium(deps.version ? { version: deps.version } : {});
    const lines = [];
    const browser = await launchWorkerBrowser(
      { userDataDir: tempProfile(), log: (line) => lines.push(line), ...options },
      { chromium, startDisplay: fakeDisplay().startDisplay, env: deps.env || {}, exists: deps.exists || (() => false) },
    );
    return { launchOptions: chromium.calls[0].launchOptions, lines, browser };
  };

  const fallback = await run({}, {});
  assert.equal(fallback.launchOptions.channel, 'chromium');
  assert.equal(fallback.browser.describe().browserChannel, 'chromium');

  const bundled = await run({}, { env: { AUTO_BROWSER_CHANNEL: 'bundled' } });
  assert.equal('channel' in bundled.launchOptions, false);

  const own = await run({ launchOptions: { executablePath: '/opt/my/chrome' } }, { exists: () => true });
  assert.equal(own.launchOptions.executablePath, '/opt/my/chrome');
  assert.equal('channel' in own.launchOptions, false);
  assert.equal(own.browser.describe().browserChannel, 'custom');

  const matched = await run({}, { exists: () => true, version: '158.0.8127.108' });
  assert.ok(matched.lines.includes('browser_launched channel=chrome version=158.0.8127.108'));
  assert.ok(!matched.lines.some((line) => line.includes('mismatch')));
  const older = await run({}, { exists: () => true, version: '145.0.7632.6' });
  assert.ok(older.lines.includes('browser_identity_version_mismatch browser=145.0.7632.6 claimed=158.0.8127.108'));
});
