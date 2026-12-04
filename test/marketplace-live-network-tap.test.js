'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createNetworkTap, ROUTE_CHANGE_GRACE_MS } = require('../scripts/marketplace-live-network-tap');

// A stand-in for the live view's CdpConnection: records what is sent, lets the test emit events.
function fakeCdp() {
  const connections = [];
  class FakeCdp {
    constructor(wsUrl) { this.wsUrl = wsUrl; this.sent = []; this.listeners = new Map(); this.closed = false; connections.push(this); }
    async open() { return this; }
    async send(method, params = {}) {
      this.sent.push(method);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Network.getResponseBody') return { body: `body-${params.requestId}`, base64Encoded: false };
      return {};
    }
    on(event, fn) { if (!this.listeners.has(event)) this.listeners.set(event, []); this.listeners.get(event).push(fn); }
    emit(event, payload) { for (const fn of this.listeners.get(event) || []) fn(payload); }
    close() { this.closed = true; this.emit('close'); }
  }
  return { FakeCdp, connections };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('the tap keeps wanted API responses per tab, and forgets them on a new document', async () => {
  const { FakeCdp, connections } = fakeCdp();
  const tap = createNetworkTap({
    CdpConnection: FakeCdp,
    fetchJson: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/x' }),
    wants: (url) => url.includes('/h5/'),
  });
  tap.ensure('profile-a', 9222);
  await tick();
  const browserWs = connections[0];
  assert.ok(browserWs.sent.includes('Target.setDiscoverTargets'), 'finds tabs, open and new');
  assert.equal(tap.count('profile-a', 'T1'), -1, 'no tab yet');

  browserWs.emit('Target.targetCreated', { targetInfo: { targetId: 'T1', type: 'page', url: 'https://www.goofish.com/' } });
  browserWs.emit('Target.targetCreated', { targetInfo: { targetId: 'W1', type: 'service_worker', url: '' } });
  await tick(); await tick();
  const tab = connections.find((c) => c.wsUrl.endsWith('/page/T1'));
  assert.ok(tab, 'a page tab is tapped');
  assert.equal(connections.some((c) => c.wsUrl.endsWith('/page/W1')), false, 'workers are not');
  assert.deepEqual(tab.sent.filter((m) => m !== 'Page.getFrameTree'), ['Page.enable', 'Network.enable']);

  tab.emit('Network.responseReceived', { requestId: 'r1', type: 'XHR', response: { url: 'https://h5api.m.goofish.com/h5/feed/', status: 200 } });
  tab.emit('Network.responseReceived', { requestId: 'r2', type: 'Image', response: { url: 'https://h5api.m.goofish.com/h5/pic.jpg', status: 200 } });
  tab.emit('Network.responseReceived', { requestId: 'r3', type: 'XHR', response: { url: 'https://www.goofish.com/other', status: 200 } });
  for (const id of ['r1', 'r2', 'r3']) tab.emit('Network.loadingFinished', { requestId: id, encodedDataLength: 10 });
  await tick();
  assert.deepEqual(tap.responses('profile-a', 'T1').map((r) => [r.url, r.body]), [['https://h5api.m.goofish.com/h5/feed/', 'body-r1']]);

  // an in-page route change keeps only the last few seconds
  const held = tap.responses('profile-a', 'T1'); // a copy: callers cannot change what the tap holds
  held.length = 0;
  assert.equal(tap.count('profile-a', 'T1'), 1);
  tab.emit('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://www.goofish.com/search?q=x' });
  assert.equal(tap.count('profile-a', 'T1'), 1, `responses from the last ${ROUTE_CHANGE_GRACE_MS}ms stay`);
  tab.emit('Page.frameNavigated', { frame: { id: 'child', parentId: 'main', url: 'about:blank' } });
  assert.equal(tap.count('profile-a', 'T1'), 1, 'a subframe navigating changes nothing');
  tab.emit('Page.frameNavigated', { frame: { id: 'main', url: 'https://www.goofish.com/item?id=1' } });
  assert.equal(tap.count('profile-a', 'T1'), 0, 'a new document starts empty');

  browserWs.emit('Target.targetDestroyed', { targetId: 'T1' });
  assert.equal(tab.closed, true);
  assert.equal(tap.count('profile-a', 'T1'), -1);

  tap.retain([]);
  assert.equal(browserWs.closed, true, 'a browser no longer listed is let go');
  tap.shutdown();
});
