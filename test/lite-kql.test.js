const test = require('node:test');
const assert = require('node:assert/strict');

const { parseLiteKql } = require('../scripts/lite-kql-parser');
const { planLiteKql } = require('../scripts/lite-kql-planner');
const { buildLiteCountQuery, buildLiteListingsQuery } = require('../scripts/lite-kql-sqlite');
const {
  buildLiteListingsQuery: buildPostgresLiteListingsQuery,
  buildLiteCountQuery: buildPostgresLiteCountQuery,
  buildLiteListingsStatsQueries: buildPostgresLiteListingsStatsQueries,
} = require('../scripts/lite-kql-postgres');
const { completeLiteKql } = require('../scripts/lite-kql-authoring');

test('parseLiteKql reads source, where, sort, and take stages', () => {
  const parsed = parseLiteKql('listings | where status == "pending" and price <= 1200 | sort by rank asc | take 25');

  assert.equal(parsed.source, 'listings');
  assert.equal(parsed.diagnostics.length, 0);
  assert.equal(parsed.stages.length, 3);
  assert.equal(parsed.stages[0].type, 'where');
  assert.equal(parsed.stages[1].field, 'rank');
  assert.equal(parsed.stages[1].direction, 'asc');
  assert.equal(parsed.stages[2].value, 25);
});

test('planLiteKql validates fields and reorders top-level indexed filters before text scans', () => {
  const plan = planLiteKql(parseLiteKql('listings | where title contains "leica" and status == "pending"'));

  assert.equal(plan.diagnostics.length, 0);
  assert.equal(plan.expression.type, 'and');
  assert.equal(plan.expression.left.type, 'condition');
  assert.equal(plan.expression.left.field, 'status');
  assert.equal(plan.expression.right.field, 'title');
});

test('buildLiteListingsQuery compiles a parameterized SQLite query', () => {
  const query = buildLiteListingsQuery({
    query: 'listings | where (title contains "pentax 67" or keyword in ("nikon", "leica")) and price >= 2000 | sort by price desc | take 25',
    offset: '10',
  });

  assert.match(query.sql, /FROM homepage_listings/);
  assert.match(query.sql, /ORDER BY/);
  assert.match(query.sql, /LIMIT \? OFFSET \?/);
  assert.equal(query.limit, 25);
  assert.deepEqual(query.params.slice(0, 5), [2000, '%pentax 67%', '%pentax 67%', 'nikon', 'leica']);
});

test('lite KQL supports summarize count and count pipeline stages', () => {
  const summarized = parseLiteKql('listings | where status == "pending" | summarize count()');
  assert.equal(summarized.diagnostics.length, 0);
  assert.equal(summarized.stages.at(-1).type, 'summarize');
  assert.equal(planLiteKql(summarized).aggregate.type, 'count');

  const countQuery = buildLiteCountQuery({
    query: 'listings | where status == "pending" | count',
  });
  assert.match(countQuery.sql, /SELECT COUNT\(\*\) AS total/);
  assert.deepEqual(countQuery.params, ['pending']);
});

test('completeLiteKql suggests fields, operators, and enum values from cursor context', () => {
  const fieldCompletion = completeLiteKql({ query: 'listings | where sta', cursor: 'listings | where sta'.length });
  assert.ok(fieldCompletion.suggestions.some((item) => item.label === 'status'));

  const operatorCompletion = completeLiteKql({ query: 'listings | where status ', cursor: 'listings | where status '.length });
  assert.ok(operatorCompletion.suggestions.some((item) => item.label === '=='));

  const valueCompletion = completeLiteKql({ query: 'listings | where status == ', cursor: 'listings | where status == '.length });
  assert.ok(valueCompletion.suggestions.some((item) => item.label === 'pending'));
});

test('completeLiteKql supports trade history source fields and values', () => {
  const sourceCompletion = completeLiteKql({ query: 'his', cursor: 'his'.length });
  assert.ok(sourceCompletion.suggestions.some((item) => item.label === 'history'));

  const fieldCompletion = completeLiteKql({ query: 'history | where pro', cursor: 'history | where pro'.length });
  assert.ok(fieldCompletion.suggestions.some((item) => item.label === 'profit'));

  const valueCompletion = completeLiteKql({ query: 'history | where status == ', cursor: 'history | where status == '.length });
  assert.ok(valueCompletion.suggestions.some((item) => item.label === 'sold'));
});


test('buildPostgresLiteListingsQuery compiles PostgreSQL placeholders and price extraction', () => {
  const query = buildPostgresLiteListingsQuery({
    query: 'listings | where (title contains "pentax 67" or keyword in ("nikon", "leica")) and price >= 2000 | sort by price desc | take 25',
    offset: '10',
  });

  assert.match(query.sql, /FROM homepage_listings/);
  assert.match(query.sql, /AS price_currency/);
  assert.match(query.sql, /ESCAPE E'\\\\'/);
  assert.match(query.sql, /LIMIT \$6 OFFSET \$7/);
  assert.doesNotMatch(query.sql, /LIMIT \? OFFSET \?/);
  assert.equal(query.limit, 25);
  assert.deepEqual(query.params, [2000, '%pentax 67%', '%pentax 67%', 'nikon', 'leica', 25, 10]);
});

test('buildPostgresLiteCountQuery compiles count query with dollar parameters', () => {
  const query = buildPostgresLiteCountQuery({
    query: 'listings | where status == "pending" and title contains "leica" | count',
  });

  assert.match(query.sql, /SELECT COUNT\(\*\) AS total/);
  assert.match(query.sql, /detail_status = \$1/);
  assert.match(query.sql, /card_title ILIKE \$2/);
  assert.match(query.sql, /detail_title ILIKE \$3/);
  assert.doesNotMatch(query.sql, /ILIKE \?/);
  assert.deepEqual(query.params, ['pending', '%leica%', '%leica%']);
});

test('buildPostgresLiteListingsStatsQueries groups native prices by currency in PostgreSQL', () => {
  const stats = buildPostgresLiteListingsStatsQueries({
    query: 'listings | where title contains "pentax" and price >= 2000',
    excludeListingIds: ['queued-a'],
  });
  assert.match(stats.priceCounts.sql, /GROUP BY amount, currency/);
  assert.match(stats.priceCounts.sql, /AS DOUBLE PRECISION/);
  assert.doesNotMatch(stats.priceCounts.sql, /LIMIT \?/);
  assert.deepEqual(stats.priceCounts.params, [2000, '%pentax%', '%pentax%', 'queued-a']);
});

test('repeated and overlapping number filters fold into one range per field', () => {
  const show = (node) => (node.type === 'and' ? `${show(node.left)} & ${show(node.right)}`
    : node.type === 'or' ? `(${show(node.left)} | ${show(node.right)})`
      : `${node.field} ${node.operator} ${node.values.map((value) => value.value).join('..')}`);
  const plan = (query) => planLiteKql(parseLiteKql(query));

  // what the price chart used to produce after three drill-downs
  const stacked = plan('listings | where currency == "CAD" and price >= 1 and price <= 2750.83 | where currency == "CAD" and price >= 1 and price <= 442.5 | where currency == "CAD" and price >= 11.67 and price <= 22.33');
  assert.equal(show(stacked.expression), 'price between 11.67..22.33 & currency == CAD');
  assert.deepEqual(stacked.diagnostics, []);

  assert.equal(show(plan('listings | where price > 10 and price >= 10 and price < 50').expression), 'price > 10 & price < 50', 'strict bounds stay strict');
  assert.equal(show(plan('listings | where price >= 5 | where price between 20 .. 8').expression), 'price between 8..20');
  assert.equal(show(plan('listings | where price >= 100').expression), 'price >= 100');
  assert.equal(show(plan('listings | where rank >= 3 and price <= 9 and rank <= 7').expression), 'rank between 3..7 & price <= 9');
  // OR branches are not merged across
  assert.equal(show(plan('listings | where price <= 10 or price >= 100').expression), '(price <= 10 | price >= 100)');

  // the SQL mentions the price expression once instead of eight times, on both dialects
  const once = buildLiteListingsQuery({ query: 'listings | where currency == "CAD" and price >= 11.67 and price <= 22.33' });
  const many = buildLiteListingsQuery({ query: 'listings | where currency == "CAD" and price >= 1 and price <= 2750.83 | where currency == "CAD" and price >= 11.67 and price <= 22.33' });
  assert.equal(many.sql, once.sql);
  assert.deepEqual(many.params, once.params);
  const pg = buildPostgresLiteCountQuery({ query: 'listings | where price >= 1 and price <= 500 | where price >= 10 and price <= 50' });
  assert.match(pg.sql, /BETWEEN \$\d+ AND \$\d+/);
  assert.equal(pg.sql.split('BETWEEN').length, 2);
});

test('PostgreSQL tests text exclusions only on rows the text matches keep, and lower-cases titles once', () => {
  const query = 'listings | where (title contains "pentax 67" or title contains "宾得67") and title !contains "lens" and status == "done"';
  const { sql, params } = buildPostgresLiteCountQuery({ query });
  // the cheap status test stays a plain AND; the exclusion waits inside an ordered CASE
  assert.match(sql, /\(detail_status = \$1\) AND .* AND CASE WHEN .* THEN .*NOT ILIKE.* ELSE false END/s);
  // one lower() per title column for both patterns, the same placeholders for both columns
  assert.match(sql, /lower\(card_title\) LIKE ANY \(ARRAY\[lower\(\$2::text\), lower\(\$3::text\)\]\) OR lower\(detail_title\) LIKE ANY \(ARRAY\[lower\(\$2::text\), lower\(\$3::text\)\]\)/);
  assert.deepEqual(params, ['done', '%pentax 67%', '%宾得67%', '%pentax 67%', '%宾得67%', '%lens%', '%lens%']);
  assert.equal((sql.match(/\$\d+/g) || []).reduce((max, p) => Math.max(max, Number(p.slice(1))), 0), params.length);

  // without text exclusions nothing changes
  const simple = buildPostgresLiteCountQuery({ query: 'listings | where title contains "pentax" and status == "done"' });
  assert.doesNotMatch(simple.sql, /CASE WHEN|LIKE ANY/);
  assert.deepEqual(simple.params, ['done', '%pentax%', '%pentax%']);
});

test('PostgreSQL stats come from one pass over the matching rows', () => {
  const stats = buildPostgresLiteListingsStatsQueries({ query: 'listings | where title contains "pentax"' });
  assert.match(stats.combined.sql, /GROUPING SETS \(\(amount, currency\), \(status_label\), \(source_label\)\)/);
  assert.equal((stats.combined.sql.match(/FROM homepage_listings/g) || []).length, 1);
  assert.deepEqual(stats.combined.params, stats.priceCounts.params);
});

test('buildLiteListingIdsQuery pushes down SQL LIMIT from take/limit and options.limit on SQLite and PostgreSQL', () => {
  const { buildLiteListingIdsQuery: buildSqliteIds } = require('../scripts/lite-kql-sqlite');
  const { buildLiteListingIdsQuery: buildPgIds } = require('../scripts/lite-kql-postgres');
  const q = 'listings | where (source == "search" or source == "homepage") and status == "pending" | sort by first_seen_at desc | take 100';

  const pgTake = buildPgIds({ query: q, limit: 200 });
  assert.match(pgTake.sql, /LIMIT \$\d+/);
  assert.equal(pgTake.params.at(-1), 100);

  const pgCapped = buildPgIds({ query: q, limit: 50 });
  assert.equal(pgCapped.params.at(-1), 50);

  const sqliteTake = buildSqliteIds({ query: q, limit: 200 });
  assert.match(sqliteTake.sql, /LIMIT \?/);
  assert.equal(sqliteTake.params.at(-1), 100);
});
