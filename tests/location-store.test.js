import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setupTestServer } from './helpers.js';

let ctx;
test.before(async () => { ctx = await setupTestServer({ RIDER_OFFLINE_MS: '800', SWEEP_INTERVAL_MS: '80', OFFER_TIMEOUT_MS: '15000' }); });
test.after(async () => { await ctx.cleanup(); });

test('tile geo index supports O(1) updates and nearest-rider queries', async () => {
  const { MemoryGeoStore, haversineMeters } = await import('../src/geo.js');
  const store = new MemoryGeoStore();
  store.update('far', 12.99, 77.65);
  store.update('near', 12.9716, 77.5946);
  store.update('mid', 12.9750, 77.6000);
  assert.equal(store.size(), 3);

  const nearby = store.nearby(12.9716, 77.5946, 2000);
  assert.deepEqual(nearby.map((r) => r.rider_id), ['near', 'mid']);
  assert.ok(nearby[1].distance_meters > nearby[0].distance_meters);

  // Move 'far' next to the query point: O(1) tile swap reflects immediately.
  store.update('far', 12.9717, 77.5947);
  const moved = store.nearby(12.9716, 77.5946, 2000);
  assert.ok(moved.findIndex((r) => r.rider_id === 'near') < moved.findIndex((r) => r.rider_id === 'far'));
  assert.ok(moved.find((r) => r.rider_id === 'far').distance_meters < 20);
  assert.equal(moved.length, 3);

  store.remove('far');
  assert.equal(store.size(), 2);
  assert.equal(haversineMeters(12.9716, 77.5946, 12.9716, 77.5946), 0);
});

test('silent riders go offline and their pending offers are re-dispatched', async () => {
  const pickup = { lat: 12.9716, lng: 77.5946 };
  const a = await ctx.actors({ riders: 2, restaurants: 1, customers: 1, near: pickup });
  // Only rider 0 keeps pinging; rider 1 goes silent after its single ping.
  const pingLoop = setInterval(() => {
    ctx.api('POST', `/api/riders/${a.riders[0].id}/location`, {
      token: a.riders[0].token, body: { lat: pickup.lat + 0.01, lng: pickup.lng },
    }).catch(() => {});
  }, 60);

  try {
    // Rider 1 is exactly at pickup, so it deterministically wins the first offer.
    await ctx.api('POST', `/api/riders/${a.riders[1].id}/location`, {
      token: a.riders[1].token, body: pickup,
    });
    const id = await ctx.createPaidReadyOrder(a, { pickup });
    const first = await ctx.waitFor(async () => {
      const r = await ctx.api('GET', `/api/riders/${a.riders[1].id}/offers`, { token: a.riders[1].token });
      return r.json.offers[0];
    });
    assert.ok(first.offer_id);

    const offline = await ctx.waitFor(async () => {
      const r = await ctx.api('GET', `/api/riders/${a.riders[1].id}`, { token: a.riders[1].token });
      return r.json.online === false ? r.json : null;
    }, { timeout: 3000, message: 'rider did not go offline' });
    assert.equal(offline.online, false);

    const second = await ctx.waitFor(async () => {
      const r = await ctx.api('GET', `/api/riders/${a.riders[0].id}/offers`, { token: a.riders[0].token });
      return r.json.offers[0];
    }, { timeout: 3000, message: 'offer was not re-dispatched to online rider' });
    assert.notEqual(second.offer_id, first.offer_id);

    const accepted = await ctx.api('POST', `/api/riders/${a.riders[0].id}/offers/${second.offer_id}/accept`, {
      token: a.riders[0].token,
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.order.id, id);
  } finally {
    clearInterval(pingLoop);
  }
});
