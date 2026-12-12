'use strict';

const fs = require('fs');
const path = require('path');
const { Pool, Client } = require('pg');

require('dotenv').config({
  path: path.join(__dirname, '..', '..', '.env')
});

// Hosted mode: when DATABASE_URL is set (Render, Railway, Neon, ...), use it as-is.
// Local mode: otherwise use the individual DB_* settings and create the database if missing.
const useUrl = Boolean(process.env.DATABASE_URL);

// Only needed for EXTERNAL database URLs. Internal URLs on the same host usually don't need SSL.
const ssl = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined;

const config = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT) || 5433,
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'quiettracker',
};

if (!useUrl && !/^[A-Za-z0-9_]+$/.test(config.database)) {
  throw new Error('DB_NAME may only contain letters, numbers and underscores.');
}

// PostgreSQL connection pool
const pool = useUrl
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl })
  : new Pool(config);

const SCHEMA_FILE = path.join(__dirname, '..', '..', '..', 'database', 'schema.sql');

/** Creates the database if missing (local mode only) and applies database/schema.sql. */
async function initDatabase() {
  if (!useUrl) {
    // Connect to PostgreSQL's default maintenance database first.
    const bootstrap = new Client({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: 'postgres',
    });

    await bootstrap.connect();

    try {
      const result = await bootstrap.query(
        'SELECT 1 FROM pg_database WHERE datname = $1',
        [config.database]
      );

      if (result.rowCount === 0) {
        await bootstrap.query(`CREATE DATABASE "${config.database}"`);
      }
    } finally {
      await bootstrap.end();
    }
  }

  // Apply the PostgreSQL schema to the target database.
  const schema = fs.readFileSync(SCHEMA_FILE, 'utf8');
  await pool.query(schema);
}

/** Deletes readings older than the specified number of days. */
async function pruneReadings(days) {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const result = await pool.query(
    'DELETE FROM readings WHERE recorded_at < $1',
    [cutoff]
  );

  return result.rowCount;
}

module.exports = {
  pool,
  initDatabase,
  pruneReadings
};
