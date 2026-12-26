import crypto from 'node:crypto';
import { config, now } from './config.js';
import { getOne, run, tx } from './db.js';
import { conflict, notFound, unauthorized } from './errors.js';
import { publishOrder } from './realtime.js';
import { buildTrackingSnapshot } from './eta.js';
import { getOrder, logOrderEvent } from './store.js';

export function verifyWebhookSignature(rawBody, header) {
  if (!header || typeof header !== 'string') {
    throw unauthorized('Missing X-Signature header', 'MISSING_SIGNATURE');
  }
  const parts = Object.fromEntries(
    header.split(',').map((p) => p.trim().split('=')).filter((kv) => kv.length === 2),
  );
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isInteger(t) || t <= 0 || !/^[0-9a-fA-F]{64}$/.test(v1 || '')) {
    throw unauthorized('Malformed X-Signature header', 'INVALID_SIGNATURE');
  }
  const nowSec = Math.floor(now() / 1000);
  if (Math.abs(nowSec - t) > config.webhookToleranceSec) {
    throw unauthorized('Webhook timestamp outside tolerance window', 'STALE_SIGNATURE');
  }
  const expected = crypto
    .createHmac('sha256', config.webhookSecret)
    .update(`${t}.${rawBody}`)
    .digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(v1, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw unauthorized('Invalid webhook signature', 'INVALID_SIGNATURE');
  }
  return t;
}

export function signWebhook(rawBody, secret = config.webhookSecret, t = Math.floor(now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

export function processPaymentEvent(event, signatureTs) {
  const ts = now();
  const result = tx(() => {
    const seen = getOne('SELECT id FROM payment_events WHERE id = ?', event.id);
    if (seen) return { replay: true };

    const order = getOrder(event.data.order_id);
    if (!order) return { error: notFound('Order not found', 'ORDER_NOT_FOUND') };
    if (order.payment_status === 'SUCCEEDED') {
      return { error: conflict('PAYMENT_ALREADY_CAPTURED', 'Order has already been paid') };
    }

    run(
      `INSERT INTO payment_events (id, order_id, amount, received_at, signature_ts) VALUES (?, ?, ?, ?, ?)`,
      event.id, order.id, event.data.amount, ts, signatureTs,
    );
    run(
      `UPDATE orders SET payment_status = 'SUCCEEDED', payment_amount = ?, payment_event_id = ?, updated_at = ?
       WHERE id = ?`,
      event.data.amount, event.id, ts, order.id,
    );
    return { ok: true, order_id: order.id };
  });

  if (result.replay) throw conflict('WEBHOOK_REPLAY', 'This webhook event was already processed');
  if (result.error) throw result.error;

  logOrderEvent(result.order_id, 'PAYMENT_SUCCEEDED', {
    event_id: event.id, amount: event.data.amount,
  });
  const order = getOrder(result.order_id);
  publishOrder(result.order_id, {
    ...buildTrackingSnapshot(order),
    event_type: 'payment_succeeded',
  });
  return { received: true, duplicate: false, order_id: result.order_id, payment_status: 'SUCCEEDED' };
}
