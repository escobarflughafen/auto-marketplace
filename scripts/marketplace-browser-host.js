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
  keepWarm = false,
  maxJobs = 200,
  maxAgeMs = 120 * 60 * 1000,
  closeTimeoutMs = 15_000,
  maxEvents = 80,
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
  let warming = null;
  const events = [];

  function recordEvent(type, details = {}) {
    events.push({ at: new Date(now()).toISOString(), type, ...details });
    if (events.length > maxEvents) events.splice(0, events.length - maxEvents);
  }

  function releaseBrowser() {
    clearTimeout(idleTimer);
    const current = browser;
    browser = null;
    launchedAt = null;
    browserJobs = 0;
    waitingForOperator = false;
    if (current) {
      state = 'draining';
      recordEvent('browser_draining');
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
          warn(`Browser host close timed out after ${closeTimeoutMs}ms for ${profileId}; forcing release.`);
          recordEvent('browser_close_timeout', { closeTimeoutMs });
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
        recordEvent('browser_stopped', { state });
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
    if (keepWarm || !browser || pause || stopped) return;
    idleTimer = setTimeout(() => {
      releaseBrowser().catch((error) => {
        lastError = { code: error.code || '', message: error.message };
        closing = Promise.resolve();
      });
    }, idleMs);
    idleTimer.unref();
  }

  async function launchOrAttach() {
    state = 'starting';
    recordEvent('browser_starting');
    try {
      if (profileInUse(profile)) {
        browser = await attachBrowser(handoffDir, profile);
        if (!browser) {
          profileBusy(); // keep the once-per-lock diagnostic for another host
          throw profileInUseError();
        }
        recordEvent('browser_attached');
      }
      if (!browser) {
        browser = await launch({
          userDataDir: profile,
          browserMode: 'headless',
          headless: true,
          locale,
          launchOptions: { handleSIGINT: false, handleSIGTERM: false, acceptDownloads: false },
        });
        recordEvent('browser_launched');
      }
    } catch (error) {
      state = pause && !stopped ? 'paused' : 'stopped';
      if (isProfileLaunchConflict(error)) throw profileInUseError(error);
      throw error;
    }
    launchedAt = now();
  }

  async function ensureReady() {
    if (stopped || pause || active || browser) return host.health();
    if (warming) return warming;
    warming = (async () => {
      try {
        await closing;
        if (stopped || pause || active || browser) return host.health();
        await launchOrAttach();
        if (stopped) {
          await releaseBrowser().catch(() => {});
          return host.health();
        }
        if (!pause && !active && browser) {
          state = 'idle';
          lastError = null;
          recordEvent('warm_ready');
          armIdleStop();
        }
      } catch (error) {
        lastError = { code: error?.code || '', message: error?.message || String(error) };
        recordEvent('warm_failed', { code: lastError.code, message: lastError.message });
      }
      return host.health();
    })().finally(() => { warming = null; });
    return warming;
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
      if (warming) await warming;
      while (pause) await pause.promise;
      if (stopped) throw new Error('Browser host is closed.');
      if (!browser) {
        await launchOrAttach();
      }
      if (!stopped) state = 'busy';
      ran = true;
      jobs += 1;
      browserJobs += 1;
      recordEvent('job_started', { jobNumber: jobs });
      const result = await executor(browser.context);
      waitingForOperator = false;
      lastError = null;
      recordEvent('job_succeeded', { jobNumber: jobs });
      return result;
    } catch (error) {
      lastError = { code: error.code || error.collectorStopReason || '', message: error.message };
      const reasons = String(error.collectorStopReason || '').split(',');
      const crashed = reasons.includes('browser_crashed') || error.code === 'browser_crashed' || error.code === 'BROWSER_CRASHED';
      waitingForOperator = !crashed && (error.stopsRun === true || reasons.some((reason) => OPERATOR_STOP_REASONS.has(reason)));
      recordEvent('job_failed', { code: lastError.code, waitingForOperator, crashed });
      if (!waitingForOperator) {
        await releaseBrowser().catch(() => { closing = Promise.resolve(); });
      }
      throw error;
    } finally {
      if (browser?.borrowed) await releaseBrowser().catch(() => { closing = Promise.resolve(); });
      if (ran) lastJobAt = now();
      state = stopped ? 'draining' : pause ? 'paused' : browser ? 'idle' : 'stopped';
      armIdleStop();
      if (keepWarm && !browser && !pause && !stopped) {
        setImmediate(() => { void ensureReady(); });
      }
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
      recordEvent('operator_paused');
    },
    resume() {
      if (!pause) return;
      const { open } = pause;
      pause = null;
      if (state === 'paused') state = browser ? 'idle' : 'stopped';
      recordEvent('operator_resumed', { state });
      if (!active) {
        armIdleStop();
        if (keepWarm && !browser && !stopped) setImmediate(() => { void ensureReady(); });
      }
      open();
    },
    ensureReady,
    keepWarm: Boolean(keepWarm),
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
        ...(events.length ? { recentEvents: events.slice(-25) } : {}),
      };
    },
    profileBusy,
    async close() {
      stopped = true;
      host.resume();
      if (warming) {
        await warming.catch(() => {});
      }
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
    let result;
    try {
      result = await capture(context, page, listing, { taskCapture: true }, {
        safeGoto: async (...args) => {
          activePage = await safeGoto(...args);
          return activePage;
        },
      });
    } catch (error) {
      // what the browser was showing when the capture gave up, so a deleted listing can be
      // told from a page that did not load (see projectTaskFailure)
      if (!error.evidence) error.evidence = await failureEvidence(activePage);
      throw error;
    }
    activePage = result.page || activePage;
    // A capture now reads the listing before the page has finished loading: give the main
    // photo a moment to paint so the screenshot is not blank.
    await Promise.resolve(activePage.waitForFunction?.(() => Array.from(document.images)
      .some((img) => img.getBoundingClientRect().width >= 200 && img.complete && img.naturalWidth > 0),
    undefined, { timeout: 800, polling: 50 })).catch(() => {});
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

// The page a failed resolve ended on: its address, title and a small JPEG. Never throws.
async function failureEvidence(page) {
  if (!page || page.isClosed?.()) return null;
  const finalUrl = (() => { try { return String(page.url() || ''); } catch { return ''; } })();
  const pageTitle = await Promise.resolve(page.title?.()).catch(() => '');
  const shot = await Promise.resolve(page.screenshot?.({ type: 'jpeg', quality: 40, timeout: 5_000 })).catch(() => null);
  return {
    finalUrl: finalUrl.slice(0, 2048),
    pageTitle: String(pageTitle || '').slice(0, 300),
    ...(shot && { screenshot: { contentType: 'image/jpeg', data: shot.toString('base64') } }),
  };
}

module.exports = { createMarketplaceBrowserHost, resolveListing, failureEvidence };
