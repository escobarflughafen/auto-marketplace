const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeMarketplaceSqlDialect,
  getMarketplaceQueryBuilders,
} = require('../scripts/marketplace-query-builders');
const {
  createMarketplacePostgresReader,
} = require('../scripts/marketplace-postgres-reader');

function createFakePool(handler) {
  const calls = [];
  return {
    calls,
    ended: false,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: handler(sql, params, calls.length) || [] };
    },
    async end() {
      this.ended = true;
    },
  };
}

test('getMarketplaceQueryBuilders selects SQLite by default and PostgreSQL by aliases', () => {
  assert.equal(normalizeMarketplaceSqlDialect(''), 'sqlite');
  assert.equal(normalizeMarketplaceSqlDialect('postgresql'), 'postgres');
  assert.equal(normalizeMarketplaceSqlDialect('pg'), 'postgres');

  const sqlite = getMarketplaceQueryBuilders({ dialect: 'sqlite' }).buildListingsQuery({ query: 'status:pending' });
  assert.match(sqlite.sql, /detail_status = \?/);

  const postgres = getMarketplaceQueryBuilders({ dialect: 'pg' }).buildListingsQuery({ query: 'status:pending' });
  assert.match(postgres.sql, /detail_status = \$1/);
});

test('createMarketplacePostgresReader executes listing and count queries through injected pool', async () => {
  const pool = createFakePool((sql) => {
    if (/COUNT\(\*\) AS total/.test(sql)) return [{ total: '42' }];
    return [{ listing_id: 'listing-a', numeric_price: '1200' }];
  });
  const reader = createMarketplacePostgresReader({ pool });
  const result = await reader.listListings({
    query: 'status:done price:>500',
    limit: '10',
    offset: '5',
  });

  assert.equal(result.total, 42);
  assert.equal(result.rows[0].listing_id, 'listing-a');
  assert.equal(result.rows[0].numeric_price, 1200);
  assert.equal(result.parsedQuery.dialect, 'postgres');
  assert.equal(pool.calls.length, 2);
  assert.match(pool.calls[0].sql, /LIMIT \$3 OFFSET \$4/);
  assert.deepEqual(pool.calls[0].params.slice(-2), [10, 5]);
  assert.match(pool.calls[1].sql, /SELECT COUNT\(\*\) AS total/);
  await reader.close();
  assert.equal(pool.ended, true);
});

test('createMarketplacePostgresReader reads result stats per currency in one pass', async () => {
  // GROUPING(amount, currency, status_label, source_label): 3 = price rows, 13 = status, 14 = source
  const price = (currency, amount, count) => ({ grouping_set: 3, currency, amount, status_label: null, source_label: null, count });
  const pool = createFakePool((sql) => {
    if (/GROUPING SETS/.test(sql)) {
      return [
        price('CAD', '100', '1'),
        price('CAD', '500', '1'),
        price('CAD', '700', '1'),
        price('CNY', '900.5', '2'),
        price('UNK', null, '1'),
        { grouping_set: 13, currency: null, amount: null, status_label: 'done', source_label: null, count: '3' },
        { grouping_set: 14, currency: null, amount: null, status_label: null, source_label: 'search', count: '4' },
      ];
    }
    return [];
  });
  const reader = createMarketplacePostgresReader({ pool });
  const stats = await reader.readListingsResultStats({
    query: 'title contains "pentax" and price >= 100',
    excludeListingIds: ['queued-a'],
  });

  assert.equal(stats.pricedCount, 5);
  assert.equal(stats.unpricedCount, 1);
  assert.equal(stats.priceMedian, null);
  const [cad, cny] = stats.priceByCurrency;
  assert.equal(cad.priceMedian, 500);
  assert.deepEqual(cad.priceHistogram.map((bin) => [bin.min, bin.max, bin.count]), [
    [100, 200, 1], [200, 300, 0], [300, 400, 0], [400, 500, 0], [500, 600, 1], [600, 700, 1],
  ], 'round bin edges over the prices');
  assert.equal(cny.priceAverage, 900.5);
  assert.deepEqual(cny.priceHistogram, [{ min: 900.5, max: 900.5, count: 2 }]);
  assert.deepEqual(stats.statusCounts, [['done', 3]]);
  assert.deepEqual(stats.sourceCounts, [['search', 4]]);
  assert.equal(pool.calls.length, 1, 'the filter runs once for all three counts');
  assert.match(pool.calls[0].sql, /GROUPING SETS \(\(amount, currency\), \(status_label\), \(source_label\)\)/);
});

test('the Postgres reader counts a query alone, without a page of rows', async () => {
  const pool = createFakePool(() => [{ total: '19' }]);
  const reader = createMarketplacePostgresReader({ pool });
  assert.equal(await reader.countListings({ query: 'listings | where title contains "leica"' }), 19);
  assert.equal(pool.calls.length, 1, 'one query: the count');
  assert.match(pool.calls[0].sql, /^\s*SELECT COUNT\(\*\) AS total/);
});
