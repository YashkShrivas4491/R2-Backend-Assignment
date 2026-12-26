import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setupTestServer } from './helpers.js';

let ctx;
test.before(async () => { ctx = await setupTestServer(); });
test.after(async () => { await ctx.cleanup(); });

test('forged, stale and replayed webhooks are rejected; valid one unlocks acceptance', async () => {
  const a = await ctx.actors({ riders: 1, restaurants: 1, customers: 1 });
  const created = await ctx.api('POST', '/api/orders', {
    token: a.customers[0].token,
    headers: { 'Idempotency-Key': `pay_${crypto.randomUUID()}` },
    body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Idli', qty: 1, price: 90 }], total: 90 },
  });
  assert.equal(created.status, 201);
  const id = created.json.id;

  // Forged signature (wrong secret)
  const forged = await ctx.pay(id, 90, { secret: 'whsec_attacker' });
  assert.equal(forged.status, 401);
  assert.equal(forged.json.error.code, 'INVALID_SIGNATURE');

  // Replay with stale timestamp (valid HMAC, but too old)
  const stale = await ctx.pay(id, 90, { t: Math.floor(Date.now() / 1000) - 600 });
  assert.equal(stale.status, 401);
  assert.equal(stale.json.error.code, 'STALE_SIGNATURE');

  // Missing signature
  const missing = await ctx.api('POST', '/api/payments/webhook', {
    body: { id: 'evt_missing', type: 'payment.succeeded', data: { order_id: id, amount: 90 } },
  });
  assert.equal(missing.status, 401);
  assert.equal(missing.json.error.code, 'MISSING_SIGNATURE');

  const eventId = `evt_${crypto.randomUUID()}`;
  const good = await ctx.pay(id, 90, { id: eventId });
  assert.equal(good.status, 200);
  assert.equal(good.json.payment_status, 'SUCCEEDED');

  // Exact replay rejected without side effects
  const replay = await ctx.pay(id, 90, { id: eventId });
  assert.equal(replay.status, 409);
  assert.equal(replay.json.error.code, 'WEBHOOK_REPLAY');

  // New event id for an already-paid order also rejected
  const secondCapture = await ctx.pay(id, 90);
  assert.equal(secondCapture.status, 409);
  assert.equal(secondCapture.json.error.code, 'PAYMENT_ALREADY_CAPTURED');

  const order = await ctx.api('GET', `/api/orders/${id}`, { token: a.customers[0].token });
  assert.equal(order.json.payment_status, 'SUCCEEDED');
  assert.equal(order.json.payment_amount, 90);
  assert.equal(order.json.payment_event_id, eventId);

  const accepted = await ctx.api('POST', `/api/orders/${id}/status`, {
    token: a.restaurants[0].token, body: { status: 'ACCEPTED' },
  });
  assert.equal(accepted.status, 200);
});
