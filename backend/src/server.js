'use strict';

/**
 * QuietTracker backend
 *
 *   ESP32 --MQTT--> broker --MQTT--> this server --WebSocket (/ws)--> dashboard
 *                                         |
 *                                      PostgreSQL
 *
 * The same server also exposes a small REST API (/api/...) and serves the
 * dashboard from ../frontend, so one `npm start` is all you need.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const http = require('http');
const EventEmitter = require('events');
const express = require('express');
const cors = require('cors');
const { WebSocketServer, WebSocket } = require('ws');

const { pool, initDatabase, pruneReadings } = require('./config/database');
const deviceStatus = require('./services/deviceStatusService');
const mqttService = require('./services/mqttService');
const createAlertRouter = require('./routes/alertRoutes');
const deviceRoutes = require('./routes/deviceRoutes');

const PORT = Number(process.env.PORT) || 3000;
const FRONTEND_DIR = path.join(__dirname, '..', '..', 'frontend');
const RETENTION_DAYS = Number(process.env.READING_RETENTION_DAYS) || 30;

// Services publish events on this bus; the WebSocket server forwards them to browsers.
const bus = new EventEmitter();

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 });

// ---------------------------------------------------------------- REST API
app.use(cors());
app.use(express.json({ limit: '10kb' }));

app.get('/api/health', (req, res) => {
  res.json({ ok: true, mqtt_connected: mqttService.isConnected(), uptime_s: Math.round(process.uptime()) });
});
app.use('/api/devices', deviceRoutes);
app.use('/api/alerts', createAlertRouter(bus));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// ---------------------------------------------------------------- Dashboard
app.use(express.static(FRONTEND_DIR));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error('[http]', err);
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : err.message });
});

// ---------------------------------------------------------------- WebSocket
function broadcast(type, data) {
  const message = JSON.stringify({ type, data });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(message);
  }
}

bus.on('reading', (data) => broadcast('reading', data));
bus.on('device:update', (data) => broadcast('device', data));
bus.on('alert:new', (data) => broadcast('alert', data));
bus.on('alert:ack', (data) => broadcast('alert_ack', data));
bus.on('alert:ack-all', (data) => broadcast('alert_ack_all', data));
bus.on('mqtt:state', (data) => broadcast('mqtt', data));

wss.on('connection', async (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  ws.on('error', () => {});

  // New browsers get the full picture first, then live updates.
  try {
    const { listAlerts } = createAlertRouter;
    const [devices, alerts] = await Promise.all([deviceStatus.getDevices(), listAlerts({ limit: 50 })]);
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'snapshot',
          data: { devices, alerts, mqtt_connected: mqttService.isConnected() },
        })
      );
    }
  } catch (err) {
    console.error('[ws] could not send snapshot:', err.message);
  }
});

// Drop browsers that vanished without closing the socket.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

// ---------------------------------------------------------------- Start / stop
let pruneTimer = null;

async function main() {
  try {
    await initDatabase();
    console.log('[db] ready');
    await deviceStatus.start(bus);
  } catch (err) {
    console.error('[db] could not start:', err.message);
    console.error('     Check DB_HOST / DB_PORT / DB_USER / DB_PASSWORD in backend/.env and make sure PostgreSQL is running.');
    process.exit(1);
  }

  mqttService.start(bus);

  const prune = () =>
    pruneReadings(RETENTION_DAYS)
      .then((n) => n && console.log(`[db] removed ${n} readings older than ${RETENTION_DAYS} days`))
      .catch((err) => console.error('[db] prune failed:', err.message));
  prune();
  pruneTimer = setInterval(prune, 6 * 60 * 60 * 1000);

  server.on('error', (err) => {
    console.error(`[http] ${err.message}`);
    process.exit(1);
  });
  server.listen(PORT, () => {
    console.log(`[http] dashboard:  http://localhost:${PORT}`);
    console.log(`[ws]   websocket:  ws://localhost:${PORT}/ws`);
  });
}

async function shutdown(signal) {
  console.log(`\n[server] ${signal} received, shutting down...`);
  setTimeout(() => process.exit(1), 5000).unref();

  clearInterval(heartbeat);
  clearInterval(pruneTimer);
  deviceStatus.stop();
  await mqttService.stop();
  for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
  wss.close();
  server.close();
  await pool.end().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main();
