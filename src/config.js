import fs from 'node:fs';
import path from 'node:path';

// Load optional .env from the working directory (KEY=VALUE lines); real env vars win.
const envFile = path.join(process.cwd(), '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    const value = match[2].replace(/^(['"])(.*)\1$/, '$2');
    if (!(match[1] in process.env)) process.env[match[1]] = value;
  }
}

const bool = (value, fallback = false) => {
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
};

const num = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const config = {
  port: num(process.env.PORT, 3000),
  host: process.env.HOST || '0.0.0.0',
  jwtSecret: process.env.JWT_SECRET || 'tomato-live-dev-secret-change-me',
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  evalEnabled: bool(process.env.EVAL_ENABLED, false),
  dbPath: process.env.DB_PATH || path.join(process.cwd(), 'data', 'tomato.sqlite'),
  redisUrl: process.env.REDIS_URL || '',

  dispatchRadiusM: num(process.env.DISPATCH_RADIUS_M, 5000),
  surgeMaxRadiusM: num(process.env.SURGE_MAX_RADIUS_M, 9000),
  offerTimeoutMs: num(process.env.OFFER_TIMEOUT_MS, 30000),
  riderOfflineMs: num(process.env.RIDER_OFFLINE_MS, 60000),
  webhookToleranceSec: num(process.env.WEBHOOK_TOLERANCE_SEC, 300),
  workerConcurrency: num(process.env.WORKER_CONCURRENCY, 4),
  workerPollMs: num(process.env.WORKER_POLL_MS, 40),
  sweepIntervalMs: num(process.env.SWEEP_INTERVAL_MS, 1500),
  trackingThrottleMs: num(process.env.TRACKING_THROTTLE_MS, 1000),
  defaultRiderSpeedMps: num(process.env.DEFAULT_RIDER_SPEED_MPS, 8),
  trafficFactor: num(process.env.TRAFFIC_FACTOR, 1.25),
  prepBufferMs: num(process.env.PREP_BUFFER_MS, 0),

  rateLimitEnabled: bool(process.env.RATE_LIMIT_ENABLED, true),
  rateLimitWindowMs: num(process.env.RATE_LIMIT_WINDOW_MS, 10000),
  rateLimitMax: num(process.env.RATE_LIMIT_MAX, 2000),

  llmApiKey: process.env.OPENAI_API_KEY || '',
  llmModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  llmBaseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
};

export const now = () => Date.now();
