const { Pool } = require('pg');
const config = require('./config');

const pool = config.databaseUrl ? new Pool({
  connectionString: config.databaseUrl,
  ssl: /localhost|127\.0\.0\.1/.test(config.databaseUrl) ? false : { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
}) : null;

if (pool) {
  pool.on('error', (err) => console.error('[postgres idle client]', err.message));
}

function requirePool() {
  if (!pool) {
    const err = new Error('База данных не подключена. Добавьте DATABASE_URL в переменные Render.');
    err.status = 503;
    throw err;
  }
  return pool;
}

async function transaction(fn) {
  const db = requirePool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* connection may be gone */ }
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { pool, requirePool, transaction };
