const {
  chromiumProfileInUse, foreignLockWarning, foreignProfileLock, isProfileLaunchConflict, profileInUseError,
} = require('./chromium-profile-availability');
const { captureDetail: captureGoofish } = require('./marketplace-site-goofish');
const { captureDetail: captureFacebook } = require('./marketplace-site-facebook');
const { safeGoto } = require('./marketplace-utils');
const { classifyListingUrl } = require('./marketplace-sites');
const { launchWorkerBrowser } = require('./marketplace-browser-boot');
const { parseArgs: parseGoofishArgs, runGoofishSearchTask } = require('./collect-goofish-search-explorer');
const { parseArgs: parseFacebookArgs, runFacebookCollectTask } = require('./collect-marketplace-homepage');

// Collect runs that end like this mean the profile cannot work (signed out, challenged):
// the task fails and the worker waits before claiming again.
const BLOCKED_STOP_REASONS = ['browser_crashed', 'challenge', 'access_blocked', 'auth_required', 'no_results_signed_out'];
// Stops an operator clears in the page itself (sign in, solve a check): keep that page open.
const OPERATOR_STOP_REASONS = ['challenge', 'access_blocked', 'auth_required', 'no_results_signed_out'];

function createMarketplaceBrowserTaskExecutor({
  profile,
  site = 'goofish',
  idleMs = 10 * 60 * 1000,
  launch = launchWorkerBrowser,
  runTask = site === 'facebook' ? runFacebookCollectTask : runGoofishSearchTask,
  parseArgs = site === 'facebook' ? parseFacebookArgs : parseGoofishArgs,
  capture = null,   // default: the listing's own site, so any profile can resolve public pages
  profileInUse = chromiumProfileInUse,
  lockOwner = foreignProfileLock,
  warn = (message) => console.warn(message),
}) {
  let browser;
  let closing = Promise.resolve();
  let timer;
  let running = false;
  let closed = false;
  let warnedLock = '';

  function releaseBrowser() {
    clearTimeout(timer);
    const current = browser;
    browser = null;
    if (current) closing = Promise.resolve().then(() => current.close());
    return closing;
  }

  function profileBusy() {
    const busy = !browser && profileInUse(profile);
    // Say once per lock when another machine holds the profile: nothing here
    // can free it, and otherwise tasks would just wait without a word.
    const owner = busy ? lockOwner(profile) : null;
    if (owner && owner.lock !== warnedLock) warn(foreignLockWarning(profile, owner));
    warnedLock = owner ? owner.lock : '';
    return busy;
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
      // A sign-in or challenge page stays open until the idle timeout, so the operator can
      // clear it in the Live browser. Any other failure may have left the browser broken.
      const forOperator = error.stopsRun
        || String(error.collectorStopReason || '').split(',').some((part) => OPERATOR_STOP_REASONS.includes(part));
      if (!forOperator) await releaseBrowser().catch(() => { closing = Promise.resolve(); });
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
        if (String(reason).split(',').some((part) => BLOCKED_STOP_REASONS.includes(part))) {
          throw Object.assign(new Error(`${site === 'facebook' ? 'Facebook' : 'Goofish'} collect stopped: ${reason}`), { collectorStopReason: reason });
        }
        return result;
      });
    },
    resolve(listing) {
      return withBrowser(async (context) => {
        // Work in the browser's one tab and leave the listing on screen afterwards, so the
        // Live view can show it (a tab per listing closed again before Live could see it).
        const page = context.pages().find((candidate) => !candidate.isClosed()) || await context.newPage();
        let activePage = page;
        try {
          const captureListing = capture
            || (classifyListingUrl(listing.href).site === 'facebook' ? captureFacebook : captureGoofish);
          const result = await captureListing(context, page, listing, { taskCapture: true }, {
            safeGoto: async (...args) => { activePage = await safeGoto(...args); return activePage; },
          });
          activePage = result.page || activePage;
          // The page as the worker saw it, sent along because the dashboard cannot read
          // this machine's files. Viewport only, so it stays well under the result limit.
          const shot = await activePage.screenshot({ type: 'jpeg', quality: 60, timeout: 10_000 }).catch(() => null);
          return {
            title: result.detailRecord.title,
            listingContent: result.detailRecord.listingContent,
            ...(shot && { screenshot: { contentType: 'image/jpeg', data: shot.toString('base64') } }),
          };
        } finally {
          for (const other of context.pages()) {
            if (other !== activePage) await other.close().catch(() => {});
          }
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
