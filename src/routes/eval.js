import crypto from 'node:crypto';
import { Router } from 'express';
import { config, now } from '../config.js';
import { getAll, run, tx } from '../db.js';
import { signToken } from '../auth.js';
import { notFound } from '../errors.js';
import { parse, actorsSchema } from '../validation.js';

export const evalRouter = Router();

const shortId = (prefix) => `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

/** Small deterministic-ish jitter around `near` so actors are realistically dispersed. */
function jitter(near, maxMeters = 700) {
  const angle = Math.random() * 2 * Math.PI;
  const distance = Math.sqrt(Math.random()) * maxMeters;
  return {
    lat: Number((near.lat + (Math.cos(angle) * distance) / 111_320).toFixed(6)),
    lng: Number((near.lng + (Math.sin(angle) * distance) / (111_320 * Math.cos(near.lat * Math.PI / 180))).toFixed(6)),
  };
}

evalRouter.use((_req, _res, next) => {
  if (!config.evalEnabled) return next(notFound('Eval endpoints are disabled', 'EVAL_DISABLED'));
  next();
});

/**
 * Test hook: POST /api/eval/actors
 * Body: {"riders": n, "restaurants": n, "customers": n, "near": {"lat","lng"}, "rider_capacity": 2}
 */
evalRouter.post('/actors', async (req, res, next) => {
  try {
    const input = parse(actorsSchema, req.body);
    const ts = now();
    const riders = [];
    const restaurants = [];
    const customers = [];

    tx(() => {
      for (let i = 0; i < input.riders; i++) {
        const id = shortId('rider');
        const pos = jitter(input.near, 900);
        run(
          `INSERT INTO actors (id, role, name, capacity, created_at) VALUES (?, 'rider', ?, ?, ?)`,
          id, `Rider ${i + 1}`, input.rider_capacity, ts,
        );
        run(
          `INSERT INTO rider_state (rider_id, lat, lng, last_seen_at, online, active_count, capacity, updated_at)
           VALUES (?, ?, ?, ?, 1, 0, ?, ?)`,
          id, pos.lat, pos.lng, ts, input.rider_capacity, ts,
        );
        riders.push({ id, token: signToken({ id, role: 'rider', name: `Rider ${i + 1}`, token_version: 1 }), capacity: input.rider_capacity });
      }
      for (let i = 0; i < input.restaurants; i++) {
        const id = shortId('rest');
        const pos = jitter(input.near, 400);
        run(
          `INSERT INTO actors (id, role, name, lat, lng, address, capacity, created_at)
           VALUES (?, 'restaurant', ?, ?, ?, ?, 2, ?)`,
          id, `Restaurant ${i + 1}`, pos.lat, pos.lng, `Kitchen ${i + 1}, ${input.near.lat},${input.near.lng}`, ts,
        );
        restaurants.push({ id, token: signToken({ id, role: 'restaurant', name: `Restaurant ${i + 1}`, token_version: 1 }) });
      }
      for (let i = 0; i < input.customers; i++) {
        const id = shortId('cust');
        const pos = jitter(input.near, 3500);
        run(
          `INSERT INTO actors (id, role, name, lat, lng, address, capacity, created_at)
           VALUES (?, 'customer', ?, ?, ?, ?, 2, ?)`,
          id, `Customer ${i + 1}`, pos.lat, pos.lng, `Dropoff ${i + 1}`, ts,
        );
        customers.push({ id, token: signToken({ id, role: 'customer', name: `Customer ${i + 1}`, token_version: 1 }) });
      }
    });

    // Prime the in-memory geo index with the new riders.
    const riderIds = riders.map((r) => r.id);
    const rows = riderIds.length
      ? getAll(
          `SELECT rider_id, lat, lng FROM rider_state WHERE rider_id IN (${riderIds.map(() => '?').join(',')})`,
          ...riderIds,
        )
      : [];
    for (const r of rows) await req.app.locals.geo.update(r.rider_id, r.lat, r.lng);

    res.status(201).json({ riders, restaurants, customers });
  } catch (err) {
    next(err);
  }
});
