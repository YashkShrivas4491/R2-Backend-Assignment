import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { db, getOne, run } from './db.js';
import { forbidden, unauthorized } from './errors.js';

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hex] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hex, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

export function signToken(actor) {
  return jwt.sign(
    { sub: actor.id, role: actor.role, name: actor.name || actor.id, tv: actor.token_version ?? 1 },
    config.jwtSecret,
    { expiresIn: '30d', algorithm: 'HS256' },
  );
}

export function verifyToken(token) {
  const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  const actor = getOne('SELECT id, role, name, token_version FROM actors WHERE id = ?', payload.sub);
  if (!actor || actor.role !== payload.role || actor.token_version !== payload.tv) {
    throw unauthorized('Token is no longer valid', 'INVALID_TOKEN');
  }
  return { id: actor.id, role: actor.role, name: actor.name, token_version: actor.token_version };
}

function extractToken(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  if (typeof req.query.token === 'string' && req.query.token) return req.query.token;
  return null;
}

export function authenticate(req, _res, next) {
  try {
    const token = extractToken(req);
    if (!token) throw unauthorized();
    req.actor = verifyToken(token);
    next();
  } catch (err) {
    if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
      next(unauthorized('Invalid or expired token', 'INVALID_TOKEN'));
    } else {
      next(err);
    }
  }
}

/** Resolve req.actor early when a token is present so rate limiting can bucket per actor. */
export function attachActor(req, _res, next) {
  const token = extractToken(req);
  if (token) {
    try { req.actor = verifyToken(token); } catch { /* authenticate will reject invalid tokens */ }
  }
  next();
}

export function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.actor) return next(unauthorized());
    if (!roles.includes(req.actor.role)) {
      return next(forbidden(`Requires role: ${roles.join(' or ')}`));
    }
    next();
  };
}

export function seedDefaultActors() {
  const defaults = [
    ['admin-1', 'admin', 'Tomato Admin', 'admin@tomato.live', 'admin123', null, null, null, 2],
    ['cust-demo', 'customer', 'Demo Customer', 'customer@tomato.live', 'customer123', 12.9352, 77.6245, 'Indiranagar, Bengaluru', 2],
    ['rest-demo', 'restaurant', 'Demo Kitchen', 'restaurant@tomato.live', 'restaurant123', 12.9716, 77.5946, 'Koramangala, Bengaluru', 2],
    ['rider-demo', 'rider', 'Demo Rider', 'rider@tomato.live', 'rider123', 12.9550, 77.6100, null, 2],
  ];
  const ts = Date.now();
  for (const [id, role, name, email, password, lat, lng, address, capacity] of defaults) {
    if (!getOne('SELECT id FROM actors WHERE id = ?', id)) {
      run(
        `INSERT INTO actors (id, role, name, email, password_hash, lat, lng, address, capacity, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, role, name, email, hashPassword(password), lat, lng, address, capacity, ts,
      );
    }
  }
  if (!getOne('SELECT rider_id FROM rider_state WHERE rider_id = ?', 'rider-demo')) {
    run(
      `INSERT INTO rider_state (rider_id, lat, lng, last_seen_at, online, active_count, capacity, updated_at)
       VALUES (?, ?, ?, ?, 0, 0, 2, ?)`,
      'rider-demo', 12.9550, 77.6100, ts, ts,
    );
  }
  // Verify db handle is live (keeps import side effects explicit)
  return db.open;
}
