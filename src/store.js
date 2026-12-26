import { config, now } from './config.js';
import { getAll, getOne, run } from './db.js';
import { computeEta } from './eta.js';
import { haversineMeters } from './geo.js';

export function getOrder(id) {
  return getOne('SELECT * FROM orders WHERE id = ?', id);
}

export function getActor(id) {
  return getOne('SELECT * FROM actors WHERE id = ?', id);
}

export function getRiderState(id) {
  return getOne('SELECT * FROM rider_state WHERE rider_id = ?', id);
}

export function getOffer(id) {
  return getOne('SELECT * FROM offers WHERE id = ?', id);
}

export function getPendingOffers(riderId) {
  return getAll(
    `SELECT id, order_id, rider_id, offered_at, expires_at, batch_with_json, distance_meters
     FROM offers WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ? ORDER BY offered_at`,
    riderId, now(),
  );
}

export function formatOrder(row, { includeEta = true } = {}) {
  if (!row) return null;
  const order = {
    id: row.id,
    status: row.status,
    total: row.total,
    currency: row.currency,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    items: safeJson(row.items_json, []),
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    assigned_rider_id: row.assigned_rider_id,
    payment_status: row.payment_status,
    payment_amount: row.payment_amount,
    payment_event_id: row.payment_event_id,
    placed_at: row.placed_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    cancellation_reason: row.cancellation_reason,
    surge_multiplier: row.surge_multiplier,
    batch_with: safeJson(row.batch_with_json, []),
    updated_at: row.updated_at,
  };
  if (includeEta) {
    const eta = computeEta(row, row.assigned_rider_id ? getRiderState(row.assigned_rider_id) : null);
    order.eta_seconds = eta.eta_seconds;
    order.eta_phase = eta.phase;
  }
  return order;
}

export function formatOffer(row) {
  return {
    offer_id: row.id,
    order_id: row.order_id,
    expires_at: row.expires_at,
    offered_at: row.offered_at,
    distance_meters: row.distance_meters,
    batch_with: safeJson(row.batch_with_json, []),
    surge_multiplier: row.surge_multiplier,
  };
}

export function safeJson(text, fallback = null) {
  if (!text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

export function logOrderEvent(orderId, type, payload = {}) {
  run(
    `INSERT INTO order_events (order_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)`,
    orderId, type, JSON.stringify(payload), now(),
  );
}

export function getOrderEvents(orderId, limit = 100) {
  return getAll(
    `SELECT id, type, payload_json, created_at FROM order_events
     WHERE order_id = ? ORDER BY id DESC LIMIT ?`,
    orderId, limit,
  ).reverse().map((e) => ({ id: e.id, type: e.type, created_at: e.created_at, ...safeJson(e.payload_json, {}) }));
}

export function canAccessOrder(actor, order) {
  if (!actor || !order) return false;
  if (actor.role === 'admin') return true;
  if (actor.role === 'customer') return order.customer_id === actor.id;
  if (actor.role === 'restaurant') return order.restaurant_id === actor.id;
  if (actor.role === 'rider') {
    if (order.assigned_rider_id === actor.id) return true;
    return Boolean(getOne(
      `SELECT 1 FROM offers WHERE order_id = ? AND rider_id = ? LIMIT 1`, order.id, actor.id,
    ));
  }
  return false;
}

/** Surge estimate for an area: unassigned READY demand vs available online rider supply. */
export function getSurgeForArea(lat, lng, radiusM = config.dispatchRadiusM) {
  const ts = now();
  const latDelta = radiusM / 111_320;
  const lngDelta = radiusM / (111_320 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));
  const readyOrders = getAll(
    `SELECT id, pickup_lat, pickup_lng FROM orders
     WHERE status = 'READY' AND assigned_rider_id IS NULL
       AND pickup_lat BETWEEN ? AND ? AND pickup_lng BETWEEN ? AND ?`,
    lat - latDelta, lat + latDelta, lng - lngDelta, lng + lngDelta,
  ).filter((o) => haversineMeters(lat, lng, o.pickup_lat, o.pickup_lng) <= radiusM);

  const riders = getAll(
    `SELECT rider_id, lat, lng FROM rider_state
     WHERE online = 1 AND last_seen_at >= ? AND active_count < capacity
       AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`,
    ts - config.riderOfflineMs, lat - latDelta, lat + latDelta, lng - lngDelta, lng + lngDelta,
  ).filter((r) => r.lat !== null && haversineMeters(lat, lng, r.lat, r.lng) <= radiusM);

  const demand = readyOrders.length;
  const supply = riders.length;
  const ratio = demand / Math.max(1, supply);
  const multiplier = Math.min(3, Math.max(1, Number((1 + ratio * 0.25).toFixed(2))));
  const level = multiplier >= 2 ? 'surge' : multiplier >= 1.4 ? 'busy' : 'normal';
  return { surge_multiplier: multiplier, level, demand, supply, radius_m: radiusM };
}

export function getActiveAssignments(riderId) {
  return getAll(
    `SELECT * FROM orders WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP') ORDER BY placed_at`,
    riderId,
  );
}
