const { createHash } = require('node:crypto');
const { hostname } = require('node:os');
const path = require('node:path');

function browserProfileId(profileDir) {
  return createHash('sha256').update(JSON.stringify([hostname(), path.resolve(profileDir)])).digest('hex');
}

function previousLocalBrowserProfileId(workerId, profilesRoot) {
  const profileName = String(workerId || '').match(/^live-view:([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})$/)?.[1];
  return profileName ? browserProfileId(path.join(profilesRoot, profileName)) : null;
}

module.exports = { browserProfileId, previousLocalBrowserProfileId };
