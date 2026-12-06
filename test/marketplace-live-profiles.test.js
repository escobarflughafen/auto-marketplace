const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { once } = require('node:events');
const { createLiveViewApi } = require('../scripts/marketplace-live-view');
const { inferProfileSite } = require('../scripts/marketplace-task-profile');

test('live profiles API creates, edits, renames, lists metadata, and safely deletes browser profiles', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-live-profiles-'));
  let referencedProfile = '';
  const liveView = createLiveViewApi({
    rootDir,
    profileReferenced: async (name) => (name === referencedProfile ? 'referenced by local worker local-worker-01' : null),
  }, { MARKETPLACE_LIVE_VIEW: '1' });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const access = { role: token === 'admin' ? 'admin' : token ? 'read' : '', canRead: Boolean(token), canWrite: token === 'admin' };
    const helpers = {
      writeJson: (response, status, payload) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      },
      writeAuthError: (response, acc) => {
        response.writeHead(acc.role ? 403 : 401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'Forbidden' }));
      },
    };
    const handled = await liveView.handle(req, res, url, access, helpers);
    if (!handled) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    liveView.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const request = async (route, token, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(base + route, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  // Read-only cannot create.
  assert.equal((await request('/api/live-profiles', 'reader', { name: 'gf-acct-2', site: 'goofish' })).status, 403);

  // Invalid names rejected.
  assert.equal((await request('/api/live-profiles', 'admin', { name: '../escape', site: 'goofish' })).status, 400);

  // Create profile.
  const created = await request('/api/live-profiles', 'admin', {
    name: 'gf-acct-2', site: 'goofish', label: 'Backup Goofish', notes: 'Secondary account',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.profile.name, 'gf-acct-2');
  assert.equal(created.body.profile.site, 'goofish');
  assert.equal(created.body.profile.label, 'Backup Goofish');
  assert.equal(created.body.profile.notes, 'Secondary account');

  // Duplicate rejected with 409.
  assert.equal((await request('/api/live-profiles', 'admin', { name: 'gf-acct-2', site: 'goofish' })).status, 409);

  // Listed in /api/live-browsers with profileDetails.
  const listed = await request('/api/live-browsers', 'reader');
  assert.ok(listed.body.profiles.includes('gf-acct-2'));
  const detail = listed.body.profileDetails.find((p) => p.name === 'gf-acct-2');
  assert.equal(detail.label, 'Backup Goofish');
  assert.equal(detail.site, 'goofish');

  // Edit metadata + rename.
  const patched = await request('/api/live-profiles/gf-acct-2', 'admin', {
    newName: 'gf-acct-secondary', site: 'facebook', label: 'FB Main', notes: 'Updated',
  }, 'PATCH');
  assert.equal(patched.status, 200);
  assert.equal(patched.body.profile.name, 'gf-acct-secondary');
  assert.equal(patched.body.profile.site, 'facebook');
  assert.equal(patched.body.profile.label, 'FB Main');
  assert.equal(fs.existsSync(path.join(rootDir, 'profiles', 'gf-acct-2')), false);
  assert.equal(fs.existsSync(path.join(rootDir, 'profiles', 'gf-acct-secondary')), true);

  // Referenced profiles refuse both rename and delete with 409.
  referencedProfile = 'gf-acct-secondary';
  assert.equal((await request('/api/live-profiles/gf-acct-secondary', 'admin', { newName: 'gf-acct-blocked' }, 'PATCH')).status, 409);
  assert.equal((await request('/api/live-profiles/gf-acct-secondary', 'admin', undefined, 'DELETE')).status, 409);
  assert.equal(fs.existsSync(path.join(rootDir, 'profiles', 'gf-acct-secondary')), true);
  referencedProfile = '';

  // Delete profile moves it to .trash instead of rm -rf, and .trash is hidden from listing.
  const deleted = await request('/api/live-profiles/gf-acct-secondary', 'admin', undefined, 'DELETE');
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, true);
  assert.ok(deleted.body.trashedTo);
  assert.equal(fs.existsSync(path.join(rootDir, 'profiles', 'gf-acct-secondary')), false);
  assert.equal(fs.existsSync(path.join(rootDir, 'profiles', '.trash', deleted.body.trashedTo)), true);
  const afterDelete = await request('/api/live-browsers', 'reader');
  assert.equal(afterDelete.body.profiles.includes('.trash'), false);

  // Shared site inference uses word boundaries ("offbeat" is not facebook).
  assert.equal(inferProfileSite('offbeat'), 'goofish');
  assert.equal(inferProfileSite('fb-main'), 'facebook');
  assert.equal(inferProfileSite('facebook-marketplace'), 'facebook');
});

test('a profile is referenced only by local worker records and workers still active', () => {
  const { profileReference } = require('../scripts/marketplace-task-profile');
  const now = Date.parse('2026-12-06T12:00:00Z');
  const base = { name: 'fb-main', profileId: 'p1', now };
  assert.equal(profileReference(base), null);
  assert.match(profileReference({ ...base, localWorkers: [{ id: 'local-worker-01', facebookProfile: 'fb-main', running: false }] }), /local-worker-01 \(ended; remove it/);
  assert.match(profileReference({ ...base, activeHosts: [{ profileId: 'p1', workerId: 'w1' }] }), /in use by worker w1/);
  const remote = (lastSeenAt, endedAt = '') => [{ workerId: 'w2', lastSeenAt, endedAt, capabilities: { hosts: [{ profileId: 'p1' }] } }];
  assert.match(profileReference({ ...base, remoteWorkers: remote('2026-12-06T11:58:00Z') }), /w2/, 'seen two minutes ago');
  assert.equal(profileReference({ ...base, remoteWorkers: remote('2026-11-06T12:00:00Z') }), null, 'a worker gone for a month no longer holds it');
  assert.equal(profileReference({ ...base, remoteWorkers: remote('2026-12-06T11:59:00Z', '2026-12-06T11:59:30Z') }), null, 'an ended session does not hold it');
});
