import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setupTestServer } from './helpers.js';

let ctx;
test.before(async () => { ctx = await setupTestServer(); });
test.after(async () => { await ctx.cleanup(); });

class SseStream {
  constructor(url) {
    this.controller = new AbortController();
    this.url = url;
    this.frames = [];
    this.waiters = [];
    this.response = null;
  }

  async open() {
    this.response = await fetch(this.url, { signal: this.controller.signal });
    assert.equal(this.response.status, 200);
    assert.match(this.response.headers.get('content-type'), /text\/event-stream/);
    this._pump();
    await this.waitUntil((f) => f.event === 'tracking');
    return this;
  }

  async _pump() {
    const reader = this.response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() || '';
        for (const block of blocks) {
          const eventLine = block.split('\n').find((l) => l.startsWith('event: '));
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) {
            const frame = { event: eventLine?.slice(7), data: JSON.parse(dataLine.slice(6)) };
            this.frames.push(frame);
            for (const w of [...this.waiters]) {
              if (w.predicate(frame)) {
                clearTimeout(w.timer);
                w.resolve(frame);
                this.waiters = this.waiters.filter((x) => x !== w);
              }
            }
          }
        }
      }
    } catch { /* closed */ }
  }

  waitUntil(predicate, timeoutMs = 5000) {
    const existing = this.frames.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const w = { predicate, resolve };
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error(`SSE frame not received; got ${this.frames.length} frames`));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  close() { this.controller.abort(); }
}

test('SSE tracking delivers status, rider GPS and updating ETA', async () => {
  const a = await ctx.actors({ riders: 2, restaurants: 1, customers: 1 });
  const id = await ctx.createPaidReadyOrder(a);
  const { offer, rider } = await ctx.findOffer(a);
  await ctx.api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
    token: rider.token,
  });

  const stream = await new SseStream(
    `${ctx.base}/api/orders/${id}/track?token=${encodeURIComponent(a.customers[0].token)}`,
  ).open();
  try {
    const snapshot = stream.frames[0].data;
    assert.equal(snapshot.status, 'READY');
    assert.equal(snapshot.assigned_rider_id, rider.id);
    // Before an explicit GPS ping, rider must either be null or have the eval spawn position.
    assert.ok(['awaiting_rider', 'rider_location_unavailable', 'to_pickup'].includes(snapshot.eta_phase));

    await ctx.api('POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: 12.9716, lng: 77.5946, speed: 8 },
    });
    const pingFrame = await stream.waitUntil((f) => f.data.rider?.lat === 12.9716 && typeof f.data.eta_seconds === 'number');
    assert.ok(pingFrame.data.eta_seconds > 0);
    assert.equal(pingFrame.data.eta_phase, 'to_pickup');

    await ctx.api('POST', `/api/orders/${id}/status`, {
      token: rider.token, body: { status: 'PICKED_UP' },
    });
    const pickupFrame = await stream.waitUntil((f) => f.data.status === 'PICKED_UP');
    assert.equal(pickupFrame.data.eta_phase, 'to_dropoff');
    assert.ok(pickupFrame.data.eta_seconds > 0);
  } finally {
    stream.close();
  }
});
