import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { openapi } from './openapi.js';
import { errorHandler, notFoundHandler } from './errors.js';
import { attachActor } from './auth.js';
import { rateLimit } from './ratelimit.js';
import { paymentsRouter } from './routes/payments.js';
import { authRouter } from './routes/auth.js';
import { ordersRouter } from './routes/orders.js';
import { ridersRouter } from './routes/riders.js';
import { supportRouter } from './routes/support.js';
import { evalRouter } from './routes/eval.js';
import { miscRouter } from './routes/misc.js';

export function createApp({ geo }) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.locals.geo = geo;

  app.use((req, res, next) => {
    req.requestId = crypto.randomUUID().slice(0, 8);
    res.setHeader('X-Request-Id', req.requestId);
    next();
  });

  // Must precede express.json so the webhook HMAC covers the exact raw bytes.
  app.use('/api/payments', paymentsRouter);

  app.get('/openapi.json', (_req, res) => res.json(openapi));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi, { customSiteTitle: 'Tomato Live API' }));
  app.use('/vendor/leaflet', express.static(fileURLToPath(new URL('../node_modules/leaflet/dist', import.meta.url))));
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

  app.use(express.json({ limit: '1mb' }));
  app.use(attachActor);
  app.use(rateLimit());

  app.use('/api/auth', authRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/eval', evalRouter);
  app.use('/api', miscRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
