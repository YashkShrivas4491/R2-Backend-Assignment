import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS actors (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT UNIQUE,
    password_hash TEXT,
    token_version INTEGER NOT NULL DEFAULT 1,
    lat REAL,
    lng REAL,
    address TEXT,
    capacity INTEGER NOT NULL DEFAULT 2,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL,
    restaurant_id TEXT NOT NULL,
    status TEXT NOT NULL,
    items_json TEXT NOT NULL,
    total REAL NOT NULL,
    currency TEXT NOT NULL DEFAULT 'INR',
    pickup_lat REAL NOT NULL,
    pickup_lng REAL NOT NULL,
    dropoff_lat REAL NOT NULL,
    dropoff_lng REAL NOT NULL,
    assigned_rider_id TEXT,
    payment_status TEXT NOT NULL DEFAULT 'PENDING',
    payment_amount REAL,
    payment_event_id TEXT,
    placed_at INTEGER NOT NULL,
    accepted_at INTEGER,
    ready_at INTEGER,
    picked_up_at INTEGER,
    delivered_at INTEGER,
    cancelled_at INTEGER,
    cancellation_reason TEXT,
    updated_at INTEGER NOT NULL,
    dispatch_round INTEGER NOT NULL DEFAULT 0,
    batch_with_json TEXT,
    surge_multiplier REAL NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, placed_at);
  CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(assigned_rider_id, status);
  CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, placed_at);

  CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rider_state (
    rider_id TEXT PRIMARY KEY,
    lat REAL,
    lng REAL,
    heading REAL,
    speed_mps REAL,
    last_seen_at INTEGER,
    online INTEGER NOT NULL DEFAULT 0,
    active_count INTEGER NOT NULL DEFAULT 0,
    capacity INTEGER NOT NULL DEFAULT 2,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS offers (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    rider_id TEXT NOT NULL,
    status TEXT NOT NULL,
    offered_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    responded_at INTEGER,
    batch_with_json TEXT,
    distance_meters REAL,
    surge_multiplier REAL NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_offers_order ON offers(order_id, status);
  CREATE INDEX IF NOT EXISTS idx_offers_rider ON offers(rider_id, status);
  CREATE INDEX IF NOT EXISTS idx_offers_expires ON offers(status, expires_at);

  CREATE TABLE IF NOT EXISTS dispatch_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL,
    rider_id TEXT NOT NULL,
    offer_id TEXT NOT NULL,
    round INTEGER NOT NULL DEFAULT 0,
    distance_meters REAL,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_unique
    ON dispatch_attempts(order_id, rider_id, round);

  CREATE TABLE IF NOT EXISTS payment_events (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    amount REAL NOT NULL,
    received_at INTEGER NOT NULL,
    signature_ts INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL,
    available_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_queue ON jobs(status, available_at, id);

  CREATE TABLE IF NOT EXISTS order_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, id);
`);

let txDepth = 0;

/**
 * Synchronous immediate transaction. Because node:sqlite is synchronous and
 * BEGIN IMMEDIATE acquires the write lock up front, everything inside fn is
 * atomic with respect to all HTTP handlers, workers and sweepers in the process
 * (and any other process sharing the SQLite file).
 */
export function tx(fn) {
  if (txDepth > 0) return fn(); // nested calls join the outer transaction
  db.exec('BEGIN IMMEDIATE');
  txDepth++;
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* no active transaction */ }
    throw err;
  } finally {
    txDepth--;
  }
}

export function getOne(sql, ...params) {
  return db.prepare(sql).get(...params) ?? null;
}

export function getAll(sql, ...params) {
  return db.prepare(sql).all(...params);
}

export function run(sql, ...params) {
  return db.prepare(sql).run(...params);
}

export function closeDb() {
  try { db.close(); } catch { /* already closed */ }
}
