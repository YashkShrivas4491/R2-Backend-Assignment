import { Router } from 'express';
import { config, now } from '../config.js';
import { getOne } from '../db.js';
import { badRequest } from '../errors.js';
import { getSurgeForArea } from '../store.js';
import { queueStats } from '../queue.js';
import { realtimeStats } from '../realtime.js';

export const miscRouter = Router();

miscRouter.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'tomato-live', timestamp: now() });
});

miscRouter.get('/stats', (_req, res) => {
  res.json({
    orders_by_status: getOne(`SELECT status, COUNT(*) AS count FROM orders GROUP BY status`) || {},
    queue: queueStats(),
    realtime: realtimeStats(),
    config: {
      dispatch_radius_m: config.dispatchRadiusM,
      offer_timeout_ms: config.offerTimeoutMs,
      rider_offline_ms: config.riderOfflineMs,
      eval_enabled: config.evalEnabled,
    },
  });
});

miscRouter.get('/surge', (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw badRequest('Provide valid lat and lng query parameters');
    }
    const radiusM = req.query.radius_m ? Number(req.query.radius_m) : config.dispatchRadiusM;
    if (!Number.isFinite(radiusM) || radiusM <= 0 || radiusM > 50_000) {
      throw badRequest('radius_m must be between 1 and 50000');
    }
    res.json(getSurgeForArea(lat, lng, radiusM));
  } catch (err) {
    next(err);
  }
});
