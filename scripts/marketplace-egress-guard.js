'use strict';

// Internet-only network access for the browsers we run (workers and the Live browser).
//
// Every browser launched by launchWorkerBrowser() is pointed at a small proxy running in
// the launching process. The proxy resolves each destination itself and refuses any
// address that is not on the public internet: loopback (this server's dashboard and the
// DevTools ports), the LAN (10/8, 172.16/12, 192.168/16), the Docker bridges, link-local
// (cloud metadata at 169.254.169.254), CGNAT, multicast and the other reserved ranges,
// for IPv4 and IPv6. It connects to the address it checked, so a name that resolves to a
// public address for the check and a private one afterwards (DNS rebinding) cannot slip
// through. A name that resolves to any blocked address is refused as a whole.
//
// Chrome is made to send everything through it: --proxy-bypass-list=<-loopback> takes
// away Chrome's built-in loopback bypass, QUIC is off (it would not use the proxy), and
// WebRTC may not use UDP outside the proxy (no direct peer connections into the LAN).
//
// AUTO_BROWSER_EGRESS_GUARD=off turns it off (local development against a mock server);
// AUTO_BROWSER_EGRESS_ALLOW=host:port,... lets named private destinations through.

const dns = require('node:dns');
const http = require('node:http');
const net = require('node:net');

const BLOCKED = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) BLOCKED.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) BLOCKED.addSubnet(address, prefix, 'ipv6');

// Whether an IP address is on the public internet.
function isPublicAddress(ip) {
  const family = net.isIP(String(ip || ''));
  if (!family) return false;
  if (family === 6) {
    const lower = ip.toLowerCase();
    const mapped = lower.match(/^(?:0*:)*(?:0*:)?ffff:(\d+\.\d+\.\d+\.\d+)$/) || lower.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPublicAddress(mapped[1]);                   // ::ffff:10.0.0.1 is 10.0.0.1
    const hexMapped = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMapped) {
      const n = (Number.parseInt(hexMapped[1], 16) << 16 >>> 0) + Number.parseInt(hexMapped[2], 16);
      return isPublicAddress([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'));
    }
  }
  return !BLOCKED.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

function guardEnabled(env = process.env) {
  return !/^(0|off|false|no)$/i.test(String(env.AUTO_BROWSER_EGRESS_GUARD || '').trim());
}

function allowList(env = process.env) {
  return new Set(String(env.AUTO_BROWSER_EGRESS_ALLOW || '').split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean));
}

function egressError(message, host) {
  return Object.assign(new Error(message), { code: 'EGRESS_BLOCKED', host });
}

// Resolves host and returns the address to connect to, or throws EGRESS_BLOCKED.
async function vetDestination(host, port, { allow = new Set(), lookup = dns.promises.lookup } = {}) {
  const name = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!name) throw egressError('no destination', name);
  if (allow.has(`${name}:${port}`)) {
    const [first] = net.isIP(name) ? [{ address: name }] : await lookup(name, { all: true });
    return first.address;
  }
  if (name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local') || name.endsWith('.internal')) {
    throw egressError(`${name} is a local name`, name);
  }
  const addresses = net.isIP(name) ? [{ address: name }] : await lookup(name, { all: true, verbatim: true });
  if (!addresses.length) throw egressError(`${name} did not resolve`, name);
  const blocked = addresses.find((a) => !isPublicAddress(a.address));
  if (blocked) throw egressError(`${name} resolves to ${blocked.address}, which is not on the public internet`, name);
  return addresses[0].address;
}

const BLOCK_PAGE = (reason) => `<!doctype html><meta charset="utf-8"><title>Blocked</title>
<body style="font:15px system-ui;margin:3em;color:#222"><h1 style="font-size:20px">Blocked: not on the public internet</h1>
<p>This browser may only open sites on the public internet. ${String(reason).replace(/[<>&]/g, '')}</p></body>`;

// Starts the proxy on 127.0.0.1 (a free port). Returns { port, server, close(), stats }.
function startEgressProxy(options = {}) {
  const env = options.env || process.env;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const lookup = options.lookup || dns.promises.lookup;
  const allow = options.allow || allowList(env);
  const stats = { allowed: 0, blocked: 0 };
  const recentBlocks = new Map();           // host -> last log time, so a page retrying is one line a minute
  const noteBlock = (error, kind) => {
    stats.blocked += 1;
    const last = recentBlocks.get(error.host) || 0;
    if (Date.now() - last > 60000) {
      recentBlocks.set(error.host, Date.now());
      log(`browser_egress_blocked kind=${kind} host=${error.host || ''} reason=${JSON.stringify(error.message)}`);
    }
  };
  const vet = (host, port) => vetDestination(host, port, { allow, lookup });

  const server = http.createServer(async (request, response) => {
    // plain http: the request line carries the full URL
    let url;
    try { url = new URL(request.url); } catch { response.writeHead(400).end(); return; }
    if (url.protocol !== 'http:') { response.writeHead(400).end(); return; }
    const port = Number(url.port) || 80;
    let address;
    try { address = await vet(url.hostname, port); } catch (error) {
      if (error.code === 'EGRESS_BLOCKED') noteBlock(error, 'http');
      response.writeHead(error.code === 'EGRESS_BLOCKED' ? 403 : 502, { 'content-type': 'text/html; charset=utf-8', 'x-egress-guard': 'blocked' });
      response.end(BLOCK_PAGE(error.message));
      return;
    }
    stats.allowed += 1;
    const headers = { ...request.headers };
    delete headers['proxy-connection']; delete headers['proxy-authorization'];
    const upstream = http.request({ host: address, port, method: request.method, path: `${url.pathname}${url.search}`, headers, setHost: false }, (res) => {
      response.writeHead(res.statusCode, res.statusMessage, res.headers);
      res.pipe(response);
    });
    upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    request.pipe(upstream);
  });

  // https and websockets: a tunnel to host:port, opened only to a vetted address
  server.on('connect', async (request, socket, head) => {
    socket.on('error', () => {});
    const match = String(request.url || '').match(/^\[?([^\]]+?)\]?:(\d{1,5})$/);
    if (!match) { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    const [, host, portText] = match;
    const port = Number(portText);
    let address;
    try { address = await vet(host, port); } catch (error) {
      if (error.code === 'EGRESS_BLOCKED') noteBlock(error, 'connect');
      socket.end(`HTTP/1.1 ${error.code === 'EGRESS_BLOCKED' ? '403 Forbidden' : '502 Bad Gateway'}\r\nx-egress-guard: blocked\r\n\r\n`);
      return;
    }
    stats.allowed += 1;
    const upstream = net.connect({ host: address, port }, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    socket.on('close', () => upstream.destroy());
  });
  server.on('clientError', (error, socket) => socket.destroy());

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref();                        // never keeps a finished worker alive
      const { port } = server.address();
      resolve({
        port,
        server,
        stats,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

// Chrome switches that send all of the browser's traffic through the proxy.
function egressChromiumArgs(port) {
  return [
    `--proxy-server=http://127.0.0.1:${port}`,
    '--proxy-bypass-list=<-loopback>',                         // no built-in bypass for localhost
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  ];
}

// Drops proxy switches someone put in AUTO_BROWSER_CHROMIUM_ARGS or the caller's args,
// so the guard's proxy is the only one.
function withoutProxyArgs(args = []) {
  return args.filter((arg) => !/^--(proxy-server|proxy-bypass-list|proxy-pac-url|no-proxy-server)(=|$)/.test(String(arg)));
}

// Whether a URL may be opened from the Live browser's address bar: http(s) to a name or a
// public IP (names are checked again by the proxy when the browser connects).
function isOpenableUrl(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl || '')); } catch { return false; }
  if (!/^https?:$/.test(url.protocol)) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (net.isIP(host)) return isPublicAddress(host);
  return true;
}

module.exports = {
  egressChromiumArgs,
  guardEnabled,
  isOpenableUrl,
  isPublicAddress,
  startEgressProxy,
  vetDestination,
  withoutProxyArgs,
};
