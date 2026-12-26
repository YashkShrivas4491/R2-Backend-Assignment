import { pathToFileURL } from 'node:url';
import { config } from './config.js';
import { seedDefaultActors, verifyToken } from './auth.js';
import { createGeoStore } from './geo.js';
import { initDispatch, dispatchOrder, expireOffer, sweepExpiredOffers, sweepOfflineRiders } from './dispatch.js';
import { startWorker, stopWorker, pruneJobs } from './queue.js';
import { attachRealtimeWs } from './realtime.js';
import { createApp } from './app.js';
import { canAccessOrder, getOrder } from './store.js';

process.on('uncaughtException', (err) => console.error('[tomato-live] FATAL uncaughtException:', err));
process.on('unhandledRejection', (err) => console.error('[tomato-live] FATAL unhandledRejection:', err));

export async function startServer({ port = config.port, host = config.host } = {}) {
  seedDefaultActors();
  const geo = await createGeoStore();
  initDispatch(geo);

  const app = createApp({ geo });
  const server = await new Promise((resolve) => {
    const s = app.listen(port, host, () => resolve(s));
  });
  const wss = attachRealtimeWs(server, verifyToken, (actor, orderId) => canAccessOrder(actor, getOrder(orderId)));

  startWorker({
    DISPATCH_ORDER: ({ order_id }) => dispatchOrder(order_id),
    OFFER_TIMEOUT: ({ offer_id }) => expireOffer(offer_id),
  });
  const offlineSweeper = setInterval(() => {
    try { sweepOfflineRiders(); } catch (err) { console.error('[sweep/offline]', err.message); }
  }, config.sweepIntervalMs);
  const offerSweeper = setInterval(() => {
    try { sweepExpiredOffers(); } catch (err) { console.error('[sweep/offers]', err.message); }
  }, Math.min(1000, config.offerTimeoutMs / 10));
  const pruneSweeper = setInterval(() => {
    try { pruneJobs(); } catch (err) { console.error('[sweep/queue]', err.message); }
  }, 60_000);
  offlineSweeper.unref?.();
  offerSweeper.unref?.();
  pruneSweeper.unref?.();

  console.log(`[tomato-live] listening on http://${host}:${server.address().port} (eval=${config.evalEnabled}, geo=${geo.constructor.name})`);

  return {
    app,
    server,
    geo,
    port: server.address().port,
    async stop() {
      clearInterval(offlineSweeper);
      clearInterval(offerSweeper);
      clearInterval(pruneSweeper);
      stopWorker();
      for (const client of wss.clients) client.close(1001, 'Server shutting down');
      wss.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  startServer().catch((err) => {
    console.error('[tomato-live] failed to start:', err);
    process.exit(1);
  });
}
