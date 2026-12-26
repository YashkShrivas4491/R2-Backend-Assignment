import { now } from '../config.js';
import { getAll } from '../db.js';
import { buildTrackingSnapshot } from '../eta.js';
import { formatOrder, getOrder, getOrderEvents, getRiderState, safeJson } from '../store.js';

/** Every support answer must come from these read-only tools over real DB state. */
export const toolDefinitions = {
  get_order: {
    description: 'Get the authoritative status, payment state, timestamps and totals of an order',
    parameters: { order_id: 'string' },
    execute: ({ order_id }) => {
      const row = getOrder(order_id);
      if (!row) return { found: false, order_id };
      const o = formatOrder(row);
      return {
        found: true,
        order_id: o.id,
        customer_id: o.customer_id,
        restaurant_id: o.restaurant_id,
        status: o.status,
        payment_status: o.payment_status,
        total: o.total,
        assigned_rider_id: o.assigned_rider_id,
        placed_at: o.placed_at,
        accepted_at: o.accepted_at,
        ready_at: o.ready_at,
        picked_up_at: o.picked_up_at,
        delivered_at: o.delivered_at,
        cancelled_at: o.cancelled_at,
        cancellation_reason: o.cancellation_reason,
      };
    },
  },

  get_customer_orders: {
    description: 'List the most recent orders belonging to a customer',
    parameters: { customer_id: 'string' },
    execute: ({ customer_id }) => ({
      orders: getAll(
        `SELECT id, status, placed_at FROM orders WHERE customer_id = ? ORDER BY placed_at DESC LIMIT 10`,
        customer_id,
      ),
    }),
  },

  get_rider_location: {
    description: 'Get the latest real rider GPS ping and computed ETA for an order',
    parameters: { order_id: 'string' },
    execute: ({ order_id }) => {
      const row = getOrder(order_id);
      if (!row) return { found: false, order_id };
      const snapshot = buildTrackingSnapshot(row);
      return {
        found: true,
        order_id,
        rider: snapshot.rider,
        eta_seconds: snapshot.eta_seconds,
        eta_phase: snapshot.eta_phase,
        distance_meters: snapshot.distance_meters,
        estimated_arrival_at: snapshot.estimated_arrival_at,
        location_age_seconds: snapshot.rider?.last_seen_at
          ? Math.round((now() - snapshot.rider.last_seen_at) / 1000)
          : null,
      };
    },
  },

  get_dispatch_timeline: {
    description: 'Get offer history, expiries and event timeline for an order',
    parameters: { order_id: 'string' },
    execute: ({ order_id }) => {
      const row = getOrder(order_id);
      if (!row) return { found: false, order_id };
      const offers = getAll(
        `SELECT id, rider_id, status, offered_at, expires_at, responded_at, distance_meters
         FROM offers WHERE order_id = ? ORDER BY offered_at`, order_id,
      );
      const events = getOrderEvents(order_id);
      return {
        found: true,
        order_id,
        status: row.status,
        dispatch_round: row.dispatch_round,
        offers_sent: offers.length,
        offers_expired: offers.filter((o) => o.status === 'EXPIRED').length,
        offers: offers.map((o) => ({
          id: o.id, status: o.status, offered_at: o.offered_at,
          expires_at: o.expires_at, distance_meters: o.distance_meters,
        })),
        events: events.map((e) => ({ type: e.type, created_at: e.created_at })),
      };
    },
  },

  classify_delay: {
    description: 'Classify the reason an order is delayed using timestamps, offers and GPS/ETA evidence',
    parameters: { order_id: 'string' },
    execute: ({ order_id }) => classifyDelay(order_id),
  },
};

export function classifyDelay(orderId) {
  const row = getOrder(orderId);
  if (!row) return { found: false, order_id: orderId, classification: 'ORDER_NOT_FOUND' };

  const ts = now();
  const location = toolDefinitions.get_rider_location.execute({ order_id: orderId });
  const timeline = toolDefinitions.get_dispatch_timeline.execute({ order_id: orderId });
  const since = (field) => field ? Math.round((ts - field) / 1000) : null;
  const evidence = {
    status: row.status,
    payment_status: row.payment_status,
    seconds_since_placed: since(row.placed_at),
    seconds_since_ready: since(row.ready_at),
    seconds_since_picked_up: since(row.picked_up_at),
    prep_seconds: row.accepted_at && row.ready_at ? Math.round((row.ready_at - row.accepted_at) / 1000) : null,
    offers_sent: timeline.offers_sent,
    offers_expired: timeline.offers_expired,
    eta_seconds: location.eta_seconds,
    eta_phase: location.eta_phase,
    distance_meters: location.distance_meters,
  };

  let classification = 'ON_TIME';
  let delayed = false;
  let explanation = 'Order is progressing within expected time windows.';
  let recommended_action = 'None required.';

  if (row.status === 'CANCELLED') {
    classification = 'ORDER_CANCELLED';
    explanation = `Order was cancelled${row.cancellation_reason ? `: ${row.cancellation_reason}` : ''}.`;
    recommended_action = 'No delivery action; review cancellation reason if needed.';
  } else if (row.payment_status !== 'SUCCEEDED') {
    classification = 'PAYMENT_PENDING';
    delayed = (since(row.placed_at) || 0) > 600;
    explanation = 'Payment has not been confirmed yet, so the restaurant cannot accept the order.';
    recommended_action = 'Check payment webhook delivery with the payments team.';
  } else if (row.status === 'PLACED') {
    classification = 'RESTAURANT_ACCEPTANCE_DELAY';
    delayed = (since(row.placed_at) || 0) > 300;
    explanation = 'Payment succeeded but the restaurant has not accepted the order yet.';
    recommended_action = 'Ping the restaurant to accept the order.';
  } else if (row.status === 'ACCEPTED') {
    const prep = evidence.prep_seconds ?? 0;
    classification = prep > 900 ? 'KITCHEN_PREP_DELAY' : 'PREPARING';
    delayed = prep > 900;
    explanation = `Kitchen has accepted the order and has been preparing it for ${Math.round(prep / 60)} minutes.`;
    recommended_action = delayed ? 'Follow up with the restaurant kitchen.' : 'None required.';
  } else if (row.status === 'READY') {
    if (!row.assigned_rider_id && (timeline.offers_expired >= 2 || (since(row.ready_at) || 0) > 120)) {
      classification = 'DISPATCH_DELAY';
      delayed = true;
      explanation = `Food is ready but no rider has accepted yet after ${timeline.offers_sent} offers (${timeline.offers_expired} expired).`;
      recommended_action = 'Expand dispatch radius or check rider supply/surge in this area.';
    } else if (row.assigned_rider_id && (since(row.ready_at) || 0) > 360) {
      classification = 'RIDER_PICKUP_DELAY';
      delayed = true;
      explanation = `A rider is assigned but pickup is taking longer than expected (${Math.round((since(row.ready_at) || 0) / 60)} min since ready).`;
      recommended_action = 'Contact the assigned rider or reassign if stalled.';
    } else {
      explanation = row.assigned_rider_id
        ? 'Food is ready and a rider is on the way to pick it up.'
        : 'Food is ready and dispatch is offering it to nearby riders.';
    }
  } else if (row.status === 'PICKED_UP') {
    const deliveredEta = location.eta_seconds ?? 0;
    if (deliveredEta > 900 || (since(row.picked_up_at) || 0) > 1500) {
      classification = 'RIDER_ROUTE_DELAY';
      delayed = true;
      explanation = `Rider is en route to the customer with ETA ${Math.round(deliveredEta / 60)} min and ${location.distance_meters ?? 'unknown'} m remaining.`;
      recommended_action = 'Check traffic/rider route or offer customer support credit.';
    } else {
      explanation = `Rider has picked up the order; ETA ${Math.round(deliveredEta / 60)} min.`;
    }
  } else if (row.status === 'DELIVERED') {
    const totalMin = row.accepted_at ? Math.round((row.delivered_at - row.accepted_at) / 60000) : 0;
    classification = totalMin > 45 ? 'DELIVERED_LATE' : 'ON_TIME';
    delayed = totalMin > 45;
    explanation = `Order was delivered in ${totalMin} minutes from restaurant acceptance.`;
  }

  return {
    found: true,
    order_id: orderId,
    status: row.status,
    classification,
    delayed,
    explanation,
    recommended_action: recommended_action,
    evidence,
    source: 'database_tools',
    classified_at: ts,
  };
}

export function classifyAllOrders(limit = 50) {
  const rows = getAll(
    `SELECT id FROM orders WHERE status != 'CANCELLED' ORDER BY placed_at DESC LIMIT ?`, limit,
  );
  const classifications = rows.map((r) => classifyDelay(r.id));
  const summary = {};
  for (const c of classifications) {
    summary[c.classification] = (summary[c.classification] || 0) + 1;
  }
  return { classifications, summary, generated_at: now() };
}

export function toolCall(name, args) {
  const tool = toolDefinitions[name];
  if (!tool) throw new Error(`Unknown support tool: ${name}`);
  return tool.execute(args);
}
