const { Pool } = require('pg');
require('dotenv').config();

// Pool tunables default to values tuned for the VPS backend's LOCAL Postgres,
// but are env-overridable so a process reaching the DB over a higher-latency,
// occasionally-flaky SSH tunnel (e.g. Adam on the mini) can loosen them without
// affecting the VPS. DB_STATEMENT_TIMEOUT_MS=0 disables the per-statement cap.
const numEnv = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // 30 (vs pg's default 10) so the /videos endpoint can fan its per-slot
  // content queries out in parallel; well under Postgres' 100 max_connections.
  max: numEnv(process.env.DB_POOL_MAX, 30),
  idleTimeoutMillis: 30000,
  // Fail fast instead of hanging forever when the pool is saturated. Loosen via
  // DB_CONNECT_TIMEOUT_MS for a tunneled connection where 5s is too aggressive.
  connectionTimeoutMillis: numEnv(process.env.DB_CONNECT_TIMEOUT_MS, 5000),
  // Server-side ceiling on any single statement so a runaway query can't hold a
  // connection and exhaust the pool. Loosen/disable via DB_STATEMENT_TIMEOUT_MS.
  statement_timeout: numEnv(process.env.DB_STATEMENT_TIMEOUT_MS, 10000),
});

pool.on('connect', () => {
  console.log('✓ Connected to PostgreSQL');
});

pool.on('error', (err) => {
  console.error('Database error:', err);
});

const query = (text, params) => pool.query(text, params);

module.exports = { query, pool };
