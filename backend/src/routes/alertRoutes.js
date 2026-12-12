
'use strict';

const express = require('express');
const { pool } = require('../config/database');

const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

function mapAlert(row) {
  return {
    ...row,
    acknowledged: Boolean(row.acknowledged)
  };
}

/** Newest alerts first. */
async function listAlerts({
  limit = 50,
  unacknowledgedOnly = false,
  deviceId = null
} = {}) {
  const where = [];
  const params = [];

  if (unacknowledgedOnly) {
    where.push('acknowledged = FALSE');
  }

  if (deviceId) {
    params.push(deviceId);
    where.push(`device_id = $${params.length}`);
  }

  params.push(limit);

  const result = await pool.query(
    `SELECT id, device_id, db_level, threshold_db, message,
            acknowledged, acknowledged_at, created_at
       FROM alerts
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.length}`,
    params
  );

  return result.rows.map(mapAlert);
}

function createAlertRouter(bus) {
  const router = express.Router();

  // GET /api/alerts
  router.get(
    '/',
    wrap(async (req, res) => {
      const limit = Math.min(
        200,
        Math.max(1, parseInt(req.query.limit, 10) || 50)
      );

      const alerts = await listAlerts({
        limit,
        unacknowledgedOnly: req.query.unacknowledged === 'true',
        deviceId: req.query.deviceId || null
      });

      res.json(alerts);
    })
  );

  // POST /api/alerts/acknowledge-all
  router.post(
    '/acknowledge-all',
    wrap(async (req, res) => {
      const deviceId = (req.body && req.body.deviceId) || null;

      const params = [new Date()];
      let sql = `
        UPDATE alerts
           SET acknowledged = TRUE,
               acknowledged_at = $1
         WHERE acknowledged = FALSE
      `;

      if (deviceId) {
        params.push(deviceId);
        sql += ` AND device_id = $${params.length}`;
      }

      const result = await pool.query(sql, params);

      bus.emit('alert:ack-all', { device_id: deviceId });

      res.json({
        acknowledged: result.rowCount
      });
    })
  );

  // PATCH /api/alerts/:id/acknowledge
  router.patch(
    '/:id/acknowledge',
    wrap(async (req, res) => {
      const id = parseInt(req.params.id, 10);

      if (!Number.isInteger(id) || id < 1) {
        return res.status(400).json({
          error: 'Invalid alert id'
        });
      }

      const found = await pool.query(
        'SELECT id FROM alerts WHERE id = $1',
        [id]
      );

      if (found.rows.length === 0) {
        return res.status(404).json({
          error: 'Alert not found'
        });
      }

      await pool.query(
        `UPDATE alerts
            SET acknowledged = TRUE,
                acknowledged_at = COALESCE(acknowledged_at, $1)
          WHERE id = $2`,
        [new Date(), id]
      );

      bus.emit('alert:ack', { id });

      const result = await pool.query(
        `SELECT id, device_id, db_level, threshold_db, message,
                acknowledged, acknowledged_at, created_at
           FROM alerts
          WHERE id = $1`,
        [id]
      );

      res.json(mapAlert(result.rows[0]));
    })
  );

  return router;
}

module.exports = createAlertRouter;
module.exports.listAlerts = listAlerts;
