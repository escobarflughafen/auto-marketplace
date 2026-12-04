'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

const guard = require('../scripts/marketplace-egress-guard');

test('only public internet addresses pass', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '104.16.0.1', '2606:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(guard.isPublicAddress(ip), true, ip);
  }
  for (const ip of [
    '127.0.0.1', '127.8.9.10', '0.0.0.0', '10.10.20.1', '10.10.20.3', '172.17.0.1', '172.19.0.3', '172.31.255.255',
    '192.168.1.1', '169.254.169.254', '100.64.0.1', '224.0.0.1', '255.255.255.255', '198.18.0.1',
    '::1', '::', 'fe80::1', 'fd00::1', 'fc00::5', 'ff02::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1',
    'not-an-ip', '',
  ]) {
    assert.equal(guard.isPublicAddress(ip), false, ip);
  }
});

test('a name is refused when any of its addresses is private (no DNS rebinding)', async () => {
  const lookup = async (name) => ({
    'shop.example': [{ address: '93.184.216.34', family: 4 }],
    'rebind.example': [{ address: '93.184.216.34', family: 4 }, { address: '10.10.20.3', family: 4 }],
    'router.example': [{ address: '192.168.1.1', family: 4 }],
  })[name] || [];
  assert.equal(await guard.vetDestination('shop.example', 443, { lookup }), '93.184.216.34');
  for (const host of ['rebind.example', 'router.example', 'localhost', 'printer.local', 'metadata.google.internal', '127.0.0.1', '[::1]', '169.254.169.254', 'nothing.example']) {
    await assert.rejects(guard.vetDestination(host, 443, { lookup }), (error) => error.code === 'EGRESS_BLOCKED', host);
  }
  const allow = new Set(['127.0.0.1:9']);
  assert.equal(await guard.vetDestination('127.0.0.1', 9, { lookup, allow }), '127.0.0.1', 'an allow-listed destination passes');
});

test('the Live browser address bar opens public sites only', () => {
  assert.equal(guard.isOpenableUrl('https://www.goofish.com/'), true);
  assert.equal(guard.isOpenableUrl('http://1.1.1.1/'), true);
  for (const url of ['http://127.0.0.1:21435/', 'http://localhost:9222/json', 'http://10.10.20.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data/',
    'http://0x7f000001/', 'http://2130706433/', 'file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'not a url']) {
    assert.equal(guard.isOpenableUrl(url), false, url);
  }
});

test('the proxy refuses private destinations for http and tunnels, and passes allowed ones', async (t) => {
  const internal = http.createServer((req, res) => res.end('internal secret'));
  await new Promise((resolve) => internal.listen(0, '127.0.0.1', resolve));
  const port = internal.address().port;
  const logs = [];
  const proxy = await guard.startEgressProxy({ env: {}, log: (line) => logs.push(line) });
  t.after(async () => { internal.close(); await proxy.close(); });

  const viaProxy = (target) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'GET', path: target, headers: { host: new URL(target).host } }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject); req.end();
  });
  const tunnel = (target) => new Promise((resolve, reject) => {
    const socket = net.connect(proxy.port, '127.0.0.1', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let reply = '';
    socket.on('data', (chunk) => { reply += chunk; if (reply.includes('\r\n\r\n')) { socket.destroy(); resolve(reply.split('\r\n')[0]); } });
    socket.on('error', reject);
  });

  const page = await viaProxy(`http://127.0.0.1:${port}/`);
  assert.equal(page.status, 403);
  assert.doesNotMatch(page.body, /internal secret/);
  assert.match(page.body, /not on the public internet/);
  assert.match(await tunnel(`127.0.0.1:${port}`), / 403 /);
  assert.match(await tunnel('10.10.20.1:443'), / 403 /);
  assert.match(await tunnel('[::1]:22'), / 403 /);
  assert.match(await tunnel(`localhost:${port}`), / 403 /);
  assert.equal(proxy.stats.blocked, 5);
  assert.ok(logs.some((line) => /browser_egress_blocked .*host=127\.0\.0\.1/.test(line)));

  const allowed = await guard.startEgressProxy({ env: { AUTO_BROWSER_EGRESS_ALLOW: `127.0.0.1:${port}` } });
  t.after(() => allowed.close());
  const through = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: allowed.port, path: `http://127.0.0.1:${port}/`, headers: { host: `127.0.0.1:${port}` } }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve(body));
    });
    req.on('error', reject); req.end();
  });
  assert.equal(through, 'internal secret', 'AUTO_BROWSER_EGRESS_ALLOW lets a named destination through');
});

test('Chrome is pinned to the guard: no loopback bypass, no QUIC, no direct WebRTC UDP, no other proxy', () => {
  const args = guard.egressChromiumArgs(41234);
  assert.ok(args.includes('--proxy-server=http://127.0.0.1:41234'));
  assert.ok(args.includes('--proxy-bypass-list=<-loopback>'));
  assert.ok(args.includes('--disable-quic'));
  assert.ok(args.some((a) => /webrtc-ip-handling-policy=disable_non_proxied_udp/.test(a)));
  assert.deepEqual(guard.withoutProxyArgs(['--lang=zh-CN', '--proxy-server=http://x:1', '--proxy-bypass-list=*', '--no-proxy-server', '--proxy-pac-url=http://x/p.pac']), ['--lang=zh-CN']);
  assert.equal(guard.guardEnabled({}), true, 'on unless turned off');
  assert.equal(guard.guardEnabled({ AUTO_BROWSER_EGRESS_GUARD: 'off' }), false);
});
