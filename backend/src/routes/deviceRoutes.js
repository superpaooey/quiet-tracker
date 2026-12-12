
'use strict';

const express = require('express');
const { pool } = require('../config/database');
const deviceStatus = require('../services/deviceStatusService');
const mqttService = require('../services/mqttService');

const router = express.Router();

const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const badRequest = (res, message) =>
  res.status(400).json({ error: message });

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);

  if (!Number.isFinite(n)) return fallback;

  return Math.min(max, Math.max(min, n));
}

// GET /api/devices
router.get(
  '/',
  wrap(async (req, res) => {
    res.json(await deviceStatus.getDevices());
  })
);

// GET /api/devices/:id
router.get(
  '/:id',
  wrap(async (req, res) => {
    const device = await deviceStatus.getDevice(req.params.id);

    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    res.json(device);
  })
);

// GET /api/devices/:id/readings
router.get(
  '/:id/readings',
  wrap(async (req, res) => {
    const minutes = clampInt(req.query.minutes, 1, 1440, 60);
    const limit = clampInt(req.query.limit, 1, 5000, 1000);

    const since = new Date(Date.now() - minutes * 60 * 1000);

    const result = await pool.query(
      `SELECT db_level, recorded_at
         FROM readings
        WHERE device_id = $1
          AND recorded_at >= $2
        ORDER BY recorded_at DESC
        LIMIT $3`,
      [req.params.id, since, limit]
    );

    res.json(result.rows.reverse());
  })
);

// PATCH /api/devices/:id
router.patch(
  '/:id',
  wrap(async (req, res) => {
    const {
      name,
      location,
      threshold_db: thresholdInput
    } = req.body || {};

    const patch = {};

    if (name !== undefined) {
      if (
        typeof name !== 'string' ||
        !name.trim() ||
        name.length > 100
      ) {
        return badRequest(res, 'name must be 1 to 100 characters');
      }

      patch.name = name.trim();
    }

    if (location !== undefined) {
      if (
        location !== null &&
        (typeof location !== 'string' || location.length > 100)
      ) {
        return badRequest(res, 'location must be up to 100 characters');
      }

      patch.location =
        location && location.trim() ? location.trim() : null;
    }

    if (thresholdInput !== undefined) {
      const value = Number(thresholdInput);
      const { MIN_THRESHOLD, MAX_THRESHOLD } = deviceStatus;

      if (
        !Number.isFinite(value) ||
        value < MIN_THRESHOLD ||
        value > MAX_THRESHOLD
      ) {
        return badRequest(
          res,
          `threshold_db must be between ${MIN_THRESHOLD} and ${MAX_THRESHOLD}`
        );
      }

      patch.threshold_db = Math.round(value * 10) / 10;
    }

    if (Object.keys(patch).length === 0) {
      return badRequest(res, 'Nothing to update');
    }

    const device = await deviceStatus.updateDevice(
      req.params.id,
      patch
    );

    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    // Send updated noise threshold to the ESP32.
    if (patch.threshold_db !== undefined) {
      mqttService.publishThreshold(device.id, device.threshold_db);
    }

    res.json(device);
  })
);

module.exports = router;
