'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const { createServer } = require('../scripts/serve-marketplace-homepage');
const { createLiveViewApi } = require('../scripts/marketplace-live-view');

test('security hardening: /files/* restricts reads to artifact images/markdown, blocks traversal/symlinks/DBs, and sets security headers', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-sec-files-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const artifactsTestDir = path.join(process.cwd(), 'artifacts', 'marketplace-homepage', 'security-test-tmp');
  fs.mkdirSync(artifactsTestDir, { recursive: true });
  const allowedPng = path.join(artifactsTestDir, 'sample.png');
  const blockedDb = path.join(artifactsTestDir, 'secret.db');
  const escapeLink = path.join(artifactsTestDir, 'escape.md');
  fs.writeFileSync(allowedPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(blockedDb, 'sqlite-bytes');
  fs.symlinkSync(path.join(process.cwd(), 'package.json'), escapeLink);

  const server = createServer({ dbPath, adminToken: 'admin-sec-tok', readOnlyToken: 'read-sec-tok' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(artifactsTestDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const get = (route, token = 'read-sec-tok') => fetch(base + route, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

  // Legitimate artifact image succeeds with security headers.
  const ok = await get('/files/artifacts/marketplace-homepage/security-test-tmp/sample.png');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(ok.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(ok.headers.get('x-frame-options'), 'SAMEORIGIN');

  // Non-artifact files, DBs, traversal, and symlink escapes are all blocked (404).
  for (const blocked of [
    '/files/package.json',
    '/files/secrets/facebook-credentials.json',
    '/files/artifacts/marketplace-homepage/security-test-tmp/secret.db',
    '/files/artifacts/marketplace-homepage/security-test-tmp/escape.md',
    '/files/artifacts/../../package.json',
  ]) {
    const res = await get(blocked);
    assert.equal(res.status, 404, `expected 404 for ${blocked}, got ${res.status}`);
  }

  // GET /api/credentials rejects read-only (403) and omits credentialsPath for admin.
  const roCreds = await get('/api/credentials', 'read-sec-tok');
  assert.equal(roCreds.status, 403);
  const adminCreds = await get('/api/credentials', 'admin-sec-tok');
  assert.equal(adminCreds.status, 200);
  const adminCredsBody = await adminCreds.json();
  assert.equal('credentialsPath' in adminCredsBody, false);
  assert.equal(adminCreds.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(adminCreds.headers.get('referrer-policy'), 'no-referrer');

  // Oversized JSON body (>4 MB) is rejected with 413.
  const huge = JSON.stringify({ data: 'x'.repeat(4 * 1024 * 1024 + 1024) });
  const tooLarge = await fetch(base + '/api/credentials/active', {
    method: 'POST',
    headers: { authorization: 'Bearer admin-sec-tok', 'content-type': 'application/json' },
    body: huge,
  });
  assert.equal(tooLarge.status, 413);
});

test('security hardening: Live View /api/live-browsers/open rejects loopback, metadata, and private LAN URLs', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-sec-live-'));
  const liveView = createLiveViewApi({ rootDir }, { MARKETPLACE_LIVE_VIEW: '1' });
  t.after(() => {
    liveView.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const callOpen = async (url) => {
    const body = Buffer.from(JSON.stringify({ url }));
    const req = {
      method: 'POST',
      async *[Symbol.asyncIterator]() { yield body; },
    };
    let status = 0;
    let payload = null;
    const res = {};
    const helpers = {
      writeJson: (_r, code, data) => { status = code; payload = data; },
      writeAuthError: (_r, acc) => { status = acc.role ? 403 : 401; },
    };
    const handled = await liveView.handle(
      req,
      res,
      new URL('http://127.0.0.1/api/live-browsers/open'),
      { role: 'admin', canRead: true, canWrite: true },
      helpers,
    );
    assert.equal(handled, true);
    return { status, payload };
  };

  for (const blockedUrl of [
    'http://127.0.0.1:21435/',
    'http://localhost:21435/',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.10.20.3:21436/',
    'file:///etc/passwd',
  ]) {
    const result = await callOpen(blockedUrl);
    assert.equal(result.status, 400, `expected 400 for ${blockedUrl}, got ${result.status}`);
  }
});
