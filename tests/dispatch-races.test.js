import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestServer } from './helpers.js';

let ctx;
test.before(async () => {
  ctx = await setupTestServer({ OFFER_TIMEOUT_MS: '2000', SWEEP_INTERVAL_MS: '100' });
});
test.after(async () => { await ctx.cleanup(); });

test('two riders cannot claim the same order under parallel accept', async () => {
  const a = await ctx.actors({ riders: 8, restaurants: 1, customers: 2 });
  const id = await ctx.createPaidReadyOrder(a);

  const { offer, rider } = await ctx.findOffer(a, { message: 'offer never arrived' });

  // 24 simultaneous attempts on the same offer from different riders.
  const attempts = await Promise.all(
    a.riders.flatMap((r) => [0, 1, 2].map(() => r)).map((r) =>
      ctx.api('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, { token: r.token }),
    ),
  );
  const winners = attempts.filter((r) => r.status === 200);
  assert.equal(winners.length, 1, 'exactly one rider must win the offer');
  assert.equal(winners[0].json.order.assigned_rider_id, rider.id);

  const admin = await ctx.api('POST', '/api/auth/login', {
    body: { email: 'admin@tomato.live', password: 'admin123' },
  });
  const order = await ctx.api('GET', `/api/orders/${id}`, { token: admin.json.token });
  assert.ok(order.json.assigned_rider_id);
  assert.equal(order.json.offers.filter((o) => o.status === 'ACCEPTED').length, 1);
});

test('accept after timeout is rejected and offer moves to next rider', async () => {
  const a = await ctx.actors({ riders: 3, restaurants: 1, customers: 1 });
  const id = await ctx.createPaidReadyOrder(a);

  const { offer: firstOffer, rider: firstRider } = await ctx.findOffer(a, { message: 'first offer never arrived' });

  // Simulate the 30s offer timer elapsing (test accelerates expiry deterministically).
  const { run } = await import('../src/db.js');
  run('UPDATE offers SET expires_at = ? WHERE id = ?', Date.now() - 10, firstOffer.offer_id);
  const lateAccept = await ctx.api('POST', `/api/riders/${firstRider.id}/offers/${firstOffer.offer_id}/accept`, {
    token: firstRider.token,
  });
  assert.equal(lateAccept.status, 409);
  assert.equal(lateAccept.json.error.code, 'OFFER_EXPIRED');

  // Dispatch may pick any online rider in radius (including actors from earlier
  // tests in this process), so observe all riders except the expired one.
  const { offer: nextOffer, rider: nextRider } = await ctx.findOffer(a, {
    riders: ctx.allRiders.filter((r) => r.id !== firstRider.id),
    message: 'offer did not move to next rider',
  });
  assert.notEqual(nextOffer.offer_id, firstOffer.offer_id);

  const accepted = await ctx.api('POST', `/api/riders/${nextRider.id}/offers/${nextOffer.offer_id}/accept`, {
    token: nextRider.token,
  });
  assert.equal(accepted.status, 200);
  const admin = await ctx.api('POST', '/api/auth/login', {
    body: { email: 'admin@tomato.live', password: 'admin123' },
  });
  const order = await ctx.api('GET', `/api/orders/${id}`, { token: admin.json.token });
  assert.equal(order.json.assigned_rider_id, nextRider.id);
});

test('rider capacity is never exceeded under concurrent parallel dispatch', async () => {
  const a = await ctx.actors({
    riders: 6, restaurants: 1, customers: 6, rider_capacity: 2,
    near: { lat: 12.9716, lng: 77.5946 },
  });
  const orderIds = await Promise.all(
    Array.from({ length: 8 }, () => ctx.createPaidReadyOrder(a)),
  );
  const admin = await ctx.api('POST', '/api/auth/login', {
    body: { email: 'admin@tomato.live', password: 'admin123' },
  });

  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const offers = (await Promise.all(ctx.allRiders.map(async (r) => {
      const res = await ctx.api('GET', `/api/riders/${r.id}/offers`, { token: r.token });
      return res.json.offers.map((o) => ({ ...o, rider: r }));
    }))).flat();
    await Promise.all(offers.map(async ({ offer_id, rider }) => {
      await ctx.api('POST', `/api/riders/${rider.id}/offers/${offer_id}/accept`, { token: rider.token });
    }));
    const orders = await Promise.all(orderIds.map((id) =>
      ctx.api('GET', `/api/orders/${id}`, { token: admin.json.token }),
    ));
    if (orders.every((o) => o.json.assigned_rider_id)) break;
    await new Promise((r) => setTimeout(r, 25));
  }

  const orders = await Promise.all(orderIds.map((id) =>
    ctx.api('GET', `/api/orders/${id}`, { token: admin.json.token }),
  ));
  const assigned = orders.map((o) => o.json.assigned_rider_id);
  assert.equal(assigned.filter(Boolean).length, 8, 'every order should be assigned');

  const counts = new Map();
  for (const riderId of assigned) counts.set(riderId, (counts.get(riderId) || 0) + 1);
  for (const [riderId, count] of counts) {
    assert.ok(count <= 2, `rider ${riderId} exceeded capacity: ${count}`);
    const r = await ctx.api('GET', `/api/riders/${riderId}`, {
      token: ctx.allRiders.find((x) => x.id === riderId).token,
    });
    assert.ok(r.json.active_count <= 2, `active_count exceeds capacity for ${riderId}`);
    assert.ok(r.json.active_count >= count);
  }
});
