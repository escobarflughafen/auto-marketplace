'use strict';

// Local workers: task workers (scripts/remote-worker-runtime.js) that the dashboard starts
// and ends on its own machine, from the Workers page. Each one is an ordinary worker that
// registers with this server's worker API, so it shows up and takes tasks like any other.
//
// The workers run in their own process group (they outlive a dashboard restart) and are
// tracked through artifacts/local-workers/<id>.json; their output goes to <id>.log next to it.
// The worker token reaches them in the environment, never on the command line.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STOP_GRACE_MS = 20_000;

function httpError(status, message) {
  return Object.assign(new Error(message), { statusCode: status });
}

function createLocalWorkers({
  rootDir = process.cwd(),
  hostUrl,
  workerToken,
  profileInUse = () => null,
  log = () => {},
  spawnImpl = spawn,
  env = process.env,
  nodePath = process.execPath,
  stopGraceMs = STOP_GRACE_MS,
}) {
  const dir = path.join(rootDir, 'artifacts', 'local-workers');
  const profilesDir = path.join(rootDir, 'profiles');
  const runtime = path.join(rootDir, 'scripts', 'remote-worker-runtime.js');
  const stateFile = (id) => path.join(dir, `${id}.json`);
  const stopTimers = new Map();

  function alive(pid, id = '') {
    try { process.kill(pid, 0); } catch (error) { return error.code === 'EPERM'; }
    // A reused pid (especially after a container restart) may belong to a different worker:
    // verify both the runtime script and the exact --worker-id argument where /proc exists.
    try {
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (!args.some((arg) => arg.includes('remote-worker-runtime.js'))) return false;
      if (id) {
        const flagIndex = args.indexOf('--worker-id');
        if (flagIndex < 0 || args[flagIndex + 1] !== id) return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  function readState(id) {
    try { return JSON.parse(fs.readFileSync(stateFile(id), 'utf8')); } catch { return null; }
  }

  function tail(file, bytes = 4000) {
    try {
      const size = fs.statSync(file).size;
      const fd = fs.openSync(file, 'r');
      try {
        const length = Math.min(size, bytes);
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, size - length);
        return buffer.toString('utf8').split('\n').slice(length < size ? 1 : 0).join('\n');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return '';
    }
  }

  function profiles() {
    try {
      return fs.readdirSync(profilesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && SAFE_NAME.test(entry.name))
        .map((entry) => entry.name).sort();
    } catch {
      return [];
    }
  }

  function list() {
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)); } catch {}
    const workers = [];
    for (const id of names.filter((name) => SAFE_NAME.test(name))) {
      const state = readState(id);
      if (!state) continue;
      const running = Number.isInteger(state.pid) && alive(state.pid, id);
      workers.push({
        id,
        pid: state.pid,
        running,
        stopping: running && stopTimers.has(id),
        startedAt: state.startedAt,
        stoppedAt: state.stoppedAt || null,
        // gone without being ended from here: it crashed, or the container restarted under it
        exited: !running && !state.stoppedAt,
        goofishProfile: state.goofishProfile || '',
        facebookProfile: state.facebookProfile || '',
        poolMode: Boolean(state.poolMode || (!state.goofishProfile && !state.facebookProfile)),
      });
    }
    return workers.sort((a, b) => Number(b.running) - Number(a.running) || String(b.startedAt).localeCompare(String(a.startedAt)));
  }

  function nextId() {
    const taken = new Set(list().map((worker) => worker.id));
    for (let n = 1; n < 1000; n += 1) {
      const id = `local-worker-${String(n).padStart(2, '0')}`;
      if (!taken.has(id)) return id;
    }
    return `local-worker-${Date.now().toString(36)}`;
  }

  function checkProfile(name, running, heldElsewhere) {
    if (!name) return '';
    if (!SAFE_NAME.test(String(name))) throw httpError(400, 'Profile names use letters, digits, . _ - (up to 64).');
    const dirPath = path.join(profilesDir, String(name));
    const other = running.find((worker) => worker.goofishProfile === name || worker.facebookProfile === name);
    if (other) throw httpError(409, `Local worker ${other.id} already uses the profile ${name}.`);
    if (heldElsewhere.has(name)) throw httpError(409, `Worker ${heldElsewhere.get(name)} already uses the profile ${name}.`);
    const runningPool = running.find((worker) => worker.poolMode);
    if (runningPool) throw httpError(409, `Local worker ${runningPool.id} is running in shared pool mode. End it before starting a worker pinned to ${name}.`);
    const holder = profileInUse(dirPath);
    if (holder) throw httpError(409, `A browser opened from the Live browser page is using the profile ${name} (${holder.id}). Close it there first.`);
    return dirPath;
  }

  // heldElsewhere: profile name -> worker id, for browsers other registered workers have open
  // on these same profiles (a worker container sharing this profiles folder, say)
  function start({ workerId = '', goofishProfile = '', facebookProfile = '' } = {}, { heldElsewhere = new Map() } = {}) {
    const token = String(workerToken() || '').trim();
    if (!token) throw httpError(409, 'Local workers need a worker token. Start the dashboard with MARKETPLACE_REMOTE_WORKER_TOKEN set.');
    const id = String(workerId || '').trim() || nextId();
    if (!SAFE_NAME.test(id)) throw httpError(400, 'Worker names use letters, digits, . _ - (up to 64).');
    if (goofishProfile && goofishProfile === facebookProfile) throw httpError(400, 'Use a different profile for each site.');
    const poolMode = !goofishProfile && !facebookProfile;
    const running = list().filter((worker) => worker.running);
    if (running.some((worker) => worker.id === id)) throw httpError(409, `${id} is already running.`);
    if (poolMode) {
      const runningPool = running.find((worker) => worker.poolMode);
      if (runningPool) throw httpError(409, `Local worker ${runningPool.id} is already running in shared pool mode. Only one pool worker can run at a time.`);
    }
    const goofishDir = checkProfile(goofishProfile, running, heldElsewhere);
    const facebookDir = checkProfile(facebookProfile, running, heldElsewhere);
    const excludedProfiles = poolMode
      ? [...new Set([
        ...running.flatMap((worker) => [worker.goofishProfile, worker.facebookProfile]).filter(Boolean),
        ...[...heldElsewhere.keys()].filter((name) => SAFE_NAME.test(name)),
        ...profiles().filter((name) => Boolean(profileInUse(path.join(profilesDir, name)))),
      ])].sort()
      : [];

    fs.mkdirSync(dir, { recursive: true });
    if (poolMode) fs.mkdirSync(profilesDir, { recursive: true });
    const workDir = path.join(rootDir, 'artifacts', 'remote-workers', id);
    fs.mkdirSync(workDir, { recursive: true });
    const logFile = path.join(dir, `${id}.log`);
    const out = fs.openSync(logFile, 'a');
    fs.writeSync(out, `\n[${new Date().toISOString()}] started from the dashboard\n`);
    const args = [
      runtime,
      '--host-url', hostUrl(),
      '--local-db', path.join(workDir, 'worker.db'),
      '--worker-id', id,
      '--worker-type', 'worker_endpoint', '--strategy', 'endpoint', '--source-id', 'local-dashboard',
      '--events-file', path.join(workDir, 'emissions.ndjson'),
      ...(poolMode ? ['--profiles-dir', profilesDir] : []),
      ...(excludedProfiles.length ? ['--exclude-profiles', excludedProfiles.join(',')] : []),
    ];
    const childEnv = { ...env, MARKETPLACE_REMOTE_WORKER_TOKEN: token };
    delete childEnv.MARKETPLACE_WORKER_TOKEN;
    delete childEnv.MARKETPLACE_ADMIN_TOKEN;
    delete childEnv.MARKETPLACE_READONLY_TOKEN;
    delete childEnv.REMOTE_WORKER_GOOFISH_PROFILE;
    delete childEnv.REMOTE_WORKER_FACEBOOK_PROFILE;
    delete childEnv.REMOTE_WORKER_PROFILES_DIR;
    delete childEnv.REMOTE_WORKER_EXCLUDE_PROFILES;
    if (poolMode) childEnv.REMOTE_WORKER_PROFILES_DIR = profilesDir;
    if (excludedProfiles.length) childEnv.REMOTE_WORKER_EXCLUDE_PROFILES = excludedProfiles.join(',');
    if (goofishDir) childEnv.REMOTE_WORKER_GOOFISH_PROFILE = goofishDir;
    if (facebookDir) childEnv.REMOTE_WORKER_FACEBOOK_PROFILE = facebookDir;
    let child;
    try {
      child = spawnImpl(nodePath, args, { cwd: rootDir, env: childEnv, detached: true, stdio: ['ignore', out, out] });
    } finally {
      fs.closeSync(out);
    }
    child.unref?.();
    const state = { id, pid: child.pid, startedAt: new Date().toISOString(), goofishProfile, facebookProfile, poolMode };
    fs.writeFileSync(stateFile(id), JSON.stringify(state, null, 2));
    log(`local_worker_started id=${id} pid=${child.pid} mode=${poolMode ? 'pool' : 'pinned'} goofish=${goofishProfile || '-'} facebook=${facebookProfile || '-'}`);
    return { ...state, running: true, stopping: false };
  }

  function signal(pid, name) {
    try { process.kill(-pid, name); return true; } catch {}
    try { process.kill(pid, name); return true; } catch { return false; }
  }

  // End a worker: SIGTERM lets it hand back its task and close its browsers; one that has not
  // gone after the grace period is killed.
  function stop(rawId) {
    const id = String(rawId || '');
    if (!SAFE_NAME.test(id)) throw httpError(400, 'Unknown worker.');
    const state = readState(id);
    if (!state) throw httpError(404, 'No local worker with that name.');
    if (!Number.isInteger(state.pid) || !alive(state.pid, id)) {
      fs.writeFileSync(stateFile(id), JSON.stringify({ ...state, stoppedAt: state.stoppedAt || new Date().toISOString() }, null, 2));
      return { id, running: false, stopping: false };
    }
    if (!stopTimers.has(id)) {
      signal(state.pid, 'SIGTERM');
      const timer = setTimeout(() => {
        stopTimers.delete(id);
        if (alive(state.pid, id)) {
          signal(state.pid, 'SIGKILL');
          log(`local_worker_killed id=${id} pid=${state.pid}`);
        }
      }, stopGraceMs);
      timer.unref?.();
      stopTimers.set(id, timer);
      fs.writeFileSync(stateFile(id), JSON.stringify({ ...state, stoppedAt: new Date().toISOString() }, null, 2));
      log(`local_worker_stopping id=${id} pid=${state.pid}`);
    }
    return { id, running: true, stopping: true };
  }

  // Forget an ended worker (its log stays until the next start under the same name).
  function remove(rawId) {
    const id = String(rawId || '');
    if (!SAFE_NAME.test(id)) throw httpError(400, 'Unknown worker.');
    const state = readState(id);
    if (!state) return false;
    if (Number.isInteger(state.pid) && alive(state.pid, id)) throw httpError(409, 'End the worker before removing it.');
    fs.rmSync(stateFile(id), { force: true });
    return true;
  }

  function logOf(rawId) {
    const id = String(rawId || '');
    if (!SAFE_NAME.test(id) || !readState(id)) throw httpError(404, 'No local worker with that name.');
    return tail(path.join(dir, `${id}.log`));
  }

  function close() {
    for (const timer of stopTimers.values()) clearTimeout(timer);
    stopTimers.clear();
  }

  return {
    enabled: () => Boolean(String(workerToken() || '').trim()),
    profiles, list, start, stop, remove, log: logOf, close,
  };
}

// The HTTP side: /api/local-workers (GET list, POST start), /:id/stop, /:id/remove, /:id/log.
// heldProfiles(ownIds): async, profile name -> worker id for the browsers of registered workers
// other than the ones started here (ownIds).
function createLocalWorkersApi(workers, { readJson, writeJson, writeAuthError, heldProfiles = async () => new Map() }) {
  return async function handle(request, response, url, access) {
    const match = url.pathname.match(/^\/api\/local-workers(?:\/([^/]+)\/(stop|remove|log))?$/);
    if (!match) return false;
    if (!access.role || (request.method !== 'GET' && !access.canWrite)) {
      writeAuthError(response, access);
      return true;
    }
    try {
      const [, rawId, action] = match;
      const id = rawId ? decodeURIComponent(rawId) : '';
      if (!action && request.method === 'GET') {
        writeJson(response, 200, { enabled: workers.enabled(), canWrite: access.canWrite, profiles: workers.profiles(), workers: workers.list() });
      } else if (!action && request.method === 'POST') {
        const body = await readJson(request, { maxBytes: 16 * 1024 });
        const heldElsewhere = await heldProfiles(new Set(workers.list().map((worker) => worker.id)));
        writeJson(response, 201, { worker: workers.start(body || {}, { heldElsewhere }) });
      } else if (action === 'stop' && request.method === 'POST') {
        writeJson(response, 202, { worker: workers.stop(id) });
      } else if (action === 'remove' && request.method === 'POST') {
        writeJson(response, 200, { removed: workers.remove(id) });
      } else if (action === 'log' && request.method === 'GET') {
        if (!access.canWrite) { writeAuthError(response, access); return true; }
        writeJson(response, 200, { log: workers.log(id) });
      } else {
        writeJson(response, 405, { error: 'Unsupported method for this endpoint.' });
      }
    } catch (error) {
      writeJson(response, error.statusCode || 500, { error: error.message });
    }
    return true;
  };
}

module.exports = { createLocalWorkers, createLocalWorkersApi };
