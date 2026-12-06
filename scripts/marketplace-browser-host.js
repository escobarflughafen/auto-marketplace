const {
  chromiumProfileInUse, foreignLockWarning, foreignProfileLock, isProfileLaunchConflict, profileInUseError,
} = require('./chromium-profile-availability');
const { attachOfferedBrowser, currentAttachment, offeredBrowser } = require('./marketplace-browser-handoff');
const { liveViewDir } = require('./marketplace-operator-pause');
const { safeGoto } = require('./marketplace-utils');
const { launchWorkerBrowser } = require('./marketplace-browser-boot');
const { browserProfileId } = require('./marketplace-task-profile');
const OPERATOR_STOP_REASONS = new Set(['challenge', 'access_blocked', 'auth_required', 'no_results_signed_out']);

function createMarketplaceBrowserHost({
  profile,
  site,
  locale,
  prepareJob,
  idleMs = Number(process.env.MARKETPLACE_BROWSER_HOST_IDLE_SECONDS || 600) * 1000,
  maxJobs = 200,
  maxAgeMs = 120 * 60 * 1000,
  closeTimeoutMs = 15_000,
  launch = launchWorkerBrowser,
  profileInUse = chromiumProfileInUse,
  lockOwner = foreignProfileLock,
  warn = (message) => console.warn(message),
  now = Date.now,
  handoffDir = liveViewDir(),
  attachBrowser = (dir, profileDir) => attachOfferedBrowser(dir, profileDir),
}) {
  const profileId = browserProfileId(profile);
  let browser;
  let closing = Promise.resolve();
  let active;
  let idleTimer;
  let pause;
  let state = 'stopped';
  let stopped = false;
  let jobs = 0;
  let browserJobs = 0;
  let launchedAt = null;
  let lastJobAt = null;
  let lastError = null;
  let waitingForOperator = false;
  let warnedLock = '';

  function releaseBrowser() {
    clearTimeout(idleTimer);
    const current = browser;
    browser = null;
    launchedAt = null;
    browserJobs = 0;
    waitingForOperator = false;
    if (current) {
      state = 'draining';
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
          warn(`Browser host close timed out after ${closeTimeoutMs}ms for ${profileId}; forcing release.`);
          try { current.context?.browser?.()?.process?.()?.kill?.('SIGKILL'); } catch {}
          resolve();
        }, closeTimeoutMs);
        timer.unref?.();
      });
      closing = Promise.race([
        Promise.resolve().then(() => current.close()).catch((error) => {
          lastError = { code: error?.code || '', message: error?.message || String(error) };
        }),
        timeout,
      ]).finally(() => {
        clearTimeout(timer);
        state = pause && !stopped ? 'paused' : 'stopped';
      });
    }
    return closing;
  }

  function profileBusy() {
    const locked = !browser && profileInUse(profile);
    const available = locked && offeredBrowser(handoffDir, profile) && !currentAttachment(handoffDir, profile);
    const busy = locked && !available;
    const owner = busy ? lockOwner(profile) : null;
    if (owner && owner.lock !== warnedLock) warn(foreignLockWarning(profile, owner));
    warnedLock = owner ? owner.lock : '';
    return busy;
  }

  function armIdleStop() {
    clearTimeout(idleTimer);
    if (!browser || pause || stopped) return;
    idleTimer = setTimeout(() => {
      releaseBrowser().catch((error) => {
        lastError = { code: error.code || '', message: error.message };
        closing = Promise.resolve();
      });
    }, idleMs);
    idleTimer.unref();
  }

  async function execute(executor) {
    clearTimeout(idleTimer);
    let ran = false;
    try {
      while (pause) await pause.promise;
      await closing;
      if (stopped) throw new Error('Browser host is closed.');
      if (browser && !waitingForOperator && (browserJobs >= maxJobs || now() - launchedAt >= maxAgeMs)) {
        await releaseBrowser();
      }
      while (pause) await pause.promise;
      if (stopped) throw new Error('Browser host is closed.');
      if (!browser) {
        state = 'starting';
        try {
          if (profileInUse(profile)) {
            browser = await attachBrowser(handoffDir, profile);
            if (!browser) {
              profileBusy(); // keep the once-per-lock diagnostic for another host
              throw profileInUseError();
            }
          }
          browser ||= await launch({
            userDataDir: profile,
            browserMode: 'headless',
            headless: true,
            locale,
            launchOptions: { handleSIGINT: false, handleSIGTERM: false, acceptDownloads: false },
          });
        } catch (error) {
          if (isProfileLaunchConflict(error)) throw profileInUseError(error);
          throw error;
        }
        launchedAt = now();
      }
      if (!stopped) state = 'busy';
      ran = true;
      jobs += 1;
      browserJobs += 1;
      const result = await executor(browser.context);
      waitingForOperator = false;
      lastError = null;
      return result;
    } catch (error) {
      lastError = { code: error.code || error.collectorStopReason || '', message: error.message };
      const reasons = String(error.collectorStopReason || '').split(',');
      const crashed = reasons.includes('browser_crashed') || error.code === 'browser_crashed' || error.code === 'BROWSER_CRASHED';
      waitingForOperator = !crashed && (error.stopsRun === true || reasons.some((reason) => OPERATOR_STOP_REASONS.has(reason)));
      if (!waitingForOperator) {
        await releaseBrowser().catch(() => { closing = Promise.resolve(); });
      }
      throw error;
    } finally {
      if (browser?.borrowed) await releaseBrowser().catch(() => { closing = Promise.resolve(); });
      if (ran) lastJobAt = now();
      state = stopped ? 'draining' : pause ? 'paused' : browser ? 'idle' : 'stopped';
      armIdleStop();
    }
  }

  const host = {
    async run(job) {
      if (stopped || active) throw new Error('Browser host is unavailable.');
      const executor = prepareJob(job);
      active = execute(executor).finally(() => { active = null; });
      return active;
    },
    pause() {
      if (stopped || pause) return;
      clearTimeout(idleTimer);
      let open;
      const promise = new Promise((resolve) => { open = resolve; });
      pause = { promise, open };
      if (!active && state !== 'draining') state = 'paused';
    },
    resume() {
      if (!pause) return;
      const { open } = pause;
      pause = null;
      if (state === 'paused') state = browser ? 'idle' : 'stopped';
      if (!active) armIdleStop();
      open();
    },
    health() {
      return {
        profileId,
        site,
        state,
        jobs,
        launchedAt: launchedAt === null ? null : new Date(launchedAt).toISOString(),
        lastJobAt: lastJobAt === null ? null : new Date(lastJobAt).toISOString(),
        lastError,
        egressStats: browser?.describe?.()?.egressStats ?? null,
        operatorReleasedAt: offeredBrowser(handoffDir, profile)?.offeredAt ?? null,
      };
    },
    profileBusy,
    async close() {
      stopped = true;
      host.resume();
      if (active) {
        state = 'draining';
        await active.catch(() => {});
      }
      try {
        await releaseBrowser();
      } finally {
        state = 'stopped';
      }
    },
  };
  return host;
}

async function resolveListing(context, listing, capture) {
  // Keep the active listing visible to Live view and close popups or stray tabs.
  const page = context.pages().find((candidate) => !candidate.isClosed()) || await context.newPage();
  let activePage = page;
  try {
    const result = await capture(context, page, listing, { taskCapture: true }, {
      safeGoto: async (...args) => {
        activePage = await safeGoto(...args);
        return activePage;
      },
    });
    activePage = result.page || activePage;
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
}

module.exports = { createMarketplaceBrowserHost, resolveListing };
