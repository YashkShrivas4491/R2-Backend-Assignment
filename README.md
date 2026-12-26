# Tomato Live — Order Dispatch & Live Tracking Backend

<img width="1904" height="1303" alt="image" src="https://github.com/user-attachments/assets/c00a7e41-327e-4a00-a29f-5b9d44f7ea3c" />


A single-deployable Node.js backend for 50,000 orders/day in one city: idempotent ordering, signed payments, async nearest-rider dispatch with 30-second offers, high-frequency GPS ingestion, live SSE/WebSocket tracking with ETA, and grounded AI support.

## Architecture

```
                         ┌──────────────────────────────────────────────┐
  HTTP clients ─────────▶ │ Express API (auth, validation, rate limiting)│
  (customer/restaurant/   │  /api/orders, /api/riders, /api/payments,    │
   rider/admin)           │  /api/support, /api/eval, /docs              │
                         └───────┬───────────────────────┬──────────────┘
                                 │ enqueue (never inline)│ read/write
                                 ▼                       ▼
                         ┌───────────────┐     ┌────────────────────────┐
                         │ Durable queue │     │ SQLite WAL (node:sqlite)│
                         │ (jobs table)  │     │ synchronous BEGIN IMMED │
                         └───────┬───────┘     │ transactions = atomic   │
                                 │             │ offers / assignments    │
                                 ▼             └────────────────────────┘
                         ┌──────────────────────────────────────────────┐
                         │ Async worker pool (4 concurrent)             │
                         │  DISPATCH_ORDER  -> nearest-rider offer      │
                         │  OFFER_TIMEOUT   -> expire + next rider      │
                         │ Offline sweeper  -> 60s silence => offline   │
                         └───────┬───────────────────────┬──────────────┘
                                 │ offers                │ tracking frames
                                 ▼                       ▼
                   ┌──────────────────────┐   ┌────────────────────────────┐
                   │ Tile Geo Index       │   │ Realtime gateway           │
                   │ O(1) ping write      │   │ SSE /api/orders/:id/track  │
                   │ O(rings) radius query│   │ WS  /ws?token=...          │
                   │ (+ optional RedisGEO)│   │ SSE /api/riders/:id/events │
                   └──────────────────────┘   └────────────────────────────┘
```

Modules live under `src/`:
- `config.js`, `errors.js`, `validation.js` — configuration, uniform error envelope, Zod schemas
- `db.js` — SQLite schema + re-entrant `tx()` using `BEGIN IMMEDIATE`
- `auth.js` — JWT HS256, roles (`customer`, `restaurant`, `rider`, `admin`), seeded accounts
- `geo.js` — tile-grid spatial index (default) + optional `RedisGeoStore` (`REDIS_URL`)
- `queue.js` — persistent job queue with worker pool, retries and backoff
- `dispatch.js` — atomic offer creation, acceptance, timeout, cancellation, offline sweeps
- `eta.js`, `realtime.js` — ETA engine, SSE broadcaster, WebSocket gateway
- `payments.js` — HMAC-SHA256 webhook verification + idempotent capture
- `support/tools.js`, `support/agent.js` — read-only grounded tools and tool-calling agent
- `routes/*`, `openapi.js`, `app.js`, `server.js` — HTTP surface and startup

## Quickstart (local)

Requires Node.js >= 22.5 (uses built-in `node:sqlite`; no native build step, no Redis/Postgres needed).

```bash
npm install
cp .env.example .env      # optional; defaults are dev-friendly
npm start                 # http://localhost:3000
npm test                  # 12 integration tests, including dispatch races
npm run simulate -- --orders=200 --riders=100
```

OpenAPI UI: **http://localhost:3000/docs** (raw spec at `/openapi.json`).

**Basic simulation dashboard (Leaflet):** **http://localhost:3000/** (`public/index.html`, no build step; Leaflet is served locally from `node_modules`). Start with `EVAL_ENABLED=true`, click **Create actors**, then **Start simulation** to watch riders move on the map (direction arrows, GPS trails, pickup/dropoff targets), offers get accepted, orders progress to `DELIVERED`, and live SSE ETA frames for any selected order. Green = online available, purple = carrying an order, dashed grey = offline. Click any rider (or **Silence a rider**) to stop its GPS pings and watch real backend offline detection expire its offers; start with `RIDER_OFFLINE_MS=8000` for a fast offline demo. Map tiles use OpenStreetMap when online; markers/routes still render offline.

Seeded demo logins (`POST /api/auth/login`):
| Role | Email | Password |
|---|---|---|
| admin | `admin@tomato.live` | `admin123` |
| customer | `customer@tomato.live` | `customer123` |
| restaurant | `restaurant@tomato.live` | `restaurant123` |
| rider | `rider@tomato.live` | `rider123` |

## Deployment & required environment

Set these on your host (Render `render.yaml`, Railway `railway.json`, Fly `fly.toml`, or Docker are included):

| Variable | Value | Why |
|---|---|---|
| `EVAL_ENABLED` | `true` | Enables `POST /api/eval/actors` test hook |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Required for automated signed webhooks |
| `JWT_SECRET` | long random string | Signs JWTs |
| `PORT` | `3000` (or host-provided) | HTTP port |
| `DB_PATH` | `/tmp/tomato.sqlite` or mounted volume | SQLite WAL file |

Docker: `docker compose up --build`. Health check: `GET /api/health`.

Publish a public repo after the brief unlocks, then deploy it:

```bash
git init
git add .
git commit -m "Tomato Live dispatch and tracking backend"
git remote add origin https://github.com/<you>/tomato-live.git
git push -u origin main
gh repo edit <you>/tomato-live --visibility public
```

Render (`render.yaml`), Railway (`railway.json`), Fly.io (`fly.toml`) and Docker Compose configs are included; each sets `EVAL_ENABLED=true` and `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`. Set `JWT_SECRET` on the host and point your evaluator at the deployed base URL.

## API contract

All authenticated endpoints require `Authorization: Bearer <JWT>` (SSE/WebSocket also accept `?token=<JWT>`).

**Uniform error format** (every 4xx/5xx):
```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "Transition DELIVERED -> READY is not allowed" }, "request_id": "..." }
```

| Method | Path | Role(s) | Notes |
|---|---|---|---|
| `POST` | `/api/auth/login` | public | Returns `{token, actor}` |
| `GET` | `/api/auth/me` | any | Current actor |
| `POST` | `/api/orders` | customer, admin | Requires `Idempotency-Key`; returns `201` (or `200` on replay) with `id`, `status`, `total` |
| `GET` | `/api/orders/:id` | owner / assigned rider / restaurant / admin | Order, tracking, offers, events |
| `POST` | `/api/orders/:id/status` | per transition | Legal state transition |
| `GET` | `/api/orders/:id/track` | owner / assigned rider / admin | **SSE** live tracking |
| `POST` | `/api/riders/:id/location` | that rider, admin | `{lat, lng, heading?, speed?}` |
| `GET` | `/api/riders/:id/offers` | that rider, admin | Test hook: `{"offers":[{"offer_id","order_id"}]}` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | that rider, admin | Atomic 30s accept |
| `GET` | `/api/riders/:id/events` | that rider, admin | SSE offer push (bonus) |
| `POST` | `/api/payments/webhook` | public, HMAC signed | `X-Signature: t=<unix>,v1=<hex>` |
| `POST` | `/api/support/ask` | any (own orders) | Grounded tool-calling support |
| `POST` | `/api/support/delay-classification` | admin | Ops delay reasons |
| `POST` | `/api/eval/actors` | public when `EVAL_ENABLED=true` | Creates JWT actors |
| `GET` | `/api/surge` | public | Surge multiplier for an area |
| `GET` | `/api/stats`, `/api/health` | public | Ops metrics |

### Test hooks (exact shapes)

`POST /api/eval/actors`:
```json
{"riders": 100, "restaurants": 5, "customers": 40, "near": {"lat": 12.9716, "lng": 77.5946}, "rider_capacity": 2}
```
returns
```json
{"riders": [{"id": "...", "token": "...", "capacity": 2}], "restaurants": [{"id": "...", "token": "..."}], "customers": [{"id": "...", "token": "..."}]}
```

`GET /api/riders/:id/offers` returns `{"offers": [{"offer_id": "...", "order_id": "..."}]}` for currently pending offers (`?include=details` adds timestamps/distance/batch info).

`POST /api/payments/webhook` body:
```json
{"id": "evt_123", "type": "payment.succeeded", "data": {"order_id": "ord_...", "amount": 200}}
```
`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256("whsec_aiopen_r2_test", "<t>.<raw body>")>`.

## M2 — State machine & idempotency

```
PLACED ──(payment.succeeded required)──▶ ACCEPTED ──▶ READY ──(rider assigned)──▶ PICKED_UP ──▶ DELIVERED
   │                                        │           │                            │
   └──────────── CANCELLED ◀────────────────┴───────────┴────────────────────────────┘
```

- Only these transitions are legal; anything else returns `409 ILLEGAL_TRANSITION`.
- **Payment gate**: restaurant `ACCEPTED` is rejected with `409 PAYMENT_REQUIRED` until the signed webhook marks `payment_status = SUCCEEDED`.
- **Roles**: restaurant sets `ACCEPTED`/`READY`; assigned rider sets `PICKED_UP`/`DELIVERED`; customer may cancel from `PLACED`/`ACCEPTED`; restaurant may cancel from `ACCEPTED`; admin may cancel any non-terminal order.
- **Cancellation / delivery** atomically cancels pending offers and decrements the assigned rider's `active_count`.
- `POST /api/orders` requires `Idempotency-Key`. The key, order ID and request hash are inserted in the same SQLite transaction; replaying the same key returns the original order (`200`, `idempotent_replay: true`), while reusing a key with a different body returns `409 IDEMPOTENCY_CONFLICT`.

## M3 — Location store & offline detection

Every `POST /api/riders/:id/location` ping performs one `UPDATE rider_state` (`lat`, `lng`, `heading`, `speed_mps`, `last_seen_at`, `online=1`) and one O(1) tile swap in `MemoryGeoStore` (0.005° grid ≈ 550 m cells). Nearest-rider searches expand tile rings and apply exact Haversine filtering — O(occupied nearby cells) rather than scanning all riders. If `REDIS_URL` is set, `RedisGeoStore` (GEOADD / GEOSEARCH) is used instead with the same interface.

A sweeper runs every 1.5s: any rider silent for **60s** (`RIDER_OFFLINE_MS`) is set `online=0`, removed from the geo index, their pending offers are expired, and affected orders are re-enqueued. Riders with active deliveries keep their assignment but receive no new offers until a fresh ping restores `online=1`.

## M4 — Dispatch under concurrency (walkthrough answers)

**How double assignment is prevented:**
1. The HTTP status handler only enqueues a `DISPATCH_ORDER` job; the async worker computes candidates from the geo index and, inside one synchronous `BEGIN IMMEDIATE` SQLite transaction, inserts one `PENDING` offer and a unique `(order_id, rider_id, round)` row in `dispatch_attempts`.
2. `acceptOffer()` runs entirely inside one synchronous `BEGIN IMMEDIATE` transaction. It checks offer ownership, `status = PENDING`, `now <= expires_at`, order `status = READY`, `assigned_rider_id IS NULL`, rider online, and `active_count < capacity`, then executes conditional updates:
   - `UPDATE orders SET assigned_rider_id = ? WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL`
   - `UPDATE rider_state SET active_count = active_count + 1 WHERE rider_id = ? AND active_count < capacity`
   - cancels all other pending offers for the order.
   Because `node:sqlite` is synchronous and `BEGIN IMMEDIATE` takes the write lock before reading, no interleaving can occur between the checks and the writes. If either conditional update affects 0 rows, the whole transaction rolls back. No two riders can ever claim one order and no rider can exceed capacity, even under hundreds of simultaneous accepts.

**What happens when a rider accepts after the 30-second timeout:**
Each offer schedules an `OFFER_TIMEOUT` job at `expires_at`. Expiry and acceptance are racing transactions on the same offer row. If the timeout wins, the offer becomes `EXPIRED` and `DISPATCH_ORDER` is enqueued for the next-nearest rider; a late accept sees `status != PENDING` (or `now > expires_at`) and gets `409 OFFER_EXPIRED`, never assigning the order. If accept wins at 29.9s, the timeout job sees `ACCEPTED` and does nothing. A read-time sweep also expires stale offers so polling clients never see dead offers.

**How location writes scale:**
No full-table scans on pings: one key-value `UPDATE` plus one O(1) tile move (or Redis GEOADD). Tracking broadcasts are throttled to 1/second per order (`TRACKING_THROTTLE_MS`) so 100 riders × 5s pings produce bounded SSE fanout.

## M5 — Realtime tracking & ETA

**SSE channel:** `GET /api/orders/:id/track` (Bearer header or `?token=`). Response is `text/event-stream`; frames:
```
event: tracking
data: {"order_id":"ord_...","status":"READY","assigned_rider_id":"rider_...",
       "rider":{"id":"rider_...","lat":12.9716,"lng":77.5946,"online":true,"last_seen_at":...},
       "eta_seconds":142,"eta_minutes":2,"eta_phase":"to_pickup",
       "estimated_arrival_at":"...","distance_meters":980,"timestamp":...}

event: dispatch          (offer sent to a rider; no fabricated rider position)
event: heartbeat         (every 15s)
```
Initial frame is a `tracking` snapshot; further frames are pushed on status changes, assignment, payment success and GPS pings. `eta_phase` is `awaiting_rider` / `rider_location_unavailable` / `to_pickup` / `to_dropoff` / `delivered` / `cancelled`. When no rider position exists, `rider` and `eta_seconds` are `null` — never invented. ETA = distance to pickup (while `READY`) or dropoff (while `PICKED_UP`) ÷ rider speed (or 8 m/s default) × traffic factor (1.25) + prep/pickup dwell time, with a 60s floor.

**WebSocket channel (bonus):** `ws://<host>/ws?token=<JWT>`, send `{"type":"subscribe","order_id":"ord_..."}`; receive `{"type":"tracking","order_id":"...","data":{...}}`. Authorized with the same `canAccessOrder` check.

## M6 — Payments

`POST /api/payments/webhook` mounts `express.raw()` before `express.json()` so HMAC covers the exact raw bytes:
`HMAC_SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw body>")` compared with `crypto.timingSafeEqual`.
- Missing/malformed signature → `401 INVALID_SIGNATURE` / `MISSING_SIGNATURE`
- `|now - t| > 300s` → `401 STALE_SIGNATURE`
- Same `event.id` replayed → `409 WEBHOOK_REPLAY` (no side effects)
- Different event for an already captured order → `409 PAYMENT_ALREADY_CAPTURED`
- Valid event → `200`, `payment_status = SUCCEEDED` recorded atomically with `payment_events.id` unique constraint, then tracking event emitted. Restaurant `ACCEPTED` is gated on this flag.

## M7 — AI support

`POST /api/support/ask` (`{question, order_id?}`) invokes read-only tools over real DB state and never invents a status:
- `get_order` — authoritative status, payment, timestamps, totals
- `get_customer_orders` — resolve a customer's latest order for "where is my order?"
- `get_rider_location` — latest real GPS, age, phase, ETA, distance
- `get_dispatch_timeline` — offers sent/expired and event history
- `classify_delay` — deterministic delay classification with evidence

Response contains `{answer, grounded: true, order_id, status, eta_seconds, delay_classification, tools_called, evidence}`. With `OPENAI_API_KEY` set it runs an OpenAI-compatible tool-calling loop constrained to these tools; without a key it uses a deterministic grounded responder over the same tools (so evaluation works with zero external AI dependency). Ops classification: `POST /api/support/delay-classification` (admin) classifies one or many orders into `PAYMENT_PENDING`, `RESTAURANT_ACCEPTANCE_DELAY`, `KITCHEN_PREP_DELAY`, `DISPATCH_DELAY`, `RIDER_PICKUP_DELAY`, `RIDER_ROUTE_DELAY`, `ON_TIME`, `DELIVERED_LATE`, `ORDER_CANCELLED`.

## Bonuses

- **Route batching**: dispatch scoring gives a 1,200 m bonus to a rider whose existing active order has a pickup or dropoff within 500 m of the new order; offers include `batch_with` and orders record `batch_with`.
- **Surge-aware assignment**: `getSurgeForArea()` computes unassigned READY demand vs available online riders per area, returning a 1.0–3.0× multiplier that expands dispatch radius and prioritizes surge orders. Inspect `GET /api/surge?lat=...&lng=...`.
- **Rate limiting**: sliding-window per actor/IP with `X-RateLimit-*` and `429 RATE_LIMITED` in the standard error format.
- **Simulator**: `scripts/simulate.js` (G2) creates 200 orders and 100 moving riders by default, pings GPS, accepts offers, delivers orders, consumes SSE, and asserts zero double assignment and zero capacity violations. Configurable via `--orders`, `--riders`, `--restaurants`, `--customers`, `--tick-ms`, `--speed-mult`, `--duration-ms`, `--self-host=false` (target `BASE_URL`).

## Tests

`npm test` runs 12 integration tests (node:test) covering:
- auth/roles, validation, uniform errors, OpenAPI
- idempotency, legal/illegal transitions, payment gate, cancellations
- dispatch races: 24 parallel accepts on one offer, expired-offer late accept, concurrent capacity enforcement
- geo index nearest queries and 60s offline detection with re-dispatch
- payment signature forgery, stale timestamps, replay rejection
- SSE tracking frames, rider GPS and live ETA updates
- grounded AI support and ops delay classification
