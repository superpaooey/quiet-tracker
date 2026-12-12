
'use strict';

/**
 * Keeps track of every ESP32 device:
 * its status, last activity, and noise threshold.
 */

const { pool } = require('../config/database');

const OFFLINE_AFTER_MS = Number(process.env.DEVICE_OFFLINE_AFTER_MS) || 15000;
const CHECK_EVERY_MS = 5000;
const DEFAULT_THRESHOLD = Number(process.env.DEFAULT_THRESHOLD_DB) || 70;
const MIN_THRESHOLD = 30;
const MAX_THRESHOLD = 120;

const state = new Map();
const registering = new Map();

let bus = null;
let timer = null;

const logError = (err) => console.error('[devices]', err.message);

async function start(eventBus) {
  bus = eventBus;

  const result = await pool.query(
    'SELECT id, threshold_db FROM devices'
  );

  for (const row of result.rows) {
    state.set(row.id, {
      status: 'offline',
      lastSeenMs: 0,
      threshold: Number(row.threshold_db)
    });
  }

  await pool.query(
    "UPDATE devices SET status = 'offline' WHERE status <> 'offline'"
  );

  timer = setInterval(
    () => checkTimeouts().catch(logError),
    CHECK_EVERY_MS
  );
}

function stop() {
  clearInterval(timer);
}

async function getDevices() {
  const result = await pool.query(
    `SELECT d.id, d.name, d.location, d.threshold_db, d.status, d.last_seen,
            (SELECT r.db_level
               FROM readings r
              WHERE r.device_id = d.id
              ORDER BY r.recorded_at DESC
              LIMIT 1) AS latest_db
       FROM devices d
      ORDER BY d.created_at, d.id`
  );

  return result.rows;
}

async function getDevice(id) {
  const result = await pool.query(
    `SELECT d.id, d.name, d.location, d.threshold_db, d.status, d.last_seen,
            (SELECT r.db_level
               FROM readings r
              WHERE r.device_id = d.id
              ORDER BY r.recorded_at DESC
              LIMIT 1) AS latest_db
       FROM devices d
      WHERE d.id = $1`,
    [id]
  );

  return result.rows[0] || null;
}

async function emitDevice(id) {
  const device = await getDevice(id);

  if (device && bus) {
    bus.emit('device:update', device);
  }
}

/** Registers the device on first contact. */
function ensureDevice(id) {
  if (state.has(id)) {
    return Promise.resolve(state.get(id));
  }

  if (registering.has(id)) {
    return registering.get(id);
  }

  const promise = (async () => {
    await pool.query(
      `INSERT INTO devices (id, name, threshold_db, status)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [id, id, DEFAULT_THRESHOLD, 'offline']
    );

    const result = await pool.query(
      'SELECT threshold_db FROM devices WHERE id = $1',
      [id]
    );

    if (result.rows.length === 0) {
      throw new Error(`Device ${id} could not be registered.`);
    }

    const entry = {
      status: 'offline',
      lastSeenMs: 0,
      threshold: Number(result.rows[0].threshold_db)
    };

    state.set(id, entry);

    emitDevice(id).catch(logError);

    return entry;
  })().finally(() => registering.delete(id));

  registering.set(id, promise);

  return promise;
}

async function setStatus(id, status) {
  const entry = await ensureDevice(id);

  if (entry.status === status) return;

  entry.status = status;

  const lastSeen = entry.lastSeenMs
    ? new Date(entry.lastSeenMs)
    : null;

  await pool.query(
    `UPDATE devices
        SET status = $1,
            last_seen = COALESCE($2, last_seen)
      WHERE id = $3`,
    [status, lastSeen, id]
  );

  console.log(`[devices] ${id} is now ${status}`);

  await emitDevice(id);
}

/** Called whenever a message arrives from the device. */
async function markSeen(id) {
  const entry = await ensureDevice(id);

  entry.lastSeenMs = Date.now();

  if (entry.status !== 'online') {
    await setStatus(id, 'online');
  }
}

async function checkTimeouts() {
  const now = Date.now();

  for (const [id, entry] of state) {
    if (
      entry.status === 'online' &&
      now - entry.lastSeenMs > OFFLINE_AFTER_MS
    ) {
      await setStatus(id, 'offline');
    }
  }
}

function getThreshold(id) {
  const entry = state.get(id);

  return entry ? entry.threshold : DEFAULT_THRESHOLD;
}

/** Updates device name, location, and/or noise threshold. */
async function updateDevice(id, patch) {
  const entry = state.get(id);

  if (!entry) return null;

  const sets = [];
  const values = [];

  for (const column of ['name', 'location', 'threshold_db']) {
    if (patch[column] !== undefined) {
      values.push(patch[column]);
      sets.push(`${column} = $${values.length}`);
    }
  }

  if (sets.length === 0) {
    return getDevice(id);
  }

  values.push(id);

  await pool.query(
    `UPDATE devices
        SET ${sets.join(', ')}
      WHERE id = $${values.length}`,
    values
  );

  if (patch.threshold_db !== undefined) {
    entry.threshold = Number(patch.threshold_db);
  }

  const device = await getDevice(id);

  if (device && bus) {
    bus.emit('device:update', device);
  }

  return device;
}

module.exports = {
  MIN_THRESHOLD,
  MAX_THRESHOLD,
  start,
  stop,
  ensureDevice,
  markSeen,
  setStatus,
  getThreshold,
  getDevices,
  getDevice,
  updateDevice,
};
