'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const { sqlite, postgres } = require('../scripts/marketplace-price-review');

const FACEBOOK = 'https://www.facebook.com/marketplace/item/1/';

function priced(rows) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE homepage_listings (detail_price TEXT, card_text TEXT, detail_location TEXT, source TEXT, href TEXT)');
  const insert = db.prepare('INSERT INTO homepage_listings VALUES (?, ?, ?, ?, ?)');
  for (const row of rows) insert.run(row.detail_price ?? null, row.card_text ?? '', row.detail_location ?? null, row.source || 'search', row.href || FACEBOOK);
  return db.prepare(`SELECT ${sqlite.amount} AS amount, ${sqlite.currency} AS currency FROM homepage_listings`).all()
    .map(({ amount, currency }) => [amount, currency]);
}

test('a bare $ price takes its currency from where the listing is', () => {
  assert.deepEqual(priced([
    { detail_price: '$120', detail_location: 'Hobbies › Antique Electronics Listed 22 weeks ago in San Francisco, CA' },
    { detail_price: '$375', detail_location: 'Vancouver, BC' },
    { detail_price: '$1,200', detail_location: 'Toronto, ON' },
    { card_text: '$90 | Film camera | Seattle, WA' },
    { card_text: '$45 | Lens | Calgary, AB' },
  ]), [[120, 'USD'], [375, 'CAD'], [1200, 'CAD'], [90, 'USD'], [45, 'CAD']]);
});

test('a marked currency wins over the location, and Facebook without a location stays CAD', () => {
  assert.deepEqual(priced([
    { detail_price: 'CA$ 60', detail_location: 'Blaine, WA' },
    { detail_price: 'US$ 85', detail_location: 'Surrey, BC' },
    { detail_price: '$90', detail_location: 'Somewhere far away' },
    { card_text: 'US$ 200 | Pentax | CASan Jose' },
    { detail_price: '¥500', source: 'goofish', href: 'https://www.goofish.com/item?id=1' },
  ]), [[60, 'CAD'], [85, 'USD'], [90, 'CAD'], [200, 'USD'], [500, 'CNY']]);
});

test('PostgreSQL reads the region with its own string functions', () => {
  assert.match(postgres.currency, /LEFT\(RIGHT\(TRIM\(COALESCE\(detail_location, ''\)\), 4\), 2\) = ', '/);
  assert.doesNotMatch(postgres.currency, /SUBSTR\([^)]*-4/);
});
