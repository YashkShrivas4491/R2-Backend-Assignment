import crypto from 'node:crypto';
import { config, now } from './config.js';
import { getAll, getOne, run, tx } from './db.js';
import { conflict, notFound } from './errors.js';
import { enqueue } from './queue.js';
import { publishOrder, publishRider } from './realtime.js';
import { buildTrackingSnapshot } from './eta.js';
import { getActiveAssignments, getOffer, getOrder, getRiderState, getSurgeForArea, logOrderEvent } from './store.js';

let geo = null;

export function initDispatch(geoStore) {
  geo = geoStore;
}

function emitTracking(orderId, eventType = 'status', extra = {}) {
  const order = getOrder(orderId);
  if (!order) return;
  const snapshot = buildTrackingSnapshot(order);
  publishOrder(orderId, { ...snapshot, event_type: eventType, ...extra });
}

/** Called by the async queue worker (never from an HTTP request). */
export async function dispatchOrder(orderId) {
  if (!geo) throw new Error('Dispatch not initialized');
  const pre = getOrder(orderId);
  if (!pre || pre.status !== 'READY' || pre.assigned_rider_id) return { skipped: true };

  const surge = getSurgeForArea(pre.pickup_lat, pre.pickup_lng, config.dispatchRadiusM);
  const radius = Math.min(
    config.surgeMaxRadiusM * 2,
    config.dispatchRadiusM * (1 + pre.dispatch_round * 0.6) * surge.surge_multiplier,
  );
  const nearby = await geo.nearby(pre.pickup_lat, pre.pickup_lng, radius);

  const result = tx(() => {
    const order = getOrder(orderId);
    if (!order || order.status !== 'READY' || order.assigned_rider_id) return { skipped: true };
    const ts = now();
    const round = order.dispatch_round;
    const cutoff = ts - config.riderOfflineMs;

    const tried = new Set(getAll(
      `SELECT rider_id FROM dispatch_attempts WHERE order_id = ? AND round = ?`, orderId, round,
    ).map((r) => r.rider_id));

    const candidates = [];
    for (const entry of nearby) {
      const riderId = entry.rider_id;
      if (tried.has(riderId)) continue;
      const rider = getRiderState(riderId);
      if (!rider || !rider.online || rider.last_seen_at === null || rider.last_seen_at < cutoff) continue;
      if (rider.active_count >= rider.capacity) continue;
      if (rider.lat === null || rider.lng === null) continue;

      const { batchWith, batchBonus } = batchScore(order, riderId);
      candidates.push({
        riderId,
        distance: entry.distance_meters,
        score: entry.distance_meters - batchBonus,
        batchWith,
      });
    }
    if (candidates.length === 0) {
      // Exhausted all eligible riders in this round: allow a fresh round after a short cooldown.
      if (tried.size > 0 && round < 10) {
        run(`UPDATE orders SET dispatch_round = dispatch_round + 1, updated_at = ? WHERE id = ?`, ts, orderId);
      }
      return { noCandidates: true, retryAt: ts + 3000 };
    }

    candidates.sort((a, b) => a.score - b.score || a.distance - b.distance);
    const chosen = candidates[0];
    const offerId = crypto.randomUUID();
    const expiresAt = ts + config.offerTimeoutMs;

    const inserted = run(
      `INSERT INTO offers (id, order_id, rider_id, status, offered_at, expires_at, batch_with_json, distance_meters, surge_multiplier)
       VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`,
      offerId, orderId, chosen.riderId, ts, expiresAt,
      JSON.stringify(chosen.batchWith), Math.round(chosen.distance), surge.surge_multiplier,
    );
    if (inserted.changes !== 1) return { skipped: true };

    run(
      `INSERT INTO dispatch_attempts (order_id, rider_id, offer_id, round, distance_meters, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      orderId, chosen.riderId, offerId, round, Math.round(chosen.distance), ts,
    );
    run(`UPDATE orders SET surge_multiplier = ?, updated_at = ? WHERE id = ?`,
      surge.surge_multiplier, ts, orderId);

    return {
      offer: {
        id: offerId,
        order_id: orderId,
        rider_id: chosen.riderId,
        expires_at: expiresAt,
        distance_meters: Math.round(chosen.distance),
        batch_with: chosen.batchWith,
        surge_multiplier: surge.surge_multiplier,
      },
    };
  });

  if (result.skipped) return result;
  if (result.noCandidates) {
    enqueue('DISPATCH_ORDER', { order_id: orderId }, result.retryAt);
    return result;
  }

  const offer = result.offer;
  enqueue('OFFER_TIMEOUT', { offer_id: offer.id, order_id: orderId }, offer.expires_at);
  publishRider(offer.rider_id, {
    event: 'offer',
    offer_id: offer.id,
    order_id: orderId,
    expires_at: offer.expires_at,
    batch_with: offer.batch_with,
  });
  publishOrder(orderId, {
    event_type: 'offer_created',
    order_id: orderId,
    status: 'READY',
    eta_seconds: null,
    assigned_rider_id: null,
    rider: null,
    timestamp: now(),
  }, 'dispatch');
  logOrderEvent(orderId, 'OFFER_CREATED', {
    offer_id: offer.id, rider_id: offer.rider_id, expires_at: offer.expires_at,
    distance_meters: offer.distance_meters, batch_with: offer.batch_with,
  });
  return result;
}

/** Bonus: prefer a rider whose existing route already passes near this pickup or dropoff. */
function batchScore(order, riderId) {
  const active = getActiveAssignments(riderId);
  if (active.length === 0) return { batchWith: [], batchBonus: 0 };
  const compatible = active.filter((a) =>
    Math.min(
      Math.abs(a.pickup_lat - order.pickup_lat) * 111_320,
      Math.abs(a.dropoff_lat - order.dropoff_lat) * 111_320,
    ) < 500);
  if (compatible.length === 0) return { batchWith: [], batchBonus: 0 };
  return { batchWith: compatible.map((a) => a.id), batchBonus: 1200 };
}

/**
 * Atomic offer acceptance. Every invariant is checked in a single BEGIN IMMEDIATE
 * transaction, so two riders can never claim the same order and a rider can never
 * exceed capacity even when accepts, timeouts and cancellation race.
 */
export function acceptOffer(riderId, offerId) {
  const result = tx(() => {
    const ts = now();
    const offer = getOffer(offerId);
    if (!offer || offer.rider_id !== riderId) {
      return { error: notFound('Offer not found for this rider', 'OFFER_NOT_FOUND') };
    }
    if (offer.status !== 'PENDING') {
      return { error: conflict(offer.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NOT_PENDING',
        `Offer is ${offer.status.toLowerCase()}`) };
    }
    if (ts > offer.expires_at) {
      run(`UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`, ts, offerId);
      return { error: conflict('OFFER_EXPIRED', 'Offer expired before acceptance'), redispatch: offer.order_id };
    }

    const order = getOrder(offer.order_id);
    if (!order || order.status !== 'READY') {
      run(`UPDATE offers SET status = 'CANCELLED', responded_at = ? WHERE id = ? AND status = 'PENDING'`, ts, offerId);
      return { error: conflict('ORDER_NOT_DISPATCHABLE', 'Order is no longer waiting for a rider'), redispatch: offer.order_id };
    }
    if (order.assigned_rider_id) {
      run(`UPDATE offers SET status = 'CANCELLED', responded_at = ? WHERE id = ? AND status = 'PENDING'`, ts, offerId);
      return { error: conflict('ALREADY_ASSIGNED', 'Order was already assigned to another rider'), redispatch: offer.order_id };
    }

    const rider = getRiderState(riderId);
    if (!rider || !rider.online || rider.last_seen_at === null || ts - rider.last_seen_at > config.riderOfflineMs) {
      run(`UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`, ts, offerId);
      return { error: conflict('RIDER_OFFLINE', 'Rider is offline'), redispatch: offer.order_id };
    }
    if (rider.active_count >= rider.capacity) {
      run(`UPDATE offers SET status = 'CANCELLED', responded_at = ? WHERE id = ? AND status = 'PENDING'`, ts, offerId);
      return { error: conflict('RIDER_AT_CAPACITY', 'Rider is at carrying capacity'), redispatch: offer.order_id };
    }

    const accepted = run(
      `UPDATE offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ? AND status = 'PENDING'`, ts, offerId,
    );
    if (accepted.changes !== 1) return { error: conflict('OFFER_NOT_PENDING', 'Offer was already claimed') };

    const claimed = run(
      `UPDATE orders SET assigned_rider_id = ?, updated_at = ?
       WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL`,
      riderId, ts, offer.order_id,
    );
    if (claimed.changes !== 1) {
      throw conflict('ALREADY_ASSIGNED', 'Order was already assigned to another rider');
    }

    const capacityClaim = run(
      `UPDATE rider_state SET active_count = active_count + 1, updated_at = ?
       WHERE rider_id = ? AND active_count < capacity`,
      ts, riderId,
    );
    if (capacityClaim.changes !== 1) {
      throw conflict('RIDER_AT_CAPACITY', 'Rider is at carrying capacity');
    }

    run(
      `UPDATE offers SET status = 'CANCELLED', responded_at = ?
       WHERE order_id = ? AND status = 'PENDING' AND id != ?`,
      ts, offer.order_id, offerId,
    );
    return { ok: true, order_id: offer.order_id, rider_id: riderId, offer_id: offerId };
  });

  if (result.redispatch) enqueue('DISPATCH_ORDER', { order_id: result.redispatch });
  if (result.error) throw result.error;

  logOrderEvent(result.order_id, 'RIDER_ASSIGNED', {
    rider_id: result.rider_id, offer_id: result.offer_id,
  });
  publishRider(result.rider_id, { event: 'offer_accepted', offer_id: result.offer_id, order_id: result.order_id });
  emitTracking(result.order_id, 'rider_assigned');
  return { order: formatAcceptedOrder(result.order_id), offer_id: result.offer_id };
}

function formatAcceptedOrder(orderId) {
  const order = getOrder(orderId);
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    assigned_rider_id: order.assigned_rider_id,
    eta_seconds: buildTrackingSnapshot(order).eta_seconds,
  };
}

/** Called by the async queue worker when an offer's 30s timer elapses. */
export function expireOffer(offerId) {
  const result = tx(() => {
    const ts = now();
    const offer = getOffer(offerId);
    if (!offer || offer.status !== 'PENDING') return {};
    if (ts < offer.expires_at) return { rescheduleAt: offer.expires_at };
    const updated = run(
      `UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`,
      ts, offerId,
    );
    if (updated.changes !== 1) return {};
    return { order_id: offer.order_id, rider_id: offer.rider_id };
  });
  if (result.rescheduleAt) {
    enqueue('OFFER_TIMEOUT', { offer_id: offerId }, result.rescheduleAt);
    return { rescheduled: true };
  }
  if (result.order_id) {
    logOrderEvent(result.order_id, 'OFFER_EXPIRED', { offer_id: offerId, rider_id: result.rider_id });
    enqueue('DISPATCH_ORDER', { order_id: result.order_id });
  }
  return result;
}

/** Invalidate all pending offers and release rider capacity when an order finishes/cancels. */
export function releaseOrderDispatch(orderId, ts = now()) {
  const activeOffers = getAll(
    `SELECT id, rider_id FROM offers WHERE order_id = ? AND status = 'PENDING'`, orderId,
  );
  run(
    `UPDATE offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND status = 'PENDING'`,
    ts, orderId,
  );
  const order = getOrder(orderId);
  if (order?.assigned_rider_id) {
    run(
      `UPDATE rider_state SET active_count = MAX(0, active_count - 1), updated_at = ?
       WHERE rider_id = ?`,
      ts, order.assigned_rider_id,
    );
  }
  return activeOffers.map((o) => ({ offer_id: o.id, rider_id: o.rider_id }));
}

/** Expire stale offers encountered during reads so clients never see dead offers. */
export function sweepExpiredOffers(riderId = null) {
  const ts = now();
  const stale = riderId
    ? getAll(`SELECT id, order_id, rider_id FROM offers
              WHERE status = 'PENDING' AND expires_at <= ? AND rider_id = ?`, ts, riderId)
    : getAll(`SELECT id, order_id, rider_id FROM offers WHERE status = 'PENDING' AND expires_at <= ?`, ts);
  if (stale.length === 0) return [];
  tx(() => {
    for (const o of stale) {
      run(`UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`, ts, o.id);
    }
  });
  const orders = new Set();
  for (const o of stale) {
    orders.add(o.order_id);
    logOrderEvent(o.order_id, 'OFFER_EXPIRED', { offer_id: o.id, rider_id: o.rider_id, reason: 'read_sweep' });
  }
  for (const orderId of orders) enqueue('DISPATCH_ORDER', { order_id: orderId });
  return stale;
}

/** Riders silent for 60s go offline; pending offers are re-dispatched. */
export function sweepOfflineRiders() {
  const ts = now();
  const cutoff = ts - config.riderOfflineMs;
  const result = tx(() => {
    const offline = getAll(
      `SELECT rider_id, active_count FROM rider_state WHERE online = 1 AND last_seen_at < ?`, cutoff,
    );
    for (const r of offline) {
      run(`UPDATE rider_state SET online = 0, updated_at = ? WHERE rider_id = ?`, ts, r.rider_id);
    }
    const affectedOrders = new Set();
    if (offline.length > 0) {
      const ids = offline.map((r) => r.rider_id);
      const placeholders = ids.map(() => '?').join(',');
      const offers = getAll(
        `SELECT id, order_id, rider_id FROM offers WHERE status = 'PENDING' AND rider_id IN (${placeholders})`, ...ids,
      );
      for (const o of offers) {
        run(`UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE id = ?`, ts, o.id);
        affectedOrders.add(o.order_id);
      }
      return { offline, offers, affectedOrders: [...affectedOrders] };
    }
    return { offline: [], offers: [], affectedOrders: [] };
  });

  for (const r of result.offline) geo?.remove(r.rider_id);
  for (const o of result.offers) {
    logOrderEvent(o.order_id, 'OFFER_EXPIRED', { offer_id: o.id, rider_id: o.rider_id, reason: 'rider_offline' });
  }
  for (const orderId of result.affectedOrders) enqueue('DISPATCH_ORDER', { order_id: orderId });
  for (const r of result.offline) {
    const active = getActiveAssignments(r.rider_id);
    for (const order of active) emitTracking(order.id, 'rider_offline');
  }
  return result.offline.length;
}
