const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const {
  chooseUiLanguage,
  loadUiStrings,
  lookupString,
  placeholderKeys,
  renderUiPage,
  isPluralForms,
} = require('../scripts/marketplace-ui-strings');
const { extract, findPageStrings } = require('../scripts/extract-marketplace-ui-strings');
const { createMarketplaceStrings } = require('../frontend/marketplace-monitor/strings.js');
const { createServer } = require('../scripts/serve-marketplace-homepage');

const FRONTEND_DIR = path.join(__dirname, '..', 'frontend', 'marketplace-monitor');
const STRINGS_DIR = path.join(FRONTEND_DIR, 'strings');
const english = JSON.parse(fs.readFileSync(path.join(STRINGS_DIR, 'en.json'), 'utf8'));
const pages = fs.readdirSync(FRONTEND_DIR).filter((name) => name.endsWith('.html'));
// Scripts whose words have moved to en.json so far; the rest follow in later passes.
const TRANSLATED_SCRIPTS = ['listing-components.js', 'resolve-status.js', 'local-workers.js', 'recording.js'];

const isString = (value) => typeof value === 'string' || isPluralForms(value);

test('every key the pages and translated scripts use has an English string', () => {
  const missing = [];
  for (const page of pages) {
    for (const key of placeholderKeys(fs.readFileSync(path.join(FRONTEND_DIR, page), 'utf8'))) {
      if (!isString(lookupString(english, key))) missing.push(`${page}: ${key}`);
    }
  }
  for (const script of TRANSLATED_SCRIPTS) {
    const source = fs.readFileSync(path.join(FRONTEND_DIR, script), 'utf8');
    for (const [, key] of source.matchAll(/\bt\(\s*'([A-Za-z0-9_.-]+)'/g)) {
      if (!isString(lookupString(english, key))) missing.push(`${script}: ${key}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('the pages have no words left outside the strings file', () => {
  for (const page of pages) {
    const left = findPageStrings(fs.readFileSync(path.join(FRONTEND_DIR, page), 'utf8')).map((piece) => piece.text);
    assert.deepEqual(left, [], `${page} has text not in strings/en.json; run node scripts/extract-marketplace-ui-strings.js`);
  }
});

test('pages are rendered with escaped strings, the page language and the embedded strings', () => {
  const strings = { page: { title: 'Fish & "Chips" <b>' }, count: { one: '{count} item', other: '{count} items' } };
  const html = '<!doctype html>\n<html lang="en">\n<head><title>{{t:page.title}}</title></head>\n'
    + '<body><p title="{{t:page.title}}">{{t:count}} {{t:page.missing}}</p></body></html>';
  const page = renderUiPage(html, { lang: 'fr', strings });
  assert.match(page, /<html lang="fr">/);
  assert.match(page, /<title>Fish &amp; &quot;Chips&quot; &lt;b&gt;<\/title>/);
  assert.match(page, /title="Fish &amp; &quot;Chips&quot; &lt;b&gt;"/);
  assert.match(page, /<p [^>]*>\{count\} items page\.missing<\/p>/, 'plural forms show "other"; a missing key shows as itself');
  const embedded = page.match(/<script id="ui-strings" type="application\/json">(.*?)<\/script>/)[1];
  assert.doesNotMatch(embedded, /</, 'no "<" inside the embedded JSON, so it cannot close its script tag');
  assert.deepEqual(JSON.parse(embedded), { lang: 'fr', strings });
  assert.ok(page.indexOf('<script src="/app/strings.js"></script>') < page.indexOf('</head>'));
});

test('the language comes from ?lang, then the cookie, then Accept-Language, then English', () => {
  const available = ['en', 'fr', 'zh-CN'];
  assert.equal(chooseUiLanguage({ queryLang: 'fr', cookieHeader: 'marketplace-lang=zh-CN', acceptLanguage: 'zh-CN' }, available), 'fr');
  assert.equal(chooseUiLanguage({ queryLang: 'de', cookieHeader: 'a=1; marketplace-lang=zh-CN', acceptLanguage: 'fr' }, available), 'zh-CN');
  assert.equal(chooseUiLanguage({ acceptLanguage: 'de-DE, fr-CA;q=0.8, en;q=0.9' }, available), 'en', 'highest weight wins');
  assert.equal(chooseUiLanguage({ acceptLanguage: 'de-DE, fr-CA;q=0.8' }, available), 'fr', '"fr-CA" matches "fr"');
  assert.equal(chooseUiLanguage({ acceptLanguage: 'zh-cn' }, available), 'zh-CN');
  assert.equal(chooseUiLanguage({ acceptLanguage: 'fr;q=0, *' }, available), 'en');
  assert.equal(chooseUiLanguage({}, available), 'en');
});

test('a language file is laid over English, so keys it lacks stay English', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-strings-'));
  try {
    fs.writeFileSync(path.join(dir, 'en.json'), JSON.stringify({ app: { name: 'Marketplace', tagline: 'Listings' }, n: { one: 'one', other: 'many' } }));
    fs.writeFileSync(path.join(dir, 'fr.json'), JSON.stringify({ app: { name: 'Marché' }, n: { other: 'plusieurs' } }));
    assert.deepEqual(loadUiStrings('fr', { dir }), { app: { name: 'Marché', tagline: 'Listings' }, n: { other: 'plusieurs' } });
    assert.deepEqual(loadUiStrings('de', { dir }).app, { name: 'Marketplace', tagline: 'Listings' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('t() fills in values, picks plural forms, and shows missing keys as themselves', () => {
  const { t } = createMarketplaceStrings({
    lang: 'en',
    strings: { worker: { ended: '{id} ended at {time}.', count: { one: '{count} worker', other: '{count} workers' } } },
  });
  assert.equal(t('worker.ended', { id: 'w1', time: '10:00' }), 'w1 ended at 10:00.');
  assert.equal(t('worker.ended', { id: 'w1' }), 'w1 ended at {time}.');
  assert.equal(t('worker.count', { count: 1 }), '1 worker');
  assert.equal(t('worker.count', { count: 3 }), '3 workers');
  assert.equal(t('worker.missing'), 'worker.missing');
  assert.equal(t('worker'), 'worker', 'a section is not a string');
});

test('extraction moves text and attributes, skips scripts, and is safe to run again', () => {
  const html = '<html lang="en"><head><title>A &amp; B</title><style>.x { color: red }</style>'
    + '<script>const s = "Not this";</script></head><body>\n'
    + '  <button title="Open it" data-q="keep me" aria-label=\'Close the pane\'>\n    Close   now\n  </button>\n'
    + '  <pre>raw text</pre><textarea placeholder="Type here">default</textarea>\n'
    + '  <input placeholder="price >= 2000">\n'
    + '  <span>·</span><p>{{t:already.done}}</p><p>Open it</p>\n</body></html>';
  const strings = { already: { done: 'Done' } };
  const first = extract({ pages: [{ name: 'demo', html }], strings });
  const out = first.pages[0].html;
  assert.deepEqual(first.added.map(({ key, text }) => [key, text]), [
    ['demo.aB', 'A & B'],
    ['demo.openIt', 'Open it'],
    ['demo.closeThePane', 'Close the pane'],
    ['demo.closeNow', 'Close now'],
    ['demo.typeHere', 'Type here'],
    ['demo.price2000', 'price >= 2000'],
  ]);
  assert.match(out, /<title>\{\{t:demo\.aB\}\}<\/title>/);
  assert.match(out, /title="\{\{t:demo\.openIt\}\}" data-q="keep me" aria-label='\{\{t:demo\.closeThePane\}\}'>\n {4}\{\{t:demo\.closeNow\}\}\n {2}<\/button>/);
  assert.match(out, /const s = "Not this";/);
  assert.match(out, /<pre>raw text<\/pre><textarea placeholder="\{\{t:demo\.typeHere\}\}">default<\/textarea>/);
  assert.match(out, /<p>\{\{t:demo\.openIt\}\}<\/p>/, 'the same text reuses its key');
  assert.match(out, /<span>·<\/span>/);
  const again = extract({ pages: [{ name: 'demo', html: out }], strings: first.strings });
  assert.equal(again.added.length, 0);
  assert.equal(again.pages[0].html, out);
  assert.equal(renderUiPage(out, { strings: first.strings }).includes('price &gt;= 2000'), true);
});

test('the dashboard serves pages with their strings filled in', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-strings-server-'));
  const server = createServer({ dbPath: path.join(dir, 'marketplace.db'), adminToken: 'admin', readOnlyToken: 'reader' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const home = await fetch(`${base}/?lang=xx`, { headers: { 'accept-language': 'en-GB' } });
  assert.equal(home.status, 200);
  assert.match(home.headers.get('vary') || '', /accept-language/);
  const html = await home.text();
  assert.match(html, /<title>Marketplace<\/title>/);
  assert.doesNotMatch(html, /\{\{t:/);
  assert.match(html, /<script id="ui-strings" type="application\/json">\{"lang":"en"/);
  const live = await fetch(`${base}/app/live.html`, { headers: { authorization: 'Bearer reader' } });
  assert.doesNotMatch(await live.text(), /\{\{t:/);
  const script = await fetch(`${base}/app/strings.js`);
  assert.equal(script.status, 200, 'strings.js is public, like the other scripts');
});
