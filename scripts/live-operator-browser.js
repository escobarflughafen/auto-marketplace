#!/usr/bin/env node
'use strict';

// A browser opened by a person from the Live browser page (no worker involved).
// Started and stopped by the dashboard server; exits on SIGTERM, or by itself after the
// server stops renewing it (see --idle-seconds), so a forgotten session gives the profile back.
//
//   node scripts/live-operator-browser.js --user-data-dir profiles/facebook-marketplace \
//     --url https://www.facebook.com/marketplace/ [--headed] [--heartbeat-file F --idle-seconds 600]

const fs = require('node:fs');
const path = require('node:path');
const { applyBrowserBootArg, isBrowserBootArg, launchWorkerBrowser } = require('./marketplace-browser-boot');

function usage() {
  return 'Usage: node scripts/live-operator-browser.js --user-data-dir DIR [--url URL] [--headless|--headed|--gui|--xvfb|--browser-mode MODE] [--xvfb-screen WxHxD] [--heartbeat-file FILE] [--idle-seconds N]';
}

function parseArgs(argv) {
  const options = { userDataDir: '', url: 'https://www.facebook.com/marketplace/', headless: true, heartbeatFile: '', idleSeconds: 600 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${arg} needs a value`); return v; };
    if (arg === '--user-data-dir') options.userDataDir = next();
    else if (arg === '--url') options.url = next();
    else if (isBrowserBootArg(arg)) i += applyBrowserBootArg(options, argv, i) - 1;
    else if (arg === '--heartbeat-file') options.heartbeatFile = next();
    else if (arg === '--idle-seconds') options.idleSeconds = Number.parseInt(next(), 10);
    else if (arg === '--help') { console.log(usage()); process.exit(0); }
    else throw new Error(`Unknown argument: ${arg}\n${usage()}`);
  }
  if (!options.userDataDir) throw new Error(`--user-data-dir is required\n${usage()}`);
  if (!/^https?:\/\//i.test(options.url)) throw new Error('--url must be http or https');
  return options;
}

const log = (line) => process.stdout.write(`[${new Date().toISOString()}] ${line}\n`);

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const userDataDir = path.resolve(options.userDataDir);
  // same boot as the workers, so pages look alike
  const browser = await launchWorkerBrowser({
    userDataDir,
    browserMode: options.browserMode,
    headless: options.headless,
    xvfbScreen: options.xvfbScreen,
    log,
  });
  const { context } = browser;
  let closing = false;
  const close = async (reason) => {
    if (closing) return;
    closing = true;
    log(`operator_browser_closing reason=${reason}`);
    await browser.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => close('sigterm'));
  process.on('SIGINT', () => close('sigint'));
  context.on('close', () => close('browser_closed'));

  const page = context.pages()[0] || await context.newPage();
  await page.goto(options.url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((error) => log(`operator_browser_goto_failed ${error.message}`));
  log(`operator_browser_ready profile=${userDataDir} url=${options.url}`);

  if (options.heartbeatFile && options.idleSeconds > 0) {
    // the server touches this file while someone is using the session
    setInterval(() => {
      let last = 0;
      try { last = fs.statSync(options.heartbeatFile).mtimeMs; } catch {}
      if (Date.now() - last > options.idleSeconds * 1000) close('idle');
    }, 15000).unref();
  }
  setInterval(() => {}, 1 << 30); // stay alive until closed
}

if (require.main === module) {
  main().catch((error) => { log(`operator_browser_failed ${error.message}`); process.exit(1); });
}

module.exports = { parseArgs };
