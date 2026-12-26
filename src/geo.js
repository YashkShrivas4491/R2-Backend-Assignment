import { config } from './config.js';

const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const METERS_PER_DEG_LAT = 111_320;
const TILE_DEG = 0.005; // ~550 m cell at the equator
const TILE_DIAGONAL_M = TILE_DEG * METERS_PER_DEG_LAT * Math.SQRT2;

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLng = (lng2 - lng1) * DEG_TO_RAD;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

const tileKey = (tx, ty) => `${tx}:${ty}`;
const tileOf = (lat, lng) => [Math.floor(lat / TILE_DEG), Math.floor(lng / TILE_DEG)];

/**
 * In-memory tile/grid geospatial index.
 * - Ping write: O(1) (remove old tile, insert new tile)
 * - Radius query: O(occupied tiles in expanding rings) + exact Haversine check
 * This is the same access pattern as Redis GEO (ZSET geohash), with zero
 * external infrastructure. `RedisGeoStore` is a drop-in alternative.
 */
export class MemoryGeoStore {
  constructor() {
    this.tiles = new Map();
    this.riderTile = new Map();
    this.riderCoord = new Map();
  }

  update(riderId, lat, lng) {
    const key = tileKey(...tileOf(lat, lng));
    const oldKey = this.riderTile.get(riderId);
    if (oldKey === key) {
      this.riderCoord.set(riderId, { lat, lng });
      return;
    }
    if (oldKey) {
      const set = this.tiles.get(oldKey);
      if (set) {
        set.delete(riderId);
        if (set.size === 0) this.tiles.delete(oldKey);
      }
    }
    let bucket = this.tiles.get(key);
    if (!bucket) {
      bucket = new Set();
      this.tiles.set(key, bucket);
    }
    bucket.add(riderId);
    this.riderTile.set(riderId, key);
    this.riderCoord.set(riderId, { lat, lng });
  }

  remove(riderId) {
    const oldKey = this.riderTile.get(riderId);
    if (oldKey) {
      const set = this.tiles.get(oldKey);
      if (set) {
        set.delete(riderId);
        if (set.size === 0) this.tiles.delete(oldKey);
      }
    }
    this.riderTile.delete(riderId);
    this.riderCoord.delete(riderId);
  }

  nearby(lat, lng, radiusM) {
    const [cx, cy] = tileOf(lat, lng);
    const maxRing = Math.ceil((radiusM + TILE_DIAGONAL_M) / (TILE_DEG * METERS_PER_DEG_LAT)) + 1;
    const results = [];

    for (let ring = 0; ring <= maxRing; ring++) {
      if (ring > 1 && (ring - 1) * TILE_DEG * METERS_PER_DEG_LAT - TILE_DIAGONAL_M > radiusM) break;
      for (let dx = -ring; dx <= ring; dx++) {
        for (let dy = -ring; dy <= ring; dy++) {
          if (ring > 0 && Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
          const bucket = this.tiles.get(tileKey(cx + dx, cy + dy));
          if (!bucket) continue;
          for (const riderId of bucket) {
            const c = this.riderCoord.get(riderId);
            if (!c) continue;
            const distance = haversineMeters(lat, lng, c.lat, c.lng);
            if (distance <= radiusM) results.push({ rider_id: riderId, distance_meters: distance });
          }
        }
      }
    }
    results.sort((a, b) => a.distance_meters - b.distance_meters);
    return results;
  }

  size() {
    return this.riderTile.size;
  }
}

/** Optional Redis GEO adapter used when REDIS_URL is configured. */
export class RedisGeoStore {
  constructor(redis) {
    this.redis = redis;
    this.key = 'tomato:riders:geo';
  }

  async update(riderId, lat, lng) {
    await this.redis.geoadd(this.key, lng, lat, riderId);
  }

  async remove(riderId) {
    await this.redis.zrem(this.key, riderId);
  }

  async nearby(lat, lng, radiusM) {
    const raw = await this.redis.geosearch(
      this.key, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusM, 'm',
      'ASC', 'WITHDIST', 'WITHCOORD',
    );
    return raw.map(([rider_id, distance, [rlng, rlat]]) => ({
      rider_id,
      distance_meters: Number(distance),
      lat: Number(rlat),
      lng: Number(rlng),
    }));
  }

  async size() {
    return this.redis.zcard(this.key);
  }
}

export async function createGeoStore() {
  if (config.redisUrl) {
    try {
      const { default: Redis } = await import('ioredis');
      const redis = new Redis(config.redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2 });
      redis.on('error', (err) => console.error('[redis]', err.message));
      return new RedisGeoStore(redis);
    } catch (err) {
      console.warn('[geo] REDIS_URL set but ioredis unavailable; falling back to MemoryGeoStore:', err.message);
    }
  }
  return new MemoryGeoStore();
}
