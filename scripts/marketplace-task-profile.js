const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { hostname } = require('node:os');
const path = require('node:path');

function browserProfileId(profileDir) {
  return createHash('sha256').update(JSON.stringify([hostname(), path.resolve(profileDir)])).digest('hex');
}

function previousLocalBrowserProfileId(workerId, profilesRoot) {
  const profileName = String(workerId || '').match(/^live-view:([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})$/)?.[1];
  return profileName ? browserProfileId(path.join(profilesRoot, profileName)) : null;
}

function inferProfileSite(name, dirPath) {
  if (dirPath) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dirPath, '.profile-meta.json'), 'utf8'));
      if (raw?.site === 'goofish' || raw?.site === 'facebook' || raw?.site === 'any') return raw.site;
    } catch {}
  }
  const text = String(name || '');
  if (/(?:^|[-_\s.])(facebook|fb)(?:$|[-_\s.])/i.test(text)) return 'facebook';
  if (/(?:^|[-_\s.])(goofish|xianyu)(?:$|[-_\s.])/i.test(text)) return 'goofish';
  return 'goofish';
}

module.exports = { browserProfileId, inferProfileSite, previousLocalBrowserProfileId };
