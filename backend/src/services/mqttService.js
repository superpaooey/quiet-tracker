
'use strict';

/**
 * MQTT side of QuietTracker (ESP32 <-> backend).
 */

const mqtt = require('mqtt');
const { pool } = require('../config/database');
const deviceStatus = require('./deviceStatusService');

const PREFIX = (process.env.MQTT_TOPIC_PREFIX || 'quiettracker').replace(/^\/+|\/+$/g, '');
const SAVE_EVERY_MS = Number(process.env.READING_SAVE_INTERVAL_MS) || 5000;
const ALERT_COOLDOWN_MS = Number(process.env.ALERT_COOLDOWN_MS) || 30000;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PAYLOAD_BYTES = 1024;

let client = null;
let bus = null;
const lastSavedAt = new Map();
const lastAlertAt = new Map();

const round1 = (n) => Math.round(n * 10) / 10;

function start(eventBus) {
  bus = eventBus;
  const url = process.env.MQTT_URL || 'mqtt://localhost:1883';

  client = mqtt.connect(url, {
    username: process.env.MQTT_USERNAME || undefined,
    password: process.env.MQTT_PASSWORD || undefined,
    clientId: `quiettracker-backend-${Math.random().toString(16).slice(2, 8)}`,
    clean: true,
    reconnectPeriod: 3000,
    connectTimeout: 10000,
  });

  client.on('connect', () => {
    console.log(`[mqtt] connected to ${url}`);

    client.subscribe(
      [`${PREFIX}/+/noise`, `${PREFIX}/+/status`],
      { qos: 1 },
      (err) => {
        if (err) console.error('[mqtt] subscribe failed:', err.message);
        else console.log(`[mqtt] listening on ${PREFIX}/+/noise and ${PREFIX}/+/status`);
      }
    );

    bus.emit('mqtt:state', { connected: true });
  });

  client.on('close', () => bus.emit('mqtt:state', { connected: false }));
  client.on('error', (err) => console.error('[mqtt] error:', err.message));

  client.on('message', (topic, payload) => {
    handleMessage(topic, payload).catch((err) => {
      console.error('[mqtt] message error:', err.message);
    });
  });
}

function stop() {
  return new Promise((resolve) => {
    if (!client) return resolve();
    client.end(false, {}, () => resolve());
  });
}

function isConnected() {
  return Boolean(client && client.connected);
}

function publishThreshold(deviceId, threshold) {
  if (!isConnected()) return false;

  client.publish(
    `${PREFIX}/${deviceId}/config`,
    JSON.stringify({ threshold }),
    { qos: 1, retain: true }
  );

  return true;
}

async function handleMessage(topic, payload) {
  if (!topic.startsWith(`${PREFIX}/`) || payload.length > MAX_PAYLOAD_BYTES) return;

  const parts = topic.slice(PREFIX.length + 1).split('/');
  if (parts.length !== 2) return;

  const [deviceId, kind] = parts;
  if (!DEVICE_ID_RE.test(deviceId)) return;

  const text = payload.toString('utf8').trim();

  if (kind === 'status') return handleStatus(deviceId, text);
  if (kind === 'noise') return handleNoise(deviceId, text);
}

async function handleStatus(deviceId, text) {
  let value = text.toLowerCase();

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.status === 'string') {
      value = parsed.status.toLowerCase();
    }
  } catch (_) {
    // Plain text such as online/offline.
  }

  if (value === 'online') {
    await deviceStatus.markSeen(deviceId);
    publishThreshold(deviceId, deviceStatus.getThreshold(deviceId));
  } else if (value === 'offline') {
    await deviceStatus.setStatus(deviceId, 'offline');
  }
}

async function handleNoise(deviceId, text) {
  let parsed;

  try {
    parsed = JSON.parse(text);
  } catch (_) {
    return;
  }

  const db = typeof parsed === 'number' ? parsed : parseFloat(parsed && parsed.db);

  if (!Number.isFinite(db) || db < 0 || db > 200) return;

  const rssi = parsed && Number.isFinite(parsed.rssi) ? parsed.rssi : null;

  await deviceStatus.markSeen(deviceId);

  const now = new Date();
  const nowMs = now.getTime();
  const threshold = deviceStatus.getThreshold(deviceId);
  const loud = db >= threshold;

  bus.emit('reading', {
    device_id: deviceId,
    db: round1(db),
    threshold_db: threshold,
    rssi,
    recorded_at: now.toISOString(),
  });

  if (loud || nowMs - (lastSavedAt.get(deviceId) || 0) >= SAVE_EVERY_MS) {
    lastSavedAt.set(deviceId, nowMs);

    await pool.query(
      `INSERT INTO readings (device_id, db_level, recorded_at)
       VALUES ($1, $2, $3)`,
      [deviceId, db, now]
    );

    await pool.query(
      'UPDATE devices SET last_seen = $1 WHERE id = $2',
      [now, deviceId]
    );
  }

  if (loud && nowMs - (lastAlertAt.get(deviceId) || 0) >= ALERT_COOLDOWN_MS) {
    lastAlertAt.set(deviceId, nowMs);
    await createAlert(deviceId, db, threshold, now);
  }
}

async function createAlert(deviceId, db, threshold, now) {
  const message = `Noise reached ${db.toFixed(1)} dB (limit ${threshold} dB)`;

  const result = await pool.query(
    `INSERT INTO alerts
       (device_id, db_level, threshold_db, message, created_at)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [deviceId, db, threshold, message, now]
  );

  bus.emit('alert:new', {
    id: result.rows[0].id,
    device_id: deviceId,
    db_level: round1(db),
    threshold_db: threshold,
    message,
    acknowledged: false,
    acknowledged_at: null,
    created_at: now.toISOString(),
  });
}

module.exports = {
  start,
  stop,
  isConnected,
  publishThreshold
};
