import { Router } from 'express';
import { config, now } from '../config.js';
import { run, tx } from '../db.js';
import { authenticate, requireRole } from '../auth.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { parse, locationSchema, capacitySchema } from '../validation.js';
import { getActiveAssignments, getPendingOffers, getRiderState, formatOffer } from '../store.js';
import { acceptOffer, sweepExpiredOffers } from '../dispatch.js';
import { publishOrder, subscribeRider } from '../realtime.js';
import { buildTrackingSnapshot } from '../eta.js';

export const ridersRouter = Router();
const lastBroadcast = new Map();

function assertRiderAccess(actor, riderId) {
  if (actor.role === 'admin') return;
  if (actor.role !== 'rider' || actor.id !== riderId) {
    throw forbidden('Riders may only access their own resources');
  }
}

ridersRouter.post('/:id/location', authenticate, async (req, res, next) => {
  try {
    const riderId = req.params.id;
    assertRiderAccess(req.actor, riderId);
    const body = parse(locationSchema, req.body);
    const ts = now();

    tx(() => {
      run(
        `INSERT INTO rider_state (rider_id, lat, lng, heading, speed_mps, last_seen_at, online, active_count, capacity, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 0, 2, ?)
         ON CONFLICT(rider_id) DO UPDATE SET
           lat = excluded.lat,
           lng = excluded.lng,
           heading = excluded.heading,
           speed_mps = excluded.speed_mps,
           last_seen_at = excluded.last_seen_at,
           online = 1,
           updated_at = excluded.updated_at`,
        riderId, body.lat, body.lng, body.heading ?? null, body.speed ?? null, ts, ts,
      );
    });

    // Await Redis adapter if configured; MemoryGeoStore resolves immediately.
    await req.app.locals.geo.update(riderId, body.lat, body.lng);

    const orders = getActiveAssignments(riderId);
    for (const order of orders) {
      const previous = lastBroadcast.get(order.id) || 0;
      if (ts - previous >= config.trackingThrottleMs) {
        lastBroadcast.set(order.id, ts);
        publishOrder(order.id, {
          ...buildTrackingSnapshot(order, getRiderState(riderId)),
          event_type: 'rider_location',
        });
      }
    }

    res.json({ accepted: true, rider_id: riderId, lat: body.lat, lng: body.lng, last_seen_at: ts });
  } catch (err) {
    next(err);
  }
});

/**
 * Test hook: GET /api/riders/:id/offers
 * Returns {"offers": [{"offer_id", "order_id"}]} for currently pending offers.
 */
ridersRouter.get('/:id/offers', authenticate, (req, res, next) => {
  try {
    const riderId = req.params.id;
    assertRiderAccess(req.actor, riderId);
    sweepExpiredOffers(riderId);
    const offers = getPendingOffers(riderId);
    if (req.query.include === 'details') {
      return res.json({ offers: offers.map(formatOffer) });
    }
    res.json({ offers: offers.map((o) => ({ offer_id: o.id, order_id: o.order_id })) });
  } catch (err) {
    next(err);
  }
});

ridersRouter.post('/:id/offers/:offerId/accept', authenticate, (req, res, next) => {
  try {
    const riderId = req.params.id;
    assertRiderAccess(req.actor, riderId);
    const result = acceptOffer(riderId, req.params.offerId);
    res.json({ accepted: true, ...result });
  } catch (err) {
    next(err);
  }
});

ridersRouter.get('/:id/events', authenticate, (req, res, next) => {
  try {
    const riderId = req.params.id;
    assertRiderAccess(req.actor, riderId);
    subscribeRider(req, res, riderId);
  } catch (err) {
    next(err);
  }
});

ridersRouter.get('/:id', authenticate, (req, res, next) => {
  try {
    const riderId = req.params.id;
    assertRiderAccess(req.actor, riderId);
    const state = getRiderState(riderId);
    if (!state) throw notFound('Rider not found', 'RIDER_NOT_FOUND');
    res.json({
      id: riderId,
      lat: state.lat,
      lng: state.lng,
      online: Boolean(state.online) && (state.last_seen_at !== null) &&
        (now() - state.last_seen_at <= config.riderOfflineMs),
      last_seen_at: state.last_seen_at,
      active_count: state.active_count,
      capacity: state.capacity,
      active_orders: getActiveAssignments(riderId).map((o) => o.id),
      offers: getPendingOffers(riderId).map(formatOffer),
    });
  } catch (err) {
    next(err);
  }
});

ridersRouter.post('/:id/capacity', authenticate, requireRole('admin'), (req, res, next) => {
  try {
    const { capacity } = parse(capacitySchema, req.body);
    const updated = run(`UPDATE rider_state SET capacity = ?, updated_at = ? WHERE rider_id = ?`,
      capacity, now(), req.params.id);
    if (updated.changes === 0) throw notFound('Rider not found', 'RIDER_NOT_FOUND');
    res.json({ rider_id: req.params.id, capacity });
  } catch (err) {
    next(err);
  }
});
