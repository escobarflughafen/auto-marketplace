'use strict';

// Operator pause gate for browser workers (live view "Take control").
//
// Freezing a worker process (SIGSTOP) also freezes the browser: Playwright holds every new
// tab and cross-origin frame (e.g. Google reCAPTCHA) until its driver approves it, so the
// operator saw half-working pages. Instead the worker keeps running and simply waits before
// its next automation step while a pause file exists for its pid:
//
//   <live-view dir>/pause-<pid>.json   written by the server: { holder, since, expiresAt }
//   <live-view dir>/paused-<pid>.json  written here once the worker is actually waiting
//
// The gate wraps Playwright's action methods (navigation, clicks, typing, scrolling,
// reading the page, waits). When nothing is paused a wrapped call costs one boolean check.
// A pause file whose expiresAt has passed is ignored, so a crashed server can never leave
// a worker waiting forever.

const fs = require('node:fs');
const path = require('node:path');

const GATED = {
  'page.js:Page': ['goto', 'reload', 'goBack', 'goForward', 'click', 'dblclick', 'fill', 'type', 'press', 'hover', 'check', 'uncheck',
    'selectOption', 'tap', 'focus', 'evaluate', 'evaluateHandle', '$eval', '$$eval', '$', '$$', 'waitForSelector', 'waitForTimeout',
    'waitForLoadState', 'waitForURL', 'waitForFunction', 'screenshot', 'content', 'setContent', 'title', 'innerText', 'textContent',
    'getAttribute', 'isVisible', 'bringToFront'],
  'frame.js:Frame': ['goto', 'click', 'dblclick', 'fill', 'type', 'press', 'hover', 'check', 'selectOption', 'evaluate', 'evaluateHandle',
    '$eval', '$$eval', '$', '$$', 'waitForSelector', 'waitForTimeout', 'waitForLoadState', 'waitForFunction', 'content', 'title',
    'innerText', 'textContent', 'getAttribute', 'isVisible'],
  'locator.js:Locator': ['click', 'dblclick', 'fill', 'type', 'pressSequentially', 'press', 'hover', 'check', 'uncheck', 'selectOption',
    'tap', 'focus', 'textContent', 'innerText', 'innerHTML', 'inputValue', 'getAttribute', 'count', 'all', 'allTextContents',
    'allInnerTexts', 'evaluate', 'evaluateAll', 'isVisible', 'isHidden', 'waitFor', 'scrollIntoViewIfNeeded', 'screenshot', 'boundingBox'],
  'elementHandle.js:ElementHandle': ['click', 'dblclick', 'fill', 'type', 'press', 'hover', 'textContent', 'innerText', 'innerHTML',
    'getAttribute', 'evaluate', '$', '$$', '$eval', '$$eval', 'boundingBox', 'screenshot', 'scrollIntoViewIfNeeded', 'isVisible'],
  'input.js:Mouse': ['move', 'down', 'up', 'click', 'dblclick', 'wheel'],
  'input.js:Keyboard': ['press', 'type', 'down', 'up', 'insertText'],
  'browserContext.js:BrowserContext': ['newPage'],
};

function liveViewDir(env = process.env, cwd = process.cwd()) {
  return path.resolve(cwd, env.MARKETPLACE_LIVE_VIEW_DIR || path.join('artifacts', 'live-view'));
}
const pauseFile = (dir, pid) => path.join(dir, `pause-${pid}.json`);
const pausedFile = (dir, pid) => path.join(dir, `paused-${pid}.json`);

function readPause(file, now = Date.now()) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.expiresAt && Date.parse(data.expiresAt) < now) return null; // stale: server gone or lease lapsed
    return data;
  } catch {
    return null;
  }
}

function createPauseGate({ dir, pid = process.pid, pollMs = 300, log = () => {} } = {}) {
  let paused = false;
  let waiters = [];
  let waitingSince = 0;
  const check = () => {
    const next = Boolean(readPause(pauseFile(dir, pid)));
    if (next === paused) return;
    paused = next;
    if (!paused) {
      const resume = waiters; waiters = [];
      try { fs.rmSync(pausedFile(dir, pid), { force: true }); } catch {}
      if (waitingSince) log(`operator_pause_resumed waited_seconds=${Math.round((Date.now() - waitingSince) / 1000)}`);
      waitingSince = 0;
      for (const resolve of resume) resolve();
    }
  };
  const timer = setInterval(check, pollMs);
  timer.unref?.();
  check();

  function wait(step) {
    if (!paused) return null;
    if (!waitingSince) {
      waitingSince = Date.now();
      log(`operator_pause_waiting before=${step}`);
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(pausedFile(dir, pid), JSON.stringify({ pid, since: new Date(waitingSince).toISOString(), before: step }));
      } catch {}
    }
    return new Promise((resolve) => waiters.push(resolve));
  }

  return { wait, isPaused: () => paused, check, stop: () => clearInterval(timer) };
}

function wrapPrototype(proto, names, label, gate) {
  for (const name of names) {
    const original = proto[name];
    if (typeof original !== 'function' || original.__operatorGated) continue;
    const wrapped = function gatedPlaywrightCall(...args) {
      const waiting = gate.wait(`${label}.${name}`);
      return waiting ? waiting.then(() => original.apply(this, args)) : original.apply(this, args);
    };
    wrapped.__operatorGated = true;
    proto[name] = wrapped;
  }
}

let installed = null;

// Called by browser workers right before they launch Chromium (see buildChromiumLaunchOptions).
function installOperatorPauseGate(env = process.env, options = {}) {
  if (installed) return installed;
  const { liveViewEnabled } = require('./marketplace-live-view');
  if (!liveViewEnabled(env)) return null;
  const base = path.dirname(require.resolve('playwright-core/package.json'));
  const gate = createPauseGate({
    dir: liveViewDir(env),
    log: options.log || ((line) => process.stdout.write(`[${new Date().toISOString()}] ${line}\n`)),
  });
  for (const [key, names] of Object.entries(GATED)) {
    const [file, className] = key.split(':');
    const cls = require(path.join(base, 'lib', 'client', file))[className];
    if (cls?.prototype) wrapPrototype(cls.prototype, names, className.toLowerCase(), gate);
  }
  installed = gate;
  return gate;
}

module.exports = {
  createPauseGate,
  installOperatorPauseGate,
  liveViewDir,
  pauseFile,
  pausedFile,
  readPause,
  wrapPrototype,
};
