const { splitCombinedStatsRows, summarizeListingPriceCounts, normalizeCountRows } = require('./marketplace-price-review');
const {
  buildListingsQuery,
  buildCountQuery,
  buildListingsStatsQueries,
} = require('./marketplace-homepage-query-postgres');

function nullableNumber(value) {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeListingRow(row = {}) {
  return {
    ...row,
    numeric_price: nullableNumber(row.numeric_price),
    last_seen_rank: row.last_seen_rank === null || row.last_seen_rank === undefined ? null : Number.parseInt(row.last_seen_rank, 10),
    detail_attempts: row.detail_attempts === null || row.detail_attempts === undefined ? null : Number.parseInt(row.detail_attempts, 10),
  };
}

function requirePgPool() {
  try {
    return require('pg').Pool;
  } catch (error) {
    const wrapped = new Error('PostgreSQL runtime requires the pg package or an injected pool.');
    wrapped.cause = error;
    wrapped.code = 'missing_pg_dependency';
    throw wrapped;
  }
}

function createMarketplacePostgresReader(options = {}) {
  const pool = options.pool || (() => {
    const connectionString = options.connectionString || process.env.MARKETPLACE_POSTGRES_URL || process.env.DATABASE_URL || '';
    if (!connectionString) {
      const error = new Error('Missing PostgreSQL connection string. Set MARKETPLACE_POSTGRES_URL or pass connectionString.');
      error.code = 'missing_postgres_connection_string';
      throw error;
    }
    const Pool = requirePgPool();
    return new Pool({ connectionString });
  })();

  async function queryRows(spec) {
    const result = await pool.query(spec.sql, spec.params || []);
    return result.rows || [];
  }

  async function queryOne(spec) {
    const rows = await queryRows(spec);
    return rows[0] || null;
  }

  return {
    dialect: 'postgres',
    pool,
    async listListings(options = {}) {
      const listingsQuery = buildListingsQuery(options);
      const countQuery = buildCountQuery({
        query: options.query || '',
        excludeListingIds: options.excludeListingIds,
      });
      const [rows, count] = await Promise.all([
        queryRows(listingsQuery),
        queryOne(countQuery),
      ]);
      return {
        query: options.query || '',
        parsedQuery: listingsQuery.parsedQuery,
        sort: listingsQuery.parsedQuery.sort,
        sortDirection: listingsQuery.parsedQuery.sortDirection,
        limit: listingsQuery.limit,
        offset: listingsQuery.offset,
        total: Number.parseInt(count?.total, 10) || 0,
        rows: rows.map(normalizeListingRow),
      };
    },
    // the number of matches alone, for an overview card: no page of rows
    async countListings(options = {}) {
      const count = await queryOne(buildCountQuery({ query: options.query || '', excludeListingIds: options.excludeListingIds }));
      return Number.parseInt(count?.total, 10) || 0;
    },
    async readListingsResultStats(options = {}) {
      const queries = buildListingsStatsQueries(options);
      const { prices, statusRows, sourceRows } = queries.combined
        ? splitCombinedStatsRows(await queryRows(queries.combined))
        : await Promise.all([
          queryRows(queries.priceCounts),
          queryRows(queries.statusCounts),
          queryRows(queries.sourceCounts),
        ]).then(([priceRows, statuses, sources]) => ({ prices: priceRows, statusRows: statuses, sourceRows: sources }));
      return {
        ...summarizeListingPriceCounts(prices),
        statusCounts: normalizeCountRows(statusRows),
        sourceCounts: normalizeCountRows(sourceRows),
      };
    },
    async close() {
      if (typeof pool.end === 'function') await pool.end();
    },
  };
}

module.exports = {
  createMarketplacePostgresReader,
  normalizeListingRow,
};
