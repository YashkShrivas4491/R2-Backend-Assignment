import { EventEmitter } from 'node:events';
import { config, now } from './config.js';
import { getOne, getAll, run, tx } from './db.js';

const events = new EventEmitter();
let running = false;
let timer = null;
let inFlight = 0;

export function enqueue(type, payload = {}, availableAt = now()) {
  const ts = now();
  const info = run(
    `INSERT INTO jobs (type, payload_json, status, available_at, attempts, max_attempts, created_at, updated_at)
     VALUES (?, ?, 'QUEUED', ?, 0, 5, ?, ?)`,
    type, JSON.stringify(payload), availableAt, ts, ts,
  );
  events.emit('wake');
  return Number(info.lastInsertRowid);
}

function claimJobs(limit) {
  return tx(() => {
    const ts = now();
    const rows = getAll(
      `SELECT id, type, payload_json, attempts, max_attempts
       FROM jobs WHERE status = 'QUEUED' AND available_at <= ?
       ORDER BY available_at, id LIMIT ?`,
      ts, limit,
    );
    for (const row of rows) {
      run(`UPDATE jobs SET status = 'RUNNING', attempts = attempts + 1, updated_at = ? WHERE id = ?`,
        ts, row.id);
    }
    return rows;
  });
}

function finishJob(id, error) {
  const ts = now();
  const job = getOne('SELECT attempts, max_attempts FROM jobs WHERE id = ?', id);
  if (error) {
    const retry = job && job.attempts < job.max_attempts;
    run(
      `UPDATE jobs SET status = ?, available_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
      retry ? 'QUEUED' : 'FAILED',
      ts + (retry ? 300 * job.attempts : 0),
      String(error?.message || error).slice(0, 1000),
      ts, id,
    );
    if (retry) events.emit('wake');
  } else {
    run(`UPDATE jobs SET status = 'DONE', last_error = NULL, updated_at = ? WHERE id = ?`, ts, id);
  }
}

export function startWorker(handlers) {
  if (running) return;
  running = true;
  const tick = () => {
    if (!running) return;
    const capacity = Math.max(1, config.workerConcurrency - inFlight);
    const jobs = claimJobs(capacity);
    for (const job of jobs) {
      inFlight++;
      Promise.resolve()
        .then(() => {
          const handler = handlers[job.type];
          if (!handler) throw new Error(`Unknown job type: ${job.type}`);
          return handler(JSON.parse(job.payload_json), job);
        })
        .then(() => finishJob(job.id, null))
        .catch((err) => {
          console.error(`[queue] job ${job.id} (${job.type}) failed:`, err.message);
          finishJob(job.id, err);
        })
        .finally(() => {
          inFlight--;
          events.emit('wake');
        });
    }
  };
  events.on('wake', tick);
  timer = setInterval(tick, config.workerPollMs);
  timer.unref?.();
  tick();
}

export function stopWorker() {
  running = false;
  if (timer) clearInterval(timer);
  events.removeAllListeners('wake');
}

export function queueStats() {
  return getAll(`SELECT status, COUNT(*) AS count FROM jobs GROUP BY status`);
}

/** Keep the durable queue bounded at city scale (50k orders/day). */
export function pruneJobs(olderThanMs = 3_600_000) {
  return run(
    `DELETE FROM jobs WHERE status IN ('DONE', 'FAILED') AND updated_at < ?`,
    now() - olderThanMs,
  ).changes;
}
