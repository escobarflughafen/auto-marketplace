const assert = require('node:assert/strict');
const test = require('node:test');

const { niceStep, priceHistogram, typicalPriceRange } = require('../frontend/marketplace-monitor/price-histogram.mjs');
const { summarizeListingPriceCounts } = require('../scripts/marketplace-price-review');

const total = (bins) => bins.reduce((sum, bin) => sum + bin.count, 0);

test('a placeholder price goes into an "over" bin instead of stretching the chart', () => {
  const prices = [120, 150, 180, 200, 220, 250, 260, 300, 320, 350, 400, 450, 500, 99999];
  const bins = priceHistogram(prices);
  assert.equal(total(bins), prices.length, 'every price is counted once');
  const over = bins.at(-1);
  assert.equal(over.outlier, 'above');
  assert.equal(over.count, 1);
  assert.equal(over.max, 99999);
  const core = bins.filter((bin) => !bin.outlier);
  assert.ok(core.length >= 4, 'the bulk is spread over several bars, not squashed into one');
  assert.ok(core.every((bin) => bin.max - bin.min === core[0].max - core[0].min), 'equal widths');
  assert.ok(core.every((bin) => Number.isInteger(bin.min / 50)), 'round edges');
  assert.equal(over.min, core.at(-1).max, 'the over bin starts where the bars end');
  assert.deepEqual(typicalPriceRange(bins), { min: core[0].min, max: core.at(-1).max });
});

test('low placeholders (CA$1) go into an "under" bin', () => {
  const bins = priceHistogram([1, 1, 800, 850, 900, 950, 1000, 1050, 1100, 1200]);
  assert.equal(bins[0].outlier, 'below');
  assert.equal(bins[0].count, 2);
  assert.equal(bins[0].min, 1);
  assert.equal(bins[0].max, bins[1].min);
  assert.equal(total(bins), 10);
});

test('counted rows, one price, and most rows at one price', () => {
  assert.deepEqual(priceHistogram([]), []);
  assert.deepEqual(priceHistogram([{ amount: 900.5, count: 2 }]), [{ min: 900.5, max: 900.5, count: 2 }]);
  const mostlyOne = priceHistogram([{ amount: 50, count: 40 }, { amount: 60, count: 1 }, { amount: 5000, count: 1 }]);
  assert.equal(total(mostlyOne), 42);
  assert.equal(mostlyOne.at(-1).outlier, 'above');
  assert.equal(mostlyOne.at(-1).count, 2, 'with nearly every price the same, anything above it is outside');
});

test('niceStep rounds up to 1, 2, 2.5 or 5 times a power of ten', () => {
  assert.equal(niceStep(37), 50);
  assert.equal(niceStep(180), 200);
  assert.equal(niceStep(230), 250);
  assert.equal(niceStep(0.7), 1);
  assert.equal(niceStep(0), 0);
});

test('the server stats use the same bins', () => {
  const stats = summarizeListingPriceCounts([
    { amount: '100', currency: 'CAD', count: '3' },
    { amount: '150', currency: 'CAD', count: '4' },
    { amount: '200', currency: 'CAD', count: '3' },
    { amount: '250', currency: 'CAD', count: '2' },
    { amount: '99999', currency: 'CAD', count: '1' },
  ]);
  const [cad] = stats.priceByCurrency;
  assert.equal(cad.priceMax, 99999, 'the real range is still reported');
  assert.equal(cad.priceHistogram.at(-1).outlier, 'above');
  assert.equal(total(cad.priceHistogram), 13);
});
