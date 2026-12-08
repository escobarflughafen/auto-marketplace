// A price histogram that shows where most prices are. Equal bins from the lowest to the
// highest price let one placeholder (CA$1, CA$99,999) squash everything into one bar, so
// the range comes from the bulk of the prices instead: the quartiles widened by 1.5 IQR
// (Tukey's fences), cut into bins of a round width. Prices outside it go into one
// "under" and one "over" bin. Used by the server (whole query) and the page (one page).

const DEFAULT_BINS = 8;

function toAmountCounts(entries) {
  const counts = new Map();
  for (const entry of entries || []) {
    const amount = Number(typeof entry === 'number' ? entry : entry?.amount);
    const count = typeof entry === 'number' ? 1 : Number(entry?.count ?? 1);
    if (!Number.isFinite(amount) || !(count > 0)) continue;
    counts.set(amount, (counts.get(amount) || 0) + count);
  }
  return [...counts].map(([amount, count]) => ({ amount, count })).sort((a, b) => a.amount - b.amount);
}

// the q-quantile of counted amounts, interpolated like numpy's default
function quantile(rows, total, q) {
  const position = q * (total - 1);
  const valueAt = (index) => {
    let seen = 0;
    for (const row of rows) {
      seen += row.count;
      if (index < seen) return row.amount;
    }
    return rows[rows.length - 1].amount;
  };
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const low = valueAt(lower);
  return lower === upper ? low : low + (valueAt(upper) - low) * (position - lower);
}

// 1, 2, 2.5 or 5 times a power of ten, at least `raw`
export function niceStep(raw) {
  if (!(raw > 0)) return 0;
  const power = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / power;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * power;
}

const round = (value) => Number(value.toFixed(6));

// amounts: numbers, or { amount, count } rows
// -> [{ min, max, count, outlier? ('below' | 'above') }], lowest first
export function priceHistogram(amounts, { bins = DEFAULT_BINS } = {}) {
  const rows = toAmountCounts(amounts);
  if (!rows.length) return [];
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const min = rows[0].amount;
  const max = rows[rows.length - 1].amount;
  if (min === max) return [{ min, max, count: total }];

  const q1 = quantile(rows, total, 0.25);
  const q3 = quantile(rows, total, 0.75);
  let iqr = q3 - q1;
  let low = q1 - 1.5 * iqr;
  let high = q3 + 1.5 * iqr;
  if (!(iqr > 0)) {
    // most rows share one price: let the middle 90% set the range
    low = quantile(rows, total, 0.05);
    high = quantile(rows, total, 0.95);
    iqr = high - low;
  }
  low = Math.max(min, low);
  high = Math.min(max, high);

  const coreBins = [];
  if (high > low) {
    const step = niceStep((high - low) / bins);
    const start = round(Math.floor(low / step) * step);
    const end = round(Math.max(start + step, Math.ceil(high / step) * step));
    const count = Math.max(1, Math.round((end - start) / step));
    for (let index = 0; index < count; index += 1) {
      coreBins.push({ min: round(start + step * index), max: round(start + step * (index + 1)), count: 0 });
    }
  } else {
    coreBins.push({ min: low, max: high, count: 0 });
  }
  const coreMin = coreBins[0].min;
  const coreMax = coreBins[coreBins.length - 1].max;
  const below = { min, max: coreMin, count: 0, outlier: 'below' };
  const above = { min: coreMax, max, count: 0, outlier: 'above' };
  const width = coreBins.length > 1 ? coreBins[1].min - coreBins[0].min : (coreMax - coreMin) || 1;
  for (const { amount, count } of rows) {
    if (amount < coreMin) below.count += count;
    else if (amount > coreMax) above.count += count;
    else coreBins[Math.min(coreBins.length - 1, Math.floor((amount - coreMin) / width))].count += count;
  }
  // no empty bars at the ends of the core range; the outlier bins start where it ends
  while (coreBins.length > 1 && coreBins[0].count === 0) coreBins.shift();
  while (coreBins.length > 1 && coreBins[coreBins.length - 1].count === 0) coreBins.pop();
  below.max = coreBins[0].min;
  above.min = coreBins[coreBins.length - 1].max;
  return [
    ...(below.count ? [below] : []),
    ...coreBins,
    ...(above.count ? [above] : []),
  ];
}

// the range most prices fall in (the histogram without its outlier bins)
export function typicalPriceRange(histogram = []) {
  const core = histogram.filter((bin) => !bin.outlier);
  if (!core.length) return null;
  return { min: core[0].min, max: core[core.length - 1].max };
}
