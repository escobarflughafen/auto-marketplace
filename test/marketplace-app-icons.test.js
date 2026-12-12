const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServer } = require('../scripts/serve-marketplace-homepage');

async function withServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-icons-'));
  const server = createServer({ port: 0, dbPath: path.join(dir, 'm.db'), adminToken: 'test-admin-token-123456', readOnlyToken: 'test-ro-token-1234567' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the app icons are served without a token, and the pages link them', async () => {
  await withServer(async (base) => {
    // a browser asks for the favicon without the page's token
    for (const url of ['/favicon.ico', '/app/icons/favicon-32.png', '/app/icons/favicon-16.png', '/app/icons/apple-touch-icon.png', '/app/icons/icon-192.png']) {
      const response = await fetch(base + url);
      assert.equal(response.status, 200, url);
      assert.equal(response.headers.get('content-type'), 'image/png', url);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.subarray(1, 4).toString(), 'PNG', url);
    }
    // only the icons: other app files still need a token
    assert.equal((await fetch(`${base}/app/strings/en.json`)).status, 401);
    assert.equal((await fetch(`${base}/app/icons/../index.html`)).status === 200 ? 'open' : 'closed', 'closed');

    const page = await (await fetch(`${base}/?token=test-admin-token-123456`)).text();
    assert.match(page, /<link rel="icon" type="image\/png" sizes="32x32" href="\/app\/icons\/favicon-32\.png/);
    assert.match(page, /<link rel="apple-touch-icon" href="\/app\/icons\/apple-touch-icon\.png/);
  });
});
