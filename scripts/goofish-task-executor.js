const { launchWorkerBrowser } = require('./marketplace-browser-boot');
const { parseArgs, runGoofishSearchTask } = require('./collect-goofish-search-explorer');

function createGoofishTaskExecutor({
  profile,
  idleMs = 10 * 60 * 1000,
  launch = launchWorkerBrowser,
  runTask = runGoofishSearchTask,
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

  return {
    async run(args) {
      if (closed || running) throw new Error('Goofish executor is unavailable');
      const options = parseArgs(args);
      clearTimeout(timer);
      running = true;
      try {
        await closing;
        browser ??= await launch({
          userDataDir: profile,
          browserMode: 'headless',
          headless: true,
          locale: 'zh-CN',
        });
        const result = await runTask(browser.context, options);
        const reason = result.cycleSummary.collectionStats.stopReason;
        if (['browser_crashed', 'challenge', 'access_blocked', 'auth_required', 'no_results_signed_out'].includes(reason)) {
          throw Object.assign(new Error(`Goofish search stopped: ${reason}`), { collectorStopReason: reason });
        }
        return result;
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
    },
    async close() {
      if (running) throw new Error('Wait for the Goofish task before closing its executor');
      closed = true;
      await releaseBrowser();
    },
  };
}

module.exports = { createGoofishTaskExecutor };
