'use strict';

// One place to configure and start a worker's browser.
//
// Every browser worker (collectors, resolver, profile onboarder, auth tools, the live
// operator browser) boots Chromium through launchWorkerBrowser():
//   - persistent profile folder (created if missing)
//   - display mode: headless | headed | gui | xvfb (Xvfb is started on Linux when needed)
//   - shared viewport, optional locale
//   - normal Google Chrome identity: UA string, sec-ch-ua / userAgentData client hints,
//     navigator.platform and Accept-Language all match DEFAULT_USER_AGENT (Chrome 158, macOS)
//   - shared Chromium flags via buildChromiumLaunchOptions (sandbox flags, live view,
//     AUTO_BROWSER_CHROMIUM_ARGS, operator pause gate)
//
// Workers parse the browser flags with applyBrowserBootArg() so every worker accepts
// the same flags: --headless --headed --gui --xvfb --browser-mode MODE --xvfb-screen WxHxD

const path = require('node:path');
const fs = require('node:fs');
const {
  buildChromiumLaunchOptions,
  normalizeBrowserMode,
  startManagedBrowserDisplay,
} = require('./marketplace-utils');

const DEFAULT_VIEWPORT = Object.freeze({ width: 1440, height: 1200 });
const DEFAULT_XVFB_SCREEN = '1440x1200x24';
// The User-Agent every session presents (headless or headed, any host OS). Client hints,
// navigator.platform and Accept-Language are derived from it so they all agree.
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
// Full version reported in the high-entropy client hints for that major version
// (Google Chrome 158 stable at the time the UA was chosen).
const DEFAULT_CHROME_FULL_VERSION = '158.0.8127.108';

// ---------------------------------------------------------------- normal Chrome identity
// Headless Chromium announces itself: "HeadlessChrome" in the UA string, the sec-ch-ua
// headers and navigator.userAgentData, plus no Accept-Language header. The identity below
// is what a normal Google Chrome with DEFAULT_USER_AGENT sends, so every place agrees.

// Chrome's GREASE brand list for a major version (Chromium's GenerateBrandVersionList).
function chromeBrandList(fullVersion, product = 'Google Chrome') {
  const major = Number.parseInt(fullVersion, 10);
  const chars = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
  const greaseVersions = ['8', '99', '24'];
  const grease = { brand: `Not${chars[major % 11]}A${chars[(major + 1) % 11]}Brand`, version: greaseVersions[major % 3] };
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const order = orders[major % 6];
  const entries = [
    [grease, `${grease.version}.0.0.0`],
    [{ brand: 'Chromium', version: String(major) }, fullVersion],
    [{ brand: product, version: String(major) }, fullVersion],
  ];
  const brands = [];
  const fullVersionList = [];
  entries.forEach(([brand, full], index) => {
    brands[order[index]] = brand;
    fullVersionList[order[index]] = { brand: brand.brand, version: full };
  });
  return { brands, fullVersionList };
}

// The OS the UA string claims, with version and CPU taken from this machine when it runs
// that OS (otherwise a common current value).
function osIdentity(userAgent = DEFAULT_USER_AGENT, host = {}) {
  const platform = host.platform || process.platform;
  const arch = host.arch || process.arch;
  const release = host.osRelease || require('node:os').release();
  const [maj = 0, min = 0, patch = 0] = String(release).split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  const architecture = /arm/.test(arch) ? 'arm' : 'x86';
  if (/Macintosh/.test(userAgent)) {
    return {
      navigatorPlatform: 'MacIntel',
      platform: 'macOS',
      platformVersion: platform === 'darwin' && maj >= 20 ? `${maj - 9}.${min}.0` : '15.5.0', // Darwin 23.5 -> macOS 14.5
      architecture: platform === 'darwin' ? architecture : 'arm',
    };
  }
  if (/Windows/.test(userAgent)) {
    return {
      navigatorPlatform: 'Win32',
      platform: 'Windows',
      platformVersion: platform === 'win32' && patch < 22000 ? '10.0.0' : '15.0.0', // build 22000+ is Windows 11
      architecture: 'x86',
    };
  }
  return {
    navigatorPlatform: 'Linux x86_64',
    platform: 'Linux',
    platformVersion: platform === 'linux' ? `${maj}.${min}.${patch}` : '6.8.0',
    architecture: 'x86',
  };
}

function acceptLanguageFor(locale = 'en-US') {
  const tag = String(locale || 'en-US');
  const base = tag.split('-')[0];
  return base && base !== tag ? `${tag},${base}` : tag;
}

// Everything Chrome reports about itself, for Emulation.setUserAgentOverride.
function buildNormalChromeIdentity(options = {}) {
  const userAgent = options.userAgent || DEFAULT_USER_AGENT;
  const major = Number.parseInt((userAgent.match(/Chrome\/(\d+)/) || [])[1], 10);
  if (!major) throw new Error(`Not a Chrome User-Agent: ${userAgent}`);
  const fullVersion = options.fullVersion
    || (Number.parseInt(DEFAULT_CHROME_FULL_VERSION, 10) === major ? DEFAULT_CHROME_FULL_VERSION : `${major}.0.0.0`);
  const os = osIdentity(userAgent, options);
  const { brands, fullVersionList } = chromeBrandList(fullVersion, options.product);
  return {
    userAgent,
    fullVersion,
    acceptLanguage: acceptLanguageFor(options.locale),
    platform: os.navigatorPlatform,
    userAgentMetadata: {
      brands,
      fullVersionList,
      platform: os.platform,
      platformVersion: os.platformVersion,
      architecture: os.architecture,
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false,
    },
  };
}

// Applies the identity to one page through its own DevTools session. The override lives
// as long as that session, so the session is kept open (it ends with the page); it holds
// across navigations and in the page's iframes. Detaching it would undo the override.
async function applyChromeIdentity(context, page, identity) {
  const session = await context.newCDPSession(page);
  const { userAgent, acceptLanguage, platform, userAgentMetadata } = identity;
  await session.send('Emulation.setUserAgentOverride', { userAgent, acceptLanguage, platform, userAgentMetadata });
  return session;
}

// Every page of the context gets the identity: the pages open now, pages the worker opens
// with context.newPage() (overridden before it is handed back) and pages a site opens.
async function installChromeIdentity(context, identity, log = () => {}) {
  const applied = new WeakMap(); // page -> promise, so each page is overridden once
  const apply = (page) => {
    if (!applied.has(page)) {
      applied.set(page, applyChromeIdentity(context, page, identity)
        .catch((error) => log(`browser_identity_failed url=${page.url()} error=${error.message}`)));
    }
    return applied.get(page);
  };
  await Promise.all(context.pages().map(apply));
  context.on('page', apply);
  const newPage = context.newPage.bind(context);
  context.newPage = async (...args) => {
    const page = await newPage(...args);
    await apply(page);
    return page;
  };
}

function chromeArgsSetUserAgent(env = process.env) {
  return /(^|\s)--user-agent=/.test(String(env.AUTO_BROWSER_CHROMIUM_ARGS || ''));
}

const BROWSER_BOOT_FLAGS = Object.freeze([
  '--headless',
  '--headed',
  '--gui',
  '--xvfb',
  '--browser-mode',
  '--xvfb-screen',
]);

function isBrowserBootArg(arg) {
  return BROWSER_BOOT_FLAGS.includes(arg);
}

function browserBootDefaults(overrides = {}) {
  const options = {
    browserMode: 'headless',
    headless: true,
    xvfbScreen: DEFAULT_XVFB_SCREEN,
    ...overrides,
  };
  return finalizeBrowserBootOptions(options);
}

function setBrowserMode(options, mode) {
  options.browserMode = normalizeBrowserMode(mode, options.browserMode);
  options.headless = options.browserMode === 'headless';
}

function readBootFlagValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || String(value).startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

// Applies one browser flag at argv[index] to options. Returns how many argv entries it
// consumed (1 or 2), or 0 when argv[index] is not a browser flag.
function applyBrowserBootArg(options, argv, index) {
  const arg = argv[index];
  switch (arg) {
    case '--headless':
      setBrowserMode(options, 'headless');
      return 1;
    case '--headed':
      setBrowserMode(options, 'headed');
      return 1;
    case '--gui':
      setBrowserMode(options, 'gui');
      return 1;
    case '--xvfb':
      setBrowserMode(options, 'xvfb');
      return 1;
    case '--browser-mode':
      setBrowserMode(options, readBootFlagValue(argv, index, arg));
      return 2;
    case '--xvfb-screen':
      options.xvfbScreen = readBootFlagValue(argv, index, arg);
      return 2;
    default:
      return 0;
  }
}

// Keeps browserMode and headless consistent after parsing (callers may have set only one).
function finalizeBrowserBootOptions(options) {
  const fallback = options.headless === false ? 'headed' : 'headless';
  const mode = options.browserMode ? options.browserMode : fallback;
  // an explicit headless=false with the default 'headless' mode means headed
  const resolved = options.headless === false && mode === 'headless' ? 'headed' : mode;
  setBrowserMode(options, resolved);
  return options;
}

function resolveUserDataDir(userDataDir, cwd = process.cwd()) {
  if (!userDataDir) throw new Error('A browser profile folder (userDataDir) is required');
  return path.isAbsolute(userDataDir) ? userDataDir : path.resolve(cwd, userDataDir);
}

// Starts the worker's browser. Returns
//   { context, userDataDir, browserMode, headless, display, managedXvfb, xvfbScreen, describe(), close() }
// close() closes the browser and stops Xvfb if this boot started it. If the launch fails,
// Xvfb is stopped before the error is rethrown.
const BROWSER_CHANNELS = Object.freeze(['auto', 'chrome', 'chromium', 'bundled']);

function installedChromePaths(env = process.env, platform = process.platform) {
  if (platform === 'darwin') return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  if (platform === 'linux') return ['/opt/google/chrome/chrome'];
  if (platform === 'win32') {
    return [env.LOCALAPPDATA, env.PROGRAMFILES, env['PROGRAMFILES(X86)']]
      .filter(Boolean)
      .map((root) => path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  return [];
}

// Which browser build to run. 'auto' (the default) prefers the installed Google Chrome,
// whose own brands say "Google Chrome" even on a tab's very first request, and falls
// back to Playwright's Chromium in new headless mode (no "HeadlessChrome" brand).
// 'bundled' is the old behaviour: Playwright's headless shell when headless.
function resolveBrowserChannel(requested, deps = {}) {
  const env = deps.env || process.env;
  const exists = deps.exists || fs.existsSync;
  const value = String(requested || env.AUTO_BROWSER_CHANNEL || 'auto').trim().toLowerCase();
  if (!BROWSER_CHANNELS.includes(value)) {
    throw new Error(`Unsupported browser channel: ${requested || env.AUTO_BROWSER_CHANNEL} (use ${BROWSER_CHANNELS.join(', ')})`);
  }
  if (value !== 'auto') return value;
  return installedChromePaths(env, deps.platform).some((file) => exists(file)) ? 'chrome' : 'chromium';
}

async function launchWorkerBrowser(options = {}, deps = {}) {
  const chromium = deps.chromium || require('playwright').chromium;
  const startDisplay = deps.startDisplay || startManagedBrowserDisplay;
  const env = deps.env || process.env;
  const log = typeof options.log === 'function' ? options.log : () => { };

  const userDataDir = resolveUserDataDir(options.userDataDir, options.cwd);
  fs.mkdirSync(userDataDir, { recursive: true });

  const mode = finalizeBrowserBootOptions({
    browserMode: options.browserMode,
    headless: options.headless,
  });
  const display = await startDisplay({
    browserMode: mode.browserMode,
    headless: mode.headless,
    xvfbScreen: options.xvfbScreen || DEFAULT_XVFB_SCREEN,
    xvfbDisplay: options.xvfbDisplay,
  }, env);
  if (display.useManagedXvfb) {
    log(`browser_xvfb_started display=${display.display} screen=${display.xvfbScreen}`);
  }

  const callerLaunchOptions = options.launchOptions || {};
  const mergedArgs = Array.from(new Set([
    ...(callerLaunchOptions.args || []),
    '--disable-blink-features=AutomationControlled',
  ]));

  // User-Agent: a full normal-Chrome identity by default. A caller-given string is used
  // as is; userAgent: false or --user-agent in AUTO_BROWSER_CHROMIUM_ARGS leaves it alone.
  const customUserAgent = options.userAgent || callerLaunchOptions.userAgent || '';
  const identityMode = options.userAgent === false || chromeArgsSetUserAgent(env)
    ? 'browser'
    : customUserAgent ? 'custom' : 'normal-chrome';
  const identity = identityMode === 'normal-chrome' ? buildNormalChromeIdentity({ locale: options.locale }) : null;

  const launchOptions = {
    ...callerLaunchOptions,
    headless: display.headless,
    viewport: options.viewport || callerLaunchOptions.viewport || { ...DEFAULT_VIEWPORT },
    args: mergedArgs,
  };
  delete launchOptions.userAgent;
  if (identityMode === 'custom') launchOptions.userAgent = customUserAgent;
  if (identity) launchOptions.userAgent = identity.userAgent; // covers workers and early requests too
  if (options.locale) launchOptions.locale = options.locale;

  // A caller that names its own executable or channel keeps it.
  let browserChannel = 'custom';
  if (!launchOptions.executablePath && !launchOptions.channel) {
    browserChannel = resolveBrowserChannel(options.channel, { env, exists: deps.exists, platform: deps.platform });
    if (browserChannel !== 'bundled') launchOptions.channel = browserChannel;
  }

  // internet only: every browser goes through the egress guard (marketplace-egress-guard.js)
  const egress = require('./marketplace-egress-guard');
  let egressProxy = null;
  const finalLaunchOptions = buildChromiumLaunchOptions(launchOptions, env);
  if (egress.guardEnabled(env)) {
    egressProxy = await (deps.startEgressProxy || egress.startEgressProxy)({ env, log });
    delete finalLaunchOptions.proxy;
    finalLaunchOptions.args = [...egress.withoutProxyArgs(finalLaunchOptions.args), ...egress.egressChromiumArgs(egressProxy.port)];
    log(`browser_egress_guard on proxy=127.0.0.1:${egressProxy.port} (public internet only)`);
  } else {
    log('browser_egress_guard off (AUTO_BROWSER_EGRESS_GUARD=off): this browser can reach private networks');
  }

  let context;
  try {
    context = await chromium.launchPersistentContext(userDataDir, finalLaunchOptions);
    if (identity && typeof context.newCDPSession === 'function') {
      await installChromeIdentity(context, identity, log);
    }
  } catch (error) {
    if (browserChannel === 'chrome' && /distribution 'chrome' is not found/i.test(String(error && error.message))) {
      error.message += ' (set AUTO_BROWSER_CHANNEL=chromium to use Playwright\'s Chromium instead)';
    }
    if (context) await context.close().catch(() => { });
    await display.stop().catch(() => { });
    if (egressProxy) await egressProxy.close().catch(() => { });
    throw error;
  }

  let browserVersion = '';
  try { browserVersion = String(context.browser?.()?.version?.() || ''); } catch { /* not reported */ }
  log(`browser_launched channel=${browserChannel} version=${browserVersion || 'unknown'}`);
  if (identity && browserVersion && browserVersion.split('.')[0] !== identity.fullVersion.split('.')[0]) {
    // a new tab's first request carries the real version before the override lands
    log(`browser_identity_version_mismatch browser=${browserVersion} claimed=${identity.fullVersion}`);
  }

  let closed = false;
  const boot = {
    context,
    userDataDir,
    browserMode: display.browserMode,
    headless: display.headless,
    display: display.display || '',
    managedXvfb: Boolean(display.useManagedXvfb),
    xvfbScreen: display.xvfbScreen || '',
    describe() {
      return {
        userDataDir,
        headless: boot.headless,
        browserMode: boot.browserMode,
        display: boot.display,
        managedXvfb: boot.managedXvfb,
        browserChannel,
        browserVersion,
        userAgent: identity ? identity.userAgent : (launchOptions.userAgent || 'browser default'),
        userAgentMode: identityMode,
        egressGuard: egressProxy ? 'on' : 'off',
        egressStats: egressProxy ? { ...egressProxy.stats } : null,
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      await context.close().catch(() => { });
      await display.stop().catch(() => { });
      if (egressProxy) await egressProxy.close().catch(() => { });
    },
  };
  return boot;
}

module.exports = {
  BROWSER_BOOT_FLAGS,
  BROWSER_CHANNELS,
  DEFAULT_CHROME_FULL_VERSION,
  DEFAULT_USER_AGENT,
  DEFAULT_VIEWPORT,
  DEFAULT_XVFB_SCREEN,
  acceptLanguageFor,
  applyBrowserBootArg,
  browserBootDefaults,
  buildNormalChromeIdentity,
  chromeBrandList,
  finalizeBrowserBootOptions,
  isBrowserBootArg,
  launchWorkerBrowser,
  osIdentity,
  resolveBrowserChannel,
  resolveUserDataDir,
};