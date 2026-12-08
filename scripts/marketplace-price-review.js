const CURRENCIES = {
  CAD: ['CA$', 'C$', 'CAD'],
  USD: ['US$', 'USD'],
  CNY: ['CN¥', 'CN￥', 'RMB', 'CNY', '元'],
  EUR: ['€', 'EUR'],
  GBP: ['£', 'GBP'],
  JPY: ['JP¥', 'JP￥', 'JPY'],
  HKD: ['HK$', 'HKD'],
  AUD: ['AU$', 'A$', 'AUD'],
  NZD: ['NZ$', 'NZD'],
  SGD: ['SG$', 'S$', 'SGD'],
  CHF: ['CHF'],
  KRW: ['₩', 'KRW'],
  TWD: ['NT$', 'TWD'],
};
const markers = Object.entries(CURRENCIES).flatMap(([currency, prefixes]) => (
  prefixes.map((prefix) => [prefix, currency])
));
const fallbackCurrency = "CASE WHEN source = 'goofish' OR href LIKE '%goofish.com/%' THEN 'CNY' ELSE 'UNK' END";

// A bare "$" means the seller's local dollar: read it from where the listing is, the
// ", BC" or ", CA" a location ends with. Canadian provinces and territories, then US
// states; "CA" is California. Facebook listings with no such location stay CAD.
const CANADIAN_REGIONS = ['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT'];
const US_REGIONS = [
  'AK', 'AL', 'AR', 'AZ', 'CA', 'CO', 'CT', 'DC', 'DE', 'FL', 'GA', 'HI', 'IA', 'ID', 'IL', 'IN', 'KS', 'KY',
  'LA', 'MA', 'MD', 'ME', 'MI', 'MN', 'MO', 'MS', 'MT', 'NC', 'ND', 'NE', 'NH', 'NJ', 'NM', 'NV', 'NY', 'OH',
  'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VA', 'VT', 'WA', 'WI', 'WV', 'WY',
];
const sqlList = (codes) => codes.map((code) => `'${code}'`).join(', ');

function regionCode(column, postgres) {
  const value = `TRIM(COALESCE(${column}, ''))`;
  return postgres
    ? `CASE WHEN LEFT(RIGHT(${value}, 4), 2) = ', ' THEN UPPER(RIGHT(${value}, 2)) END`
    : `CASE WHEN SUBSTR(${value}, -4, 2) = ', ' THEN UPPER(SUBSTR(${value}, -2)) END`;
}

function dollarCurrency(postgres) {
  const region = `COALESCE(${regionCode('detail_location', postgres)}, ${regionCode('card_text', postgres)})`;
  return `CASE WHEN ${region} IN (${sqlList(CANADIAN_REGIONS)}) THEN 'CAD'`
    + ` WHEN ${region} IN (${sqlList(US_REGIONS)}) THEN 'USD'`
    + " WHEN source IN ('homepage', 'search', 'manual') OR href LIKE '%facebook.com/%' THEN 'CAD' ELSE 'UNK' END";
}

function priceExpressions(postgres) {
  function priceParts(column, detail) {
    const text = `UPPER(TRIM(COALESCE(${column}, '')))`;
    const beginsWith = (prefix) => `SUBSTR(${text}, 1, ${prefix.length}) = '${prefix}'`;
    const embedded = markers.filter(([prefix]) => /[$¥￥€£₩]/.test(prefix));
    const special = [['¥', fallbackCurrency], ['￥', fallbackCurrency], ['$', dollarCurrency(postgres)]];
    const position = (prefix) => `${postgres ? 'STRPOS' : 'INSTR'}(${text}, '${prefix}')`;
    const options = [...markers.map(([prefix, code]) => [prefix, `'${code}'`]), ...special];
    const embeddedOptions = [...embedded.map(([prefix, code]) => [prefix, `'${code}'`]), ...special];
    const currency = [
      'CASE',
      ...options.map(([prefix, code]) => `WHEN ${beginsWith(prefix)} THEN ${code}`),
      ...embeddedOptions.map(([prefix, code]) => `WHEN ${position(prefix)} > 0 THEN ${code}`),
      `ELSE ${detail ? fallbackCurrency : "'UNK'"} END`,
    ].join(' ');
    const tail = [
      'CASE',
      ...options.map(([prefix]) => `WHEN ${beginsWith(prefix)} THEN SUBSTR(${text}, ${prefix.length + 1})`),
      ...embeddedOptions.map(([prefix]) => `WHEN ${position(prefix)} > 0 THEN SUBSTR(${text}, ${position(prefix)} + ${prefix.length})`),
      `ELSE ${detail ? text : "''"} END`,
    ].join(' ');
    const normalized = `TRIM(REPLACE(REPLACE((${tail}), ',', ''), '，', ''))`;
    const amount = postgres
      ? `CAST(SUBSTRING(${normalized} FROM '^[0-9]+[.]?[0-9]*') AS DOUBLE PRECISION)`
      : `CASE WHEN ${normalized} GLOB '[0-9]*' THEN CAST(${normalized} AS REAL) END`;
    return { currency, amount: `CASE WHEN ${text} IN ('FREE', '免费', '免費') THEN 0 ELSE ${amount} END` };
  }

  const detail = priceParts('detail_price', true);
  const card = priceParts('card_text', false);
  return {
    amount: 'COALESCE(' + detail.amount + ', ' + card.amount + ')',
    currency: `CASE WHEN (${detail.amount}) IS NOT NULL
      THEN COALESCE(NULLIF((${detail.currency}), 'UNK'), (${card.currency})) ELSE ${card.currency} END`,
  };
}

const sqlite = priceExpressions(false);
const postgres = priceExpressions(true);

function listingStatsQueries(parsedQuery, where, price) {
  function countBy(column) {
    return {
      sql: "SELECT COALESCE(NULLIF(" + column + ", ''), 'unknown') AS label, COUNT(*) AS count"
        + ' FROM homepage_listings ' + where.sql + ' GROUP BY label ORDER BY count DESC, label ASC LIMIT 12',
      params: where.params,
    };
  }

  return {
    parsedQuery,
    priceCounts: {
      sql: [
        'WITH prices AS (',
        'SELECT ' + price.amount + ' AS amount, ' + price.currency + ' AS currency',
        'FROM homepage_listings ' + where.sql,
        ') SELECT amount, currency, COUNT(*) AS count FROM prices',
        'GROUP BY amount, currency ORDER BY currency, amount',
      ].join('\n'),
      params: where.params,
    },
    statusCounts: countBy('detail_status'),
    sourceCounts: countBy('source'),
    // PostgreSQL only: the three counts above from one pass over the matching rows, so a
    // slow filter runs once rather than three times. splitCombinedStatsRows turns its
    // rows back into the three results above, in the same order.
    ...(price === postgres ? {
      combined: {
        sql: [
          'WITH matched AS (',
          'SELECT ' + price.amount + ' AS amount, ' + price.currency + ' AS currency,',
          "COALESCE(NULLIF(detail_status, ''), 'unknown') AS status_label,",
          "COALESCE(NULLIF(source, ''), 'unknown') AS source_label",
          'FROM homepage_listings ' + where.sql,
          ') SELECT amount, currency, status_label, source_label,',
          'GROUPING(amount, currency, status_label, source_label) AS grouping_set, COUNT(*) AS count',
          'FROM matched GROUP BY GROUPING SETS ((amount, currency), (status_label), (source_label))',
          'ORDER BY grouping_set, currency, amount, count DESC, status_label, source_label',
        ].join('\n'),
        params: where.params,
      },
    } : {}),
  };
}

// GROUPING(amount, currency, status_label, source_label) sets a bit for each column a row
// is not grouped by: 3 = by price, 13 = by status, 14 = by source.
const STATS_GROUPING_SETS = { price: 3, status: 13, source: 14 };
const STATS_COUNT_LIMIT = 12;

function splitCombinedStatsRows(rows = []) {
  const of = (set) => rows.filter((row) => Number(row.grouping_set) === set);
  return {
    prices: of(STATS_GROUPING_SETS.price).map(({ amount, currency, count }) => ({ amount, currency, count })),
    statusRows: of(STATS_GROUPING_SETS.status).slice(0, STATS_COUNT_LIMIT).map((row) => ({ label: row.status_label, count: row.count })),
    sourceRows: of(STATS_GROUPING_SETS.source).slice(0, STATS_COUNT_LIMIT).map((row) => ({ label: row.source_label, count: row.count })),
  };
}

function summarizeListingPriceCounts(rows) {
  let unpricedCount = 0;
  const groups = new Map();
  for (const row of rows) {
    const count = Number(row.count);
    if (row.amount == null) {
      unpricedCount += count;
      continue;
    }
    if (!groups.has(row.currency)) groups.set(row.currency, []);
    groups.get(row.currency).push({ amount: Number(row.amount), count });
  }

  const priceByCurrency = [...groups].map(([currency, amounts]) => {
    const pricedCount = amounts.reduce((sum, row) => sum + row.count, 0);
    const priceMin = amounts[0].amount;
    const priceMax = amounts.at(-1).amount;
    const width = (priceMax - priceMin) / 6;
    const priceHistogram = width > 0
      ? Array.from({ length: 6 }, (_, i) => ({
        min: priceMin + width * i,
        max: i === 5 ? priceMax : priceMin + width * (i + 1),
        count: 0,
      }))
      : [{ min: priceMin, max: priceMax, count: 0 }];
    let seen = 0;
    let total = 0;
    const lowerMiddle = Math.floor((pricedCount - 1) / 2);
    const upperMiddle = Math.floor(pricedCount / 2);
    let lower;
    let upper;
    for (const { amount, count } of amounts) {
      seen += count;
      total += amount * count;
      if (seen > lowerMiddle && lower === undefined) lower = amount;
      if (seen > upperMiddle && upper === undefined) upper = amount;
      const bucket = width > 0 ? Math.min(5, Math.floor((amount - priceMin) / width)) : 0;
      priceHistogram[bucket].count += count;
    }
    return { currency, pricedCount, priceMin, priceMax, priceAverage: total / pricedCount, priceMedian: (lower + upper) / 2, priceHistogram };
  });

  const single = priceByCurrency.length === 1 ? priceByCurrency[0] : {};
  return {
    pricedCount: priceByCurrency.reduce((count, group) => count + group.pricedCount, 0),
    unpricedCount,
    priceByCurrency,
    priceMin: single.priceMin ?? null,
    priceMax: single.priceMax ?? null,
    priceAverage: single.priceAverage ?? null,
    priceMedian: single.priceMedian ?? null,
    priceHistogram: single.priceHistogram || [],
  };
}

function normalizeCountRows(rows) {
  return rows.map((row) => [row.label, Number(row.count)]);
}

module.exports = { sqlite, postgres, listingStatsQueries, splitCombinedStatsRows, summarizeListingPriceCounts, normalizeCountRows, CANADIAN_REGIONS, US_REGIONS };
