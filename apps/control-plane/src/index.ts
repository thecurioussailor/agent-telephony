import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createPool } from './db.js';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (see .env.example)`);
  return v;
}

const app = createApp({
  db: createPool(required('DATABASE_URL')),
  internalToken: required('INTERNAL_TOKEN'),
  apiKey: required('API_KEY'),
  storeRawMetrics: process.env.STORE_RAW_METRICS === 'true',
});

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port });
console.log(`control plane on :${port}`);
