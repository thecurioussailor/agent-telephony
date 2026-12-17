import { Hono } from 'hono';
import { bearer } from './auth.js';
import type { Db } from './db.js';
import { callRoutes } from './routes/calls.js';
import { internalEventRoutes } from './routes/internal-events.js';

export type AppDeps = {
  db: Db;
  internalToken: string; // voice worker -> /internal/*
  apiKey: string;        // API clients -> /v1/*
  storeRawMetrics: boolean;
};

export function createApp(deps: AppDeps) {
  const app = new Hono();
  app.get('/health', (c) => c.json({ ok: true }));

  app.use('/internal/*', bearer(deps.internalToken));
  app.use('/v1/*', bearer(deps.apiKey));
  app.route('/internal', internalEventRoutes(deps));
  app.route('/v1', callRoutes(deps));

  app.onError((err, c) => {
    console.error(err);
    return c.json({ error: 'internal error' }, 500);
  });
  return app;
}
