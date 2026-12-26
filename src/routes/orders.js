import crypto from 'node:crypto';
import { Router } from 'express';
import { now } from '../config.js';
import { getAll, getOne, run, tx } from '../db.js';
import { authenticate, requireRole } from '../auth.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { parse, createOrderSchema, statusSchema } from '../validation.js';
import { formatOrder, getOrder, canAccessOrder, logOrderEvent, getOrderEvents } from '../store.js';
import { buildTrackingSnapshot } from '../eta.js';
import { enqueue } from '../queue.js';
import { publishOrder, subscribeOrder } from '../realtime.js';
import { releaseOrderDispatch } from '../dispatch.js';

export const ordersRouter = Router();

const LEGAL_TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

function normalizeStatus(value) {
  if (typeof value === 'string') return value.toUpperCase();
  return value;
}

function requestFingerprint(body, actorId) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({ actorId, body }))
    .digest('hex');
}

ordersRouter.post('/', authenticate, requireRole('customer', 'admin'), (req, res, next) => {
  try {
    const idemKey = req.headers['idempotency-key'];
    if (!idemKey || typeof idemKey !== 'string' || idemKey.trim().length === 0) {
      throw badRequest('Idempotency-Key header is required', undefined, 'MISSING_IDEMPOTENCY_KEY');
    }
    const input = parse(createOrderSchema, req.body);
    const fingerprint = requestFingerprint(input, req.actor.id);
    const ts = now();

    const result = tx(() => {
      const existingKey = getOne('SELECT * FROM idempotency_keys WHERE key = ?', idemKey);
      if (existingKey) {
        if (existingKey.request_hash !== fingerprint) {
          throw conflict('IDEMPOTENCY_CONFLICT', 'Idempotency-Key was already used with a different request');
        }
        const existing = getOrder(existingKey.order_id);
        if (!existing) throw conflict('IDEMPOTENCY_CONFLICT', 'Idempotent order is missing');
        return { order: existing, replay: true };
      }

      const customerId = req.actor.role === 'admin' ? (input.customer_id || 'cust-demo') : req.actor.id;
      const customer = getOne('SELECT * FROM actors WHERE id = ? AND role = ?', customerId, 'customer');
      if (!customer) throw badRequest('Customer does not exist', { customer_id: customerId }, 'INVALID_CUSTOMER');

      const restaurant = input.restaurant_id
        ? getOne('SELECT * FROM actors WHERE id = ? AND role = ?', input.restaurant_id, 'restaurant')
        : getOne(`SELECT * FROM actors WHERE role = 'restaurant' ORDER BY created_at, id LIMIT 1`);
      if (!restaurant) throw badRequest('Restaurant does not exist', { restaurant_id: input.restaurant_id }, 'INVALID_RESTAURANT');

      const items = input.items?.length
        ? input.items
        : [{ name: 'Meal', qty: 1, price: input.total ?? input.amount }];
      const total = input.total ?? input.amount ?? Number(
        items.reduce((sum, item) => sum + item.qty * item.price, 0).toFixed(2),
      );
      const pickup = input.pickup || { lat: restaurant.lat, lng: restaurant.lng };
      if (pickup.lat === null || pickup.lng === null) {
        throw badRequest('Restaurant has no coordinates; provide pickup', { restaurant_id: restaurant.id });
      }
      const dropoff = input.dropoff || { lat: customer.lat, lng: customer.lng };
      if (dropoff.lat === null || dropoff.lng === null) {
        throw badRequest('Customer has no address; provide dropoff', { customer_id: customer.id });
      }

      const id = `ord_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      run(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, status, items_json, total, currency,
          pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
          payment_status, placed_at, updated_at
        ) VALUES (?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
        id, customer.id, restaurant.id, JSON.stringify(items), total, input.currency,
        pickup.lat, pickup.lng, dropoff.lat, dropoff.lng, ts, ts,
      );
      run(
        `INSERT INTO idempotency_keys (key, order_id, request_hash, created_at) VALUES (?, ?, ?, ?)`,
        idemKey, id, fingerprint, ts,
      );
      logOrderEvent(id, 'ORDER_CREATED', { total, currency: input.currency, items: items.length });
      return { order: getOrder(id), replay: false };
    });

    if (!result.replay) {
      publishOrder(result.order.id, {
        ...buildTrackingSnapshot(result.order),
        event_type: 'order_created',
      });
    }
    res.status(result.replay ? 200 : 201).json({
      ...formatOrder(result.order),
      idempotent_replay: result.replay,
    });
  } catch (err) {
    next(err);
  }
});

function assertTransition(actor, order, target) {
  const from = order.status;
  if (target === 'CANCELLED') {
    if (from === 'DELIVERED' || from === 'CANCELLED') {
      throw conflict('ILLEGAL_TRANSITION', `Cannot cancel an order in ${from} status`);
    }
    if (actor.role === 'admin') return;
    if (actor.role === 'customer' && order.customer_id === actor.id && ['PLACED', 'ACCEPTED'].includes(from)) return;
    if (actor.role === 'restaurant' && order.restaurant_id === actor.id && from === 'ACCEPTED') return;
    throw forbidden('Not allowed to cancel this order in its current state');
  }

  if (!LEGAL_TRANSITIONS[from]?.includes(target)) {
    throw conflict('ILLEGAL_TRANSITION', `Transition ${from} -> ${target} is not allowed`);
  }
  if (target === 'ACCEPTED') {
    if (actor.role !== 'restaurant' && actor.role !== 'admin') throw forbidden('Only the restaurant can accept an order');
    if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) throw forbidden('Order belongs to another restaurant');
    if (order.payment_status !== 'SUCCEEDED') {
      throw conflict('PAYMENT_REQUIRED', 'Order cannot be accepted before payment succeeds');
    }
  } else if (target === 'READY') {
    if (actor.role !== 'restaurant' && actor.role !== 'admin') throw forbidden('Only the restaurant can mark an order ready');
    if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) throw forbidden('Order belongs to another restaurant');
  } else if (target === 'PICKED_UP' || target === 'DELIVERED') {
    if (actor.role !== 'rider' && actor.role !== 'admin') throw forbidden('Only the assigned rider can update delivery');
    if (actor.role === 'rider' && order.assigned_rider_id !== actor.id) {
      throw forbidden('Only the assigned rider can update this order');
    }
    if (target === 'PICKED_UP' && !order.assigned_rider_id) {
      throw conflict('NO_RIDER_ASSIGNED', 'Order has no assigned rider');
    }
  } else {
    throw conflict('ILLEGAL_TRANSITION', `Transition ${from} -> ${target} is not allowed`);
  }
}

const TIMESTAMP_COLUMN = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

ordersRouter.post('/:id/status', authenticate, (req, res, next) => {
  try {
    const body = parse(statusSchema, { ...req.body, status: normalizeStatus(req.body?.status) });
    const { status: target, reason } = body;
    const ts = now();

    const result = tx(() => {
      const order = getOrder(req.params.id);
      if (!order) throw notFound('Order not found', 'ORDER_NOT_FOUND');
      assertTransition(req.actor, order, target);

      const col = TIMESTAMP_COLUMN[target];
      run(
        `UPDATE orders SET status = ?, ${col} = ?, updated_at = ?,
         cancellation_reason = CASE WHEN ? = 'CANCELLED' THEN ? ELSE cancellation_reason END
         WHERE id = ?`,
        target, ts, ts, target, reason || null, order.id,
      );
      let released = [];
      if (target === 'CANCELLED' || target === 'DELIVERED') {
        released = releaseOrderDispatch(order.id, ts);
      }
      logOrderEvent(order.id, 'STATUS_CHANGED', { from: order.status, to: target, reason: reason || null });
      return { order: getOrder(order.id), target, released };
    });

    if (result.target === 'READY') {
      enqueue('DISPATCH_ORDER', { order_id: result.order.id });
    }
    publishOrder(result.order.id, {
      ...buildTrackingSnapshot(result.order),
      event_type: 'status_changed',
      status: result.target,
    });
    res.json(formatOrder(result.order));
  } catch (err) {
    next(err);
  }
});

ordersRouter.get('/:id', authenticate, (req, res, next) => {
  try {
    const order = getOrder(req.params.id);
    if (!order) throw notFound('Order not found', 'ORDER_NOT_FOUND');
    if (!canAccessOrder(req.actor, order)) throw notFound('Order not found', 'ORDER_NOT_FOUND');
    const offers = getAll(
      `SELECT id, rider_id, status, offered_at, expires_at, responded_at, distance_meters
       FROM offers WHERE order_id = ? ORDER BY offered_at DESC LIMIT 50`, order.id,
    );
    res.json({
      ...formatOrder(order),
      tracking: buildTrackingSnapshot(order),
      offers: offers.map((o) => ({
        offer_id: o.id, rider_id: o.rider_id, status: o.status,
        offered_at: o.offered_at, expires_at: o.expires_at,
        responded_at: o.responded_at, distance_meters: o.distance_meters,
      })),
      events: getOrderEvents(order.id),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * SSE tracking channel: GET /api/orders/:id/track
 * Auth via Authorization: Bearer <token> or ?token=<token> (for EventSource).
 * Emits `event: tracking` frames with rider GPS, order status and live ETA.
 */
ordersRouter.get('/:id/track', authenticate, (req, res, next) => {
  try {
    const order = getOrder(req.params.id);
    if (!order) throw notFound('Order not found', 'ORDER_NOT_FOUND');
    if (!canAccessOrder(req.actor, order)) throw notFound('Order not found', 'ORDER_NOT_FOUND');
    subscribeOrder(req, res, order.id, {
      ...buildTrackingSnapshot(order),
      event_type: 'snapshot',
    });
  } catch (err) {
    next(err);
  }
});

export { LEGAL_TRANSITIONS, assertTransition };
