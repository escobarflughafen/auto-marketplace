'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { bookmarkUrl, createBookmarkStore } = require('../scripts/marketplace-live-bookmarks');
const { createLiveViewApi } = require('../scripts/marketplace-live-view');

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-bookmarks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('every site offers its feed and search; saved bookmarks are public pages only', (t) => {
  const store = createBookmarkStore({ rootDir: tempRoot(t) });
  const { builtIn, saved } = store.list();
  assert.deepEqual(saved, []);
  const byKey = Object.fromEntries(builtIn.map((b) => [`${b.site}:${b.type}`, b]));
  for (const key of ['facebook:homepage', 'facebook:search', 'goofish:homepage', 'goofish:search']) assert.ok(byKey[key], key);
  assert.equal(byKey['goofish:search'].needsQuery, true);
  assert.ok(builtIn.every((b) => b.collectable), 'built-in pages are pages that can be collected');

  const added = store.add({ label: '  Leica  on   闲鱼 ', url: 'https://www.goofish.com/search?q=leica' });
  assert.equal(added.label, 'Leica on 闲鱼');
  assert.equal(store.add({ label: 'again', url: 'https://www.goofish.com/search?q=leica' }).id, added.id, 'the same address is kept once');
  const other = store.add({ label: '', url: 'https://example.com/a' });
  assert.equal(other.label, 'example.com/a');
  const listed = store.list().saved;
  assert.deepEqual(listed.map((b) => [b.label, b.collectable]), [['Leica on 闲鱼', true], ['example.com/a', false]]);

  for (const url of ['http://127.0.0.1:21435/', 'http://10.10.20.1/', 'file:///etc/passwd', 'javascript:alert(1)', 'nonsense']) {
    assert.throws(() => store.add({ label: 'x', url }), (error) => error.status === 400, url);
  }
  assert.equal(store.remove(other.id), true);
  assert.equal(store.remove(other.id), false);
  assert.equal(store.list().saved.length, 1);
  assert.equal(bookmarkUrl('https://www.goofish.com/search?q={query}', '徕卡 M6'), 'https://www.goofish.com/search?q=%E5%BE%95%E5%8D%A1%20M6');
  assert.throws(() => bookmarkUrl('https://www.goofish.com/search?q={query}', ' '), /Search words/);
});

test('bookmarks API: read tokens list, only admin adds or removes', async (t) => {
  const root = tempRoot(t);
  const api = createLiveViewApi({ rootDir: root }, { MARKETPLACE_LIVE_VIEW: '1' });
  t.after(() => api.close());
  const call = async (method, access, body) => {
    const out = {};
    const raw = body ? Buffer.from(JSON.stringify(body)) : null;
    const request = { method, headers: {}, socket: { setNoDelay() {} }, [Symbol.asyncIterator]: async function* () { if (raw) yield raw; } };
    await api.handle(request, {}, new URL('/api/live-bookmarks', 'http://x'), access, {
      writeJson: (response, status, payload) => { out.status = status; out.body = payload; },
      writeAuthError: (response, a) => { out.status = a.role ? 403 : 401; },
    });
    return out;
  };
  const reader = { role: 'readonly', canWrite: false };
  const admin = { role: 'admin', canWrite: true };
  assert.equal((await call('GET', reader)).status, 200);
  assert.equal((await call('POST', reader, { label: 'x', url: 'https://example.com/' })).status, 403);
  const added = await call('POST', admin, { label: 'Example', url: 'https://example.com/' });
  assert.equal(added.status, 201);
  assert.equal((await call('POST', admin, { label: 'LAN', url: 'http://192.168.1.1/' })).status, 400);
  assert.equal((await call('GET', reader)).body.saved.length, 1);
  assert.equal((await call('POST', admin, { action: 'remove', id: added.body.bookmark.id })).body.removed, true);
  assert.equal((await call('GET', { role: '', canWrite: false })).status, 401);
});
