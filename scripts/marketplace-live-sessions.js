'use strict';

// Session saver for the Live browser view: keep a signed-in browser session (cookies and
// site storage, Playwright "storage state") under a name, and put it back into a running
// browser later (after Facebook logs the profile out, or into another profile).
//
// A saved session works like a password for that account. Files go to
// secrets/sessions/<name>.json with owner-only permissions, are never sent to the dashboard
// (the API only returns a name, date and whether Facebook was signed in), and secrets/ is
// ignored by git.

const fs = require('node:fs');
const path = require('node:path');

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function summarizeState(state) {
  const cookies = Array.isArray(state?.cookies) ? state.cookies : [];
  const now = Date.now() / 1000;
  const active = (c) => Boolean(c?.value) && (c.expires === -1 || c.expires > now);
  const fb = cookies.filter((c) => /(^|\.)facebook\.com$/.test(String(c.domain || '').replace(/^\./, '')));
  const cUser = fb.find((c) => c.name === 'c_user' && c.value);
  const gf = cookies.filter((c) => /(^|\.)(goofish|taobao)\.com$/.test(String(c.domain || '').replace(/^\./, '')));
  const gfAuth = gf.find((c) => ['unb', 'cookie2', '_nk_', 'tracknick'].includes(c.name) && active(c));
  return {
    cookieCount: cookies.length,
    domains: [...new Set(cookies.map((c) => String(c.domain || '').replace(/^\./, '')))].sort().slice(0, 30),
    origins: (state?.origins || []).length,
    facebookLoggedIn: Boolean(cUser && (cUser.expires === -1 || cUser.expires > now)),
    facebookSessionExpires: cUser && cUser.expires > 0 ? new Date(cUser.expires * 1000).toISOString() : null,
    goofishLoggedIn: Boolean(gfAuth),
  };
}

function createSessionStore({ rootDir, log = () => {} }) {
  const dir = path.join(rootDir, 'secrets', 'sessions');
  const file = (name) => path.join(dir, `${name}.json`);
  const metaFile = (name) => path.join(dir, `${name}.meta.json`);
  const checkName = (name) => {
    if (!SAFE_NAME.test(String(name || ''))) throw Object.assign(new Error('Session names use letters, digits, . _ - (up to 64)'), { status: 400 });
    return String(name);
  };

  async function withContext(browser, fn) {
    const { chromium } = require('playwright');
    const remote = await chromium.connectOverCDP(`http://127.0.0.1:${browser.port}`, { timeout: 10000 });
    try {
      const context = remote.contexts()[0];
      if (!context) throw new Error('The browser has no open context');
      return await fn(context);
    } finally {
      await remote.close().catch(() => {}); // over CDP this only disconnects
    }
  }

  async function status(browser) {
    return withContext(browser, async (context) => summarizeState(await context.storageState()));
  }

  async function save(browser, rawName) {
    const name = checkName(rawName);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(rootDir, 'secrets'), 0o700);
    const state = await withContext(browser, (context) => context.storageState());
    const meta = { name, savedAt: new Date().toISOString(), fromBrowser: browser.id, ...summarizeState(state) };
    fs.writeFileSync(file(name), JSON.stringify(state), { mode: 0o600 });
    fs.chmodSync(file(name), 0o600);
    fs.writeFileSync(metaFile(name), JSON.stringify(meta, null, 2), { mode: 0o600 });
    log(`live_view_session_saved name=${name} browser=${browser.id} facebook_logged_in=${meta.facebookLoggedIn} cookies=${meta.cookieCount}`);
    return meta;
  }

  function list() {
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.meta.json')).map((f) => f.slice(0, -'.meta.json'.length)); } catch {}
    return names.filter((n) => SAFE_NAME.test(n)).map((n) => { try { return JSON.parse(fs.readFileSync(metaFile(n), 'utf8')); } catch { return null; } })
      .filter(Boolean).sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  async function restore(browser, rawName) {
    const name = checkName(rawName);
    let state;
    try { state = JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch { throw Object.assign(new Error('No saved session with that name'), { status: 404 }); }
    const now = Date.now() / 1000;
    const cookies = (state.cookies || []).filter((c) => c.expires === -1 || c.expires > now);
    await withContext(browser, async (context) => {
      await context.addCookies(cookies);
      // site storage can only be written into an open page of the same origin
      for (const page of context.pages()) {
        let origin = '';
        try { origin = new URL(page.url()).origin; } catch { continue; }
        const saved = (state.origins || []).find((o) => o.origin === origin);
        if (saved?.localStorage?.length) {
          await page.evaluate((items) => { for (const { name: k, value } of items) localStorage.setItem(k, value); }, saved.localStorage).catch(() => {});
        }
      }
    });
    log(`live_view_session_restored name=${name} browser=${browser.id} cookies=${cookies.length}`);
    return { name, restoredCookies: cookies.length, skippedExpired: (state.cookies || []).length - cookies.length, ...summarizeState({ ...state, cookies }) };
  }

  function remove(rawName) {
    const name = checkName(rawName);
    const existed = fs.existsSync(file(name));
    fs.rmSync(file(name), { force: true });
    fs.rmSync(metaFile(name), { force: true });
    if (existed) log(`live_view_session_deleted name=${name}`);
    return existed;
  }

  return { status, save, list, restore, remove };
}

module.exports = { createSessionStore, summarizeState };
