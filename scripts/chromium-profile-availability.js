const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function chromiumProfileInUse(profileDir, {
  hostname = os.hostname(),
  readLink = fs.readlinkSync,
  checkPid = process.kill,
} = {}) {
  try {
    // Chrome owns this lock. An absent lock or a dead local PID can be
    // handled by Chrome itself when it starts.
    const lock = readLink(path.join(profileDir, 'SingletonLock'));
    const match = /^(.*)-(\d+)$/.exec(lock);
    if (!match || match[1] !== hostname) return true;
    const pid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2 ** 31 - 1) return true;
    try {
      checkPid(pid, 0);
      return true;
    } catch (error) {
      return error.code !== 'ESRCH';
    }
  } catch (error) {
    return !['ENOENT', 'ENOTDIR'].includes(error.code);
  }
}

// Who holds the profile, when Chrome's lock names another machine. Chrome on
// this machine refuses such a profile, and only that machine can clean it up,
// so a lock left behind by a container that no longer exists stays forever.
function foreignProfileLock(profileDir, {
  hostname = os.hostname(),
  readLink = fs.readlinkSync,
} = {}) {
  try {
    const lock = readLink(path.join(profileDir, 'SingletonLock'));
    const match = /^(.*)-(\d+)$/.exec(lock);
    if (match && match[1] === hostname) return null;
    return { lock, hostname: match ? match[1] : lock, pid: match ? Number(match[2]) : null };
  } catch {
    return null;
  }
}

function foreignLockWarning(profileDir, owner) {
  return `remote_worker_profile_locked_by_other_host profile=${profileDir} lockHost=${owner.hostname} lockPid=${owner.pid ?? '?'} thisHost=${os.hostname()} `
    + '- tasks for this profile wait until it is free. If that machine or container is gone, close every browser using this profile '
    + `and delete ${path.join(profileDir, 'SingletonLock')}.`;
}

function profileInUseError(cause) {
  return Object.assign(new Error('This Chrome profile is open in another browser. Waiting for it to become available.', { cause }),
    { code: 'CHROME_PROFILE_BUSY' });
}

function isProfileLaunchConflict(error) {
  return /ProcessSingleton|SingletonLock|profile[^\n]*(?:locked|already in use)/i.test(error?.message || '');
}

module.exports = { chromiumProfileInUse, foreignLockWarning, foreignProfileLock, isProfileLaunchConflict, profileInUseError };
