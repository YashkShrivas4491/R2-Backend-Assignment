import { WebSocketServer } from 'ws';
import { now } from './config.js';

const orderSubs = new Map(); // orderId -> Set<res>
const riderSubs = new Map(); // riderId -> Set<res>
const wsOrderSubs = new Map(); // orderId -> Set<ws>

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function initSse(res, req) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  res.write(': connected\n\n');
  const heartbeat = setInterval(() => {
    if (!writeSse(res, 'heartbeat', { ts: now() })) clearInterval(heartbeat);
  }, 15_000);
  req.on('close', () => clearInterval(heartbeat));
  return heartbeat;
}

export function subscribeOrder(req, res, orderId, snapshot) {
  initSse(res, req);
  if (snapshot) writeSse(res, 'tracking', snapshot);
  let set = orderSubs.get(orderId);
  if (!set) {
    set = new Set();
    orderSubs.set(orderId, set);
  }
  set.add(res);
  req.on('close', () => {
    set.delete(res);
    if (set.size === 0) orderSubs.delete(orderId);
  });
}

export function subscribeRider(req, res, riderId) {
  initSse(res, req);
  let set = riderSubs.get(riderId);
  if (!set) {
    set = new Set();
    riderSubs.set(riderId, set);
  }
  set.add(res);
  req.on('close', () => {
    set.delete(res);
    if (set.size === 0) riderSubs.delete(riderId);
  });
}

function broadcastWs(orderId, data) {
  const sockets = wsOrderSubs.get(orderId);
  if (!sockets) return;
  const payload = JSON.stringify({ type: 'tracking', order_id: orderId, data });
  for (const ws of sockets) {
    if (ws.readyState === 1) ws.send(payload);
  }
}

export function publishOrder(orderId, data, event = 'tracking') {
  const set = orderSubs.get(orderId);
  if (set) {
    for (const res of [...set]) {
      if (!writeSse(res, event, data)) set.delete(res);
    }
    if (set.size === 0) orderSubs.delete(orderId);
  }
  if (event === 'tracking') broadcastWs(orderId, data);
}

export function publishRider(riderId, data, event = 'offer') {
  const set = riderSubs.get(riderId);
  if (set) {
    for (const res of [...set]) {
      if (!writeSse(res, event, data)) set.delete(res);
    }
    if (set.size === 0) riderSubs.delete(riderId);
  }
}

export function attachRealtimeWs(server, verifyToken, canAccessOrder) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws, req) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      ws.actor = verifyToken(url.searchParams.get('token'));
    } catch {
      ws.close(1008, 'Unauthorized');
      return;
    }
    ws.send(JSON.stringify({ type: 'connected', actor: ws.actor.id }));
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'subscribe' && msg.order_id) {
        if (!canAccessOrder(ws.actor, msg.order_id)) {
          ws.send(JSON.stringify({ type: 'error', code: 'FORBIDDEN', message: 'Not allowed' }));
          return;
        }
        let set = wsOrderSubs.get(msg.order_id);
        if (!set) { set = new Set(); wsOrderSubs.set(msg.order_id, set); }
        set.add(ws);
        ws.send(JSON.stringify({ type: 'subscribed', order_id: msg.order_id }));
      } else if (msg.type === 'unsubscribe' && msg.order_id) {
        wsOrderSubs.get(msg.order_id)?.delete(ws);
      }
    });
    ws.on('close', () => {
      for (const [orderId, set] of wsOrderSubs) {
        set.delete(ws);
        if (set.size === 0) wsOrderSubs.delete(orderId);
      }
    });
  });
  return wss;
}

export function realtimeStats() {
  return {
    sse_order_streams: [...orderSubs.values()].reduce((n, s) => n + s.size, 0),
    sse_rider_streams: [...riderSubs.values()].reduce((n, s) => n + s.size, 0),
    ws_order_streams: [...wsOrderSubs.values()].reduce((n, s) => n + s.size, 0),
  };
}
