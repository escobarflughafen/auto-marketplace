const assert = require('node:assert/strict');
const test = require('node:test');
const { attemptSignal, cellFromSignals, summarizeHostHealth } = require('../scripts/marketplace-host-health');

// failures as they were recorded on staging, 2026-12
const failed = (error, errorCode = '') => ({ outcome: 'failed', error, errorCode });

test('each failure says something about the browser, or is left out', () => {
  assert.deepEqual(attemptSignal(failed('Goofish (闲鱼) collect stopped: no_results_signed_out', 'signed_out')), { signal: 'blocked', reason: 'Signed out' });
  assert.equal(attemptSignal(failed('Goofish needs a logged-in session to show item details (FAIL_SYS_SESSION_EXPIRED::Session过期)')).reason, 'Signed out (session expired)');
  assert.equal(attemptSignal(failed('Facebook showed its default area instead of Calgary, Alberta; "calgary" is not a Marketplace area it knows.')).reason, 'Area not recognised: Calgary, Alberta');
  assert.equal(attemptSignal(failed("Listing details are not accessible: Facebook did not show this listing's details", 'detail_inaccessible')).reason, 'Listing not shown');
  assert.match(attemptSignal(failed('frame.waitForSelector: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator(\'form input\')')).reason, /search box never appeared/);
  assert.equal(attemptSignal(failed('Target page, context or browser has been closed')).reason, 'Browser closed or crashed');
  // the site said the listing is gone: the page loaded, so the browser is fine
  assert.equal(attemptSignal(failed('This listing is no longer available', 'listing_unavailable')).signal, 'ok');
  // not the browser
  for (const error of ['db.prepare is not a function', 'Lease expired', 'Worker restarted before finishing', 'Cancelled']) {
    assert.equal(attemptSignal(failed(error)), null, error);
  }
  assert.equal(attemptSignal({ outcome: null }), null, 'still running');
});

test('trouble that hides in a success', () => {
  assert.equal(attemptSignal({ outcome: 'succeeded', result: { count: 60, stopReason: 'stable_results' } }).signal, 'ok');
  assert.equal(attemptSignal({ outcome: 'succeeded', result: { count: 0, stopReason: 'loading_without_results' } }).reason, 'No results (loading without results)');
  assert.equal(attemptSignal({ outcome: 'succeeded', result: { count: 0 } }).reason, 'No results');
  assert.equal(attemptSignal({ outcome: 'succeeded', result: { count: 40, rounds: [{ count: 40 }, { error: 'default area' }] } }).signal, 'ok', 'one round off is not trouble');
  assert.match(attemptSignal({ outcome: 'succeeded', result: { rounds: [{ error: 'x' }, { error: 'y' }] } }).reason, /^Every round failed/);
  assert.equal(attemptSignal({ outcome: 'succeeded', result: { listingId: '1', availability: 'unknown' } }).signal, 'ok', 'a resolve');
});

test('a cell: the latest word, unless the last few were mostly trouble', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const at = (hoursAgo) => new Date(now - hoursAgo * 3_600_000).toISOString();
  const s = (signal, hoursAgo, reason = '') => ({ signal, at: at(hoursAgo), reason });
  assert.equal(cellFromSignals([], { now }).status, 'unknown');
  assert.equal(cellFromSignals([s('ok', 1), s('degraded', 2)], { now }).status, 'ok');
  const shaky = cellFromSignals([s('ok', 1), s('degraded', 2, 'Timed out'), s('degraded', 3, 'Timed out'), s('degraded', 4, 'Timed out')], { now });
  assert.equal(shaky.status, 'degraded');
  assert.match(shaky.reason, /^3 of the last 4 had trouble: Timed out/);
  const blocked = cellFromSignals([s('blocked', 1, 'Signed out'), s('ok', 2)], { now });
  assert.deepEqual([blocked.status, blocked.reason, blocked.lastOkAt], ['blocked', 'Signed out', at(2)]);
  assert.equal(cellFromSignals([s('ok', 30)], { now }).stale, true, 'over a day old');
});

test('one row per browser, one cell per kind of task it runs', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const hosts = [
    { workerId: 'local-worker-01', profileId: 'gf-main', site: 'goofish', readiness: 'unknown', online: true, capabilities: ['goofish_search', 'goofish_detail'], publicCapabilities: ['facebook_search', 'facebook_detail'], health: { state: 'idle' } },
    { workerId: 'local-worker-01', profileId: 'fb-main', site: 'facebook', readiness: 'blocked', online: true, capabilities: ['facebook_homepage', 'facebook_explore'], publicCapabilities: ['facebook_search'] },
  ];
  const attempts = [
    { profileId: 'gf-main', strategy: 'goofish_search', outcome: 'failed', error: 'Goofish (闲鱼) collect stopped: no_results_signed_out', errorCode: 'signed_out', startedAt: at(5), endedAt: at(4) },
    { profileId: 'gf-main', strategy: 'goofish_search', outcome: 'succeeded', result: { count: 20 }, startedAt: at(70), endedAt: at(65) },
    { profileId: 'gf-main', strategy: 'facebook_detail', outcome: 'succeeded', result: {}, startedAt: at(10), endedAt: at(9) },
    { profileId: 'gf-main', strategy: 'facebook_search', outcome: 'failed', error: 'Lease expired', startedAt: at(3), endedAt: at(2) },
    { profileId: 'fb-main', strategy: 'facebook_search', outcome: 'succeeded', result: { count: 60 }, startedAt: at(8), endedAt: at(7) },
  ];
  const rows = summarizeHostHealth({ hosts, attempts }, { now, profileNames: new Map([['gf-main', 'goofish-main']]) });
  const gf = rows.find((row) => row.profileId === 'gf-main');
  const fb = rows.find((row) => row.profileId === 'fb-main');
  assert.equal(gf.profileName, 'goofish-main', 'named from the server profiles folder');
  assert.deepEqual(gf.cells.map((cell) => [cell.label, cell.status]), [
    ['Facebook search', 'unknown'],    // only a lease expiry: says nothing
    ['Facebook resolve', 'ok'],
    ['Goofish search', 'blocked'],
    ['Goofish resolve', 'unknown'],
  ]);
  assert.equal(gf.cells[2].lastOkAt, at(65));
  assert.equal(gf.browserState, 'idle');
  // the worker reports the Facebook browser blocked: what needs its sign-in is blocked, a public search still works
  assert.deepEqual(fb.cells.map((cell) => [cell.strategy, cell.status]), [
    ['facebook_search', 'ok'],
    ['facebook_explore', 'blocked'],
    ['facebook_homepage', 'blocked'],
  ]);
  assert.match(fb.cells[1].reason, /reports this browser blocked on facebook/);
});

test('a browser that reports for both sites is one row, and a block on one site leaves the other', () => {
  const hosts = [
    { workerId: 'w', profileId: 'p', site: 'goofish', readiness: 'blocked', online: true, reportedAt: '2026-12-10T10:00:00Z', capabilities: ['goofish_search'], publicCapabilities: ['facebook_search'] },
    { workerId: 'w', profileId: 'p', site: 'facebook', readiness: 'ready', online: false, reportedAt: '2026-12-10T09:00:00Z', capabilities: ['facebook_explore'], publicCapabilities: ['facebook_search'] },
    { workerId: 'w', profileId: 'gone', site: 'goofish', readiness: 'unknown', online: false, reportedAt: '2026-12-09T09:00:00Z', capabilities: ['goofish_search'], publicCapabilities: [] },
  ];
  const rows = summarizeHostHealth({ hosts, attempts: [] });
  assert.deepEqual(rows.map((row) => [row.profileId, row.online]), [['p', true], ['gone', false]], 'online first');
  assert.deepEqual(rows[0].sites, ['goofish', 'facebook']);
  assert.deepEqual(rows[0].cells.map((cell) => [cell.strategy, cell.status]), [
    ['facebook_search', 'unknown'],
    ['facebook_explore', 'unknown'],
    ['goofish_search', 'blocked'],
  ]);
});
