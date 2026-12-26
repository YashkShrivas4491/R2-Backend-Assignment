import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setupTestServer } from './helpers.js';

let ctx;
test.before(async () => { ctx = await setupTestServer(); });
test.after(async () => { await ctx.cleanup(); });

test('AI support answers strictly from real data through tool calls', async () => {
  const a = await ctx.actors({ riders: 2, restaurants: 1, customers: 1 });
  const created = await ctx.api('POST', '/api/orders', {
    token: a.customers[0].token,
    headers: { 'Idempotency-Key': `ai_${crypto.randomUUID()}` },
    body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Pizza', qty: 1, price: 300 }], total: 300 },
  });
  const id = created.json.id;

  // Status is PLACED, unpaid: must not invent a rider or ETA.
  const before = await ctx.api('POST', '/api/support/ask', {
    token: a.customers[0].token, body: { question: 'Where is my order?', order_id: id },
  });
  assert.equal(before.status, 200);
  assert.equal(before.json.grounded, true);
  assert.equal(before.json.status, 'PLACED');
  assert.ok(before.json.answer.includes('placed'));
  assert.ok(before.json.answer.includes('No rider is assigned yet'));
  assert.ok(before.json.tools_called.includes('get_order'));
  assert.ok(before.json.tools_called.includes('get_rider_location'));
  assert.equal(before.json.eta_seconds, null);
  assert.equal(before.json.delay_classification.classification, 'PAYMENT_PENDING');

  // Pay and advance to READY, accept offer, ping rider location.
  await ctx.pay(id, 300);
  await ctx.api('POST', `/api/orders/${id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
  await ctx.api('POST', `/api/orders/${id}/status`, { token: a.restaurants[0].token, body: { status: 'READY' } });
  const { offer, rider } = await ctx.findOffer(a);
  await ctx.api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
    token: rider.token,
  });
  await ctx.api('POST', `/api/riders/${rider.id}/location`, {
    token: rider.token,
    body: { lat: 12.9716, lng: 77.5946, speed: 8 },
  });

  const where = await ctx.api('POST', '/api/support/ask', {
    token: a.customers[0].token, body: { question: 'Where is my order?' },
  });
  assert.equal(where.status, 200);
  assert.equal(where.json.order_id, id);
  assert.equal(where.json.status, 'READY');
  assert.ok(where.json.answer.includes(rider.id));
  assert.ok(where.json.answer.includes('12.9716'));
  assert.ok(typeof where.json.eta_seconds === 'number');

  const why = await ctx.api('POST', '/api/support/ask', {
    token: a.customers[0].token, body: { question: 'Why is it late?', order_id: id },
  });
  assert.equal(why.status, 200);
  assert.ok(why.json.answer.includes('Delay classification:'));
  assert.equal(why.json.delay_classification.source, 'database_tools');
  assert.ok(why.json.tools_called.includes('classify_delay'));

  // Ops classification endpoint
  const admin = await ctx.api('POST', '/api/auth/login', {
    body: { email: 'admin@tomato.live', password: 'admin123' },
  });
  const report = await ctx.api('POST', '/api/support/delay-classification', {
    token: admin.json.token, body: { order_id: id },
  });
  assert.equal(report.status, 200);
  assert.equal(report.json.order_id, id);
  assert.equal(report.json.evidence.status, 'READY');

  // Customer cannot ask about another customer's order
  const other = await ctx.api('POST', '/api/eval/actors', {
    body: { riders: 0, restaurants: 0, customers: 1, near: { lat: 12.9716, lng: 77.5946 } },
  });
  const denied = await ctx.api('POST', '/api/support/ask', {
    token: other.json.customers[0].token, body: { question: 'Where is my order?', order_id: id },
  });
  assert.equal(denied.status, 404);
});
