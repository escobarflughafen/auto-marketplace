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

function profileInUseError(cause) {
  return Object.assign(new Error('This Chrome profile is open in another browser. Waiting for it to become available.', { cause }),
    { code: 'CHROME_PROFILE_BUSY' });
}

function isProfileLaunchConflict(error) {
  return /ProcessSingleton|SingletonLock|profile[^\n]*(?:locked|already in use)/i.test(error?.message || '');
}

module.exports = { chromiumProfileInUse, isProfileLaunchConflict, profileInUseError };
