import { config, now } from './config.js';
import { AppError } from './errors.js';

const buckets = new Map();

export function rateLimit({ max = config.rateLimitMax, windowMs = config.rateLimitWindowMs, keyPrefix = 'global' } = {}) {
  return (req, res, next) => {
    if (!config.rateLimitEnabled) return next();
    const key = `${keyPrefix}:${req.actor?.id || req.ip || 'anon'}`;
    const ts = now();
    const timestamps = (buckets.get(key) || []).filter((t) => ts - t < windowMs);
    if (timestamps.length >= max) {
      const retryAfterMs = windowMs - (ts - timestamps[0]);
      res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
      return next(new AppError(429, 'RATE_LIMITED', 'Too many requests; slow down'));
    }
    timestamps.push(ts);
    buckets.set(key, timestamps);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(max - timestamps.length));
    // Keep memory bounded: opportunistic pruning
    if (buckets.size > 5000) {
      for (const [k, list] of buckets) {
        if (list.every((t) => ts - t >= windowMs)) buckets.delete(k);
      }
    }
    next();
  };
}
