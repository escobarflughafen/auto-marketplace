const fs = require('node:fs');
const path = require('node:path');
const { hostname } = require('node:os');
const { browserProfileId } = require('./marketplace-task-profile');
const { profileInUseError } = require('./chromium-profile-availability');
const { installOperatorPauseGate } = require('./marketplace-operator-pause');

function paths(dir, profile) {
  const key = browserProfileId(profile);
  return { available: path.join(dir, `handoff-${key}.json`), attached: path.join(dir, `attachment-${key}.json`) };
}

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function browserIdentity(profile) {
  try {
    const lock = fs.readlinkSync(path.join(profile, 'SingletonLock'));
    const match = /^(.*)-(\d+)$/.exec(lock);
    if (!match || match[1] !== hostname()) return null;
    const pid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2 ** 31 - 1) return null;
    process.kill(pid, 0);
    const [portText, endpoint] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n');
    const port = Number(portText);
    if (!/^\d{1,5}$/.test(portText) || port < 1 || port > 65535 || !/^\/devtools\/browser\/[a-f0-9-]+$/i.test(endpoint)) return null;
    return { lock, endpoint, port };
  } catch {
    return null;
  }
}

function sameBrowser(left, right) {
  return Boolean(left && right && left.lock === right.lock && left.endpoint === right.endpoint && left.port === right.port);
}

function offerBrowser(dir, profile, heartbeatFile, offeredAt = Date.now()) {
  const identity = browserIdentity(profile);
  if (!identity) return false;
  const { available } = paths(dir, profile);
  fs.mkdirSync(dir, { recursive: true });
  // The heartbeat is a dashboard-managed file, never a job parameter.
  fs.writeFileSync(`${available}.tmp`, JSON.stringify({ ...identity, heartbeatFile, offeredAt }), { mode: 0o600 });
  fs.renameSync(`${available}.tmp`, available);
  return true;
}

function reserveBrowser(dir, profile) {
  fs.rmSync(paths(dir, profile).available, { force: true });
}

function currentAttachment(dir, profile) {
  const { attached } = paths(dir, profile);
  const record = read(attached);
  const pid = record?.pid;
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2 ** 31 - 1) return null;
  try {
    process.kill(pid, 0);
    return record;
  } catch (error) {
    if (error.code === 'ESRCH') {
      fs.rmSync(attached, { force: true });
      return null;
    }
    return record;
  }
}

function offeredBrowser(dir, profile) {
  const record = read(paths(dir, profile).available);
  return record && sameBrowser(record, browserIdentity(profile)) ? record : null;
}

async function attachOfferedBrowser(dir, profile, {
  connect = (endpoint) => require('playwright').chromium.connectOverCDP(endpoint, { timeout: 5000 }),
  installPause = installOperatorPauseGate,
} = {}) {
  const offered = offeredBrowser(dir, profile);
  if (!offered) return null;
  const { attached } = paths(dir, profile);
  currentAttachment(dir, profile); // discard records from workers that exited
  try {
    fs.writeFileSync(attached, JSON.stringify({ pid: process.pid, ...offered }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') throw profileInUseError(error);
    throw error;
  }

  let remote;
  let heartbeat;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    try {
      await remote?.close(); // CDP client disconnect, the original owner keeps Chromium
    } finally {
      fs.rmSync(attached, { force: true });
    }
  };
  try {
    // Publish the attachment first so Take control can gate this worker. Recheck after
    // publishing so a concurrent Take control can revoke an attachment before it starts.
    if (!sameBrowser(offered, offeredBrowser(dir, profile))) throw profileInUseError();
    installPause();
    remote = await connect(`ws://127.0.0.1:${offered.port}${offered.endpoint}`);
    const context = remote.contexts()[0];
    if (!context) throw profileInUseError();
    function keepAlive() {
      try {
        const time = new Date();
        fs.utimesSync(offered.heartbeatFile, time, time);
      } catch { /* owner is closing */ }
    }
    keepAlive();
    heartbeat = setInterval(keepAlive, 15_000);
    heartbeat.unref();
    return { context, close, borrowed: true };
  } catch (error) {
    await close().catch(() => {});
    throw profileInUseError(error);
  }
}

module.exports = { attachOfferedBrowser, currentAttachment, offeredBrowser, offerBrowser, reserveBrowser };
