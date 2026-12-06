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

// Why a browser profile may not be renamed or deleted, or null when nothing still uses it:
// a local worker record pinned to it (ended ones count until removed from the list), a
// browser host a worker reported recently, or a live remote worker naming it. Host rows
// and worker sessions stay in the database after a worker goes away, so only active
// ones count; otherwise a profile any worker ever used could never be removed.
function profileReference({ name, profileId, localWorkers = [], activeHosts = [], remoteWorkers = [], now = Date.now(), seenWithinMs = 10 * 60_000 }) {
  const local = localWorkers.find((worker) => worker.goofishProfile === name || worker.facebookProfile === name);
  if (local) return `referenced by local worker ${local.id}${local.running ? '' : ' (ended; remove it from Local workers first)'}`;
  if (!profileId) return null;
  const host = activeHosts.find((entry) => entry.profileId === profileId);
  if (host) return `in use by worker ${host.workerId || host.sessionId}`;
  for (const worker of remoteWorkers) {
    if (worker.endedAt || !(Date.parse(worker.lastSeenAt) > now - seenWithinMs)) continue;
    const caps = worker.capabilities || {};
    const hostIds = Array.isArray(caps.hosts) ? caps.hosts.map((entry) => entry?.profileId) : [];
    if (caps.goofishProfileId === profileId || caps.facebookProfileId === profileId || hostIds.includes(profileId)) {
      return `in use by worker ${worker.workerId || worker.sessionId}`;
    }
  }
  return null;
}

module.exports = { browserProfileId, inferProfileSite, previousLocalBrowserProfileId, profileReference };
