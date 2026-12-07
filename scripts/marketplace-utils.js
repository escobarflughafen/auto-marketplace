const { liveViewChromiumArgs } = require('./marketplace-live-view');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const DEFAULT_GOTO_TIMEOUT_MS = 60000;
const DEFAULT_READY_TIMEOUT_MS = 15000;
const DEFAULT_SETTLE_TIME_MS = 1200;
const DEFAULT_RETRY_DELAY_MS = 750;
const MARKETPLACE_EXPAND_TEXT_PATTERN = /see more|show more|read more|more details|show all|查看更多|显示更多|顯示更多|展开|展開|更多详情|更多詳情|阅读更多|閱讀更多/i;
const RETRYABLE_NAVIGATION_PATTERNS = [
  /interrupted by another navigation/i,
  /net::ERR_ABORTED/i,
  /timeout \d+ms exceeded/i,
  /page was closed/i,
  /Target page, context or browser has been closed/i,
];

function splitChromiumArgs(value) {
  return String(value || '')
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function uniqueList(values) {
  return [...new Set(values.filter(Boolean))];
}

function defaultChromiumArgs(env = process.env) {
  const args = [];
  if (process.platform === 'linux') {
    args.push('--disable-dev-shm-usage');
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      args.push('--no-sandbox', '--disable-setuid-sandbox');
    }
  }

  // MARKETPLACE_LIVE_VIEW=1: expose DevTools on 127.0.0.1 so the dashboard can show/drive this browser
  args.push(...liveViewChromiumArgs(env));
  return uniqueList([...args, ...splitChromiumArgs(env.AUTO_BROWSER_CHROMIUM_ARGS)]);
}

function buildChromiumLaunchOptions(options = {}, env = process.env) {
  // workers launch through here: arm the operator pause gate (no-op unless live view is on)
  require('./marketplace-operator-pause').installOperatorPauseGate(env);
  return {
    ...options,
    args: uniqueList([...(options.args || []), ...defaultChromiumArgs(env)]),
  };
}

function normalizeBrowserMode(value, fallback = 'headless') {
  const mode = String(value || fallback || 'headless').trim().toLowerCase().replace(/[ _]+/g, '-');
  if (['headless', 'headed', 'gui', 'xvfb'].includes(mode)) return mode;
  throw new Error(`Unsupported browser mode: ${value}`);
}

function resolveBrowserDisplayMode(options = {}, env = process.env) {
  const browserMode = normalizeBrowserMode(options.browserMode, options.headless === false ? 'headed' : 'headless');
  const headless = browserMode === 'headless';
  const hasDisplay = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  const useManagedXvfb = process.platform === 'linux'
    && !headless
    && (browserMode === 'xvfb' || (browserMode === 'gui' && !hasDisplay));
  return {
    browserMode,
    headless,
    hasDisplay,
    useManagedXvfb,
    display: useManagedXvfb ? String(options.xvfbDisplay || env.AUTO_BROWSER_XVFB_DISPLAY || ':99') : (env.DISPLAY || ''),
    xvfbScreen: String(options.xvfbScreen || env.AUTO_BROWSER_XVFB_SCREEN || '1440x1200x24'),
  };
}

async function startManagedBrowserDisplay(options = {}, env = process.env) {
  const displayMode = resolveBrowserDisplayMode(options, env);
  if (!displayMode.useManagedXvfb) {
    return {
      ...displayMode,
      env,
      stop: async () => {},
    };
  }

  const previousDisplay = process.env.DISPLAY;
  const child = spawn('Xvfb', [displayMode.display, '-screen', '0', displayMode.xvfbScreen, '-ac'], {
    env,
    stdio: 'ignore',
  });
  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  child.once('exit', (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  });

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(resolve, Number(options.xvfbStartupMs || 500));
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(new Error(`Failed to start Xvfb for browser mode ${displayMode.browserMode}: ${error.message}`));
    });
  });

  if (exited) {
    throw new Error(`Xvfb exited before Chromium launch display=${displayMode.display} code=${exitCode ?? ''} signal=${exitSignal || ''}`);
  }

  process.env.DISPLAY = displayMode.display;
  return {
    ...displayMode,
    env: { ...env, DISPLAY: displayMode.display },
    stop: async () => {
      if (previousDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = previousDisplay;
      if (!exited) {
        child.kill('SIGTERM');
        await new Promise((resolve) => {
          const timeout = setTimeout(resolve, 1000);
          child.once('exit', () => {
            clearTimeout(timeout);
            resolve();
          });
        });
      }
    },
  };
}

async function ensureDir(dirPath) {
  await fs.promises.mkdir(dirPath, { recursive: true });
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function formatLogLine(prefix, message) {
  return `[${new Date().toISOString()}] ${prefix} ${message}`;
}

function createLogger(prefix, options = {}) {
  const {
    stream = process.stderr,
    enabled = true,
  } = options;

  return (message) => {
    if (!enabled) {
      return;
    }

    stream.write(`${formatLogLine(prefix, message)}\n`);
  };
}

function slugify(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'item';
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const MARKETPLACE_AREA_SLUGS = new Map([
  // Vancouver / Lower Mainland / BC.
  ['vancouver', 'vancouver'],
  ['north vancouver', 'north-vancouver'],
  ['west vancouver', 'west-vancouver'],
  ['burnaby', 'burnaby'],
  ['richmond', 'richmond'],
  ['surrey', 'surrey'],
  ['delta', 'delta'],
  ['new westminster', 'new-westminster'],
  ['coquitlam', 'coquitlam'],
  ['port coquitlam', 'port-coquitlam'],
  ['port moody', 'port-moody'],
  ['langley', 'langley'],
  ['maple ridge', 'maple-ridge'],
  ['pitt meadows', 'pitt-meadows'],
  ['white rock', 'white-rock'],
  ['abbotsford', 'abbotsford'],
  ['chilliwack', 'chilliwack'],
  ['squamish', 'squamish'],
  ['whistler', 'whistler'],
  ['victoria', 'victoria'],
  ['nanaimo', 'nanaimo'],
  ['kelowna', 'kelowna'],
  ['kamloops', 'kamloops'],
  ['prince george', 'prince-george'],

  // Pacific Northwest.
  ['seattle', 'seattle'],
  ['bellevue', 'bellevue'],
  ['redmond', 'redmond'],
  ['kirkland', 'kirkland'],
  ['everett', 'everett'],
  ['tacoma', 'tacoma'],
  ['olympia', 'olympia'],
  ['bellingham', '107946072559714'],
  ['spokane', 'spokane'],
  ['vancouver washington', 'vancouver-wa'],
  ['vancouver wa', 'vancouver-wa'],
  ['portland', 'portland'],
  ['beaverton', 'beaverton'],
  ['hillsboro', 'hillsboro'],
  ['gresham', 'gresham'],
  ['salem', 'salem'],
  ['eugene', 'eugene'],
  ['bend', 'bend'],
  ['boise', 'boise'],

  // Canada major cities.
  ['montreal', 'montreal'],
  ['montréal', 'montreal'],
  ['ottawa', 'ottawa'],
  ['calgary', 'calgary'],
  ['edmonton', 'edmonton'],
  ['toronto', 'toronto'],
  ['mississauga', 'mississauga'],
  ['brampton', 'brampton'],
  ['hamilton', 'hamilton'],
  ['london', 'london'],
  ['kitchener', 'kitchener'],
  ['waterloo', 'waterloo'],
  ['winnipeg', 'winnipeg'],
  ['regina', 'regina'],
  ['saskatoon', 'saskatoon'],
  ['quebec city', 'quebec'],
  ['québec city', 'quebec'],
  ['halifax', 'halifax'],

  // Australia major cities.
  ['sydney', 'sydney'],
  ['melbourne', 'melbourne'],
  ['brisbane', 'brisbane'],
  ['perth', 'perth'],
  ['adelaide', 'adelaide'],
  ['canberra', 'canberra'],
  ['gold coast', 'goldcoast'],
  ['newcastle', 'newcastle'],
  ['wollongong', 'wollongong'],
  ['geelong', 'geelong'],
  ['hobart', 'hobart'],
  ['darwin', 'darwin'],
  ['townsville', 'townsville'],
  ['cairns', 'cairns'],
  ['toowoomba', 'toowoomba'],
  ['ballarat', 'ballarat'],
  ['bendigo', 'bendigo'],
  ['launceston', 'launceston'],

  // New York metro and major New York state cities.
  ['new york', 'nyc'],
  ['new york city', 'nyc'],
  ['nyc', 'nyc'],
  ['brooklyn', 'nyc'],
  ['queens', 'nyc'],
  ['bronx', 'nyc'],
  ['manhattan', 'nyc'],
  ['staten island', 'nyc'],
  ['long island', 'long-island'],
  ['jersey city', 'jersey-city'],
  ['newark', 'newark'],
  ['yonkers', 'yonkers'],
  ['white plains', 'white-plains'],
  ['albany', 'albany'],
  ['buffalo', 'buffalo'],
  ['rochester', 'rochester'],
  ['syracuse', 'syracuse'],

  // Major US cities.
  ['los angeles', 'la'],
  ['san diego', 'sandiego'],
  ['san jose', 'sanjose'],
  ['san francisco', 'sanfrancisco'],
  ['sacramento', 'sac'],
  ['fresno', 'fresno'],
  ['las vegas', 'vegas'],
  ['phoenix', 'phoenix'],
  ['tucson', 'tucson'],
  ['salt lake city', 'saltlakecity'],
  ['denver', 'denver'],
  ['albuquerque', 'albuquerque'],
  ['dallas', 'dallas'],
  ['fort worth', 'fortworth'],
  ['austin', 'austin'],
  ['houston', 'houston'],
  ['san antonio', 'sanantonio'],
  ['el paso', 'elpaso'],
  ['oklahoma city', 'oklahoma-city'],
  ['kansas city', 'kansascity'],
  ['omaha', 'omaha'],
  ['minneapolis', 'minneapolis'],
  ['saint paul', 'saint-paul'],
  ['st paul', 'saint-paul'],
  ['chicago', 'chicago'],
  ['milwaukee', 'milwaukee'],
  ['detroit', 'detroit'],
  ['cleveland', 'cleveland'],
  ['columbus', 'columbus'],
  ['cincinnati', 'cincinnati'],
  ['indianapolis', 'indianapolis'],
  ['st louis', 'stlouis'],
  ['saint louis', 'stlouis'],
  ['nashville', 'nashville'],
  ['memphis', 'memphis'],
  ['louisville', 'louisville'],
  ['atlanta', 'atlanta'],
  ['charlotte', 'charlotte'],
  ['raleigh', 'raleigh'],
  ['durham', 'durham'],
  ['washington', 'washington-dc'],
  ['washington dc', 'washington-dc'],
  ['district of columbia', 'washington-dc'],
  ['baltimore', 'baltimore'],
  ['philadelphia', 'philly'],
  ['pittsburgh', 'pittsburgh'],
  ['boston', 'boston'],
  ['providence', 'providence'],
  ['hartford', 'hartford'],
  ['miami', 'miami'],
  ['fort lauderdale', 'fort-lauderdale'],
  ['orlando', 'orlando'],
  ['tampa', 'tampa'],
  ['jacksonville', 'jacksonville'],
  ['new orleans', 'neworleans'],

  // Mexico (checked against Facebook's location picker, 2026-12-07).
  ['mexico city', 'mexicocity'],
  ['ciudad de mexico', 'mexicocity'],
  ['cdmx', 'mexicocity'],
  ['guadalajara', 'guadalajara'],
  ['monterrey', 'monterrey'],
]);

// Slugs in the table above that Facebook does not know, or that it reads as another city
// (richmond is Richmond, Virginia; london is London, UK). Checked signed out on 2026-12-07:
// these places have only a numeric place id, which someone has to pick in the Live browser
// and paste. The cities stay in the table for location text; they just have no known area.
const FACEBOOK_UNKNOWN_AREA_SLUGS = new Set([
  'north-vancouver', 'west-vancouver', 'burnaby', 'richmond', 'surrey', 'delta',
  'new-westminster', 'coquitlam', 'port-coquitlam', 'port-moody', 'langley', 'maple-ridge',
  'pitt-meadows', 'white-rock', 'abbotsford', 'chilliwack', 'squamish', 'whistler',
  'kelowna', 'kamloops', 'prince-george', 'bellevue', 'redmond', 'kirkland', 'everett',
  'tacoma', 'olympia', 'beaverton', 'hillsboro', 'gresham', 'salem', 'eugene', 'bend',
  'mississauga', 'brampton', 'london', 'kitchener', 'waterloo', 'canberra', 'wollongong',
  'geelong', 'hobart', 'darwin', 'townsville', 'cairns', 'toowoomba', 'ballarat',
  'bendigo', 'launceston', 'long-island', 'jersey-city', 'newark', 'yonkers',
  'white-plains', 'albany', 'oklahoma-city', 'saint-paul', 'durham', 'hartford',
  'fort-lauderdale',
]);

const MARKETPLACE_LOCATION_LABELS = new Map([
  ['vancouver-wa', 'Vancouver, WA'],
  ['montreal', 'Montreal, QC'],
  ['ottawa', 'Ottawa, ON'],
  ['calgary', 'Calgary, AB'],
  ['edmonton', 'Edmonton, AB'],
  ['toronto', 'Toronto, ON'],
  ['quebec', 'Quebec City, QC'],
  ['sydney', 'Sydney, NSW'],
  ['melbourne', 'Melbourne, VIC'],
  ['brisbane', 'Brisbane, QLD'],
  ['perth', 'Perth, WA'],
  ['adelaide', 'Adelaide, SA'],
  ['canberra', 'Canberra, ACT'],
  ['goldcoast', 'Gold Coast, QLD'],
  ['newcastle', 'Newcastle, NSW'],
  ['wollongong', 'Wollongong, NSW'],
  ['geelong', 'Geelong, VIC'],
  ['hobart', 'Hobart, TAS'],
  ['darwin', 'Darwin, NT'],
  ['townsville', 'Townsville, QLD'],
  ['cairns', 'Cairns, QLD'],
  ['toowoomba', 'Toowoomba, QLD'],
  ['ballarat', 'Ballarat, VIC'],
  ['bendigo', 'Bendigo, VIC'],
  ['launceston', 'Launceston, TAS'],
  ['nyc', 'New York, NY'],
  ['washington-dc', 'Washington, DC'],
]);

function formatMarketplaceLocationLabel(key, slug) {
  if (MARKETPLACE_LOCATION_LABELS.has(slug)) {
    return MARKETPLACE_LOCATION_LABELS.get(slug);
  }

  return key.split(/\s+/).map((part) => {
    if (part.length <= 2) {
      return part.toUpperCase();
    }
    return `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`;
  }).join(' ');
}

function getMarketplaceLocationOptions() {
  const seenSlugs = new Set();
  const options = [];
  for (const [key, slug] of MARKETPLACE_AREA_SLUGS.entries()) {
    if (seenSlugs.has(slug)) {
      continue;
    }
    seenSlugs.add(slug);
    const label = formatMarketplaceLocationLabel(key, slug);
    options.push({ value: label, label, slug });
  }
  return options;
}

function normalizeAreaLookupKey(value) {
  return cleanText(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\./g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function getKnownMarketplaceAreaFromLocation(location) {
  const normalized = cleanText(location).replace(/\s*,\s*/g, ', ');
  if (!normalized) {
    return '';
  }

  const primarySegment = normalized.split(',')[0].trim();
  const regionSegment = normalized.split(',')[1]?.trim() || '';
  const primaryKey = normalizeAreaLookupKey(primarySegment);
  const regionKey = normalizeAreaLookupKey(regionSegment);
  const combinedKey = regionKey ? `${primaryKey} ${regionKey}` : primaryKey;
  const slug = MARKETPLACE_AREA_SLUGS.get(combinedKey)
    || MARKETPLACE_AREA_SLUGS.get(primaryKey)
    || '';
  return FACEBOOK_UNKNOWN_AREA_SLUGS.has(slug) ? '' : slug;
}

function inferMarketplaceAreaFromLocation(location) {
  const normalized = cleanText(location).replace(/\s*,\s*/g, ', ');
  if (!normalized) {
    return '';
  }

  const primarySegment = normalized.split(',')[0].trim();
  return getKnownMarketplaceAreaFromLocation(location) || slugify(primarySegment);
}

function buildMarketplaceLocationPatterns(location) {
  const normalized = cleanText(location).replace(/\s*,\s*/g, ', ');
  if (!normalized) {
    return [];
  }

  const patterns = [
    new RegExp(`^${escapeRegExp(normalized)}$`, 'i'),
    new RegExp(escapeRegExp(normalized), 'i'),
  ];
  const primarySegment = normalized.split(',')[0].trim();
  if (primarySegment && primarySegment.toLowerCase() !== normalized.toLowerCase()) {
    patterns.push(new RegExp(`\\b${escapeRegExp(primarySegment)}\\b`, 'i'));
  }

  return patterns;
}

function normalizeRadiusMiles(value) {
  const parsed = Number.parseInt(String(value || ''), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return 0;
  }

  return parsed;
}

function buildMarketplaceRadiusPatterns(radiusMiles) {
  const miles = normalizeRadiusMiles(radiusMiles);
  if (miles < 1) {
    return [];
  }

  const kilometers = Math.max(1, Math.round(miles * 1.60934));
  return [
    new RegExp(`^${miles}\\s*(?:mi|mile|miles)$`, 'i'),
    new RegExp(`\\b${miles}\\s*(?:mi|mile|miles)\\b`, 'i'),
    new RegExp(`^${kilometers}\\s*(?:km|kilometer|kilometers)$`, 'i'),
    new RegExp(`\\b${kilometers}\\s*(?:km|kilometer|kilometers)\\b`, 'i'),
  ];
}

function urlMatchesMarketplaceArea(url, area) {
  const normalizedArea = inferMarketplaceAreaFromLocation(area) || slugify(area);
  if (!normalizedArea) {
    return false;
  }

  try {
    const parsed = new URL(String(url || ''));
    const match = parsed.pathname.match(/^\/marketplace\/([^/]+)(?:\/|$)/i);
    if (!match || !match[1]) {
      return false;
    }

    return slugify(match[1]) === normalizedArea;
  } catch (_) {
    return false;
  }
}

async function firstVisibleLocator(locatorFactories, timeout = DEFAULT_READY_TIMEOUT_MS) {
  for (const createLocator of locatorFactories) {
    const locator = createLocator().first();
    try {
      await locator.waitFor({ state: 'visible', timeout });
      return locator;
    } catch (_) {
    }
  }

  return null;
}

async function clickLocatorWithFallback(locator, options = {}) {
  try {
    await locator.click(options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/intercepts pointer events|Timeout \d+ms exceeded|not receiving pointer events/i.test(message)) {
      throw error;
    }
    await locator.click({ ...options, force: true });
  }
}

async function safeGoto(context, page, url, options = {}) {
  return safeGotoWithOptions(context, page, url, options);
}

function isRetryableNavigationError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return RETRYABLE_NAVIGATION_PATTERNS.some((pattern) => pattern.test(message));
}

async function waitForAnyVisible(page, selectors, timeoutMs) {
  if (!selectors || selectors.length < 1) {
    return;
  }

  const perSelectorTimeout = Math.max(1000, Math.floor(timeoutMs / selectors.length));
  for (const selector of selectors) {
    try {
      await page.locator(selector).first().waitFor({
        state: 'visible',
        timeout: perSelectorTimeout,
      });
      return;
    } catch (_) {
    }
  }
}

async function waitForPageReady(page, options = {}) {
  const {
    selectors = ['body'],
    timeoutMs = DEFAULT_READY_TIMEOUT_MS,
    settleTimeMs = DEFAULT_SETTLE_TIME_MS,
    minBodyTextLength = 0,
    loadState = 'domcontentloaded',
  } = options;

  if (loadState) await page.waitForLoadState(loadState, { timeout: timeoutMs }).catch(() => {});
  await waitForAnyVisible(page, selectors, timeoutMs);

  if (minBodyTextLength > 0) {
    await page.waitForFunction(
      (expectedLength) => {
        const text = document.body?.innerText?.replace(/\s+/g, ' ').trim() || '';
        return text.length >= expectedLength;
      },
      minBodyTextLength,
      { timeout: timeoutMs },
    ).catch(() => {});
  }

  if (settleTimeMs > 0) {
    await page.waitForTimeout(settleTimeMs);
  }

  return page;
}

async function safeGotoWithOptions(context, page, url, options = {}) {
  const {
    attempts = 3,
    waitUntil = 'domcontentloaded',
    timeoutMs = DEFAULT_GOTO_TIMEOUT_MS,
    readySelectors = ['body'],
    readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
    settleTimeMs = DEFAULT_SETTLE_TIME_MS,
    minBodyTextLength = 0,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    loadState = 'domcontentloaded',
  } = options;

  let activePage = page;
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (!activePage || activePage.isClosed()) {
      activePage = await context.newPage();
    }

    try {
      await activePage.goto(url, {
        waitUntil,
        timeout: timeoutMs,
      });
      await waitForPageReady(activePage, {
        selectors: readySelectors,
        timeoutMs: readyTimeoutMs,
        settleTimeMs,
        minBodyTextLength,
        loadState,
      });
      return activePage;
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !isRetryableNavigationError(error)) {
        throw error;
      }

      activePage = await context.newPage();
      await sleep(retryDelayMs * attempt);
    }
  }

  throw lastError;
}

async function waitForMarketplaceResults(page, options = {}) {
  const {
    timeoutMs = DEFAULT_READY_TIMEOUT_MS,
    settleTimeMs = DEFAULT_SETTLE_TIME_MS,
  } = options;

  await waitForPageReady(page, {
    selectors: ['a[href*="/marketplace/item/"]', 'div[role="main"]', 'main', 'body'],
    timeoutMs,
    settleTimeMs,
    minBodyTextLength: 50,
  });

  await page.waitForFunction(
    () => {
      const itemCount = document.querySelectorAll('a[href*="/marketplace/item/"]').length;
      const bodyText = document.body?.innerText || '';
      return itemCount > 0 || /No results|No listings found|We couldn't find anything|Marketplace/i.test(bodyText);
    },
    undefined,
    { timeout: timeoutMs },
  ).catch(() => {});

  return page;
}

async function waitForListingPage(page, options = {}) {
  const {
    timeoutMs = DEFAULT_READY_TIMEOUT_MS,
    settleTimeMs = DEFAULT_SETTLE_TIME_MS,
  } = options;

  return waitForPageReady(page, {
    selectors: ['div[role="main"] h1', 'main h1', 'h1', 'body'],
    timeoutMs,
    settleTimeMs,
    minBodyTextLength: 80,
  });
}

// Wait until a listing can be read: its title and a price are on screen. That is usually
// well before the page finishes loading. A page that never shows a listing (sold, removed,
// a login wall) gets a short grace once it has loaded, so the caller can say what it is.
async function waitForListingReadable(page, options = {}) {
  const {
    timeoutMs = DEFAULT_READY_TIMEOUT_MS,
    graceMs = 1500,
  } = options;
  const readable = page.waitForFunction(() => {
    const main = document.querySelector('div[role="main"]') || document.querySelector('main');
    const heading = main?.querySelector('h1');
    if (!heading || !(heading.innerText || '').trim()) return false;
    return /[$€£¥₩]\s?\d|\bfree\b|免费/i.test(main.innerText || '');
  }, undefined, { timeout: timeoutMs, polling: 50 }).then(() => 'readable');
  const loaded = page.waitForLoadState('domcontentloaded', { timeout: timeoutMs })
    .then(() => page.waitForTimeout(graceMs))
    .then(() => 'loaded');
  readable.catch(() => {});
  loaded.catch(() => {});
  return Promise.race([readable, loaded]).catch(() => 'timeout');
}

async function getMarketplaceResultStats(page) {
  return page.evaluate(() => {
    const hrefs = Array.from(document.querySelectorAll('a[href*="/marketplace/item/"]'))
      .map((anchor) => anchor.href)
      .filter(Boolean);

    return {
      itemCount: new Set(hrefs).size,
      scrollHeight: Math.max(
        document.body?.scrollHeight || 0,
        document.documentElement?.scrollHeight || 0,
      ),
      scrollTop: window.scrollY || document.documentElement?.scrollTop || document.body?.scrollTop || 0,
      viewportHeight: window.innerHeight || 0,
    };
  });
}

async function scrollMarketplaceResults(page, options = {}) {
  const {
    scrolls = 1,
    wheelDelta = 1600,
    timeoutMs = 5000,
    settleTimeMs = 800,
    maxStableIterations = 2,
    logger = null,
  } = options;

  let stats = await getMarketplaceResultStats(page).catch(() => ({
    itemCount: 0,
    scrollHeight: 0,
    scrollTop: 0,
    viewportHeight: 0,
  }));
  let stableIterations = 0;

  if (logger) {
    logger(`results_ready items=${stats.itemCount} scroll_top=${stats.scrollTop} scroll_height=${stats.scrollHeight}`);
  }

  for (let index = 0; index < scrolls; index += 1) {
    await page.mouse.wheel(0, wheelDelta);
    await waitForMarketplaceResults(page, { timeoutMs, settleTimeMs });

    const nextStats = await getMarketplaceResultStats(page).catch(() => stats);
    const progressed = nextStats.itemCount > stats.itemCount
      || nextStats.scrollHeight > stats.scrollHeight
      || nextStats.scrollTop > stats.scrollTop;

    if (logger) {
      logger(
        `scroll_step step=${index + 1}/${scrolls} items=${stats.itemCount}->${nextStats.itemCount} scroll_top=${stats.scrollTop}->${nextStats.scrollTop} scroll_height=${stats.scrollHeight}->${nextStats.scrollHeight}`,
      );
    }

    stableIterations = progressed ? 0 : stableIterations + 1;
    stats = nextStats;

    if (stableIterations >= maxStableIterations) {
      if (logger) {
        logger(`scroll_stop reason=stable_results stable_iterations=${stableIterations}`);
      }
      break;
    }
  }

  return stats;
}

async function setMarketplaceLocation(page, options = {}) {
  const location = cleanText(options.location);
  if (!location) {
    return page;
  }

  const logger = typeof options.logger === 'function' ? options.logger : null;
  const dialogTimeoutMs = Number.isFinite(options.dialogTimeoutMs) ? options.dialogTimeoutMs : 6000;
  const settleTimeMs = Number.isFinite(options.settleTimeMs) ? options.settleTimeMs : 1500;
  const fallbackArea = cleanText(options.fallbackArea);
  const allowMissingControl = Boolean(options.allowMissingControl);

  logger?.(`location_change_start location="${location}"`);

  if (allowMissingControl && fallbackArea && urlMatchesMarketplaceArea(page.url(), fallbackArea)) {
    logger?.(`location_change_skip reason=area_route_match location="${location}" url=${page.url()}`);
    return page;
  }

  const locationControl = await firstVisibleLocator([
    () => page.getByRole('button', { name: /location/i }),
    () => page.getByRole('link', { name: /location/i }),
    () => page.locator('[aria-label*="Location" i]'),
    () => page.locator('button,[role="button"],a,[role="link"]').filter({ hasText: /location/i }),
  ], dialogTimeoutMs);

  if (!locationControl) {
    if (allowMissingControl && urlMatchesMarketplaceArea(page.url(), fallbackArea || location)) {
      logger?.(`location_change_skip reason=missing_control area_route_match=true location="${location}" url=${page.url()}`);
      return page;
    }
    throw new Error(`Could not find Marketplace location control for "${location}"`);
  }

  await clickLocatorWithFallback(locationControl, { timeout: 5000 });
  await page.waitForTimeout(750);

  const locationInput = await firstVisibleLocator([
    () => page.getByRole('combobox', { name: /location|search/i }),
    () => page.getByRole('textbox', { name: /location|search/i }),
    () => page.locator('input[placeholder*="Search" i]'),
    () => page.locator('input[placeholder*="location" i]'),
    () => page.locator('input[type="text"]'),
  ], dialogTimeoutMs);

  if (!locationInput) {
    throw new Error(`Could not find Marketplace location search input for "${location}"`);
  }

  await locationInput.click({ timeout: 3000 }).catch(() => {});
  await locationInput.fill('', { timeout: 3000 }).catch(() => {});
  await locationInput.fill(location, { timeout: 5000 });
  await page.waitForTimeout(1250);

  let suggestionSelected = false;
  for (const pattern of buildMarketplaceLocationPatterns(location)) {
    const suggestion = await firstVisibleLocator([
      () => page.getByRole('option', { name: pattern }),
      () => page.getByRole('button', { name: pattern }),
      () => page.getByRole('link', { name: pattern }),
      () => page.locator('[role="option"],li,button,[role="button"],a').filter({ hasText: pattern }),
    ], 1500);

    if (!suggestion) {
      continue;
    }

    await clickLocatorWithFallback(suggestion, { timeout: 3000 });
    suggestionSelected = true;
    break;
  }

  if (!suggestionSelected) {
    await locationInput.press('ArrowDown').catch(() => {});
    await page.waitForTimeout(250);
    await locationInput.press('Enter').catch(() => {});
  }

  const applyButton = await firstVisibleLocator([
    () => page.getByRole('button', { name: /apply|save|done/i }),
    () => page.locator('button,[role="button"]').filter({ hasText: /apply|save|done/i }),
  ], 2500);

  if (applyButton) {
    await clickLocatorWithFallback(applyButton, { timeout: 3000 });
  } else {
    await locationInput.press('Enter').catch(() => {});
  }

  await waitForPageReady(page, {
    selectors: ['div[role="main"]', 'main', 'body'],
    timeoutMs: 10000,
    settleTimeMs,
    minBodyTextLength: 20,
  });
  logger?.(`location_change_done location="${location}" url=${page.url()}`);
  return page;
}

async function setMarketplaceRadius(page, options = {}) {
  const radiusMiles = normalizeRadiusMiles(options.radiusMiles);
  if (radiusMiles < 1) {
    return page;
  }

  const logger = typeof options.logger === 'function' ? options.logger : null;
  const dialogTimeoutMs = Number.isFinite(options.dialogTimeoutMs) ? options.dialogTimeoutMs : 5000;
  const settleTimeMs = Number.isFinite(options.settleTimeMs) ? options.settleTimeMs : 1200;
  const radiusPatterns = buildMarketplaceRadiusPatterns(radiusMiles);

  logger?.(`radius_change_start miles=${radiusMiles}`);

  const radiusControl = await firstVisibleLocator([
    () => page.getByRole('button', { name: /radius|distance/i }),
    () => page.getByRole('combobox', { name: /radius|distance/i }),
    () => page.getByLabel(/radius|distance/i),
    () => page.locator('[aria-label*="Radius" i],[aria-label*="Distance" i]'),
    () => page.locator('button,[role="button"],a,[role="link"]').filter({ hasText: /radius|distance/i }),
  ], dialogTimeoutMs);

  if (!radiusControl) {
    throw new Error(`Could not find Marketplace radius control for ${radiusMiles} mile(s)`);
  }

  await radiusControl.click({ timeout: 4000 });
  await page.waitForTimeout(600);

  for (const pattern of radiusPatterns) {
    const option = await firstVisibleLocator([
      () => page.getByRole('option', { name: pattern }),
      () => page.getByRole('button', { name: pattern }),
      () => page.getByRole('link', { name: pattern }),
      () => page.locator('[role="option"],li,button,[role="button"],a,[role="link"]').filter({ hasText: pattern }),
    ], 1500);

    if (!option) {
      continue;
    }

    await option.click({ timeout: 3000 });

    const applyButton = await firstVisibleLocator([
      () => page.getByRole('button', { name: /apply|save|done/i }),
      () => page.locator('button,[role="button"]').filter({ hasText: /apply|save|done/i }),
    ], 1500);
    if (applyButton) {
      await applyButton.click({ timeout: 3000 });
    }

    await waitForPageReady(page, {
      selectors: ['div[role="main"]', 'main', 'body'],
      timeoutMs: 10000,
      settleTimeMs,
      minBodyTextLength: 20,
    });
    logger?.(`radius_change_done miles=${radiusMiles} url=${page.url()}`);
    return page;
  }

  const radiusInput = await firstVisibleLocator([
    () => page.getByRole('spinbutton', { name: /radius|distance/i }),
    () => page.locator('input[type="number"][aria-label*="Radius" i],input[type="number"][aria-label*="Distance" i]'),
  ], 1500);

  if (radiusInput) {
    await radiusInput.fill(String(radiusMiles), { timeout: 3000 }).catch(() => {});
    const applyButton = await firstVisibleLocator([
      () => page.getByRole('button', { name: /apply|save|done/i }),
      () => page.locator('button,[role="button"]').filter({ hasText: /apply|save|done/i }),
    ], 1500);
    if (applyButton) {
      await applyButton.click({ timeout: 3000 });
    } else {
      await radiusInput.press('Enter').catch(() => {});
    }

    await waitForPageReady(page, {
      selectors: ['div[role="main"]', 'main', 'body'],
      timeoutMs: 10000,
      settleTimeMs,
      minBodyTextLength: 20,
    });
    logger?.(`radius_change_done miles=${radiusMiles} url=${page.url()}`);
    return page;
  }

  throw new Error(`Could not find a Marketplace radius option for ${radiusMiles} mile(s)`);
}

async function expandMarketplaceListingDetails(page, options = {}) {
  const {
    maxPasses = 3,
    settleTimeMs = 500,
    logger = null,
  } = options;

  let totalClicks = 0;

  for (let pass = 0; pass < maxPasses; pass += 1) {
    const clickedTexts = await page.evaluate((patternSource) => {
      const pattern = new RegExp(patternSource, 'i');
      const seen = new Set();
      const clicked = [];
      const nodes = document.querySelectorAll('button, div[role="button"], span[role="button"], a[role="button"]');

      const isVisible = (element) => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && rect.width > 0
          && rect.height > 0;
      };

      for (const element of nodes) {
        const text = (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text || !pattern.test(text)) {
          continue;
        }

        const normalizedText = text.toLowerCase();
        if (seen.has(normalizedText)) {
          continue;
        }

        if (!isVisible(element)) {
          continue;
        }

        if (element.getAttribute('aria-disabled') === 'true' || element.disabled) {
          continue;
        }

        element.scrollIntoView({ block: 'center', inline: 'nearest' });
        element.click();
        clicked.push(text);
        seen.add(normalizedText);

        if (clicked.length >= 8) {
          break;
        }
      }

      return clicked;
    }, MARKETPLACE_EXPAND_TEXT_PATTERN.source).catch(() => []);

    totalClicks += clickedTexts.length;
    if (logger && clickedTexts.length > 0) {
      logger(`listing_expand pass=${pass + 1}/${maxPasses} clicked=${clickedTexts.join(' | ')}`);
    }

    if (clickedTexts.length < 1) {
      break;
    }

    await page.waitForTimeout(settleTimeMs);
  }

  if (logger) {
    logger(`listing_expand_done clicks=${totalClicks}`);
  }

  return totalClicks;
}

async function captureListingThumbnails(page, captureDir, baseName, options = {}) {
  const {
    logger = null,
    minSize = 48,
    maxSize = 240,
    maxThumbnails = 20,
    metadataOnly = false,
  } = options;

  const thumbnails = [];
  const seenSources = new Set();
  const imageLocator = page.locator('div[role="main"] img, main img, img');
  const imageCount = await imageLocator.count().catch(() => 0);

  for (let index = 0; index < imageCount && thumbnails.length < maxThumbnails; index += 1) {
    const locator = imageLocator.nth(index);
    const metadata = await locator.evaluate((element) => ({
      src: element.currentSrc || element.src || '',
      alt: element.alt || '',
      width: element.clientWidth || 0,
      height: element.clientHeight || 0,
    })).catch(() => null);

    if (!metadata || !metadata.src || seenSources.has(metadata.src)) {
      continue;
    }

    const width = Number(metadata.width) || 0;
    const height = Number(metadata.height) || 0;
    if (width < minSize || height < minSize || width > maxSize || height > maxSize) {
      continue;
    }

    if (metadataOnly) {
      thumbnails.push({ src: metadata.src, alt: cleanText(metadata.alt), width, height });
      seenSources.add(metadata.src);
      continue;
    }

    const screenshotPath = path.join(
      captureDir,
      `${baseName}-thumb-${String(thumbnails.length + 1).padStart(2, '0')}.png`,
    );

    await locator.scrollIntoViewIfNeeded().catch(() => {});
    const screenshotResult = await locator.screenshot({ path: screenshotPath }).catch(() => null);
    if (!screenshotResult) {
      continue;
    }

    const thumbnail = {
      src: metadata.src,
      alt: cleanText(metadata.alt),
      width,
      height,
      screenshotPath,
    };
    thumbnails.push(thumbnail);
    seenSources.add(metadata.src);
  }

  if (logger) {
    logger(`listing_thumbnails count=${thumbnails.length}`);
  }

  return thumbnails;
}

function cleanText(value) {
  return (value || '').replace(/\s+/g, ' ').trim();
}

function extractTitleFromPageText(pageText) {
  const patterns = [
    /商品交易小组\s+(.+?)\s+CA\$/u,
    /Marketplace\s+(.+?)\s+CA\$/u,
  ];

  for (const pattern of patterns) {
    const match = pageText.match(pattern);
    if (match && match[1]) {
      return cleanText(match[1]);
    }
  }

  return '';
}

async function readListingTitle(page, pageText, fallbackTitle) {
  // Read the headings in one pass without waiting: locator.innerText() waits up to the
  // default 30 s for an element that is not there, which cost 30-60 s per listing on
  // layouts without div[role="main"] h1.
  const headings = await page.evaluate(() => ['div[role="main"] h1', 'main h1', 'h1']
    .map((selector) => document.querySelector(selector)?.innerText || ''))
    .catch(() => ['', '', '']);
  const candidates = [
    ...headings,
    extractTitleFromPageText(pageText),
    fallbackTitle,
  ];

  for (const candidate of candidates) {
    const title = cleanText(candidate);
    if (title && !['通知', 'Marketplace'].includes(title)) {
      return title;
    }
  }

  return 'item';
}

async function readListingDetailPanelText(page) {
  if (!page || typeof page.evaluate !== 'function') {
    throw new Error('Cannot read listing detail panel without a Playwright page');
  }

  const result = await page.evaluate(() => {
    const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const rectSummary = (rect) => ({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    });
    const elementLabel = (element) => {
      if (!element) {
        return '';
      }
      const parts = [element.tagName.toLowerCase()];
      const role = element.getAttribute('role');
      const ariaLabel = element.getAttribute('aria-label');
      if (role) {
        parts.push(`[role="${role}"]`);
      }
      if (ariaLabel) {
        parts.push(`[aria-label="${ariaLabel.slice(0, 80)}"]`);
      }
      return parts.join('');
    };
    const absoluteXPath = (element) => {
      const parts = [];
      for (let node = element; node && node.nodeType === Node.ELEMENT_NODE; node = node.parentElement) {
        const tagName = node.tagName.toLowerCase();
        let index = 1;
        for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
          if (sibling.tagName.toLowerCase() === tagName) {
            index += 1;
          }
        }
        parts.unshift(`${tagName}[${index}]`);
      }
      return parts.length ? `/${parts.join('/')}` : '';
    };
    const elementFromXPath = (xpath) => {
      try {
        const node = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
        return node instanceof Element ? node : null;
      } catch (_error) {
        return null;
      }
    };
    const escapeHtml = (value) => String(value || '').replace(/[&<>"']/g, (char) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[char]));
    const sanitizeCapturedElement = (root) => {
      const clone = root.cloneNode(true);
      clone.querySelectorAll('script, style, noscript, svg, canvas, iframe, video, audio, source, track, form, input, textarea, select, button').forEach((node) => node.remove());
      const comments = [];
      const commentWalker = document.createTreeWalker(clone, NodeFilter.SHOW_COMMENT);
      while (commentWalker.nextNode()) {
        comments.push(commentWalker.currentNode);
      }
      comments.forEach((node) => node.remove());

      const scrubNode = (node) => {
        if (node.getAttribute('aria-hidden') === 'true' && !normalize(node.textContent)) {
          node.remove();
          return;
        }

        if (node.tagName.toLowerCase() === 'img') {
          const imageUrl = node.getAttribute('src') || node.getAttribute('data-src') || '';
          const alt = node.getAttribute('alt') || node.getAttribute('aria-label') || '';
          for (const attribute of Array.from(node.attributes)) {
            node.removeAttribute(attribute.name);
          }
          if (imageUrl) {
            node.setAttribute('src', imageUrl);
          }
          if (alt) {
            node.setAttribute('alt', normalize(alt));
          }
          return;
        }

        const keepAttributes = {};
        if (node.tagName.toLowerCase() === 'a') {
          const href = node.getAttribute('href') || '';
          if (/^(?:https?:)?\/\//iu.test(href) || href.startsWith('/marketplace/')) {
            keepAttributes.href = href;
          }
        }
        for (const name of ['aria-label', 'role', 'title', 'datetime']) {
          const value = node.getAttribute(name);
          if (value && normalize(value)) {
            keepAttributes[name] = normalize(value);
          }
        }
        for (const attribute of Array.from(node.attributes)) {
          node.removeAttribute(attribute.name);
        }
        for (const [name, value] of Object.entries(keepAttributes)) {
          node.setAttribute(name, value);
        }
      };
      scrubNode(clone);
      clone.querySelectorAll('*').forEach(scrubNode);
      clone.querySelectorAll('div, span').forEach((node) => {
        if (!node.attributes.length && !normalize(node.textContent) && node.children.length === 0) {
          node.remove();
        }
      });
      return clone;
    };
    const serializeElementHtml = (element, titleText, captureType = 'detail') => {
      const clone = sanitizeCapturedElement(element);
      return '<!doctype html>\n'
        + '<html lang="en">\n'
        + '<head>\n'
        + '<meta charset="utf-8">\n'
        + '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
        + `<title>${escapeHtml(normalize(titleText || document.title || 'Marketplace listing'))}</title>\n`
        + '</head>\n'
        + '<body>\n'
        + `<main data-marketplace-listing-detail-capture="${escapeHtml(captureType)}">\n`
        + `${clone.outerHTML}\n`
        + '</main>\n'
        + '</body>\n'
        + '</html>\n';
    };
    const visible = (element) => {
      const rect = element?.getBoundingClientRect?.();
      return Boolean(rect && rect.width >= 40 && rect.height >= 12);
    };
    const overlayPattern = /(?:log in|sign in|sign up|create new account|forgot password|see more on facebook|登录|登入|注册|註冊|创建新帐户|建立新帳號|忘记密码|忘記密碼|加入 facebook)/iu;
    const pricePattern = /(?:CA\$|C\$|\$|€|£)\s?[\d,]+(?:\.\d{2})?|(?:free|免费|免費)/iu;
    const detailPattern = /(?:Details|Condition|Seller information|Seller details|Listed|Approximate location|Message seller|详细信息|商品状况|賣家資訊|卖家信息|卖家详细信息|大概位置)/iu;
    const recommendationPattern = /(?:Today's picks|More from seller|Related listings|Sponsored|今日精选|更多卖家商品|相关推荐|赞助内容)/iu;
    const headings = Array.from(document.querySelectorAll('div[role="main"] h1, main h1, h1'))
      .filter((heading) => visible(heading))
      .map((heading) => ({ heading, text: normalize(heading.innerText || heading.textContent) }))
      .filter(({ text }) => text && !/^Marketplace$/iu.test(text) && !overlayPattern.test(text));

    const scoreElement = (element, titleText) => {
      const text = normalize(element.innerText || element.textContent);
      if (!text || text.length < 20 || text.length > 18000) {
        return null;
      }
      const rect = element.getBoundingClientRect();
      if (rect.width < 180 || rect.height < 40) {
        return null;
      }
      if (titleText && !text.includes(titleText)) {
        return null;
      }

      let score = 0;
      if (titleText) {
        score += 8;
      }
      if (pricePattern.test(text)) {
        score += 12;
      }
      if (detailPattern.test(text)) {
        score += 8;
      }
      if (/(?:Seller details|Seller information|卖家详细信息|卖家信息)/iu.test(text)) {
        score += 5;
      }
      if (/(?:Condition|商品状况)/iu.test(text)) {
        score += 4;
      }
      if (overlayPattern.test(text)) {
        score -= 18;
      }
      if (recommendationPattern.test(text)) {
        score -= 4;
      }

      return {
        element,
        text,
        score,
        length: text.length,
        rect: rectSummary(rect),
        label: elementLabel(element),
        xpath: absoluteXPath(element),
      };
    };

    const candidates = [];
    for (const { heading, text: titleText } of headings) {
      let element = heading.parentElement;
      for (let depth = 0; element && depth < 14; depth += 1, element = element.parentElement) {
        const candidate = scoreElement(element, titleText);
        if (candidate && candidate.score >= 18) {
          candidates.push({
            ...candidate,
            title: titleText,
            depth,
          });
        }
        if (element.matches?.('div[role="main"], main')) {
          break;
        }
      }
    }

    if (candidates.length === 0) {
      const main = document.querySelector('div[role="main"], main');
      const scopedCandidates = Array.from((main || document).querySelectorAll('div, section, article'))
        .filter(visible)
        .map((element) => scoreElement(element, ''))
        .filter((candidate) => candidate && candidate.score >= 16);
      candidates.push(...scopedCandidates);
    }

    candidates.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.length - b.length;
    });

    const selected = candidates[0];
    if (!selected) {
      return null;
    }

    const selectedResult = {
      text: selected.text,
      title: selected.title || '',
      selector: selected.label,
      score: selected.score,
      rect: selected.rect,
      xpath: selected.xpath || '',
    };

    const knownFullDetailXPaths = [
      '/html/body/div[1]/div/div[1]/div/div[3]/div/div/div[1]/div[1]/div[2]/div/div/div/div/div/div[1]/div[2]',
    ];
    const knownFullCandidates = knownFullDetailXPaths
      .map(elementFromXPath)
      .filter((element) => element && visible(element))
      .map((element) => scoreElement(element, selected.title || ''))
      .filter((candidate) => candidate && candidate.score >= 12 && (!selected.title || candidate.text.includes(selected.title)));
    knownFullCandidates.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return b.length - a.length;
    });

    const detailHtmlPattern = /(?:Details|Condition|Description|Approximate location|详细信息|商品状况|詳情|商品狀況|大概位置)/iu;
    const sellerPattern = /(?:Seller information|Seller details|Message seller|Sponsored|卖家信息|卖家详细信息|賣家資訊|發消息給賣家|发消息给卖家|赞助内容|贊助內容)/iu;
    const detailHtmlCandidates = Array.from((document.querySelector('div[role="main"], main') || document).querySelectorAll('div, section, article'))
      .filter(visible)
      .map((element) => {
        const text = normalize(element.innerText || element.textContent);
        const rect = element.getBoundingClientRect();
        if (!text || text.length < 40 || text.length > 8000 || rect.width < 180 || rect.height < 40) {
          return null;
        }
        let score = 0;
        if (detailHtmlPattern.test(text)) score += 16;
        if (/(?:Details|详细信息|詳情)/iu.test(text)) score += 8;
        if (/(?:Condition|商品状况|商品狀況)/iu.test(text)) score += 6;
        if (/(?:Approximate location|大概位置)/iu.test(text)) score += 3;
        if (selected.title && text.includes(selected.title)) score -= 3;
        if (pricePattern.test(text)) score -= 2;
        if (sellerPattern.test(text)) score -= 10;
        return {
          element,
          text,
          score,
          length: text.length,
          rect: rectSummary(rect),
          label: elementLabel(element),
          xpath: absoluteXPath(element),
        };
      })
      .filter((candidate) => candidate && candidate.score >= 12)
      .sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        return a.length - b.length;
      });
    const htmlElement = detailHtmlCandidates[0] || selected;
    const fullHtmlElement = knownFullCandidates[0] || selected;
    const html = serializeElementHtml(htmlElement.element, selected.title || '', 'compact-detail');
    const fullHtml = serializeElementHtml(fullHtmlElement.element, selected.title || '', 'full-detail-panel');

    return {
      ...selectedResult,
      html,
      htmlLength: html.length,
      htmlText: htmlElement.text || '',
      htmlSelector: htmlElement.label || '',
      htmlXPath: htmlElement.xpath || '',
      htmlScore: htmlElement.score || 0,
      htmlRect: htmlElement.rect || null,
      fullHtml,
      fullHtmlLength: fullHtml.length,
      fullHtmlText: fullHtmlElement.text || '',
      fullHtmlSelector: fullHtmlElement.label || '',
      fullHtmlXPath: fullHtmlElement.xpath || '',
      fullHtmlScore: fullHtmlElement.score || 0,
      fullHtmlRect: fullHtmlElement.rect || null,
    };
  });

  if (!result || !cleanText(result.text)) {
    throw new Error('Could not locate Marketplace listing detail panel');
  }

  return {
    text: cleanText(result.text),
    title: cleanText(result.title),
    selector: result.selector || '',
    score: result.score || 0,
    rect: result.rect || null,
    html: result.html || '',
    htmlLength: result.htmlLength || 0,
    htmlText: cleanText(result.htmlText || ''),
    htmlSelector: result.htmlSelector || '',
    htmlXPath: result.htmlXPath || '',
    htmlScore: result.htmlScore || 0,
    htmlRect: result.htmlRect || null,
    fullHtml: result.fullHtml || '',
    fullHtmlLength: result.fullHtmlLength || 0,
    fullHtmlText: cleanText(result.fullHtmlText || ''),
    fullHtmlSelector: result.fullHtmlSelector || '',
    fullHtmlXPath: result.fullHtmlXPath || '',
    fullHtmlScore: result.fullHtmlScore || 0,
    fullHtmlRect: result.fullHtmlRect || null,
  };
}

function extractByRegex(pageText, patterns) {
  for (const pattern of patterns) {
    const match = pageText.match(pattern);
    if (match && match[1]) {
      return cleanText(match[1]);
    }
  }

  return '';
}

function primaryListingTextForAvailability(pageText) {
  const text = cleanText(pageText || '');
  if (!text) {
    return '';
  }

  const cutoffPatterns = [
    /\s赞助内容\s/u,
    /\s发消息给卖家\s/u,
    /\s发送\s+今日精选\s/u,
    /\s今日精选\s/u,
    /\sSponsored\s/iu,
    /\sMessage seller\s/iu,
    /\sToday's picks\s/iu,
    /\sMore from seller\s/iu,
    /\sRelated listings\s/iu,
  ];

  const cutoff = cutoffPatterns.reduce((earliest, pattern) => {
    const match = pattern.exec(text);
    if (!match || match.index <= 0) {
      return earliest;
    }
    return earliest === -1 ? match.index : Math.min(earliest, match.index);
  }, -1);

  return cutoff === -1 ? text : text.slice(0, cutoff);
}

function extractMarketplaceStatusMarker(pageText) {
  const text = primaryListingTextForAvailability(pageText);
  if (!text) {
    return null;
  }

  const titleStatusPatterns = [
    /(?:^|\s)(?:(?:Marketplace|商品交易小组)\s+)?(Sold|Vendu|已售|售出|已卖|已賣|已出售)\s*·\s+/iu,
    /(?:^|\s)(?:(?:Marketplace|商品交易小组)\s+)?(Pending|En attente|交易中|待处理|交易待定|待定)\s*·\s+/iu,
  ];

  for (const pattern of titleStatusPatterns) {
    const match = pattern.exec(text);
    if (!match) {
      continue;
    }
    const marker = cleanText(match[1]);
    if (/^(?:Sold|Vendu|已售|售出|已卖|已賣|已出售)$/iu.test(marker)) {
      return { status: 'sold', reason: 'sold_marker' };
    }
    if (/^(?:Pending|En attente|交易中|待处理|交易待定|待定)$/iu.test(marker)) {
      return { status: 'pending_sale', reason: 'pending_marker' };
    }
  }

  if (/(?:^|\s|·)\s*(?:Available|Disponible|有货)\s*·/iu.test(text)) {
    return { status: 'available', reason: 'available_marker' };
  }

  return null;
}

function detectListingUnavailable(pageText) {
  const text = primaryListingTextForAvailability(pageText);
  if (!text) {
    return null;
  }

  const patterns = [
    /无法购买这件商品/u,
    /商品可能已售出或过期/u,
    /看看下面的类似商品/u,
    /(?:this\s+)?(?:content|listing|item)\s+(?:isn't|is\s+not)\s+available/iu,
    /(?:this\s+)?item\s+may\s+have\s+been\s+sold\s+or\s+expired/iu,
    /see\s+similar\s+items\s+below/iu,
    /此内容目前无法查看/u,
    /商品不可用/u,
  ];

  if (patterns.some((pattern) => pattern.test(text))) {
    return {
      unavailable: true,
      reason: 'marketplace_unavailable_banner',
    };
  }

  return null;
}

function detectListingUnavailableUrl(url) {
  const value = String(url || '').trim();
  if (!value) {
    return null;
  }

  try {
    const parsed = new URL(value);
    if (
      /(?:^|\.)facebook\.com$/iu.test(parsed.hostname)
      && parsed.pathname.includes('/marketplace/')
      && parsed.searchParams.get('unavailable_product') === '1'
    ) {
      return {
        unavailable: true,
        reason: 'marketplace_unavailable_redirect',
      };
    }
  } catch {
    if (/[?&]unavailable_product=1(?:&|$)/iu.test(value)) {
      return {
        unavailable: true,
        reason: 'marketplace_unavailable_redirect',
      };
    }
  }

  return null;
}

async function detectListingUnavailablePage(page, pageText = '') {
  const urlSignal = detectListingUnavailableUrl(typeof page?.url === 'function' ? page.url() : '');
  if (urlSignal) {
    return urlSignal;
  }

  if (typeof page?.evaluate === 'function') {
    const domSignal = await page.evaluate(() => {
      const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const titlePatterns = [
        /无法购买这件商品/u,
        /商品不可用/u,
        /(?:this\s+)?(?:content|listing|item)\s+(?:isn't|is\s+not)\s+available/iu,
        /can't\s+buy\s+this\s+item/iu,
      ];
      const detailPatterns = [
        /商品可能已售出或过期/u,
        /看看下面的类似商品/u,
        /item\s+may\s+have\s+been\s+sold\s+or\s+expired/iu,
        /see\s+similar\s+items\s+below/iu,
      ];
      const recommendationPatterns = [
        /今日精选/u,
        /today'?s\s+picks/iu,
        /赞助内容/u,
        /sponsored/iu,
      ];
      const rectSummary = (rect) => ({
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
      const className = (element) => {
        const raw = element?.className;
        if (!raw) {
          return '';
        }
        return typeof raw === 'string' ? raw : String(raw.baseVal || '');
      };
      const iconSummary = (element) => {
        const icons = Array.from(element.querySelectorAll('svg,[role="img"],i'));
        for (const icon of icons) {
          const rect = icon.getBoundingClientRect();
          if (rect.width > 0 && rect.width <= 80 && rect.height > 0 && rect.height <= 80) {
            return {
              tagName: icon.tagName.toLowerCase(),
              className: className(icon),
              id: icon.id || '',
              role: icon.getAttribute('role') || '',
              ariaLabel: icon.getAttribute('aria-label') || '',
              style: icon.getAttribute('style') || '',
              rect: rectSummary(rect),
            };
          }
        }
        return null;
      };

      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const textNodes = [];
      while (walker.nextNode()) {
        const text = normalize(walker.currentNode.nodeValue);
        if (titlePatterns.some((pattern) => pattern.test(text))) {
          textNodes.push(walker.currentNode);
        }
      }

      for (const node of textNodes) {
        let element = node.parentElement;
        for (let depth = 0; element && depth < 8; depth += 1, element = element.parentElement) {
          const text = normalize(element.innerText || element.textContent);
          const rect = element.getBoundingClientRect();
          if (!text || rect.width < 200 || rect.height < 20 || rect.height > 180) {
            continue;
          }
          if (!titlePatterns.some((pattern) => pattern.test(text))) {
            continue;
          }
          if (recommendationPatterns.some((pattern) => pattern.test(text))) {
            continue;
          }

          const icon = iconSummary(element);
          if (!icon && !detailPatterns.some((pattern) => pattern.test(text))) {
            continue;
          }

          return {
            unavailable: true,
            reason: 'marketplace_unavailable_dom',
            signals: {
              bannerText: text.slice(0, 220),
              tagName: element.tagName.toLowerCase(),
              className: className(element),
              id: element.id || '',
              role: element.getAttribute('role') || '',
              rect: rectSummary(rect),
              icon,
            },
          };
        }
      }

      return null;
    }).catch(() => null);

    if (domSignal?.unavailable) {
      return domSignal;
    }
  }

  return detectListingUnavailable(pageText);
}

function detectListingAvailability(pageText, title = '') {
  void title;
  const marker = extractMarketplaceStatusMarker(pageText);
  if (marker) {
    return marker;
  }

  return {
    status: 'unknown',
    reason: 'no_signal',
  };
}

function extractListingContent(pageText, fallbackTitle = '') {
  const text = cleanText(pageText);
  const rawTitle = extractByRegex(text, [
    /商品交易小组\s+(.+?)\s+(?:[A-Z]{1,3}\s?)?[$€£]/u,
    /Marketplace\s+(.+?)\s+(?:[A-Z]{1,3}\s?)?[$€£]/u,
  ]) || fallbackTitle || 'item';
  const title = cleanText(rawTitle.replace(/^(?:Sold|Pending|已售|售出|已卖|待处理|交易待定|待定)\s*·\s*/iu, '')) || rawTitle;

  const price = extractByRegex(text, [
    new RegExp(`${escapeForRegex(title)}\\s+((?:[A-Z]{1,3}\\s?)?[$€£]\\s?[\\d,]+(?:\\.\\d{2})?)`, 'u'),
  ]);

  const priceMatches = Array.from(text.matchAll(/(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?/g)).map((match) => cleanText(match[0]));
  const primaryPrice = price || priceMatches[0] || '';
  const previousPrice = priceMatches[1] || '';

  const location = extractByRegex(text, [
    /(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?(?:(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?)?\s+(?:[^·]+?\s+·\s+)?(?:有货\s+·\s+)?([^·]+?)\s+(?:发消息|公共场所见面|收藏|分享)/u,
    /(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?(?:(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?)?\s+(?:[^·]+?\s+·\s+)?(?:Available\s+·\s+)?([^·]+?)\s+(?:Message|Meet in a public place|Save|Share)/u,
    /(?:\d+\s*[分钟小时天周月年前]+\s*·\s*)([^·]+?)\s+发消息/u,
    /(?:\d+\s*[minuteshourdayweekmonthsyearsago]+\s*·\s*)([^·]+?)\s+Message/u,
    /查看翻译\s+([^·]+?)\s+·\s+我们只提供大概位置/u,
    /查看翻译\s+([^·]+?)\s+我们只提供大概位置/u,
    /See translation\s+([^·]+?)\s+·\s+Approximate location/u,
    /See translation\s+([^·]+?)\s+Approximate location/u,
  ]);

  const listedAgo = extractByRegex(text, [
    /(?:(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?(?:(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?)?\s+)([^·]+?)\s+·\s+[^·]+?\s+发消息/u,
    /(?:(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?(?:(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?)?\s+)([^·]+?)\s+·\s+[^·]+?\s+(?:公共场所见面|收藏|分享)/u,
    /(?:(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?(?:(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?)?\s+)([^·]+?)\s+·\s+[^·]+?\s+Message/u,
    /(?:(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?(?:(?:[A-Z]{1,3}\s?)?[$€£]\s?[\d,]+(?:\.\d{2})?)?\s+)([^·]+?)\s+·\s+[^·]+?\s+(?:Meet in a public place|Save|Share)/u,
  ]);

  // The condition and description run until "See translation" when Facebook offers one,
  // else until the approximate-location note (led by the location), else the panel's end.
  let conditionBlock = extractByRegex(text, [
    /商品状况\s+((?:.|\n)+?)\s+查看翻译/u,
    /Condition\s+((?:.|\n)+?)\s+See translation/u,
    /商品状况\s+((?:.|\n)+?)\s+我们只提供大概位置/u,
    /Condition\s+((?:.|\n)+?)\s+(?:Location is approximate|Approximate location)/u,
    /商品状况\s+((?:.|\n)+)$/u,
    /Condition\s+((?:.|\n)+)$/u,
  ]);
  if (location && conditionBlock.endsWith(location)) {
    conditionBlock = conditionBlock.slice(0, -location.length).trim();
  } else if (location && /\s·$/u.test(conditionBlock) && conditionBlock.slice(0, -1).trim().endsWith(location)) {
    conditionBlock = conditionBlock.slice(0, -1).trim().slice(0, -location.length).trim();
  }
  const parsedCondition = parseConditionBlock(conditionBlock);
  const condition = parsedCondition.condition || extractByRegex(text, [
    new RegExp(`商品状况\\s+(${CONDITION_ZH.source})`, 'u'),
    new RegExp(`Condition\\s+(${CONDITION_EN.source})`, 'iu'),
  ]);

  let description = parsedCondition.description || extractByRegex(text, [
    /详细信息\s+.+?\s+((?:.|\n)+?)\s+卖家信息/u,
    /Details\s+.+?\s+((?:.|\n)+?)\s+Seller information/u,
  ]);
  description = cleanDescriptionText(description);

  const sellerName = extractByRegex(text, [
    /卖家详细信息\s+(.+?)\s+\(\d+\)/u,
    /Seller details\s+(.+?)\s+\(\d+\)/u,
  ]);

  const sellerRating = extractByRegex(text, [
    /卖家详细信息\s+.+?\s+\((\d+)\)/u,
    /Seller details\s+.+?\s+\((\d+)\)/u,
  ]);

  const sellerJoined = extractByRegex(text, [
    /加入 Facebook 的时间：(.+?)\s+(?:赞助内容|发消息给卖家)/u,
    /Joined Facebook in (.+?)\s+(?:Sponsored|Message seller)/u,
  ]);
  const availability = detectListingAvailability(text, title);

  return {
    title,
    availabilityStatus: availability.status,
    availabilityReason: availability.reason,
    price: primaryPrice,
    previousPrice,
    listedAgo,
    location,
    condition,
    description,
    sellerName,
    sellerRating,
    sellerJoined,
    rawText: text,
  };
}

// Facebook's condition labels, in the Chinese and English UI.
const CONDITION_ZH = /(?:二手|全新)\s*-\s*(?:几乎全新|成色好|成色尚可|成色一般|成色较差|如新|一般|有瑕疵)|全新|二手/u;
const CONDITION_EN = /(?:Used|New)\s*-\s*(?:Like new|Good|Fair|Poor)(?: condition)?|New|Used/iu;

function parseConditionBlock(value) {
  const block = cleanText(value || '');
  if (!block) {
    return { condition: '', description: '' };
  }

  const patterns = [
    new RegExp(`^(${CONDITION_ZH.source})(?:\\s+(.*))?$`, 'u'),
    new RegExp(`^(${CONDITION_EN.source})(?:\\s+(.*))?$`, 'iu'),
  ];

  for (const pattern of patterns) {
    const match = block.match(pattern);
    if (match) {
      return {
        condition: cleanText(match[1]),
        description: cleanDescriptionText(match[2] || ''),
      };
    }
  }

  // An unknown label: a short block is the label itself, a long one is the description.
  return block.length <= 30 ? { condition: block, description: '' } : { condition: '', description: cleanDescriptionText(block) };
}

function cleanDescriptionText(value) {
  return cleanText(value || '')
    .replace(/^\s*-\s*/u, '')
    .replace(/^(?:二手|Used)\s*-\s*/u, '')
    .replace(/^(?:成色好|Good condition)\s*/u, '')
    .trim();
}

function escapeForRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSnapshotMarkdown({
  capturedAt,
  url,
  screenshotPath,
  detailHtmlPath = '',
  detailFullHtmlPath = '',
  markdownPath,
  query = '',
  area = '',
  listingContent,
  thumbnails = [],
}) {
  const screenshotName = path.basename(screenshotPath);
  const markdownName = path.basename(markdownPath);
  const excerpt = (listingContent.rawText || '').slice(0, 8000);

  return `# Marketplace Listing Snapshot

- Captured at: ${capturedAt}
${query ? `- Search query: ${query}\n` : ''}${area ? `- Search area: ${area}\n` : ''}- Listing URL: ${url}
- Title: ${listingContent.title || 'Unavailable'}
- Price: ${listingContent.price || 'Unavailable'}
${listingContent.previousPrice ? `- Previous price: ${listingContent.previousPrice}\n` : ''}${listingContent.listedAgo ? `- Listed: ${listingContent.listedAgo}\n` : ''}${listingContent.location ? `- Location: ${listingContent.location}\n` : ''}${listingContent.condition ? `- Condition: ${listingContent.condition}\n` : ''}${listingContent.sellerName ? `- Seller: ${listingContent.sellerName}\n` : ''}${listingContent.sellerRating ? `- Seller rating count: ${listingContent.sellerRating}\n` : ''}${listingContent.sellerJoined ? `- Seller joined: ${listingContent.sellerJoined}\n` : ''}- Screenshot: [${screenshotName}](./${screenshotName})
${detailHtmlPath ? `- Detail HTML: [${path.basename(detailHtmlPath)}](./${path.basename(detailHtmlPath)})\n` : ''}${detailFullHtmlPath ? `- Full detail HTML: [${path.basename(detailFullHtmlPath)}](./${path.basename(detailFullHtmlPath)})\n` : ''}- Snapshot record: ${markdownName}

## Description

${listingContent.description || 'Unavailable'}

## Screenshot

![Listing screenshot](./${screenshotName})

## Thumbnails

${thumbnails.length > 0
    ? thumbnails.map((thumbnail) => `- [${path.basename(thumbnail.screenshotPath)}](./${path.basename(thumbnail.screenshotPath)})${thumbnail.alt ? ` (${thumbnail.alt})` : ''}\n  Source: ${thumbnail.src}`).join('\n')
    : 'Unavailable'}

## Extracted Content

\`\`\`json
${JSON.stringify({
    title: listingContent.title,
    price: listingContent.price,
    previousPrice: listingContent.previousPrice,
    listedAgo: listingContent.listedAgo,
    location: listingContent.location,
    condition: listingContent.condition,
    description: listingContent.description,
    sellerName: listingContent.sellerName,
    sellerRating: listingContent.sellerRating,
    sellerJoined: listingContent.sellerJoined,
  }, null, 2)}
\`\`\`

## Page Text Snapshot

\`\`\`text
${excerpt}
\`\`\`
`;
}

async function writeListingDetailHtmlArtifact({
  captureDir,
  baseName,
  html,
}) {
  const cleanHtml = String(html || '').trim();
  if (!cleanHtml) {
    return '';
  }
  const htmlPath = path.join(captureDir, `${baseName}.html`);
  await fs.promises.writeFile(htmlPath, `${cleanHtml}\n`, 'utf8');
  return htmlPath;
}

async function writeListingSnapshot({
  captureDir,
  baseName,
  url,
  screenshotPath,
  detailHtmlPath = '',
  detailFullHtmlPath = '',
  query,
  area,
  listingContent,
  thumbnails = [],
}) {
  const markdownPath = path.join(captureDir, `${baseName}.md`);
  const markdown = buildSnapshotMarkdown({
    capturedAt: new Date().toISOString(),
    url,
    screenshotPath,
    detailHtmlPath,
    detailFullHtmlPath,
    markdownPath,
    query,
    area,
    listingContent,
    thumbnails,
  });

  await fs.promises.writeFile(markdownPath, markdown, 'utf8');
  return markdownPath;
}

module.exports = {
  waitForListingReadable,
  buildMarketplaceLocationPatterns,
  buildMarketplaceRadiusPatterns,
  buildChromiumLaunchOptions,
  normalizeBrowserMode,
  resolveBrowserDisplayMode,
  startManagedBrowserDisplay,
  createLogger,
  defaultChromiumArgs,
  ensureDir,
  FACEBOOK_UNKNOWN_AREA_SLUGS,
  getKnownMarketplaceAreaFromLocation,
  getMarketplaceLocationOptions,
  inferMarketplaceAreaFromLocation,
  normalizeRadiusMiles,
  slugify,
  safeGoto,
  safeGotoWithOptions,
  setMarketplaceLocation,
  setMarketplaceRadius,
  urlMatchesMarketplaceArea,
  waitForPageReady,
  waitForMarketplaceResults,
  waitForListingPage,
  getMarketplaceResultStats,
  scrollMarketplaceResults,
  expandMarketplaceListingDetails,
  captureListingThumbnails,
  cleanText,
  readListingDetailPanelText,
  readListingTitle,
  primaryListingTextForAvailability,
  extractMarketplaceStatusMarker,
  detectListingUnavailable,
  detectListingUnavailableUrl,
  detectListingUnavailablePage,
  detectListingAvailability,
  extractListingContent,
  writeListingDetailHtmlArtifact,
  writeListingSnapshot,
};
