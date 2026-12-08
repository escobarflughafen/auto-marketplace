const test = require('node:test');
const assert = require('node:assert/strict');

const { createServer } = require('../scripts/serve-marketplace-homepage');

// A PostgreSQL runtime db has no db.prepare(); the Trade & Match routes must go
// through the PostgreSQL purchase history store instead of the SQLite functions.
function createFakePool() {
  const sql = [];
  const pool = {
    sql,
    async query(text) { sql.push(String(text)); return { rows: [], rowCount: 0 }; },
    async connect() { return { query: pool.query, release() {} }; },
    async end() {},
  };
  return pool;
}

test('Trade & Match routes work on a PostgreSQL runtime', async () => {
  const pool = createFakePool();
  const token = 'test-admin-token-123456';
  const server = createServer({ port: 0, dbDialect: 'postgres', postgresPool: pool, adminToken: token, readOnlyToken: 'test-ro-token-1234567' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const pathname of ['/api/purchase-history', '/api/purchase-history/documents', '/api/purchase-history/events']) {
      const response = await fetch(`${base}${pathname}`, { headers: { authorization: `Bearer ${token}` } });
      const body = await response.json();
      assert.equal(response.status, 200, `${pathname}: ${body.error || ''}`);
    }
    assert.ok(pool.sql.some((text) => /purchase_history_documents/.test(text)), 'documents read from PostgreSQL');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
