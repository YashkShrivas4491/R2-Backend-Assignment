#!/usr/bin/env node
/**
 * G2 Simulator: creates 200 orders and 100 moving riders (defaults), ingests
 * GPS pings, accepts offers, moves riders to pickup/dropoff, subscribes to SSE
 * tracking, and asserts zero double assignments and zero capacity violations.
 *
 * Usage:
 *   npm run simulate -- --orders=200 --riders=100
 *   BASE_URL=https://your-deploy.onrender.com npm run simulate -- --self-host=false --orders=300 --riders=100
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
};
const num = (name, fallback) => Number(arg(name, fallback));

const ORDERS = num('orders', 200);
const RIDERS = num('riders', 100);
const RESTAURANTS = num('restaurants', 5);
const CUSTOMERS = num('customers', 40);
const CAPACITY = num('capacity', 2);
const TICK_MS = num('tick-ms', 500);
const POLL_MS = num('poll-ms', 500);
const PING_MS = num('ping-ms', 2000); // 5s in production; configurable for faster runs
const SPEED_MULT = num('speed-mult', 40); // accelerate movement for a quick simulation
const MAX_DURATION_MS = num('duration-ms', 120000);
const SSE_SAMPLE = num('sse-sample', 8);
const SELF_HOST = arg('self-host', process.env.BASE_URL ? 'false' : 'true') !== 'false';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const NEAR = { lat: 12.9716, lng: 77.5946 };

let base = process.env.BASE_URL || '';

process.on('uncaughtException', (err) => console.error('[sim] uncaughtException:', err));
process.on('unhandledRejection', (err) => console.error('[sim] unhandledRejection:', err));
process.on('exit', (code) => console.log('[sim] process exit', code));

async function req(method, url, { body, token, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload = raw;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${base}${url}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* SSE */ }
  return { status: res.status, json, text };
}

function sign(raw, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex')}`;
}

async function pay(orderId, amount) {
  const raw = JSON.stringify({
    id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
  return req('POST', '/api/payments/webhook', {
    raw, headers: { 'Content-Type': 'application/json', 'X-Signature': sign(raw) },
  });
}

const distanceM = (a, b) => {
  const R = 6_371_000, d = Math.PI / 180;
  const dLat = (b.lat - a.lat) * d, dLng = (b.lng - a.lng) * d;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * d) * Math.cos(b.lat * d) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(x)));
};

function stepToward(pos, target, meters) {
  const d = distanceM(pos, target);
  if (d <= meters || d < 15) return { ...target, arrived: true, remaining: Math.max(0, d - meters) };
  const ratio = meters / d;
  return {
    lat: pos.lat + (target.lat - pos.lat) * ratio,
    lng: pos.lng + (target.lng - pos.lng) * ratio,
    arrived: false,
    remaining: d - meters,
  };
}

await (async () => {
  let stopServer;
  if (SELF_HOST) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tomato-sim-'));
    process.env.DB_PATH = path.join(dir, 'sim.sqlite');
    process.env.EVAL_ENABLED = 'true';
    process.env.RATE_LIMIT_ENABLED = 'false';
    process.env.TRACKING_THROTTLE_MS = '100';
    process.env.WORKER_POLL_MS = '20';
    process.env.SWEEP_INTERVAL_MS = '500';
    const { startServer } = await import('../src/server.js');
    const s = await startServer({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${s.port}`;
    stopServer = async () => { await s.stop(); (await import('../src/db.js')).closeDb(); fs.rmSync(dir, { recursive: true, force: true }); };
  }
  if (!base) throw new Error('Set BASE_URL or allow --self-host=true');

  console.log(`[sim] base=${base} orders=${ORDERS} riders=${RIDERS} capacity=${CAPACITY} tick=${TICK_MS}ms`);
  const started = Date.now();
  const actors = await req('POST', '/api/eval/actors', {
    body: { riders: RIDERS, restaurants: RESTAURANTS, customers: CUSTOMERS, near: NEAR, rider_capacity: CAPACITY },
  });
  if (actors.status !== 201) throw new Error(`eval/actors failed: ${actors.status} ${actors.text}`);
  const { riders, restaurants, customers } = actors.json;

  const riderPos = new Map(riders.map((r) => [r.id, { lat: NEAR.lat, lng: NEAR.lng }]));
  const riderOrders = new Map(riders.map((r) => [r.id, []]));
  const orderById = new Map();
  const orderRider = new Map(); // order_id -> rider_id (single assignment invariant)
  const metrics = {
    orders_created: 0, payments_ok: 0, accepted: 0, delivered: 0,
    offers_seen: 0, offers_accepted: 0, offers_failed: 0,
    pings: 0, sse_frames: 0, sse_eta_count: 0, sse_eta_sum: 0, double_assignments: 0, capacity_violations: 0,
  };

  const adminLogin = await req('POST', '/api/auth/login', {
    body: { email: 'admin@tomato.live', password: 'admin123' },
  });
  const adminToken = adminLogin.json.token;

  // Order creation loop (paced so all orders are placed within the run)
  const createInterval = Math.max(20, Math.floor(MAX_DURATION_MS / (ORDERS * 2)));
  let created = 0;
  const orderCreator = setInterval(async () => {
    if (created >= ORDERS) return;
    created++;
    const total = 150 + (created % 10) * 10;
    const customer = customers[created % customers.length];
    const restaurant = restaurants[created % restaurants.length];
    try {
      const c = await req('POST', '/api/orders', {
        token: customer.token,
        headers: { 'Idempotency-Key': `sim_${crypto.randomUUID()}` },
        body: { restaurant_id: restaurant.id, items: [{ name: 'Meal', qty: 1, price: total }], total },
      });
      if (c.status !== 201) return;
      metrics.orders_created++;
      const id = c.json.id;
      const p = await pay(id, total);
      if (p.status !== 200) return;
      metrics.payments_ok++;
      const acc = await req('POST', `/api/orders/${id}/status`, {
        token: restaurant.token, body: { status: 'ACCEPTED' },
      });
      if (acc.status !== 200) return;
      metrics.accepted++;
      const ready = await req('POST', `/api/orders/${id}/status`, {
        token: restaurant.token, body: { status: 'READY' },
      });
      if (ready.status === 200) orderById.set(id, ready.json);

      // Subscribe a sample of customers to SSE tracking.
      if (metrics.orders_created <= SSE_SAMPLE) {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), MAX_DURATION_MS);
        fetch(`${base}/api/orders/${id}/track?token=${encodeURIComponent(customer.token)}`, {
          signal: controller.signal,
        }).then(async (res) => {
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const blocks = buf.split('\n\n');
            buf = blocks.pop() || '';
            for (const b of blocks) {
              const d = b.split('\n').find((l) => l.startsWith('data: '));
              if (!d) continue;
              metrics.sse_frames++;
              const frame = JSON.parse(d.slice(6));
              if (typeof frame.eta_seconds === 'number') {
                metrics.sse_eta_count++;
                metrics.sse_eta_sum += frame.eta_seconds;
              }
              if (frame.assigned_rider_id && orderRider.has(frame.order_id) &&
                  orderRider.get(frame.order_id) !== frame.assigned_rider_id) {
                metrics.double_assignments++;
              }
              if (frame.assigned_rider_id) orderRider.set(frame.order_id, frame.assigned_rider_id);
            }
          }
        }).catch(() => {});
      }
    } catch { /* transient network error; next tick proceeds */ }
  }, createInterval);

  // Loop A: poll & accept offers (bounded HTTP rate)
  const offerLoop = async () => {
    await Promise.all(riders.map(async (r) => {
      try {
        const list = await req('GET', `/api/riders/${r.id}/offers`, { token: r.token });
        if (list.status !== 200) return;
        for (const o of list.json.offers) {
          metrics.offers_seen++;
          const res = await req('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token });
          if (res.status === 200) {
            metrics.offers_accepted++;
            const assigned = res.json.order?.assigned_rider_id;
            if (assigned && assigned !== r.id) metrics.double_assignments++;
            if (orderRider.has(o.order_id) && orderRider.get(o.order_id) !== assigned) metrics.double_assignments++;
            orderRider.set(o.order_id, assigned || r.id);
            riderOrders.get(r.id).push(o.order_id);
          } else {
            metrics.offers_failed++;
          }
        }
      } catch { /* ignore */ }
    }));
  };
  const offerTicker = setInterval(() => { offerLoop().catch(() => {}); }, POLL_MS);

  // Loop B: move riders locally each tick, send GPS pings only every PING_MS
  const lastPing = new Map(riders.map((r) => [r.id, 0]));
  const moveLoop = async () => {
    const ts = Date.now();
    await Promise.all(riders.map(async (r) => {
      try {
        const ids = riderOrders.get(r.id);
        let active = null;
        while (ids.length > 0 && !active) {
          const o = await req('GET', `/api/orders/${ids[0]}`, { token: adminToken });
          if (o.status === 200 && ['READY', 'PICKED_UP'].includes(o.json.status)) active = o.json;
          else ids.shift();
        }
        const pos = riderPos.get(r.id);
        let target;
        if (active) {
          target = active.status === 'READY' ? active.pickup : active.dropoff;
        } else {
          // Cruise near the restaurant area so riders stay discoverable.
          target = { lat: NEAR.lat + Math.sin(ts / 9000 + r.id.length) * 0.004,
                     lng: NEAR.lng + Math.cos(ts / 9000 + r.id.length) * 0.004 };
        }
        const next = stepToward(pos, target, 8 * (TICK_MS / 1000) * SPEED_MULT);
        riderPos.set(r.id, { lat: next.lat, lng: next.lng });
        if (ts - lastPing.get(r.id) >= PING_MS) {
          lastPing.set(r.id, ts);
          const ping = await req('POST', `/api/riders/${r.id}/location`, {
            token: r.token, body: { lat: next.lat, lng: next.lng, speed: 8 },
          });
          if (ping.status === 200) metrics.pings++;
        }

        if (active && next.arrived) {
          if (active.status === 'READY') {
            const res = await req('POST', `/api/orders/${active.id}/status`, {
              token: r.token, body: { status: 'PICKED_UP' },
            });
            if (res.status === 200) orderById.set(active.id, res.json);
          } else if (active.status === 'PICKED_UP') {
            const res = await req('POST', `/api/orders/${active.id}/status`, {
              token: r.token, body: { status: 'DELIVERED' },
            });
            if (res.status === 200) {
              metrics.delivered++;
              orderById.set(active.id, res.json);
              ids.shift();
            }
          }
        }
      } catch { /* ignore */ }
    }));
  };
  const moveTicker = setInterval(() => { moveLoop().catch(() => {}); }, TICK_MS);

  // Final verification against the authoritative DB via the API.
  while (Date.now() - started < MAX_DURATION_MS) {
    if (metrics.orders_created >= ORDERS && metrics.delivered >= Math.floor(ORDERS * 0.9)) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  clearInterval(orderCreator);
  clearInterval(offerTicker);
  clearInterval(moveTicker);

  // Verify single assignment across all created orders (each order -> at most one rider)
  const adminOrders = await req('GET', '/api/stats', { token: adminToken });
  const orderChecks = await Promise.all([...orderById.keys()].map((id) =>
    req('GET', `/api/orders/${id}`, { token: adminToken }),
  ));
  const assignments = new Map();
  const activeByRider = new Map();
  for (const o of orderChecks) {
    if (o.status !== 200) continue;
    const rider = o.json.assigned_rider_id;
    if (!rider) continue;
    if (assignments.has(o.json.id) && assignments.get(o.json.id) !== rider) metrics.double_assignments++;
    assignments.set(o.json.id, rider);
    if (['READY', 'PICKED_UP'].includes(o.json.status)) {
      activeByRider.set(rider, (activeByRider.get(rider) || 0) + 1);
    }
  }
  // Capacity applies to concurrent active orders, verified against authoritative rider state.
  const riderStates = await Promise.all(riders.map((r) =>
    req('GET', `/api/riders/${r.id}`, { token: r.token }),
  ));
  for (const r of riderStates) {
    if (r.status !== 200) continue;
    if (r.json.active_count > CAPACITY) metrics.capacity_violations++;
  }
  for (const count of activeByRider.values()) if (count > CAPACITY) metrics.capacity_violations++;

  const avgEta = metrics.sse_eta_count
    ? Math.round(metrics.sse_eta_sum / metrics.sse_eta_count)
    : null;
  console.log('[sim] summary:', JSON.stringify({
    ...metrics,
    assigned: assignments.size,
    avg_eta_seconds: avgEta,
    elapsed_seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
    stats: adminOrders.json,
  }, null, 2));

  if (stopServer) await stopServer();
  if (metrics.double_assignments > 0 || metrics.capacity_violations > 0) {
    console.error('[sim] INVARIANT VIOLATION');
    process.exit(1);
  }
})().catch((err) => {
  console.error('[sim] failed:', err);
  process.exit(1);
});
