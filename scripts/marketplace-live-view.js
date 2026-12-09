'use strict';

// Live browser view: lets the dashboard watch and drive the headless Chromium of a
// locally running worker.
//
// How it works
// - Workers launch Chromium through buildChromiumLaunchOptions(); with
//   MARKETPLACE_LIVE_VIEW=1 that adds a DevTools endpoint bound to 127.0.0.1 on a random
//   port. Chromium writes the port to <profile>/DevToolsActivePort.
// - This module finds those files under the profile roots, checks the endpoint answers,
//   and lists each browser's pages.
// - Viewing uses the CDP screencast: Chromium pushes a JPEG only when the page repaints,
//   so an idle page costs nothing. Frames are relayed to viewers as an MJPEG stream
//   (multipart/x-mixed-replace), which an <img> shows without any client code. A frame is
//   acknowledged (which lets Chromium send the next one) only after every viewer's socket
//   has drained and the fps cap allows, so slow viewers throttle the stream instead of
//   piling up memory.
// - Control sends CDP Input.* events. Coordinates arrive as fractions of the picture.
//
// Measured on a 4-core dev VM (scripts/perf/live-view-benchmark.js, Marketplace page,
// JPEG q60): idle 0 frames / ~0% CPU; continuous scrolling ~8 fps, ~1.3 MB/s, ~18% of one
// core in Chromium; key -> frame p50 41 ms, wheel -> frame p50 ~200 ms. Polling
// screenshots at 2 fps costs ~130 KB/s and ~4% CPU even when nothing changes.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { liveViewDir, pauseFile, pausedFile } = require('./marketplace-operator-pause');
const { currentAttachment, offeredBrowser, offerBrowser, reserveBrowser } = require('./marketplace-browser-handoff');
const { browserProfileId, inferProfileSite } = require('./marketplace-task-profile');
const { isOpenableUrl } = require('./marketplace-egress-guard');
const { chromiumProfileInUse, foreignProfileLock } = require('./chromium-profile-availability');

const DEFAULTS = { quality: 55, maxWidth: 1280, maxFps: 10 };
const PORT_FILE = 'DevToolsActivePort';
const PROFILE_META_FILE = '.profile-meta.json';
const PROFILE_SITES = new Set(['goofish', 'facebook', 'any']);
const SAFE_ID = /^[A-Za-z0-9._-]{1,120}$/;

function readProfileMeta(profileDir, name) {
  const fallback = { site: inferProfileSite(name), label: '', notes: '', updatedAt: null };
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(profileDir, PROFILE_META_FILE), 'utf8'));
    const site = PROFILE_SITES.has(raw?.site) ? raw.site : fallback.site;
    return {
      site,
      label: typeof raw?.label === 'string' ? raw.label.slice(0, 80) : '',
      notes: typeof raw?.notes === 'string' ? raw.notes.slice(0, 240) : '',
      updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch {
    return fallback;
  }
}

function writeProfileMeta(profileDir, meta) {
  const payload = {
    site: PROFILE_SITES.has(meta?.site) ? meta.site : 'any',
    label: String(meta?.label || '').trim().slice(0, 80),
    notes: String(meta?.notes || '').trim().slice(0, 240),
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, PROFILE_META_FILE), JSON.stringify(payload, null, 2), 'utf8');
  return payload;
}

function liveViewEnabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.MARKETPLACE_LIVE_VIEW || ''));
}

function liveViewChromiumArgs(env = process.env) {
  return liveViewEnabled(env) ? ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'] : [];
}

function profileRoots(options = {}, env = process.env) {
  const roots = [path.resolve(options.rootDir || process.cwd(), 'profiles')];
  for (const extra of String(env.MARKETPLACE_LIVE_VIEW_PROFILE_ROOTS || '').split(path.delimiter)) {
    if (extra.trim()) roots.push(path.resolve(extra.trim()));
  }
  return [...new Set(roots)];
}

async function fetchJson(url, timeoutMs = 2000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// ---------------------------------------------------------------- CDP connection
class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  open(timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => { reject(new Error('CDP connect timeout')); try { ws.close(); } catch {} }, timeoutMs);
      ws.onopen = () => { clearTimeout(timer); resolve(this); };
      ws.onerror = (event) => { clearTimeout(timer); reject(new Error(event?.message || 'CDP connection failed')); };
      ws.onclose = () => {
        this.closed = true;
        for (const { reject: rej } of this.pending.values()) rej(new Error('CDP connection closed'));
        this.pending.clear();
        this.emit('close');
      };
      ws.onmessage = (event) => {
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (message.id && this.pending.has(message.id)) {
          const { resolve: res, reject: rej } = this.pending.get(message.id);
          this.pending.delete(message.id);
          if (message.error) rej(new Error(message.error.message)); else res(message.result);
        } else if (message.method) {
          this.emit(message.method, message.params);
        }
      };
    });
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP connection closed'));
    const id = ++this.nextId;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
  }

  emit(event, payload) {
    for (const fn of this.listeners.get(event) || []) {
      try { fn(payload); } catch { /* listener errors must not break the socket */ }
    }
  }

  close() {
    if (!this.closed) { this.closed = true; try { this.ws.close(); } catch {} }
  }
}

// ---------------------------------------------------------------- stream hub (one per page target)
const BOUNDARY = 'liveviewframe';

class ScreencastHub {
  constructor(key, wsUrl, settings, onEmpty) {
    this.key = key;
    this.wsUrl = wsUrl;
    this.settings = settings;
    this.onEmpty = onEmpty;
    this.viewers = new Set();
    this.lastFrameAt = 0;
    this.stats = { frames: 0, bytes: 0, startedAt: Date.now() };
    this.viewport = null;
  }

  async start() {
    this.cdp = new CdpConnection(this.wsUrl);
    await this.cdp.open();
    this.cdp.on('close', () => this.shutdown());
    this.cdp.on('Page.screencastFrame', (params) => this.onFrame(params));
    await this.cdp.send('Page.enable');
    // first picture right away: the screencast itself only emits when the page repaints
    const shot = await this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: this.settings.quality }).catch(() => null);
    if (shot?.data) this.latest = Buffer.from(shot.data, 'base64');
    await this.cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: this.settings.quality,
      maxWidth: this.settings.maxWidth,
      maxHeight: Math.round(this.settings.maxWidth * 1.2),
      everyNthFrame: 1,
    });
  }

  addViewer(response) {
    const viewer = { response };
    this.viewers.add(viewer);
    response.on('close', () => {
      this.viewers.delete(viewer);
      if (!this.viewers.size) this.shutdown();
    });
    if (this.latest) this.writeFrame(viewer, this.latest);
  }

  writeFrame(viewer, jpeg) {
    const head = `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`;
    viewer.response.write(head);
    const ok = viewer.response.write(jpeg);
    viewer.response.write('\r\n');
    return ok ? Promise.resolve() : new Promise((resolve) => {
      viewer.response.once('drain', resolve);
      viewer.response.once('close', resolve);
    });
  }

  async onFrame(params) {
    const jpeg = Buffer.from(params.data, 'base64');
    this.latest = jpeg;
    this.viewport = params.metadata ? {
      width: params.metadata.deviceWidth,
      height: params.metadata.deviceHeight,
      scrollY: params.metadata.scrollOffsetY,
    } : this.viewport;
    this.stats.frames += 1;
    this.stats.bytes += jpeg.length;
    await Promise.all([...this.viewers].map((viewer) => this.writeFrame(viewer, jpeg)));
    const minGap = 1000 / Math.max(1, this.settings.maxFps);
    const wait = this.lastFrameAt + minGap - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastFrameAt = Date.now();
    this.cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
  }

  shutdown() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.cdp && !this.cdp.closed) {
      this.cdp.send('Page.stopScreencast').catch(() => {}).finally(() => this.cdp.close());
    }
    for (const viewer of this.viewers) { try { viewer.response.end(); } catch {} }
    this.viewers.clear();
    this.onEmpty(this.key);
  }
}

// ---------------------------------------------------------------- keys
const KEYS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
  F5: { code: 'F5', keyCode: 116 },
};

function clampFraction(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error('x and y must be numbers between 0 and 1');
  return Math.min(1, Math.max(0, n));
}

const ASCII_PUNCTUATION = {
  '`': { code: 'Backquote', keyCode: 192 },
  '~': { code: 'Backquote', keyCode: 192, shift: true },
  '!': { code: 'Digit1', keyCode: 49, shift: true },
  '@': { code: 'Digit2', keyCode: 50, shift: true },
  '#': { code: 'Digit3', keyCode: 51, shift: true },
  '$': { code: 'Digit4', keyCode: 52, shift: true },
  '%': { code: 'Digit5', keyCode: 53, shift: true },
  '^': { code: 'Digit6', keyCode: 54, shift: true },
  '&': { code: 'Digit7', keyCode: 55, shift: true },
  '*': { code: 'Digit8', keyCode: 56, shift: true },
  '(': { code: 'Digit9', keyCode: 57, shift: true },
  ')': { code: 'Digit0', keyCode: 48, shift: true },
  '-': { code: 'Minus', keyCode: 189 },
  '_': { code: 'Minus', keyCode: 189, shift: true },
  '=': { code: 'Equal', keyCode: 187 },
  '+': { code: 'Equal', keyCode: 187, shift: true },
  '[': { code: 'BracketLeft', keyCode: 219 },
  '{': { code: 'BracketLeft', keyCode: 219, shift: true },
  ']': { code: 'BracketRight', keyCode: 221 },
  '}': { code: 'BracketRight', keyCode: 221, shift: true },
  '\\': { code: 'Backslash', keyCode: 220 },
  '|': { code: 'Backslash', keyCode: 220, shift: true },
  ';': { code: 'Semicolon', keyCode: 186 },
  ':': { code: 'Semicolon', keyCode: 186, shift: true },
  '\'': { code: 'Quote', keyCode: 222 },
  '"': { code: 'Quote', keyCode: 222, shift: true },
  ',': { code: 'Comma', keyCode: 188 },
  '<': { code: 'Comma', keyCode: 188, shift: true },
  '.': { code: 'Period', keyCode: 190 },
  '>': { code: 'Period', keyCode: 190, shift: true },
  '/': { code: 'Slash', keyCode: 191 },
  '?': { code: 'Slash', keyCode: 191, shift: true },
};

function asciiKeyDef(ch) {
  const codePoint = ch.charCodeAt(0);
  if (ch === ' ') return { code: 'Space', keyCode: 32 };
  if (ch >= 'a' && ch <= 'z') return { code: `Key${ch.toUpperCase()}`, keyCode: ch.toUpperCase().charCodeAt(0) };
  if (ch >= 'A' && ch <= 'Z') return { code: `Key${ch}`, keyCode: codePoint, shift: true };
  if (ch >= '0' && ch <= '9') return { code: `Digit${ch}`, keyCode: codePoint };
  if (ASCII_PUNCTUATION[ch]) return ASCII_PUNCTUATION[ch];
  return { code: '', keyCode: codePoint };
}

function normalizeShortcutModifiers(modifiers, key, platform = process.platform) {
  // macOS operators press Cmd (Meta=4) for select-all/copy/paste/cut/undo;
  // Linux Chromium expects Ctrl (2) for those shortcuts.
  if (platform === 'linux' && (modifiers & 4) && !(modifiers & 2) && /^[acvxz]$/i.test(key)) {
    return (modifiers & ~4) | 2;
  }
  return modifiers;
}

// Builds the CDP calls for one input action. Pure, so it can be tested without a browser.
function inputCommands(action, viewport, { platform = process.platform } = {}) {
  const type = String(action?.type || '');
  const width = viewport?.width || 1280;
  const height = viewport?.height || 800;
  const at = () => ({ x: Math.round(clampFraction(action.x) * width), y: Math.round(clampFraction(action.y) * height) });
  const modifiers = Number.isInteger(action?.modifiers) ? action.modifiers & 15 : 0; // Alt 1, Ctrl 2, Meta 4, Shift 8
  const button = ['left', 'right', 'middle'].includes(action?.button) ? action.button : 'left';
  switch (type) {
    case 'mouse': {                       // raw pointer: lets the operator drag, hover and double-click
      const p = at();
      const phase = String(action.phase || '');
      const clickCount = Math.max(1, Math.min(3, Number(action.clickCount) || 1));
      if (phase === 'move') return [['Input.dispatchMouseEvent', { type: 'mouseMoved', ...p, modifiers, button: action.pressed ? button : 'none', buttons: action.pressed ? 1 : 0 }]];
      if (phase === 'down') return [['Input.dispatchMouseEvent', { type: 'mousePressed', ...p, modifiers, button, buttons: 1, clickCount }]];
      if (phase === 'up') return [['Input.dispatchMouseEvent', { type: 'mouseReleased', ...p, modifiers, button, buttons: 0, clickCount }]];
      throw new Error('mouse phase must be down, move or up');
    }
    case 'click': {
      const p = at();
      return [
        ['Input.dispatchMouseEvent', { type: 'mouseMoved', ...p }],
        ['Input.dispatchMouseEvent', { type: 'mousePressed', ...p, button, clickCount: 1 }],
        ['Input.dispatchMouseEvent', { type: 'mouseReleased', ...p, button, clickCount: 1 }],
      ];
    }
    case 'wheel': {
      const p = at();
      const deltaY = Math.max(-3000, Math.min(3000, Number(action.deltaY) || 0));
      const deltaX = Math.max(-3000, Math.min(3000, Number(action.deltaX) || 0));
      return [['Input.dispatchMouseEvent', { type: 'mouseWheel', ...p, deltaX, deltaY }]];
    }
    case 'text': {
      const text = String(action.text ?? '');
      if (!text || text.length > 500) throw new Error('text must be 1-500 characters');
      return [['Input.insertText', { text }]];
    }
    case 'type': {
      // Dispatches real keyDown/keyUp events per ASCII character (with proper VK codes and
      // Shift modifiers for punctuation/uppercase) and CDP `char` events for non-ASCII /
      // full-width characters (e.g. `，`, CJK) so React inputs and cross-origin iframes
      // receive every character reliably.
      const text = String(action.text ?? '');
      if (!text || text.length > 500) throw new Error('text must be 1-500 characters');
      const cmds = [];
      for (const ch of text) {
        const cp = ch.codePointAt(0);
        if (ch.length === 1 && cp >= 0x20 && cp <= 0x7e) {
          const def = asciiKeyDef(ch);
          const base = {
            key: ch,
            ...(def.code ? { code: def.code } : {}),
            windowsVirtualKeyCode: def.keyCode,
            nativeVirtualKeyCode: def.keyCode,
            ...(def.shift ? { modifiers: 8 } : {}),
          };
          cmds.push(
            ['Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: ch, unmodifiedText: ch }],
            ['Input.dispatchKeyEvent', { type: 'keyUp', ...base }],
          );
        } else {
          cmds.push(['Input.dispatchKeyEvent', { type: 'char', text: ch, unmodifiedText: ch }]);
        }
      }
      return cmds;
    }
    case 'key': {
      const key = String(action.key || '');
      const effectiveModifiers = normalizeShortcutModifiers(modifiers, key, platform);
      let def = KEYS[key];
      if (!def && /^[a-zA-Z0-9]$/.test(key) && (effectiveModifiers & 7)) {   // shortcuts such as Ctrl+A, Ctrl+C
        const upper = key.toUpperCase();
        def = { code: /\d/.test(key) ? `Digit${key}` : `Key${upper}`, keyCode: upper.charCodeAt(0) };
      } else if (!def && key.length === 1 && key.charCodeAt(0) >= 0x20 && key.charCodeAt(0) <= 0x7e) {
        def = { ...asciiKeyDef(key), text: key };
      }
      if (!def) throw new Error(`Unsupported key: ${key}`);
      const base = {
        key,
        ...(def.code ? { code: def.code } : {}),
        windowsVirtualKeyCode: def.keyCode,
        nativeVirtualKeyCode: def.keyCode,
        modifiers: effectiveModifiers,
      };
      const withText = def.text && !(effectiveModifiers & 7);
      return [
        ['Input.dispatchKeyEvent', { type: withText ? 'keyDown' : 'rawKeyDown', ...base, ...(withText ? { text: def.text, unmodifiedText: def.text } : {}) }],
        ['Input.dispatchKeyEvent', { type: 'keyUp', ...base }],
      ];
    }
    case 'navigate': {
      let url;
      try { url = new URL(String(action.url || '')); } catch { throw new Error('url is not valid'); }
      if (!/^https?:$/.test(url.protocol)) throw new Error('Only http and https URLs can be opened');
      if (!require('./marketplace-egress-guard').isOpenableUrl(url.href)) throw new Error('Only sites on the public internet can be opened (not this server, the local network or other private addresses)');
      return [['Page.navigate', { url: url.href }]];
    }
    case 'back':
      return [['Runtime.evaluate', { expression: 'history.back()' }]];
    case 'forward':
      return [['Runtime.evaluate', { expression: 'history.forward()' }]];
    case 'reload':
      return [['Page.reload', {}]];
    default:
      throw new Error(`Unsupported input type: ${type}`);
  }
}

// ---------------------------------------------------------------- pausing the worker while a person drives
// The worker is the Node process that launched the browser (Playwright starts Chromium as
// its child). It is paused cooperatively: the server writes pause-<pid>.json and the
// worker's pause gate (marketplace-operator-pause.js) waits before its next automation
// step. The worker process keeps running, which matters: Playwright must stay responsive
// to approve new tabs and cross-origin frames (reCAPTCHA, login iframes) or the page
// stalls. Only workers descended from this server are paused.

function readProc(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pid: Number(pid), state: rest[0], ppid: Number(rest[1]), cmdline: fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean) };
  } catch { return null; }
}

function isDescendantOf(pid, ancestor, procReader = readProc) {
  let current = procReader(pid);
  for (let hops = 0; current && hops < 32; hops++) {
    if (current.ppid === ancestor) return true;
    if (current.ppid <= 1) return false;
    current = procReader(current.ppid);
  }
  return false;
}

// Finds the worker that owns a profile: the parent of the Chromium browser process started
// with --user-data-dir=<profileDir>. Returns null when it is not one of our workers.
function findWorkerForProfile(profileDir, { procRoot = '/proc', procReader = readProc, serverPid = process.pid } = {}) {
  let pids = [];
  try { pids = fs.readdirSync(procRoot).filter((d) => /^\d+$/.test(d)); } catch { return null; }
  // Chromium rewrites its process title, so /proc/<pid>/cmdline is often one space-joined
  // string rather than NUL-separated arguments: match on the joined line.
  const flag = ` --user-data-dir=${profileDir} `;
  for (const pid of pids) {
    const proc = procReader(pid);
    if (!proc) continue;
    const line = ` ${proc.cmdline.join(' ')} `;
    if (!line.includes(flag) || line.includes(' --type=')) continue;
    const worker = procReader(proc.ppid);
    if (!worker || !/(^|\/)node$/.test(worker.cmdline[0] || '')) continue;
    if (!isDescendantOf(worker.pid, serverPid, procReader)) return null;
    return { workerPid: worker.pid, browserPid: proc.pid, command: worker.cmdline.slice(1, 3).join(' '), state: worker.state };
  }
  return null;
}

const LEASE_MS = 60 * 1000;

// ---------------------------------------------------------------- API
function createLiveViewApi(options = {}, env = process.env) {
  const enabled = liveViewEnabled(env);
  const roots = profileRoots(options, env);
  const hubs = new Map();
  const controls = new Map(); // browserId -> { holder, since, expiresAt, worker, timer }
  const pauseDir = options.pauseDir || liveViewDir(env, options.rootDir || process.cwd());
  const findWorker = options.findWorker || findWorkerForProfile;
  const spawnOperator = options.spawnOperator || spawn;
  const writePause = (pid, control) => {
    fs.mkdirSync(pauseDir, { recursive: true });
    const tmp = `${pauseFile(pauseDir, pid)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ holder: control.holder, since: new Date(control.since).toISOString(), expiresAt: new Date(control.expiresAt).toISOString() }));
    fs.renameSync(tmp, pauseFile(pauseDir, pid));
  };
  const clearPause = (pid) => { try { fs.rmSync(pauseFile(pauseDir, pid), { force: true }); } catch {} };
  // ---- recording mode and session saver (marketplace-live-recording.js / -sessions.js)
  const recorder = require('./marketplace-live-recording').createRecorder({
    rootDir: path.resolve(options.rootDir || process.cwd()),
    CdpConnection,
    classify: (url) => require('./marketplace-manual-capture').classifyMarketplaceUrl(url),
    log: (line) => log(line),
  });
  // ---- passive network tap: the API responses each tab loaded, for "Collect this page"
  // (marketplace-live-network-tap.js); only where collecting is possible.
  const tap = require('./marketplace-live-network-tap').createNetworkTap({
    CdpConnection,
    fetchJson,
    wants: (url) => require('./marketplace-sites').tapsResponse(url),
    log: (line) => log(line),
  });
  const bookmarks = require('./marketplace-live-bookmarks').createBookmarkStore({ rootDir: path.resolve(options.rootDir || process.cwd()) });
  const sessions = require('./marketplace-live-sessions').createSessionStore({ rootDir: path.resolve(options.rootDir || process.cwd()), log: (line) => log(line) });

  // ---- collect sessions: what a person collects at one browser is one run (a run id on the
  // listing events, like a worker run), so the page can list it and the dashboard can filter
  // by it (listings | where collected_in == "<run id>"). A new run starts when a browser is
  // opened from this page or when asked; after a server restart a run that saw a collect in
  // the last 30 minutes carries on.
  const collectRuns = new Map();          // browser id -> run id
  const RUN_RESUME_MS = 30 * 60 * 1000;
  const runPrefix = (browserId) => `live-${browserId}-`;
  const newRunId = (browserId) => `${runPrefix(browserId)}${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  // SQLite, or the PostgreSQL runtime (its pool and stores); see marketplace-manual-capture.js
  const collectDbReady = () => Boolean(options.db) && (options.dbDialect !== 'postgres' || Boolean(options.db.pool));
  async function recentRuns(browserId, limit = 20) {
    if (!collectDbReady()) return [];
    return require('./marketplace-manual-capture').listCollectRuns(options.db, { prefix: runPrefix(browserId), limit });
  }
  async function currentRun(browserId, { create = false } = {}) {
    if (collectRuns.has(browserId)) return collectRuns.get(browserId);
    const latest = (await recentRuns(browserId, 1))[0];
    let runId = latest && Date.now() - Date.parse(latest.last_event_at) < RUN_RESUME_MS ? latest.run_id : '';
    if (!runId && create) runId = newRunId(browserId);
    if (runId) collectRuns.set(browserId, runId);
    return runId;
  }
  function startNewRun(browserId) {
    const runId = newRunId(browserId);
    collectRuns.set(browserId, runId);
    log(`live_view_collect_run_started browser=${browserId} run=${runId}`);
    return runId;
  }

  // ---- browsers opened by hand (no worker): profile id -> { child, heartbeatFile, startedAt, url }
  const operatorSessions = new Map();
  const rootDir = path.resolve(options.rootDir || process.cwd());
  const touch = (file) => { try { const t = new Date(); fs.utimesSync(file, t, t); } catch { try { fs.writeFileSync(file, ''); } catch {} } };
  const heartbeat = setInterval(() => {      // keep a session open while someone watches or controls it
    for (const [id, session] of operatorSessions) {
      const watched = [...hubs.values()].some((hub) => hub.key.startsWith(`${id}/`) && hub.viewers.size);
      if (watched || controls.has(id)) touch(session.heartbeatFile);
    }
  }, 30000);
  heartbeat.unref?.();

  function operatorSessionForProfile(profileDir) {
    const wanted = path.resolve(profileDir);
    for (const [id, session] of operatorSessions) if (session.profileDir === wanted) return { id, ...session };
    return null;
  }

  async function openOperatorBrowser(profileId, url, idleSeconds) {
    if (!SAFE_ID.test(profileId)) throw Object.assign(new Error('Invalid profile name'), { status: 400 });
    if ((await listBrowsers()).some((b) => b.id === profileId)) {
      throw Object.assign(new Error('A browser is already running on this profile; use Take control instead.'), { status: 409 });
    }
    const profileDir = path.join(roots[0], profileId);
    // Chrome refuses a profile whose lock names another machine (or a container that is
    // gone), and only says so deep in its log: say it up front, with the way out.
    const owner = foreignProfileLock(profileDir);
    if (owner) {
      throw Object.assign(new Error(`This profile is locked by Chrome on another machine or container (${owner.hostname}, pid ${owner.pid ?? '?'}). `
        + `If that is still running, use its browser instead. If it is gone, close every browser on this profile and delete ${path.join(profileDir, 'SingletonLock')} on the server.`), { status: 409 });
    }
    const logDir = path.join(rootDir, 'artifacts', 'live-view');
    fs.mkdirSync(logDir, { recursive: true });
    reserveBrowser(pauseDir, profileDir);
    const heartbeatFile = path.join(logDir, `operator-${profileId}.heartbeat`);
    touch(heartbeatFile);
    const logFile = path.join(logDir, `operator-${profileId}.log`);
    const logStart = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
    const out = fs.openSync(logFile, 'a');
    try { fs.rmSync(path.join(profileDir, PORT_FILE), { force: true }); } catch {}
    const child = spawnOperator(process.execPath, [path.join(__dirname, 'live-operator-browser.js'),
      '--user-data-dir', profileDir, '--url', url, '--heartbeat-file', heartbeatFile, '--idle-seconds', String(idleSeconds)], {
      cwd: rootDir, env: { ...process.env, MARKETPLACE_LIVE_VIEW: '1' }, stdio: ['ignore', out, out],
    });
    fs.closeSync(out);
    const session = { child, profileDir, heartbeatFile, logFile, startedAt: Date.now(), url };
    operatorSessions.set(profileId, session);
    child.on('exit', (code) => {
      if (operatorSessions.get(profileId) === session) {
        operatorSessions.delete(profileId);
        reserveBrowser(pauseDir, profileDir);
      }
      lastListed.delete(profileId);            // gone for sure: no grace listing
      releaseControl(profileId, 'operator_browser_closed');
      log(`live_view_operator_browser_exited profile=${profileId} code=${code}`);
    });
    // wait until the browser answers on its DevTools port (or the process gives up)
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (child.exitCode !== null) {
        // this attempt's output only; Chrome's reason sits above Playwright's cleanup lines
        const output = fs.readFileSync(logFile, 'utf8').slice(logStart);
        const inUse = /ProcessSingleton|SingletonLock|already in use|profile appears to be in use|profile.*(?:locked|in use)/i.test(output);
        const reason = output.split('\n').map((line) => line.trim())
          .find((line) => /\b(?:ERROR|FATAL)\b|operator_browser_failed|Error:/.test(line) && !/zygote|Broken pipe/.test(line)) || output.trim().split('\n').pop() || '';
        throw Object.assign(new Error(inUse ? 'This profile is in use by another browser (a worker?). Use Take control on that browser instead.' : `The browser did not start: ${reason.slice(-300)}`), { status: inUse ? 409 : 500 });
      }
      if ((await listBrowsers()).some((b) => b.id === profileId)) {
        log(`live_view_operator_browser_opened profile=${profileId} pid=${child.pid}`);
        if (collectDbReady()) startNewRun(profileId);
        return { id: profileId, pid: child.pid };
      }
    }
    child.kill('SIGTERM');
    throw Object.assign(new Error('The browser took too long to start'), { status: 504 });
  }

  function closeOperatorBrowser(profileId) {
    const session = operatorSessions.get(profileId);
    if (!session) return false;
    reserveBrowser(pauseDir, session.profileDir);
    session.child.kill('SIGTERM');
    setTimeout(() => { if (session.child.exitCode === null) session.child.kill('SIGKILL'); }, 8000).unref();
    return true;
  }

  // ---- collect the page on screen (see marketplace-manual-capture.js)
  async function capturePage(browser, page) {
    if (!options.db) throw Object.assign(new Error('Page collection is not available here'), { status: 501 });
    if (!collectDbReady()) throw Object.assign(new Error('Page collection is not available here'), { status: 501 });
    const { chromium } = require('playwright');
    const { captureMarketplacePage } = require('./marketplace-manual-capture');
    const remote = await chromium.connectOverCDP(`http://127.0.0.1:${browser.port}`, { timeout: 10000 });
    try {
      for (const candidate of remote.contexts().flatMap((c) => c.pages())) {
        const session = await candidate.context().newCDPSession(candidate);
        const info = await session.send('Target.getTargetInfo').catch(() => null);
        await session.detach().catch(() => {});
        if (info?.targetInfo?.targetId === page.targetId) {
          const runId = await currentRun(browser.id, { create: true });
          const tapped = tap.responses(browser.id, page.targetId);
          const result = await captureMarketplacePage(candidate, options.db, { rootDir, runId, workerId: `live-view:${browser.id}`, browserId: browser.id, tapped });
          log(`live_view_page_collected browser=${browser.id} run=${runId} type=${result.type} stored=${result.stored} cards=${result.cards ?? ''} listing=${result.listingId || ''} related=${result.relatedCards ?? ''} tapped=${tapped.length} reloaded=${result.reloaded ?? ''}`);
          return result;
        }
      }
      throw Object.assign(new Error('That page is no longer open'), { status: 404 });
    } finally {
      await remote.close().catch(() => {}); // over CDP this only disconnects; the browser keeps running
    }
  }

  const readWaiting = (pid) => { try { return JSON.parse(fs.readFileSync(pausedFile(pauseDir, pid), 'utf8')); } catch { return null; } };
  const log = options.log || ((line) => console.log(`[${new Date().toISOString()}] ${line}`));

  function releaseControl(browserId, reason) {
    const control = controls.get(browserId);
    if (!control) return false;
    clearTimeout(control.timer);
    controls.delete(browserId);
    if (control.worker) clearPause(control.worker.workerPid);
    if (['released', 'lease_expired'].includes(reason)) {
      control.releasedOperator = operatorSessions.get(browserId);
      offerReleasedBrowser(browserId, control);
    }
    log(`live_view_control_released browser=${browserId} reason=${reason} worker_pid=${control.worker?.workerPid || ''} held_seconds=${Math.round((Date.now() - control.since) / 1000)}`);
    return true;
  }

  function offerReleasedBrowser(browserId, control) {
    const operator = control.releasedOperator;
    if (operator && !control.inputs && !controls.has(browserId) && operatorSessions.get(browserId) === operator) {
      offerBrowser(pauseDir, operator.profileDir, operator.heartbeatFile);
    }
  }

  function armLease(browserId) {
    const control = controls.get(browserId);
    clearTimeout(control.timer);
    control.expiresAt = Date.now() + LEASE_MS;
    if (control.worker) writePause(control.worker.workerPid, control); // worker ignores it once expiresAt passes
    control.timer = setTimeout(() => releaseControl(browserId, 'lease_expired'), LEASE_MS);
    control.timer.unref?.();
  }

  function controlState(browserId) {
    const control = controls.get(browserId);
    if (!control) return { held: false };
    const worker = control.operatorProfile && !currentAttachment(pauseDir, control.operatorProfile) ? null : control.worker;
    const waiting = worker ? readWaiting(worker.workerPid) : null;
    return {
      held: true,
      since: new Date(control.since).toISOString(),
      expiresAt: new Date(control.expiresAt).toISOString(),
      // pause requested; workerWaiting = the worker confirmed it stopped before `waitingBefore`
      workerPaused: Boolean(worker),
      workerWaiting: Boolean(waiting),
      waitingBefore: waiting?.before || '',
      workerPid: worker?.workerPid || null,
      workerCommand: worker?.command || '',
    };
  }
  const settings = {
    quality: Number(env.MARKETPLACE_LIVE_VIEW_QUALITY) || DEFAULTS.quality,
    maxWidth: Number(env.MARKETPLACE_LIVE_VIEW_MAX_WIDTH) || DEFAULTS.maxWidth,
    maxFps: Number(env.MARKETPLACE_LIVE_VIEW_MAX_FPS) || DEFAULTS.maxFps,
  };

  // A browser whose DevTools port does not answer once (busy page, a slow moment on the
  // server) is still listed for a few seconds from its last answer, so the stream, control
  // and the network tap do not drop it on one missed probe. A browser that has exited loses
  // its port file or keeps failing, and is gone after the grace period.
  const lastListed = new Map();   // profile id -> { at, port, version, targets }
  const PROBE_GRACE_MS = 10000;
  async function listBrowsers() {
    const found = [];
    for (const root of roots) {
      let entries = [];
      try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
        const profileDir = path.join(root, entry.name);
        let port;
        try { port = Number.parseInt(fs.readFileSync(path.join(profileDir, PORT_FILE), 'utf8').split('\n')[0], 10); } catch { continue; }
        if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
        try {
          let version, targets;
          try {
            [version, targets] = await Promise.all([
              fetchJson(`http://127.0.0.1:${port}/json/version`),
              fetchJson(`http://127.0.0.1:${port}/json/list`),
            ]);
            lastListed.set(entry.name, { at: Date.now(), port, version, targets });
          } catch (error) {
            const last = lastListed.get(entry.name);
            if (!last || last.port !== port || Date.now() - last.at > PROBE_GRACE_MS) { lastListed.delete(entry.name); throw error; }
            ({ version, targets } = last);
          }
          found.push({
            id: entry.name,
            profileDir,
            port,
            browser: version.Browser,
            control: controlState(entry.name),
            recording: recorder.status(entry.name),
            operator: operatorSessions.has(entry.name) ? {
              pid: operatorSessions.get(entry.name).child.pid,
              startedAt: new Date(operatorSessions.get(entry.name).startedAt).toISOString(),
              availableToWorkers: Boolean(offeredBrowser(pauseDir, profileDir)),
            } : null,
            pages: targets.filter((t) => t.type === 'page').map((t) => ({
              targetId: t.id,
              url: t.url,
              title: t.title,
              kind: require('./marketplace-manual-capture').classifyMarketplaceUrl(t.url), // lazy: avoids a require cycle
              webSocketDebuggerUrl: t.webSocketDebuggerUrl,
              streaming: hubs.has(`${entry.name}/${t.id}`) ? hubs.get(`${entry.name}/${t.id}`).viewers.size : 0,
              tapped: tap.count(entry.name, t.id), // API responses held for "Collect this page" (-1: not tapping)
            })),
          });
        } catch { /* stale port file: the browser has exited */ }
      }
    }
    if (collectDbReady()) {
      for (const browser of found) tap.ensure(browser.id, browser.port);
      tap.retain(found.map((browser) => browser.id));
    }
    return found;
  }

  async function findPage(browserId, targetId) {
    if (!SAFE_ID.test(browserId)) return null;
    const browser = (await listBrowsers()).find((b) => b.id === browserId);
    if (!browser || !browser.pages.length) return null;
    const page = targetId ? browser.pages.find((p) => p.targetId === targetId) : browser.pages.find((p) => /^https?:/.test(p.url)) || browser.pages[0];
    return page ? { browser, page } : null;
  }

  function publicBrowser(b) {
    return { id: b.id, profileId: browserProfileId(b.profileDir), port: b.port, browser: b.browser, control: b.control, operator: b.operator, recording: b.recording, pages: b.pages.map(({ webSocketDebuggerUrl, ...rest }) => rest) };
  }

  async function readJsonBody(request, limit = 16 * 1024) {
    let size = 0; const chunks = [];
    for await (const chunk of request) {
      size += chunk.length;
      if (size > limit) throw new Error('Request body too large');
      chunks.push(chunk);
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  }

  // returns true when it handled the request
  async function handle(request, response, requestUrl, access, helpers) {
    const { pathname } = requestUrl;
    if (!/^\/api\/live-(browsers|profiles|recordings|sessions|collected|bookmarks)(\/|$)/.test(pathname)) return false;
    const { writeJson, writeAuthError } = helpers;
    if (!access.role) { writeAuthError(response, access); return true; }
    if (!enabled) {
      writeJson(response, 404, { error: 'Live browser view is off. Start the server with MARKETPLACE_LIVE_VIEW=1.' });
      return true;
    }

    if (pathname === '/api/live-browsers' && request.method === 'GET') {
      const browsers = (await listBrowsers()).map(publicBrowser);
      const runningIds = new Set(browsers.map((b) => b.id));
      let profiles = [];
      try { profiles = fs.readdirSync(roots[0], { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && SAFE_ID.test(e.name)).map((e) => e.name); } catch {}
      if (!profiles.includes('facebook-marketplace')) profiles.unshift('facebook-marketplace');
      const profileDetails = profiles.map((name) => {
        const dir = path.join(roots[0], name);
        const exists = fs.existsSync(dir);
        const meta = exists ? readProfileMeta(dir, name) : { site: inferProfileSite(name), label: '', notes: '', updatedAt: null };
        const running = runningIds.has(name);
        const inUse = running || (exists && chromiumProfileInUse(dir));
        return { name, ...meta, exists, running, inUse };
      });
      writeJson(response, 200, { enabled, settings, canControl: Boolean(access.canWrite), canCollect: collectDbReady(), profiles, profileDetails, browsers });
      return true;
    }

    if (pathname === '/api/live-profiles' && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      let body;
      try { body = await readJsonBody(request); } catch (error) { writeJson(response, 400, { error: error.message }); return true; }
      const name = String(body.name || '').trim();
      if (!SAFE_ID.test(name) || name.startsWith('.')) {
        writeJson(response, 400, { error: 'Profile name must be 1–120 letters, digits, dots, dashes, or underscores (not starting with a dot).' });
        return true;
      }
      const site = body.site == null || body.site === '' ? inferProfileSite(name) : String(body.site).trim().toLowerCase();
      if (!PROFILE_SITES.has(site)) { writeJson(response, 400, { error: 'Site must be goofish, facebook, or any.' }); return true; }
      const dir = path.join(roots[0], name);
      if (fs.existsSync(dir)) { writeJson(response, 409, { error: `Profile "${name}" already exists.` }); return true; }
      const meta = writeProfileMeta(dir, { site, label: body.label, notes: body.notes });
      writeJson(response, 201, { profile: { name, ...meta, exists: true, running: false, inUse: false } });
      return true;
    }

    const profileMatch = pathname.match(/^\/api\/live-profiles\/([^/]+)$/);
    if (profileMatch && request.method === 'PATCH') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      const name = decodeURIComponent(profileMatch[1]).trim();
      if (!SAFE_ID.test(name) || name === '.' || name === '..') { writeJson(response, 400, { error: 'Invalid profile name.' }); return true; }
      let body;
      try { body = await readJsonBody(request); } catch (error) { writeJson(response, 400, { error: error.message }); return true; }
      let targetName = name;
      let dir = path.join(roots[0], name);
      if (!fs.existsSync(dir)) { writeJson(response, 404, { error: `Profile "${name}" not found.` }); return true; }
      const browsers = await listBrowsers();
      const running = browsers.some((b) => b.id === name);
      const inUse = running || chromiumProfileInUse(dir);
      const requestedNewName = typeof body.newName === 'string' ? body.newName.trim() : '';
      if (requestedNewName && requestedNewName !== name) {
        if (!SAFE_ID.test(requestedNewName) || requestedNewName.startsWith('.')) {
          writeJson(response, 400, { error: 'New profile name must be 1–120 letters, digits, dots, dashes, or underscores (not starting with a dot).' });
          return true;
        }
        if (inUse) {
          writeJson(response, 409, { error: `Cannot rename "${name}" while a browser is using it.` });
          return true;
        }
        const refReason = options.profileReferenced ? await options.profileReferenced(name, dir, browserProfileId(dir)) : null;
        if (refReason) {
          writeJson(response, 409, { error: `Cannot rename "${name}": ${refReason}.` });
          return true;
        }
        const nextDir = path.join(roots[0], requestedNewName);
        if (fs.existsSync(nextDir)) {
          writeJson(response, 409, { error: `Profile "${requestedNewName}" already exists.` });
          return true;
        }
        fs.renameSync(dir, nextDir);
        targetName = requestedNewName;
        dir = nextDir;
      }
      const existingMeta = readProfileMeta(dir, targetName);
      const site = body.site == null || body.site === '' ? existingMeta.site : String(body.site).trim().toLowerCase();
      if (!PROFILE_SITES.has(site)) { writeJson(response, 400, { error: 'Site must be goofish, facebook, or any.' }); return true; }
      const meta = writeProfileMeta(dir, {
        site,
        label: body.label !== undefined ? body.label : existingMeta.label,
        notes: body.notes !== undefined ? body.notes : existingMeta.notes,
      });
      writeJson(response, 200, { profile: { name: targetName, ...meta, exists: true, running, inUse } });
      return true;
    }

    if (profileMatch && request.method === 'DELETE') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      const name = decodeURIComponent(profileMatch[1]).trim();
      if (!SAFE_ID.test(name) || name.startsWith('.')) { writeJson(response, 400, { error: 'Invalid profile name.' }); return true; }
      const dir = path.join(roots[0], name);
      if (!fs.existsSync(dir)) { writeJson(response, 404, { error: `Profile "${name}" not found.` }); return true; }
      const browsers = await listBrowsers();
      if (browsers.some((b) => b.id === name) || chromiumProfileInUse(dir)) {
        writeJson(response, 409, { error: `Cannot delete "${name}" while a browser is using it. Close the browser first.` });
        return true;
      }
      const refReason = options.profileReferenced ? await options.profileReferenced(name, dir, browserProfileId(dir)) : null;
      if (refReason) {
        writeJson(response, 409, { error: `Cannot delete "${name}": ${refReason}.` });
        return true;
      }
      const trashRoot = path.join(roots[0], '.trash');
      fs.mkdirSync(trashRoot, { recursive: true });
      const trashedName = `${name}-${Date.now().toString(36)}`;
      fs.renameSync(dir, path.join(trashRoot, trashedName));
      writeJson(response, 200, { deleted: true, name, trashedTo: trashedName });
      return true;
    }

    if (pathname === '/api/live-browsers/open' && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      let body;
      try { body = await readJsonBody(request); } catch (error) { writeJson(response, 400, { error: error.message }); return true; }
      const url = String(body.url || 'https://www.facebook.com/marketplace/');
      if (!isOpenableUrl(url)) { writeJson(response, 400, { error: 'Only public http and https addresses can be opened' }); return true; }
      try {
        const opened = await openOperatorBrowser(String(body.profile || 'facebook-marketplace'), url, Number(env.MARKETPLACE_LIVE_VIEW_IDLE_SECONDS) || 600);
        writeJson(response, 201, { ok: true, ...opened });
      } catch (error) {
        writeJson(response, error.status || 500, { error: error.message });
      }
      return true;
    }

    // recordings: admin only (they can hold personal pages)
    if (pathname === '/api/live-recordings' && request.method === 'GET') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      writeJson(response, 200, { recordings: recorder.list() });
      return true;
    }
    const recMatch = pathname.match(/^\/api\/live-recordings\/([^/]+)(\/file)?$/);
    if (recMatch && request.method === 'GET') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      const id = decodeURIComponent(recMatch[1]);
      if (!recMatch[2]) {
        const rec = recorder.read(id);
        if (!rec) writeJson(response, 404, { error: 'No such recording' }); else writeJson(response, 200, rec);
        return true;
      }
      const file = recorder.filePath(id, String(requestUrl.searchParams.get('name') || ''));
      if (!file || !fs.existsSync(file)) { writeJson(response, 404, { error: 'No such file' }); return true; }
      const ext = path.extname(file);
      const headers = {
        'content-type': ext === '.jpg' ? 'image/jpeg' : ext === '.html' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      };
      // recorded pages must never run code on the dashboard's origin
      if (ext === '.html') headers['content-security-policy'] = "sandbox; default-src 'none'; img-src * data:; style-src * 'unsafe-inline'; font-src *";
      response.writeHead(200, headers);
      fs.createReadStream(file).pipe(response);
      return true;
    }
    // bookmarks: the sites' own pages plus saved ones (read tokens may look, admin edits)
    if (pathname === '/api/live-bookmarks' && request.method === 'GET') {
      writeJson(response, 200, bookmarks.list());
      return true;
    }
    if (pathname === '/api/live-bookmarks' && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      let body;
      try { body = await readJsonBody(request); } catch (error) { writeJson(response, 400, { error: error.message }); return true; }
      try {
        if (body.action === 'remove') writeJson(response, 200, { removed: bookmarks.remove(String(body.id || '')) });
        else writeJson(response, 201, { bookmark: bookmarks.add({ label: body.label, url: body.url }) });
      } catch (error) { writeJson(response, error.status || 500, { error: error.message }); }
      return true;
    }
    // saved sessions: admin only; values never leave the server
    if (pathname === '/api/live-sessions' && request.method === 'GET') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      writeJson(response, 200, { sessions: sessions.list() });
      return true;
    }
    const sessionDelete = pathname.match(/^\/api\/live-sessions\/([^/]+)\/delete$/);
    if (sessionDelete && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      try { writeJson(response, 200, { ok: sessions.remove(decodeURIComponent(sessionDelete[1])) }); }
      catch (error) { writeJson(response, error.status || 500, { error: error.message }); }
      return true;
    }

    // collect sessions: the listings collected at a browser, and the events, per run (read-only tokens may look)
    if (pathname === '/api/live-collected' && request.method === 'GET') {
      if (!collectDbReady()) { writeJson(response, 501, { error: 'Collected listings are not available here' }); return true; }
      const browserId = String(requestUrl.searchParams.get('browser') || '');
      if (!SAFE_ID.test(browserId)) { writeJson(response, 400, { error: 'browser is required' }); return true; }
      try {
        const current = await currentRun(browserId);
        const asked = String(requestUrl.searchParams.get('run') || '');
        const runId = asked && asked.startsWith(runPrefix(browserId)) ? asked : current;
        const collected = require('./marketplace-manual-capture');
        const [runs, items, events] = await Promise.all([
          recentRuns(browserId),
          runId ? collected.listCollectedListings(options.db, runId) : [],
          runId ? collected.listCollectedEvents(options.db, runId) : [],
        ]);
        writeJson(response, 200, { browser: browserId, currentRunId: current, runId, runs, items, events });
      } catch (error) {
        log(`live_view_collected_read_failed browser=${browserId} error=${JSON.stringify(error.message)}`);
        writeJson(response, 500, { error: `Could not read the collected listings: ${error.message}` });
      }
      return true;
    }
    if (pathname === '/api/live-collected/new' && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      if (!collectDbReady()) { writeJson(response, 501, { error: 'Collected listings are not available here' }); return true; }
      let body;
      try { body = await readJsonBody(request); } catch (error) { writeJson(response, 400, { error: error.message }); return true; }
      const browserId = String(body.browser || '');
      if (!SAFE_ID.test(browserId)) { writeJson(response, 400, { error: 'browser is required' }); return true; }
      writeJson(response, 201, { runId: startNewRun(browserId) });
      return true;
    }

    const closeMatch = pathname.match(/^\/api\/live-browsers\/([^/]+)\/close$/);
    if (closeMatch && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      const id = decodeURIComponent(closeMatch[1]);
      const operatorProfile = operatorSessions.get(id)?.profileDir;
      if (operatorProfile) {
        const offered = offeredBrowser(pauseDir, operatorProfile);
        reserveBrowser(pauseDir, operatorProfile);
        if (currentAttachment(pauseDir, operatorProfile)) {
          if (offered) offerBrowser(pauseDir, operatorProfile, offered.heartbeatFile, offered.offeredAt);
          writeJson(response, 409, { error: 'A worker is using this browser. Wait for its task to finish before closing it.' });
          return true;
        }
      }
      if (!closeOperatorBrowser(id)) { writeJson(response, 404, { error: 'Only browsers opened from this page can be closed here; stop workers from the Workers tab.' }); return true; }
      writeJson(response, 200, { ok: true });
      return true;
    }

    const match = pathname.match(/^\/api\/live-browsers\/([^/]+)\/(stream|input|snapshot|control|capture|record|session)$/);
    if (!match) { writeJson(response, 404, { error: 'Not found' }); return true; }
    const [, browserId, action] = match;
    const targetId = requestUrl.searchParams.get('target') || '';
    const found = await findPage(decodeURIComponent(browserId), targetId);
    if (!found) { writeJson(response, 404, { error: 'No such running browser or page' }); return true; }
    const key = `${found.browser.id}/${found.page.targetId}`;

    if (action === 'snapshot' && request.method === 'GET') {
      const cdp = await new CdpConnection(found.page.webSocketDebuggerUrl).open();
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: settings.quality });
        const jpeg = Buffer.from(shot.data, 'base64');
        response.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': jpeg.length, 'cache-control': 'no-store' });
        response.end(jpeg);
      } finally { cdp.close(); }
      return true;
    }

    if (action === 'stream' && request.method === 'GET') {
      let hub = hubs.get(key);
      if (!hub) {
        hub = new ScreencastHub(key, found.page.webSocketDebuggerUrl, settings, (k) => hubs.delete(k));
        hubs.set(key, hub);
        try { await hub.start(); } catch (error) {
          hubs.delete(key);
          writeJson(response, 502, { error: `Could not attach to the browser: ${error.message}` });
          return true;
        }
      }
      response.writeHead(200, {
        'content-type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
        connection: 'keep-alive',
      });
      request.socket.setNoDelay(true);
      hub.addViewer(response);
      return true;
    }

    if (action === 'record' && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      let body;
      try { body = await readJsonBody(request); } catch (error) { writeJson(response, 400, { error: error.message }); return true; }
      try {
        if (body.action === 'start') writeJson(response, 201, await recorder.start(found.browser, found.page, body.label));
        else if (body.action === 'stop') {
          const summary = recorder.stop(found.browser.id, 'stopped_by_operator');
          if (!summary) writeJson(response, 404, { error: 'This browser is not being recorded' }); else writeJson(response, 200, summary);
        } else if (body.action === 'snapshot') { await recorder.snapshot(found.browser.id); writeJson(response, 200, { ok: true, recording: recorder.status(found.browser.id) }); }
        else writeJson(response, 400, { error: 'action must be start, stop or snapshot' });
      } catch (error) { writeJson(response, error.status || 500, { error: error.message }); }
      return true;
    }

    if (action === 'session') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      try {
        if (request.method === 'GET') { writeJson(response, 200, await sessions.status(found.browser)); return true; }
        if (request.method !== 'POST') { writeJson(response, 405, { error: 'Method not allowed' }); return true; }
        const body = await readJsonBody(request);
        if (body.action === 'save') writeJson(response, 201, await sessions.save(found.browser, body.name));
        else if (body.action === 'restore') writeJson(response, 200, await sessions.restore(found.browser, body.name));
        else writeJson(response, 400, { error: 'action must be save or restore' });
      } catch (error) { writeJson(response, error.status || 500, { error: error.message }); }
      return true;
    }

    if (action === 'capture' && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      try {
        writeJson(response, 200, await capturePage(found.browser, found.page));
      } catch (error) {
        writeJson(response, error.status || 500, { error: error.message });
      }
      return true;
    }

    if (action === 'control' && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      let body;
      try { body = await readJsonBody(request); } catch (error) { writeJson(response, 400, { error: error.message }); return true; }
      const id = found.browser.id;
      const holder = String(body.holder || '').slice(0, 64);
      const current = controls.get(id);
      if (!holder) { writeJson(response, 400, { error: 'holder is required' }); return true; }
      if (body.action === 'take') {
        if (current && current.holder !== holder) {
          writeJson(response, 409, { error: 'Someone else is controlling this browser', control: controlState(id) });
          return true;
        }
        if (!current) {
          const operatorProfile = operatorSessions.get(id)?.profileDir;
          if (operatorProfile) reserveBrowser(pauseDir, operatorProfile);
          const attached = operatorProfile && currentAttachment(pauseDir, operatorProfile);
          const worker = operatorProfile ? (attached ? { workerPid: attached.pid } : null) : findWorker(found.browser.profileDir);
          controls.set(id, { holder, since: Date.now(), worker, operatorProfile });
          log(`live_view_control_taken browser=${id} worker_pid=${worker?.workerPid || ''} worker=${worker ? 'pause_requested' : 'none'}`);
        }
        armLease(id);
        writeJson(response, 200, { ok: true, control: controlState(id) });
        return true;
      }
      if (body.action === 'renew') {
        if (!current || current.holder !== holder) { writeJson(response, 409, { error: 'You do not hold control', control: controlState(id) }); return true; }
        armLease(id);
        writeJson(response, 200, { ok: true, control: controlState(id) });
        return true;
      }
      if (body.action === 'release') {
        if (current && current.holder !== holder) { writeJson(response, 409, { error: 'You do not hold control', control: controlState(id) }); return true; }
        releaseControl(id, 'released');
        writeJson(response, 200, { ok: true, control: controlState(id) });
        return true;
      }
      writeJson(response, 400, { error: 'action must be take, renew or release' });
      return true;
    }

    if (action === 'input' && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return true; }
      let body;
      try { body = await readJsonBody(request); } catch (error) { writeJson(response, 400, { error: error.message }); return true; }
      const control = controls.get(found.browser.id);
      if (!control || control.holder !== String(body.holder || '')) {
        writeJson(response, 409, { error: 'Take control before sending input' });
        return true;
      }
      if (control.operatorProfile && !controlState(found.browser.id).workerWaiting
          && currentAttachment(pauseDir, control.operatorProfile)) {
        writeJson(response, 409, { error: 'The worker is finishing its current browser action. Try again once it is paused.' });
        return true;
      }
      const hub = hubs.get(key);
      let cdp = hub?.cdp && !hub.cdp.closed ? hub.cdp : null;
      const temporary = !cdp;
      control.inputs = (control.inputs || 0) + 1;
      try {
        if (temporary) cdp = await new CdpConnection(found.page.webSocketDebuggerUrl).open();
        let viewport = hub?.viewport;
        if (!viewport) {
          const metrics = await cdp.send('Page.getLayoutMetrics');
          const v = metrics.cssVisualViewport || metrics.visualViewport;
          viewport = { width: v.clientWidth, height: v.clientHeight };
        }
        const commands = inputCommands(body, viewport);
        const point = commands.map(([, params]) => params).find((params) => Number.isFinite(params?.x));
        await recorder.beforeInput(found.browser.id, body, point, found.page);   // no-op unless recording; follows the tab
        const started = Date.now();
        for (const [method, params] of commands) await cdp.send(method, params);
        writeJson(response, 200, { ok: true, type: body.type, ms: Date.now() - started });
      } catch (error) {
        writeJson(response, 400, { error: error.message });
      } finally {
        if (temporary && cdp) cdp.close();
        control.inputs--;
        offerReleasedBrowser(found.browser.id, control);
      }
      return true;
    }

    writeJson(response, 405, { error: 'Method not allowed' });
    return true;
  }

  function close() {
    for (const id of [...controls.keys()]) releaseControl(id, 'server_shutdown'); // never leave a worker frozen
    recorder.stopAll('server_shutdown');
    for (const id of [...operatorSessions.keys()]) closeOperatorBrowser(id);
    clearInterval(heartbeat);
    for (const hub of hubs.values()) hub.shutdown();
    tap.shutdown();
  }

  return { enabled, settings, roots, listBrowsers, handle, close, operatorSessionForProfile, openOperatorBrowser, closeOperatorBrowser };
}

module.exports = {
  CdpConnection,
  LEASE_MS,
  createLiveViewApi,
  findWorkerForProfile,
  isDescendantOf,
  inputCommands,
  liveViewChromiumArgs,
  liveViewEnabled,
  profileRoots,
};
