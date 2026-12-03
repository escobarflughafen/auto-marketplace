#!/usr/bin/env node
// Live browser view benchmark: compares two ways for the dashboard to show (and drive)
// a worker's headless Chromium:
//   A. CDP screencast (Page.startScreencast): Chromium pushes a JPEG frame only when the page repaints.
//   B. Screenshot polling (Page.captureScreenshot) at a fixed rate.
// It also measures input round-trip: dispatch a wheel/key event over CDP -> first frame showing it.
//
//   node scripts/perf/live-view-benchmark.js [--url URL] [--seconds 12] [--quality 60] [--max-width 1280] [--json]
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

function parseArgs(argv) {
  const o = { url: 'https://www.facebook.com/marketplace/', seconds: 12, quality: 60, maxWidth: 1280, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--url') o.url = next();
    else if (a === '--seconds') o.seconds = Number(next());
    else if (a === '--quality') o.quality = Number(next());
    else if (a === '--max-width') o.maxWidth = Number(next());
    else if (a === '--json') o.json = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return o;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };
const round = (v, d = 1) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

// --- CPU of every process whose command line mentions the profile dir (Chromium's process tree)
const CLK = 100; // USER_HZ on Linux
function chromiumCpuTicks(marker) {
  let ticks = 0;
  for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (!cmd.includes(marker)) continue;
      const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
      ticks += Number(st[11]) + Number(st[12]); // utime + stime
    } catch { /* process gone */ }
  }
  return ticks;
}
function cpuMeter(marker) {
  const t0 = now(), c0 = chromiumCpuTicks(marker), n0 = process.cpuUsage();
  return () => {
    const secs = (now() - t0) / 1000, n = process.cpuUsage(n0);
    return {
      chromiumCorePct: round((chromiumCpuTicks(marker) - c0) / CLK / secs * 100),
      nodeCorePct: round((n.user + n.system) / 1e6 / secs * 100),
    };
  };
}

// --- minimal CDP client over the browser's own WebSocket endpoint (what the server will use)
class Cdp {
  constructor(wsUrl) { this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map(); this.handlers = new Map(); this.rxBytes = 0; }
  async open() {
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => {
      this.rxBytes += ev.data.length;
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
      else if (m.method && this.handlers.has(m.method)) this.handlers.get(m.method)(m.params);
    };
  }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((res, rej) => this.pending.set(id, { res, rej })); }
  on(method, fn) { this.handlers.set(method, fn); }
  close() { this.ws.close(); }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'live-view-bench-'));
  const context = await chromium.launchPersistentContext(profile, {
    headless: true,
    viewport: { width: 1440, height: 1200 },
    args: ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'],
  });
  const results = { url: o.url, quality: o.quality, maxWidth: o.maxWidth, host: os.hostname(), cpus: os.cpus().length };
  try {
    const page = context.pages()[0] || await context.newPage();
    const tNav = now();
    await page.goto(o.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3000);
    results.navMs = round(now() - tNav, 0);
    // logged-out Facebook covers the feed with a login dialog that blocks scrolling; close it
    await page.keyboard.press('Escape').catch(() => {});
    await page.locator('[aria-label="Close"]').first().click({ timeout: 2000 }).catch(() => {});
    const y0 = await page.evaluate(() => scrollY);
    await page.mouse.wheel(0, 600); await page.waitForTimeout(500);
    results.pageScrolls = (await page.evaluate(() => scrollY)) > y0;
    await page.evaluate(() => scrollTo(0, 0));

    // the browser writes its chosen port into the profile dir
    const [port] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const target = targets.find((t) => t.type === 'page' && t.url.startsWith('http'));
    results.discovery = { port: Number(port), pageTargets: targets.filter((t) => t.type === 'page').length };

    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Page.enable');

    // ---------------- A. screencast
    const frames = [];
    let lastFrameAt = 0, waiter = null;
    cdp.on('Page.screencastFrame', (p) => {
      const t = now();
      frames.push({ t, bytes: Math.floor(p.data.length * 3 / 4), w: p.metadata.deviceWidth });
      lastFrameAt = t;
      cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
      if (waiter) { const w = waiter; waiter = null; w(t); }
    });
    const nextFrame = (timeout = 3000) => new Promise((res) => { waiter = res; setTimeout(() => { if (waiter === res) { waiter = null; res(null); } }, timeout); });

    const tStart = now(); const first = nextFrame(5000);
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: o.quality, maxWidth: o.maxWidth, maxHeight: Math.round(o.maxWidth * 1200 / 1440), everyNthFrame: 1 });
    // the screencast only emits on repaint; nudge one so a viewer gets a picture immediately
    await cdp.send('Runtime.evaluate', { expression: 'document.documentElement.style.outline="0px solid transparent"; requestAnimationFrame(()=>document.documentElement.style.outline="")' });
    const tFirst = await first; results.firstFrameMs = tFirst ? round(tFirst - tStart, 0) : null;
    await sleep(1500); frames.length = 0;

    // idle phase: nothing happens on the page
    const half = o.seconds / 2;
    let m = cpuMeter(profile), rx0 = cdp.rxBytes, f0 = frames.length;
    await sleep(half * 1000);
    results.screencastIdle = { fps: round((frames.length - f0) / half), kbPerSec: round((cdp.rxBytes - rx0) / 1024 / half), ...m() };

    // active phase: continuous smooth scrolling (worst case: the whole screen changes every frame)
    m = cpuMeter(profile); rx0 = cdp.rxBytes; f0 = frames.length;
    const tA = now();
    while (now() - tA < half * 1000) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 600, deltaX: 0, deltaY: 120 });
      await sleep(50);
    }
    const act = frames.slice(f0);
    const gaps = act.slice(1).map((f, i) => f.t - act[i].t);
    results.screencastActive = {
      fps: round(act.length / half), kbPerSec: round((cdp.rxBytes - rx0) / 1024 / half),
      frameKbAvg: round(act.reduce((s, f) => s + f.bytes, 0) / Math.max(1, act.length) / 1024),
      frameWidth: act[0]?.w, gapP50ms: round(pct(gaps, 50)), gapP95ms: round(pct(gaps, 95)), ...m(),
    };

    // input round-trip: event sent -> first frame after it
    await sleep(800);
    const rtt = [];
    for (let i = 0; i < 12; i++) {
      await sleep(300);
      const p = nextFrame();
      const t0 = now();
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 600, deltaX: 0, deltaY: i % 2 ? -300 : 300 });
      const t = await p;
      if (t) rtt.push(t - t0);
    }
    // keystroke round-trip: focus page search box if present, type a letter
    const keyRtt = [];
    const box = await page.$('input[type="search"], input[aria-label*="Search" i]');
    if (box) {
      await box.click({ timeout: 3000 }).catch(() => {});
      for (const ch of 'camera') {
        await sleep(250);
        const p = nextFrame(); const t0 = now();
        await cdp.send('Input.insertText', { text: ch });
        const t = await p; if (t) keyRtt.push(t - t0);
      }
    }
    results.inputRoundTrip = {
      wheelSamples: rtt.length, wheelP50ms: round(pct(rtt, 50)), wheelP95ms: round(pct(rtt, 95)),
      keySamples: keyRtt.length, keyP50ms: round(pct(keyRtt, 50)), keyP95ms: round(pct(keyRtt, 95)),
    };
    await cdp.send('Page.stopScreencast');
    await sleep(300);

    // ---------------- B. screenshot polling
    const poll = async (intervalMs, secs) => {
      const times = [], sizes = []; const mm = cpuMeter(profile); const t0 = now();
      while (now() - t0 < secs * 1000) {
        const s = now();
        const r = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: o.quality, clip: { x: 0, y: 0, width: 1440, height: 1200, scale: o.maxWidth / 1440 } });
        times.push(now() - s); sizes.push(r.data.length * 3 / 4);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 600, deltaX: 0, deltaY: 120 });
        const wait = intervalMs - (now() - s); if (wait > 0) await sleep(wait);
      }
      const secsReal = (now() - t0) / 1000;
      return { fps: round(times.length / secsReal), captureP50ms: round(pct(times, 50)), captureP95ms: round(pct(times, 95)),
        frameKbAvg: round(sizes.reduce((a, b) => a + b, 0) / sizes.length / 1024), kbPerSec: round(sizes.reduce((a, b) => a + b, 0) / 1024 / secsReal), ...mm() };
    };
    results.pollMax = await poll(0, half);          // as fast as possible
    results.poll2fps = await poll(500, half);       // what a cheap "live" view would do
    results.pollIdle1fps = await poll(1000, 3);     // polling still costs when nothing changes
    cdp.close();
  } finally {
    await context.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }

  if (o.json) { console.log(JSON.stringify(results, null, 2)); return; }
  const r = results;
  console.log(`host=${r.host} cpus=${r.cpus} url=${r.url} jpeg q=${r.quality} width<=${r.maxWidth} nav=${r.navMs}ms page_scrolls=${r.pageScrolls} first_frame=${r.firstFrameMs}ms`);
  const row = (name, x) => console.log(name.padEnd(22), Object.entries(x).map(([k, v]) => `${k}=${v}`).join(' '));
  row('screencast idle', r.screencastIdle);
  row('screencast scrolling', r.screencastActive);
  row('input round-trip', r.inputRoundTrip);
  row('poll max rate', r.pollMax);
  row('poll 2 fps', r.poll2fps);
  row('poll 1 fps (idle)', r.pollIdle1fps);
}

main().catch((e) => { console.error(e); process.exit(1); });
