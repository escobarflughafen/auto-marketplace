'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

test('listing titles skip the price at the front of the card text, in any currency', async () => {
  const { listingDisplayTitle } = await import(pathToFileURL(path.join(__dirname, '..', 'frontend', 'marketplace-monitor', 'listing-components.js')).href);
  // Goofish cards: "¥price | title | area | seller"
  assert.equal(listingDisplayTitle({ card_title: '爱普生L1300 A3打印机', card_text: '¥600 | 爱普生L1300 A3打印机 | 浙江' }), '爱普生L1300 A3打印机');
  assert.equal(listingDisplayTitle({ card_text: '¥6.50 | 手机链 | 广东' }), '手机链');
  assert.equal(listingDisplayTitle({ card_text: '￥88 | 镜头 | 上海' }), '镜头');
  assert.equal(listingDisplayTitle({ card_text: '免费 | 旧书 | 北京' }), '旧书');
  // Facebook cards, as before
  assert.equal(listingDisplayTitle({ card_title: 'Canon AE-1', card_text: 'CA$150 | Canon AE-1' }), 'Canon AE-1');
  assert.equal(listingDisplayTitle({ card_text: '$1,200$1,500 | Pentax 67 | Vancouver' }), 'Pentax 67');
  assert.equal(listingDisplayTitle({ card_text: 'Free | Couch' }), 'Couch');
  assert.equal(listingDisplayTitle({ detail_title: 'From the detail page', card_text: '¥1 | card' }), 'From the detail page');
});
