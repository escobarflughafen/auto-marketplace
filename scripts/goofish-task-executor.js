const { chromiumProfileInUse, isProfileLaunchConflict, profileInUseError } = require('./chromium-profile-availability');
const { captureDetail: captureGoofish } = require('./marketplace-site-goofish');
const { captureDetail: captureFacebook } = require('./marketplace-site-facebook');
const { safeGoto } = require('./marketplace-utils');
const { launchWorkerBrowser } = require('./marketplace-browser-boot');
const { parseArgs, runGoofishSearchTask } = require('./collect-goofish-search-explorer');

function createMarketplaceBrowserTaskExecutor({
  profile,
  site = 'goofish',
  idleMs = 10 * 60 * 1000,
  launch = launchWorkerBrowser,
  runTask = runGoofishSearchTask,
  capture = site === 'facebook' ? captureFacebook : captureGoofish,
  profileInUse = chromiumProfileInUse,
}) {
  let browser;
  let closing = Promise.resolve();
  let timer;
  let running = false;
  let closed = false;

  function releaseBrowser() {
    clearTimeout(timer);
    const current = browser;
    browser = null;
    if (current) closing = Promise.resolve().then(() => current.close());
    return closing;
  }

  function profileBusy() {
    return !browser && profileInUse(profile);
  }

  async function withBrowser(execute) {
    if (closed || running) throw new Error('Goofish executor is unavailable');
    clearTimeout(timer);
    running = true;
    try {
      await closing;
      if (!browser) {
        if (profileBusy()) throw profileInUseError();
        try {
          browser = await launch({
            userDataDir: profile,
            browserMode: 'headless',
            headless: true,
            locale: site === 'goofish' ? 'zh-CN' : undefined,
            launchOptions: { handleSIGINT: false, handleSIGTERM: false },
          });
        } catch (error) {
          if (isProfileLaunchConflict(error)) throw profileInUseError(error);
          throw error;
        }
      }
      return await execute(browser.context);
    } catch (error) {
      await releaseBrowser().catch(() => { closing = Promise.resolve(); });
      throw error;
    } finally {
      running = false;
      if (browser) {
        timer = setTimeout(() => {
          releaseBrowser().catch(() => { closing = Promise.resolve(); });
        }, idleMs);
        timer.unref();
      }
    }
  }

  return {
    profileBusy,
    run(args) {
      const options = parseArgs(args);
      return withBrowser(async (context) => {
        const result = await runTask(context, options);
        const reason = result.cycleSummary.collectionStats.stopReason;
        if (['browser_crashed', 'challenge', 'access_blocked', 'auth_required', 'no_results_signed_out'].includes(reason)) {
          throw Object.assign(new Error(`Goofish search stopped: ${reason}`), { collectorStopReason: reason });
        }
        return result;
      });
    },
    resolve(listing) {
      return withBrowser(async (context) => {
        const page = await context.newPage();
        let activePage = page;
        try {
          const result = await capture(context, page, listing, { taskCapture: true }, {
            safeGoto: async (...args) => { activePage = await safeGoto(...args); return activePage; },
          });
          activePage = result.page;
          return { title: result.detailRecord.title, listingContent: result.detailRecord.listingContent };
        } finally {
          await page.close().catch(() => {});
          if (activePage && activePage !== page) await activePage.close().catch(() => {});
        }
      });
    },
    async close() {
      if (running) throw new Error('Wait for the Goofish task before closing its executor');
      closed = true;
      await releaseBrowser();
    },
  };
}

module.exports = { createMarketplaceBrowserTaskExecutor, createGoofishTaskExecutor: createMarketplaceBrowserTaskExecutor };
