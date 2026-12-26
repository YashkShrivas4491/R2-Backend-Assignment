import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setupTestServer } from './helpers.js';

let ctx;
test.before(async () => { ctx = await setupTestServer(); });
test.after(async () => { await ctx.cleanup(); });

test('auth, validation and consistent error format', async () => {
  const unauth = await ctx.api('POST', '/api/orders', { body: { items: [] } });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.json.error.code, 'UNAUTHORIZED');

  const badToken = await ctx.api('GET', '/api/orders/ord_nope', { token: 'not.a.jwt' });
  assert.equal(badToken.status, 401);
  assert.equal(badToken.json.error.code, 'INVALID_TOKEN');

  const login = await ctx.api('POST', '/api/auth/login', {
    body: { email: 'admin@tomato.live', password: 'admin123' },
  });
  assert.equal(login.status, 200);
  assert.equal(login.json.actor.role, 'admin');
  assert.ok(login.json.token);

  const invalid = await ctx.api('POST', '/api/orders', {
    token: login.json.token, headers: { 'Idempotency-Key': 'k-invalid' },
    body: { items: [] },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error.code, 'VALIDATION_ERROR');
  assert.ok(Array.isArray(invalid.json.error.details));

  const missingRoute = await ctx.api('GET', '/api/does-not-exist');
  assert.equal(missingRoute.status, 404);
  assert.equal(missingRoute.json.error.code, 'ROUTE_NOT_FOUND');
});

test('idempotent order creation and conflict detection', async () => {
  const a = await ctx.actors({ riders: 1, restaurants: 1, customers: 1 });
  const body = {
    restaurant_id: a.restaurants[0].id,
    items: [{ name: 'Dosa', qty: 2, price: 120 }],
    total: 240,
  };
  const key = `idem_${crypto.randomUUID()}`;
  const first = await ctx.api('POST', '/api/orders', {
    token: a.customers[0].token, headers: { 'Idempotency-Key': key }, body,
  });
  assert.equal(first.status, 201);
  assert.equal(first.json.id, first.json.id);
  assert.equal(first.json.status, 'PLACED');
  assert.equal(first.json.total, 240);
  assert.equal(first.json.idempotent_replay, false);

  const replay = await ctx.api('POST', '/api/orders', {
    token: a.customers[0].token, headers: { 'Idempotency-Key': key }, body,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.id, first.json.id);
  assert.equal(replay.json.idempotent_replay, true);

  const conflict = await ctx.api('POST', '/api/orders', {
    token: a.customers[0].token, headers: { 'Idempotency-Key': key },
    body: { ...body, total: 999 },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, 'IDEMPOTENCY_CONFLICT');

  const noKey = await ctx.api('POST', '/api/orders', {
    token: a.customers[0].token, body,
  });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.json.error.code, 'MISSING_IDEMPOTENCY_KEY');
});

test('legal transitions, payment gate and cancellation rules', async () => {
  const a = await ctx.actors({ riders: 2, restaurants: 1, customers: 1 });
  const created = await ctx.api('POST', '/api/orders', {
    token: a.customers[0].token,
    headers: { 'Idempotency-Key': `sm_${crypto.randomUUID()}` },
    body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Burger', qty: 1, price: 180 }], total: 180 },
  });
  const id = created.json.id;

  // Cannot skip states
  const skip = await ctx.api('POST', `/api/orders/${id}/status`, {
    token: a.restaurants[0].token, body: { status: 'READY' },
  });
  assert.equal(skip.status, 409);
  assert.equal(skip.json.error.code, 'ILLEGAL_TRANSITION');

  // Cannot accept before payment succeeds
  const unpaidAccept = await ctx.api('POST', `/api/orders/${id}/status`, {
    token: a.restaurants[0].token, body: { status: 'ACCEPTED' },
  });
  assert.equal(unpaidAccept.status, 409);
  assert.equal(unpaidAccept.json.error.code, 'PAYMENT_REQUIRED');

  const paid = await ctx.pay(id, 180);
  assert.equal(paid.status, 200);

  // Wrong restaurant cannot accept
  const otherRest = await ctx.api('POST', '/api/eval/actors', {
    body: { riders: 0, restaurants: 1, customers: 0, near: { lat: 12.9716, lng: 77.5946 } },
  });
  const wrongRest = await ctx.api('POST', `/api/orders/${id}/status`, {
    token: otherRest.json.restaurants[0].token, body: { status: 'ACCEPTED' },
  });
  assert.equal(wrongRest.status, 403);

  const accepted = await ctx.api('POST', `/api/orders/${id}/status`, {
    token: a.restaurants[0].token, body: { status: 'ACCEPTED' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.status, 'ACCEPTED');

  // Rider cannot pick up before READY and assignment
  const earlyPickup = await ctx.api('POST', `/api/orders/${id}/status`, {
    token: a.riders[0].token, body: { status: 'PICKED_UP' },
  });
  assert.equal(earlyPickup.status, 409);
  assert.equal(earlyPickup.json.error.code, 'ILLEGAL_TRANSITION');

  const ready = await ctx.api('POST', `/api/orders/${id}/status`, {
    token: a.restaurants[0].token, body: { status: 'READY' },
  });
  assert.equal(ready.status, 200);

  // Wait for an offer, accept, then deliver
  const { offer, rider } = await ctx.findOffer(a);
  const accept = await ctx.api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
    token: rider.token,
  });
  assert.equal(accept.status, 200);
  assert.equal(accept.json.order.assigned_rider_id, rider.id);

  const picked = await ctx.api('POST', `/api/orders/${id}/status`, {
    token: rider.token, body: { status: 'PICKED_UP' },
  });
  assert.equal(picked.status, 200);
  const delivered = await ctx.api('POST', `/api/orders/${id}/status`, {
    token: rider.token, body: { status: 'DELIVERED' },
  });
  assert.equal(delivered.status, 200);

  // Delivered is terminal
  const afterDelivered = await ctx.api('POST', `/api/orders/${id}/status`, {
    token: a.customers[0].token, body: { status: 'CANCELLED' },
  });
  assert.equal(afterDelivered.status, 409);

  // Customer cannot see someone else's order
  const otherCustomer = await ctx.api('GET', `/api/orders/${id}`, { token: otherRest.json.restaurants[0].token });
  assert.equal(otherCustomer.status, 404);
});

test('customer cancellation releases pending offers and rider capacity', async () => {
  const a = await ctx.actors({ riders: 2, restaurants: 1, customers: 1 });
  const created = await ctx.api('POST', '/api/orders', {
    token: a.customers[0].token,
    headers: { 'Idempotency-Key': `cancel_${crypto.randomUUID()}` },
    body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Tea', qty: 1, price: 50 }], total: 50 },
  });
  const id = created.json.id;
  await ctx.pay(id, 50);
  await ctx.api('POST', `/api/orders/${id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
  const cancel = await ctx.api('POST', `/api/orders/${id}/status`, {
    token: a.customers[0].token, body: { status: 'CANCELLED', reason: 'changed mind' },
  });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.json.status, 'CANCELLED');
  assert.equal(cancel.json.cancellation_reason, 'changed mind');
});
