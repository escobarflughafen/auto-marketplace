'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { redactionReason, sensitiveField, stripScripts } = require('../scripts/marketplace-live-recording');
const { summarizeState } = require('../scripts/marketplace-live-sessions');

test('recorder never keeps text typed into login, password or code fields', () => {
  assert.equal(sensitiveField({ type: 'password' }), 'password field');
  assert.equal(sensitiveField({ type: 'text', name: 'pass' }), 'password field');
  assert.equal(sensitiveField({ type: 'text', autocomplete: 'current-password' }), 'password field');
  assert.equal(sensitiveField({ type: 'email' }), 'login identifier field');
  assert.equal(sensitiveField({ type: 'text', name: 'email' }), 'login identifier field');
  assert.equal(sensitiveField({ type: 'text', autocomplete: 'username' }), 'login identifier field');
  assert.equal(sensitiveField({ type: 'text', autocomplete: 'one-time-code' }), 'verification code field');
  assert.equal(sensitiveField({ type: 'text', name: 'approvals_code' }), 'verification code field');
  assert.equal(sensitiveField({ type: 'text', ariaLabel: 'Email or phone number' }), 'login field');
  assert.equal(sensitiveField({ type: 'search', name: 'q', ariaLabel: 'Search Marketplace' }), '', 'search text is kept');
  assert.equal(sensitiveField(null), '');
});

test('recorded HTML has script bodies and password values removed', () => {
  const html = '<html><script>var token="SECRET_DTSG"</script><script src="a.js"></script><input type="password" value="hunter2"><p>ok</p></html>';
  const out = stripScripts(html);
  assert.ok(!out.includes('SECRET_DTSG'));
  assert.ok(!out.includes('hunter2'));
  assert.ok(out.includes('<script src="a.js">'));
  assert.ok(out.includes('<p>ok</p>'));
});

test('session summary says whether Facebook is signed in without exposing values', () => {
  const future = Date.now() / 1000 + 86400;
  const s = summarizeState({ cookies: [
    { name: 'c_user', value: '1000123', domain: '.facebook.com', expires: future },
    { name: 'xs', value: 'secret', domain: '.facebook.com', expires: future },
    { name: 'NID', value: 'g', domain: '.google.com', expires: -1 },
  ], origins: [{ origin: 'https://www.facebook.com', localStorage: [] }] });
  assert.equal(s.facebookLoggedIn, true);
  assert.equal(s.cookieCount, 3);
  assert.deepEqual(s.domains, ['facebook.com', 'google.com']);
  assert.ok(!JSON.stringify(s).includes('secret') && !JSON.stringify(s).includes('1000123'), 'no cookie values in the summary');
  assert.equal(summarizeState({ cookies: [{ name: 'c_user', value: '1', domain: '.facebook.com', expires: 1 }] }).facebookLoggedIn, false, 'expired login is not signed in');
});

test('typed text is kept only for fields known to be ordinary text boxes', () => {
  assert.equal(redactionReason({ tag: 'input', type: 'search', name: 'q' }), '', 'search box kept');
  assert.equal(redactionReason({ tag: 'textarea', type: '' }), '', 'message box kept');
  assert.equal(redactionReason(null), 'unknown field', 'nothing focused: redacted');
  assert.equal(redactionReason({ tag: 'div', type: '' }), 'unknown field', 'focus on a layer, as when a click misses the field: redacted');
  assert.equal(redactionReason({ tag: 'iframe', type: '' }), 'unknown field', 'a field inside a frame cannot be checked: redacted');
  assert.equal(redactionReason({ tag: 'div', type: '', editable: true }), 'unknown field');
  assert.equal(redactionReason({ tag: 'input', type: 'text', name: 'name', formHasPassword: true }), 'field in a login form');
  assert.equal(redactionReason({ tag: 'input', type: 'password' }), 'password field');
});

// ---- following tabs, API responses, full-page screenshots
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { apiCaptureFor, createRecorder, parseApiBody, stripViewerData } = require('../scripts/marketplace-live-recording');

test('only page data APIs are kept, never the ones about the signed-in viewer', () => {
  assert.deepEqual(apiCaptureFor('https://h5api.m.goofish.com/h5/mtop.taobao.idle.pc.detail/1.0/?jsv=2'), { site: 'goofish', name: 'mtop.taobao.idle.pc.detail' });
  assert.equal(apiCaptureFor('https://h5api.m.goofish.com/h5/mtop.taobao.idlemessage.pc.loginuser.get/1.0/').skip, true);
  assert.equal(apiCaptureFor('https://h5api.m.goofish.com/h5/mtop.idle.web.user.page.nav/1.0/').skip, true);
  assert.equal(apiCaptureFor('https://www.facebook.com/api/graphql/'), null, 'Facebook GraphQL is not kept');
  assert.equal(apiCaptureFor('https://evil.example/h5/mtop.taobao.idle.pc.detail/1.0/'), null);
});

test('viewer fields are removed from kept API responses and JSONP is read', () => {
  const body = parseApiBody('mtopjsonp3({"ret":["SUCCESS::ok"],"data":{"buyerDO":{"buyerId":42},"b2cBuyerDO":{},"trackParams":{"buyerId":"42","buyerOptions":"x","itemId":"7"},"itemDO":{"title":"t"}}})');
  const kept = stripViewerData(body);
  assert.deepEqual(kept.data, { trackParams: { itemId: '7' }, itemDO: { title: 't' } });
  assert.equal(parseApiBody('not json'), null);
});

class FakeCdp {
  static tabs = new Map();      // wsUrl -> page state
  static opened = [];
  constructor(wsUrl) { this.wsUrl = wsUrl; this.listeners = new Map(); this.closed = false; this.sent = []; }
  async open() { FakeCdp.opened.push(this); return this; }
  on(event, fn) { if (!this.listeners.has(event)) this.listeners.set(event, new Set()); this.listeners.get(event).add(fn); }
  emit(event, payload) { for (const fn of this.listeners.get(event) || []) fn(payload); }
  close() { if (!this.closed) { this.closed = true; this.emit('close'); } }
  async send(method, params = {}) {
    this.sent.push(method);
    const tab = FakeCdp.tabs.get(this.wsUrl) || {};
    if (method === 'Runtime.evaluate') {
      if (String(params.expression).includes('elementFromPoint')) return { result: { value: { tag: 'a', text: tab.element || '' } } };
      if (String(params.expression).includes('activeElement')) return { result: { value: null } };
      return { result: { value: { url: tab.url, title: tab.title, text: tab.title, html: '<p>x</p>', viewport: {}, links: 0, listingCards: 0, forms: [], hasPasswordField: false } } };
    }
    if (method === 'Page.getLayoutMetrics') return { cssContentSize: { width: 1440, height: 5000 }, cssLayoutViewport: { clientWidth: 1440, clientHeight: 1200 } };
    if (method === 'Page.captureScreenshot') return { data: Buffer.from(params.captureBeyondViewport ? 'FULL' : 'VIEW').toString('base64') };
    if (method === 'Network.getResponseBody') return { body: JSON.stringify({ ret: ['SUCCESS::ok'], data: { buyerDO: { buyerId: 9 }, itemDO: { title: tab.title } } }), base64Encoded: false };
    if (method === 'Network.getCookies') return { cookies: [] };
    return {};
  }
}

test('the recording follows the tab that input goes to, keeps its API responses and a whole-page picture', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-'));
  FakeCdp.tabs.set('ws://search', { url: 'https://www.goofish.com/search?q=m3', title: 'search', element: 'card' });
  FakeCdp.tabs.set('ws://item', { url: 'https://www.goofish.com/item?id=1', title: 'item', element: 'photo' });
  FakeCdp.opened = [];
  const recorder = createRecorder({ rootDir, CdpConnection: FakeCdp, classify: () => ({ type: 'other' }) });
  const browser = { id: 'b1', browser: 'Chrome/158' };   // no port: no browser-level tab watch in this test
  const summary = await recorder.start(browser, { targetId: 'T-search', webSocketDebuggerUrl: 'ws://search' });
  assert.equal(summary.pages.length, 1);
  assert.equal(summary.pages[0].fullPage, true);
  const dir = path.join(rootDir, 'artifacts', 'recordings', summary.id);
  assert.equal(fs.readFileSync(path.join(dir, 'pages', '001-full.jpg'), 'utf8'), 'FULL');
  assert.equal(fs.readFileSync(path.join(dir, 'pages', '001.jpg'), 'utf8'), 'VIEW');

  // a click sent to the item tab moves the recording there before the element is looked up
  const searchCdp = FakeCdp.opened[0];
  await recorder.beforeInput('b1', { type: 'mouse', phase: 'down', button: 'left' }, { x: 250, y: 400 }, { targetId: 'T-item', webSocketDebuggerUrl: 'ws://item', url: 'https://www.goofish.com/item?id=1' });
  assert.equal(searchCdp.closed, true, 'the old tab connection is closed');
  assert.equal(recorder.status('b1').id, summary.id, 'closing the old connection does not stop the recording');
  const itemCdp = FakeCdp.opened[1];

  // the item tab's detail response is kept without the viewer's fields; the viewer-only API is not
  itemCdp.emit('Network.responseReceived', { requestId: 'r1', type: 'XHR', response: { url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idle.pc.detail/1.0/?a=1', status: 200 } });
  itemCdp.emit('Network.responseReceived', { requestId: 'r2', type: 'XHR', response: { url: 'https://h5api.m.goofish.com/h5/mtop.taobao.idlemessage.pc.loginuser.get/1.0/', status: 200 } });
  itemCdp.emit('Network.loadingFinished', { requestId: 'r1', encodedDataLength: 100 });
  itemCdp.emit('Network.loadingFinished', { requestId: 'r2', encodedDataLength: 100 });
  await new Promise((r) => setImmediate(r));
  await recorder.snapshot('b1');

  const final = recorder.stop('b1');
  const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const click = events.find((e) => e.type === 'mouse_down');
  assert.equal(click.element.text, 'photo', 'the click is looked up on the tab it went to');
  assert.ok(events.some((e) => e.type === 'tab_switched' && e.reason === 'input' && e.to === 'T-item'));
  const apis = events.filter((e) => e.type === 'api');
  assert.deepEqual(apis.map((e) => e.api), ['mtop.taobao.idle.pc.detail']);
  const kept = JSON.parse(fs.readFileSync(path.join(dir, apis[0].file), 'utf8'));
  assert.deepEqual(kept.body.data, { itemDO: { title: 'item' } });
  assert.equal(final.apiResponses, 1);
  const itemPage = final.pages.find((p) => p.url.includes('item?id=1'));
  assert.deepEqual(itemPage.apis, [apis[0].file]);
  assert.equal(itemPage.tab, 'T-item');
  assert.ok(recorder.filePath(summary.id, apis[0].file));
  assert.ok(recorder.filePath(summary.id, 'pages/002-full.jpg'));
  assert.equal(recorder.filePath(summary.id, 'api/../../x.json'), null);
});

test('when the recorded tab closes, the recording goes back to the tab it came from', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-'));
  FakeCdp.opened = [];
  const recorder = createRecorder({ rootDir, CdpConnection: FakeCdp, classify: () => ({ type: 'other' }) });
  await recorder.start({ id: 'b2', browser: 'x' }, { targetId: 'T-search', webSocketDebuggerUrl: 'ws://search' });
  await recorder.beforeInput('b2', { type: 'wheel', deltaY: 10 }, { x: 1, y: 1 }, { targetId: 'T-item', webSocketDebuggerUrl: 'ws://item' });
  FakeCdp.opened[1].close();                       // the item tab is closed
  await new Promise((r) => setImmediate(r));
  assert.ok(recorder.status('b2'), 'still recording');
  const final = recorder.stop('b2');
  const dir = path.join(rootDir, 'artifacts', 'recordings', final.id);
  const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.type === 'tab_switched' && e.reason === 'closed' && e.to === 'T-search'));
});
