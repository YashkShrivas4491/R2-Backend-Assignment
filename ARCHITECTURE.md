# Architecture — Tomato Live

This document describes the implemented design of the Tomato Live backend in this repository. It matches the code in `src/` and the behavior covered by `tests/` and `scripts/simulate.js`.

## 1. Goals and constraints

- Single deployable Node.js service (Node >= 22.5, built-in `node:sqlite`).
- Durable ordering, signed payments, async dispatch, high-frequency GPS, live tracking with ETA, and grounded AI support.
- Correctness under concurrency: no double assignment, no rider over-capacity, no duplicate/replayed side effects.
- Evaluation-friendly: `EVAL_ENABLED=true` actor seeding, deterministic simulator, Swagger/OpenAPI docs.

## 2. High-level design

```text
HTTP clients
  (customer / restaurant / rider / admin)
        |
        v
Express API (auth, Zod validation, rate limit, uniform errors)
  /api/orders /riders /payments /support /eval /docs
        |                               |
        | enqueue (never inline)        | read/write
        v                               v
Durable job queue (SQLite jobs)    SQLite WAL (node:sqlite)
  DISPATCH_ORDER                   synchronous BEGIN IMMEDIATE tx()
  OFFER_TIMEOUT                    atomic offers / assignments / payments
        |
        v
Worker pool (4) + offline sweeper
        |                               |
        | offers                        | tracking frames
        v                               v
Tile Geo Index                     Realtime gateway
O(1) ping write                    SSE  GET /api/orders/:id/track
O(tile-rings) nearest query        WS   /ws?token=...
optional RedisGEO (REDIS_URL)      SSE  GET /api/riders/:id/events
```

## 3. Module map

| Module | Responsibility |
|---|---|
| `src/config.js` | Env config + `.env` loading (real env vars win). |
| `src/db.js` | SQLite WAL schema, prepared statements, re-entrant `tx()` using `BEGIN IMMEDIATE`. |
| `src/auth.js` | JWT HS256, password hashing, roles (`customer`, `restaurant`, `rider`, `admin`), `attachActor`, `authenticate`, `requireRole`. |
| `src/validation.js` | Zod schemas for coords, orders, status, location pings, webhook, eval actors, support. |
| `src/errors.js` | Uniform error envelope `{ error: { code, message, details? }, request_id }`. |
| `src/store.js` | DB reads/writes for orders, riders, offers, events, idempotency, surge calculation. |
| `src/geo.js` | `MemoryGeoStore` tile grid (default) and optional `RedisGeoStore` (GEOADD/GEOSEARCH). |
| `src/queue.js` | Persistent jobs table, worker pool, retries/backoff, due-job polling. |
| `src/dispatch.js` | Offer creation, atomic acceptance, timeout/expiry, offline sweep, dispatch release. |
| `src/eta.js` | ETA from real rider position + Haversine distance + speed/traffic/prep assumptions. |
| `src/realtime.js` | SSE subscriptions, heartbeat, WebSocket gateway, order/rider event fanout. |
| `src/payments.js` | Raw-body HMAC-SHA256 verification, replay/stale detection, atomic capture. |
| `src/support/*` | Read-only grounded tools + deterministic/OpenAI-compatible answerer. |
| `src/routes/*` | HTTP routes for auth, orders, riders, payments, support, eval, ops. |
| `public/index.html` | Leaflet simulation dashboard (no build step). |
| `scripts/simulate.js` | Load simulator/invariant checker (self-host or `BASE_URL`). |

## 4. Data model (SQLite)

Core tables (`src/db.js`):

- `actors` — users with role, credentials, location/capacity metadata.
- `orders` — order lifecycle, coordinates, totals, payment state, assigned rider, timestamps, dispatch round, surge/batch metadata.
- `idempotency_keys` — `(key -> order_id, request_hash)` for safe order-create retries.
- `rider_state` — latest lat/lng/heading/speed, `last_seen_at`, `online`, `active_count`, `capacity`.
- `offers` — dispatch offers with `PENDING/ACCEPTED/EXPIRED/CANCELLED`, expiry and distance.
- `dispatch_attempts` — unique `(order_id, rider_id, round)` prevents re-offering same rider in a round.
- `payment_events` — captured webhook event IDs (replay guard).
- `jobs` — durable queue with `run_at`, attempts, status.
- `order_events` — append-only timeline used by tracking/support.

WAL mode is enabled for concurrent readers/writers; `busy_timeout` handles transient lock contention.

## 5. Order state machine and idempotency

State machine (`src/routes/orders.js`):

```text
PLACED --(payment succeeded, restaurant/admin)--> ACCEPTED
ACCEPTED --> READY
READY --(assigned rider/admin)--> PICKED_UP
PICKED_UP --(assigned rider/admin)--> DELIVERED

PLACED/ACCEPTED/READY/PICKED_UP --> CANCELLED (role-gated)
```

Rules:
- Illegal transitions return `409 ILLEGAL_TRANSITION`.
- `ACCEPTED` requires `payment_status == SUCCEEDED` (`409 PAYMENT_REQUIRED`).
- Role/ownership checks enforce who can move an order.
- Cancellation/delivery releases dispatch state and rider capacity atomically where needed.

Idempotency (`POST /api/orders`):
- `Idempotency-Key` header is required.
- A request hash is stored with the key in a DB transaction.
- Same key + same body => original order returned (`200`, replay semantics).
- Same key + different body => `409 IDEMPOTENCY_CONFLICT`.

## 6. Location store and offline detection

GPS ingestion (`POST /api/riders/:id/location`):
1. Validate coords/speed/heading.
2. Update `rider_state` row (`lat/lng/heading/speed_mps/last_seen_at/online=1`) — O(1) key update.
3. Upsert geo index position — O(1) tile move in memory, or Redis `GEOADD`.
4. Publish throttled tracking updates for active orders.

Nearest-rider lookup (`MemoryGeoStore`):
- Grid cell ≈ 0.005° (~550m).
- Expand tile rings until radius is covered, then exact Haversine filter/sort.
- Avoids scanning all riders.

Offline detection (`sweepOfflineRiders`):
- Runs every ~1.5s.
- Riders with `last_seen_at < now - RIDER_OFFLINE_MS` (default 60s) become `online=0` and are removed from geo index.
- Their pending offers are expired and affected READY orders are re-enqueued for dispatch.
- Active assignments remain attached but no new offers are issued until a fresh ping.

## 7. Dispatch and concurrency control

### Dispatch flow
- `POST /api/orders/:id/status` to `READY` enqueues `DISPATCH_ORDER` (async; never inline).
- Worker computes nearby candidates from geo index (radius expands by dispatch round and surge).
- Worker transaction selects an eligible rider (online, fresh, has capacity, not already tried this round), inserts one `PENDING` offer + `dispatch_attempts` row, schedules `OFFER_TIMEOUT` at `expires_at`.

### Double-assignment prevention
`acceptOffer()` (`src/dispatch.js`) runs in one synchronous `BEGIN IMMEDIATE` transaction:

1. Lock/read offer; require owner rider, `PENDING`, not expired.
2. Lock/read order; require `READY` and `assigned_rider_id IS NULL`.
3. Lock/read rider; require online/fresh and `active_count < capacity`.
4. Conditional writes:
   - `UPDATE offers SET status='ACCEPTED' WHERE id=? AND status='PENDING'`
   - `UPDATE orders SET assigned_rider_id=? WHERE id=? AND status='READY' AND assigned_rider_id IS NULL`
   - `UPDATE rider_state SET active_count=active_count+1 WHERE rider_id=? AND active_count < capacity`
5. Cancel other pending offers for the same order.

Because `node:sqlite` calls are synchronous and `BEGIN IMMEDIATE` takes the write lock before reads, checks and writes cannot interleave across accepts. Any failed conditional write causes rollback/conflict. This prevents two riders claiming one order and prevents capacity overruns.

### Late accept after timeout
- `OFFER_TIMEOUT` job is scheduled at offer `expires_at` (default 30s).
- If timeout wins: offer becomes `EXPIRED`, order is re-dispatched to next eligible rider; a late accept sees expired/non-pending and returns `409 OFFER_EXPIRED`.
- If accept wins first: offer is `ACCEPTED`; timeout job observes non-pending and no-ops.
- `sweepExpiredOffers()` also expires stale offers on reads so clients do not act on dead offers.

## 8. Realtime tracking and ETA

SSE: `GET /api/orders/:id/track`
- Auth via Bearer token or `?token=`.
- Emits `tracking` snapshot immediately, then on status/assignment/payment/GPS changes.
- Emits `dispatch` for offer lifecycle events and `heartbeat` every 15s.

Tracking payload includes:
`order_id, status, assigned_rider_id, rider{lat,lng,online,last_seen_at}, eta_seconds, eta_minutes, eta_phase, estimated_arrival_at, distance_meters, timestamp`.

ETA (`src/eta.js`):
- Target is pickup while `READY`, dropoff while `PICKED_UP`.
- Distance uses Haversine meters from real rider coordinates.
- ETA = travel time (`distance / speed`, default 8 m/s, traffic factor 1.25) + prep/pickup dwell; floored at 60s.
- If rider/location is unavailable, ETA is `null` and phase explains why (never fabricated).

WebSocket (bonus): `/ws?token=...` with `subscribe` messages and the same order access checks.

## 9. Payments

`POST /api/payments/webhook` uses `express.raw()` for exact bytes.

Verification (`src/payments.js`):
- Signature format: `t=<unix>,v1=<hex hmac-sha256(secret, "t.rawBody")>`.
- Constant-time compare (`timingSafeEqual`).
- Timestamp tolerance enforced (`STALE_SIGNATURE` on old/future outside window).
- Invalid/missing signature => `401`.

Idempotency/safety:
- `payment_events.id` is primary key; replayed event => `409 WEBHOOK_REPLAY`.
- Already-captured order with different event => `409 PAYMENT_ALREADY_CAPTURED`.
- Capture updates order payment fields atomically and emits tracking/payment events.

## 10. AI support (grounded)

`POST /api/support/ask` uses read-only tools over DB state (`src/support/tools.js`):
- `get_order`, `get_customer_orders`, `get_rider_location`, `get_dispatch_timeline`, `classify_delay`.

The answer is built from tool results (deterministic fallback when no `OPENAI_API_KEY`; optional OpenAI-compatible tool-calling loop when configured). Responses include evidence/tool trace and never invent order status.

## 11. Operational concerns

- **Rate limiting:** per-actor/IP sliding window (`attachActor` runs before limiter), standard 429 error.
- **Observability:** `/api/health`, `/api/stats`, request IDs, order events.
- **Docs:** OpenAPI spec in code (`src/openapi.js`), served at `/docs` and `/openapi.json`, checked by `npm run docs:check`.
- **Simulator:** `scripts/simulate.js` drives the real API and asserts zero double assignment/capacity violations.
- **Deployment:** Render/Railway/Fly/Docker configs included. Run as a single instance because queue/geo/index state is in-process and SQLite is local.

## 12. Tradeoffs

- **SQLite + single process** keeps deployment simple and makes atomicity easy to reason about; horizontal scaling would require moving queue/locks/geo state to shared infrastructure (Postgres/Redis).
- **Tile geo index** is fast and dependency-free; RedisGEO is available when a shared geo store is needed.
- **Deterministic support fallback** guarantees grounded behavior without external AI availability.
