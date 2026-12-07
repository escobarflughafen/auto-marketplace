const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseTimespan, timeFunctionOffset, resolveTimeValue } = require('../scripts/lite-kql-time');
const { parseLiteKql } = require('../scripts/lite-kql-parser');
const { planLiteKql } = require('../scripts/lite-kql-planner');
const { buildLiteListingsQuery, buildLiteCountQuery } = require('../scripts/lite-kql-sqlite');
const { buildLiteCountQuery: buildPostgresLiteCountQuery } = require('../scripts/lite-kql-postgres');
const { completeLiteKql } = require('../scripts/lite-kql-authoring');
const {
  openMarketplaceHomepageDatabase,
  closeMarketplaceHomepageDatabase,
  upsertHomepageListing,
} = require('../scripts/marketplace-homepage-db');

const NOW = Date.parse('2026-12-07T12:00:00.000Z');

test('timespans read KQL units', () => {
  assert.equal(parseTimespan('7d'), 7 * 86_400_000);
  assert.equal(parseTimespan('1.5h'), 5_400_000);
  assert.equal(parseTimespan('30m'), 1_800_000);
  assert.equal(parseTimespan('90s'), 90_000);
  assert.equal(parseTimespan('250ms'), 250);
  assert.equal(parseTimespan('-1h'), -3_600_000);
  assert.equal(parseTimespan('7'), null, 'a bare number has no unit');
  assert.equal(parseTimespan('2w'), null, 'KQL has no week unit');
  assert.deepEqual(timeFunctionOffset('ago', ['1d']), { offsetMs: -86_400_000 });
  assert.deepEqual(timeFunctionOffset('now', []), { offsetMs: 0 });
  assert.deepEqual(timeFunctionOffset('now', ['-1h']), { offsetMs: -3_600_000 });
  assert.match(timeFunctionOffset('ago', []).error, /one timespan/);
  assert.equal(resolveTimeValue({ offsetMs: -86_400_000 }, NOW), '2026-12-06T12:00:00.000Z');
});

test('timespans take a + sign and finer units, rounded to whole milliseconds', () => {
  assert.equal(parseTimespan('+1h'), 3_600_000);
  assert.equal(parseTimespan('100us'), 0);
  assert.equal(parseTimespan('2500microseconds'), 3);
  assert.equal(parseTimespan('10000ticks'), 1);
  assert.equal(parseTimespan('0.5ms'), 1);
  assert.ok(Object.is(parseTimespan('-0.4ms'), 0), 'no negative zero');
  assert.deepEqual(timeFunctionOffset('ago', ['-1h']), { offsetMs: 3_600_000 }, 'ago(-1h) is an hour ahead, as in KQL');
});

test('times out of range or unknown functions are errors, not crashes', () => {
  assert.equal(parseTimespan('1e400d'), null);
  assert.match(timeFunctionOffset('ago', ['999999999999d']).error, /too far from now/);
  assert.match(timeFunctionOffset('foo', ['1d']).error, /Unknown time function "foo"/);
  assert.equal(resolveTimeValue({ offsetMs: 0 }, Number.NaN), null);
  assert.equal(resolveTimeValue({ offsetMs: 0 }, new Date('invalid')), null);
  assert.equal(resolveTimeValue({ offsetMs: 8e15 }, 8e15), null, 'each part in range, the sum not');

  // the API answers these with a 400 and a message, not a server error
  for (const query of ['listings | where seen > ago(999999999999d)', 'listings | where seen > ago(1e400d)']) {
    assert.throws(() => buildLiteCountQuery({ query, now: NOW }), (error) => error.statusCode === 400);
  }
  assert.throws(
    () => buildLiteCountQuery({ query: 'listings | where seen > now(90000000d)', now: 8e15 }),
    (error) => error.statusCode === 400 && /falls outside the dates/.test(error.message),
  );
});

test('ago() and now() compile to bound ISO times on both dialects', () => {
  const sqlite = buildLiteCountQuery({ query: 'listings | where last_seen_at > ago(7d) and status == "pending"', now: NOW });
  assert.deepEqual([...sqlite.params].sort(), ['2026-11-30T12:00:00.000Z', 'pending']);
  assert.match(sqlite.sql, /last_seen_at > \?/);
  assert.doesNotMatch(sqlite.sql, /ago|2026/, 'the time is a parameter, not SQL text');

  const pg = buildPostgresLiteCountQuery({ query: 'listings | where seen between (ago(2d) .. now(-1h))', now: NOW });
  assert.deepEqual(pg.params, ['2026-12-05T12:00:00.000Z', '2026-12-07T11:00:00.000Z']);
  assert.match(pg.sql, /BETWEEN \$1 AND \$2/);

  const spaced = planLiteKql(parseLiteKql('listings | where completed_at <= ago( 30m )'), { now: NOW });
  assert.deepEqual(spaced.diagnostics, []);
  assert.equal(spaced.expression.values[0].value, '2026-12-07T11:30:00.000Z');
});

test('time functions report clear errors', () => {
  const errors = (query) => planLiteKql(parseLiteKql(query), { now: NOW }).diagnostics.map((item) => item.message);
  assert.match(errors('listings | where price > ago(7d)')[0], /price is not a date field/);
  assert.match(errors('listings | where seen > ago(7)')[0], /"7" is not a timespan/);
  assert.match(errors('listings | where seen > ago(7d')[0], /Expected closing "\)" for ago\(\)/);
  assert.throws(() => buildLiteCountQuery({ query: 'listings | where title contains ago(1d)' }), /not a date field/);
});

test('autocomplete offers ago() after a date operator', () => {
  const query = 'listings | where last_seen_at > ';
  const result = completeLiteKql({ query, cursor: query.length });
  assert.deepEqual(result.suggestions.slice(0, 3).map((item) => item.insertText), ['ago(1h)', 'ago(1d)', 'ago(7d)']);
  const typing = 'listings | where last_seen_at > ago(';
  assert.deepEqual(completeLiteKql({ query: typing, cursor: typing.length }).diagnostics, [], 'no error while still typing');
});

test('ago() filters real rows by when they were seen', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kql-ago-'));
  const { db } = openMarketplaceHomepageDatabase(path.join(dir, 'test.db'));
  t.after(() => { closeMarketplaceHomepageDatabase(db); fs.rmSync(dir, { recursive: true, force: true }); });
  const seen = { fresh: '2026-12-07T10:00:00.000Z', week: '2026-12-02T12:00:00.000Z', old: '2026-10-01T12:00:00.000Z' };
  for (const [id, seenAt] of Object.entries(seen)) {
    upsertHomepageListing(db, { listingId: `kql-${id}`, href: `https://www.facebook.com/marketplace/item/${id}/`, title: id }, { seenAt });
  }
  const ids = (query) => {
    const built = buildLiteListingsQuery({ query, now: NOW, sort: 'last_seen_at', sortDirection: 'desc' });
    return db.prepare(built.sql).all(...built.params).map((row) => row.listing_id);
  };
  assert.deepEqual(ids('listings | where last_seen_at > ago(1d)'), ['kql-fresh']);
  assert.deepEqual(ids('listings | where last_seen_at >= ago(7d)'), ['kql-fresh', 'kql-week']);
  assert.deepEqual(ids('listings | where seen < ago(30d)'), ['kql-old']);
  assert.deepEqual(ids('listings | where seen between (ago(10d) .. ago(1d))'), ['kql-week']);
});
