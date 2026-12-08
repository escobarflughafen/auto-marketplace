// One list of workers for the Workers page. A worker is one name (worker id), whoever started
// it: the ones started from this page (managed here: start, end, output) and the ones that run
// on their own (a worker container, another machine: drain, resume, shut down). Both kinds
// register with the dashboard the same way, so a managed worker that is up shows its session
// (state, tasks, browsers, pacing) like any other; one that is down still shows its record.

const isOnline = (session) => Boolean(session)
  && !session.endedAt && session.livenessState !== 'offline' && session.displayState !== 'offline';

// sessions: one per worker id (the newest/online one, with pastSessions), as the page groups them
// localWorkers: records from /api/local-workers
// -> [{ workerId, session, local, managed, online, state, ... }], online ones first
export function mergeWorkerRoster(sessions = [], localWorkers = []) {
  const byId = new Map();
  for (const session of sessions) {
    const workerId = session.workerId || session.sessionId;
    byId.set(workerId, { workerId, session, local: null });
  }
  for (const local of localWorkers) {
    const entry = byId.get(local.id) || { workerId: local.id, session: null, local: null };
    entry.local = local;
    byId.set(local.id, entry);
  }
  const entries = [...byId.values()].map((entry) => {
    const online = isOnline(entry.session);
    return { ...entry, managed: Boolean(entry.local), online, state: rosterState(entry, online) };
  });
  const rank = (entry) => (entry.online ? 0 : entry.local?.running ? 1 : 2);
  return entries.sort((a, b) => rank(a) - rank(b) || a.workerId.localeCompare(b.workerId));
}

// The worker's state in one word. A registered worker reports its own (sessionState); a
// managed one that has not registered yet, or has stopped, is described from its process.
export function rosterState(entry, online = isOnline(entry.session), sessionState = null) {
  const local = entry.local;
  if (local?.stopping) return 'ending';
  if (online) return sessionState ? sessionState(entry.session) : 'standby';
  if (local?.running) return 'starting';
  if (local?.exited) return 'exited';
  if (local) return 'ended';
  return 'offline';
}

// Local: started from this page, as a process of this server (start, end, output here).
// Remote: runs on its own, as a worker container or on another machine (installed there).
export function rosterType(entry) {
  if (entry.managed || entry.session?.sourceId === 'local-dashboard') return 'Local';
  return 'Remote';
}

// The browser profiles it uses: its live browsers when registered, else what it was started with.
export function rosterProfiles(entry) {
  const hosts = Array.isArray(entry.session?.hosts) && entry.online ? entry.session.hosts : [];
  // a profile in this server's folder comes back named; another machine's shows a short id
  if (hosts.length) return [...new Set(hosts.map((host) => host.profileName || (host.profileId ? `profile ${String(host.profileId).slice(0, 8)}` : host.site)).filter(Boolean))];
  const local = entry.local;
  if (!local) return [];
  const pinned = [local.goofishProfile, local.facebookProfile].filter(Boolean);
  return pinned.length ? pinned : ['shared pool'];
}

// The controls a worker offers: what the dashboard can ask any registered worker (drain,
// resume, stop), plus starting, removing and reading the output of ones started here.
// Stop ends a managed worker's process; it asks any other worker to shut down.
export function rosterActions(entry, { canWrite = false, canStartHere = false } = {}) {
  if (!canWrite) return [];
  const actions = [];
  const local = entry.local;
  if (entry.online) {
    actions.push('drain');
    if (entry.session?.capabilities?.resumeControl) actions.push('resume');
  }
  if (local?.running) actions.push('stop');
  else if (entry.online) actions.push('stop');
  if (local && !local.running) {
    if (canStartHere) actions.push('start');
    actions.push('remove');
  }
  if (local) actions.push('output');
  return actions;
}
