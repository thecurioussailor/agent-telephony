import { serve } from '@hono/node-server';
import { Hono } from 'hono';

const app = new Hono();
app.get('/health', (c) => c.json({ ok: true }));

serve({ fetch: app.fetch, port: 8787 });
console.log('control plane on :8787');