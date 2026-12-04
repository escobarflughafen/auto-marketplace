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

test('createMarketplacePostgresReader reads result stats per currency', async () => {
  const pool = createFakePool((sql) => {
    if (/GROUP BY amount, currency/.test(sql)) {
      return [
        { currency: 'CAD', amount: '100', count: '1' },
        { currency: 'CAD', amount: '500', count: '1' },
        { currency: 'CAD', amount: '700', count: '1' },
        { currency: 'CNY', amount: '900.5', count: '2' },
        { currency: 'UNK', amount: null, count: '1' },
      ];
    }
    if (/detail_status/.test(sql)) return [{ label: 'done', count: '3' }];
    if (/source/.test(sql)) return [{ label: 'search', count: '4' }];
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
  assert.equal(cad.priceHistogram.length, 6);
  assert.equal(cny.priceAverage, 900.5);
  assert.deepEqual(cny.priceHistogram, [{ min: 900.5, max: 900.5, count: 2 }]);
  assert.deepEqual(stats.statusCounts, [['done', 3]]);
  assert.deepEqual(stats.sourceCounts, [['search', 4]]);
  assert.equal(pool.calls.length, 3);
  assert.match(pool.calls[0].sql, /GROUP BY amount, currency/);
});
