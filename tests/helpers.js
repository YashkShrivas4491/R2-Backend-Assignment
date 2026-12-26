import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export async function setupTestServer(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tomato-test-'));
  process.env.DB_PATH = path.join(dir, 'test.sqlite');
  process.env.JWT_SECRET = 'test-jwt-secret';
  process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
  process.env.EVAL_ENABLED = 'true';
  process.env.RATE_LIMIT_ENABLED = 'false';
  process.env.TRACKING_THROTTLE_MS = '0';
  process.env.WORKER_POLL_MS = '10';
  Object.assign(process.env, overrides);

  const { startServer } = await import('../src/server.js');
  const { signWebhook } = await import('../src/payments.js');
  const server = await startServer({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${server.port}`;

  const api = async (method, url, { body, token, headers = {}, raw } = {}) => {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    let payload;
    if (raw !== undefined) {
      payload = raw;
    } else if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${base}${url}`, { method, headers: h, body: payload });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* SSE or plain text */ }
    return { status: res.status, json, text, headers: res.headers };
  };

  const pay = (orderId, amount, { secret = 'whsec_aiopen_r2_test', t = Math.floor(Date.now() / 1000), id = `evt_${crypto.randomUUID()}` } = {}) => {
    const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
    const signature = signWebhook(raw, secret, t);
    return api('POST', '/api/payments/webhook', { raw, headers: { 'Content-Type': 'application/json', 'X-Signature': signature } });
  };

  const allRiders = [];
  const actors = async ({ riders = 5, restaurants = 1, customers = 2, near = { lat: 12.9716, lng: 77.5946 }, rider_capacity = 2 } = {}) => {
    const res = await api('POST', '/api/eval/actors', {
      body: { riders, restaurants, customers, near, rider_capacity },
    });
    if (res.status !== 201) throw new Error(`eval/actors failed: ${res.status} ${res.text}`);
    allRiders.push(...res.json.riders);
    return res.json;
  };

  const waitFor = async (fn, { timeout = 4000, interval = 20, message = 'condition timed out' } = {}) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await new Promise((r) => setTimeout(r, interval));
    }
    throw new Error(message);
  };

  const findOffer = async (_a, { timeout = 4000, riders = allRiders } = {}) =>
    waitFor(async () => {
      const results = await Promise.all(riders.map(async (r) => {
        const res = await api('GET', `/api/riders/${r.id}/offers`, { token: r.token });
        return res.json.offers.map((o) => ({ ...o, offer: o, rider: r }));
      }));
      return results.flat()[0] || null;
    }, { timeout, message: 'no pending offer found for any rider' });

  const createPaidReadyOrder = async (a, { customerIndex = 0, restaurantIndex = 0, total = 200, pickup, dropoff } = {}) => {
    const created = await api('POST', '/api/orders', {
      token: a.customers[customerIndex].token,
      headers: { 'Idempotency-Key': `key_${crypto.randomUUID()}` },
      body: {
        restaurant_id: a.restaurants[restaurantIndex].id,
        items: [{ name: 'Margherita Pizza', qty: 1, price: total }],
        total,
        ...(pickup ? { pickup } : {}),
        ...(dropoff ? { dropoff } : {}),
      },
    });
    if (created.status !== 201) throw new Error(`create order failed: ${created.status} ${created.text}`);
    const orderId = created.json.id;
    const paid = await pay(orderId, total);
    if (paid.status !== 200) throw new Error(`pay failed: ${paid.status} ${paid.text}`);
    const accepted = await api('POST', `/api/orders/${orderId}/status`, {
      token: a.restaurants[restaurantIndex].token, body: { status: 'ACCEPTED' },
    });
    if (accepted.status !== 200) throw new Error(`accept failed: ${accepted.status} ${accepted.text}`);
    const ready = await api('POST', `/api/orders/${orderId}/status`, {
      token: a.restaurants[restaurantIndex].token, body: { status: 'READY' },
    });
    if (ready.status !== 200) throw new Error(`ready failed: ${ready.status} ${ready.text}`);
    return orderId;
  };

  return {
    server, base, api, pay, actors, allRiders, waitFor, findOffer, createPaidReadyOrder, dir,
    async cleanup() {
      await server.stop();
      const { closeDb } = await import('../src/db.js');
      closeDb();
      for (let i = 0; i < 5; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); return; }
        catch { await new Promise((r) => setTimeout(r, 50)); }
      }
    },
  };
}
