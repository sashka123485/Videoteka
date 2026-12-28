require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

async function main() {
  if (!process.env.DATABASE_URL) {
    console.warn('[migrate] DATABASE_URL is empty; skipping migrations. API will show database-not-configured.');
    return;
  }
  const pool = new Pool({
    connectionString:process.env.DATABASE_URL,
    ssl:/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized:false },
    max:1, connectionTimeoutMillis:15000
  });
  try {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
    await pool.query(sql);
    console.log('[migrate] PostgreSQL schema is ready.');
  } finally { await pool.end(); }
}
main().catch(error => { console.error('[migrate] failed:', error.message); process.exit(1); });
