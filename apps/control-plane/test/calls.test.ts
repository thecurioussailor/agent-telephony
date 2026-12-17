// Runs the real app and migration against PGlite (Postgres 17 in-process): no Docker needed.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Db } from '../src/db.js';
import { migrate } from '../src/migrate.js';

const INTERNAL = 'test-internal-token';
const API_KEY = 'ap_test_key';

let pglite: PGlite;
let db: Db;
let app: ReturnType<typeof createApp>;
let n = 0;
const newRoom = () => `call-_+15550000000_test${++n}`;

beforeAll(async () => {
  pglite = await PGlite.create();
  db = {
    async query(text, params) {
      if (params?.length) {
        const r = await pglite.query(text, params);
        return { rows: r.rows as any[], rowCount: r.affectedRows ?? r.rows.length };
      }
      const rs = await pglite.exec(text); // multi-statement (migrations)
      const last = rs[rs.length - 1];
      return { rows: (last?.rows ?? []) as any[], rowCount: last?.affectedRows ?? 0 };
    },
  };
  await migrate(db);
  app = createApp({ db, internalToken: INTERNAL, apiKey: API_KEY, storeRawMetrics: false });
});

afterAll(async () => {
  await pglite.close();
});

const post = (event: unknown, token = INTERNAL) =>
  app.request('/internal/events', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(event),
  });

const get = (path: string, key = API_KEY) => app.request(path, { headers: { authorization: `Bearer ${key}` } });

// shaped exactly like voice-worker/agent/events.py output: direction lives in data
const ev = (room: string, seq: number, type: string, ts: number, data: Record<string, unknown> = {}) =>
  ({ type, room, seq, ts, data: { direction: 'inbound', ...data } });

async function detail(room: string) {
  const res = await get(`/v1/calls/${encodeURIComponent(room)}`);
  expect(res.status).toBe(200);
  return res.json() as Promise<any>;
}

describe('POST /internal/events', () => {
  it('stores a duplicate (room, seq) once', async () => {
    const room = newRoom();
    const e = ev(room, 1, 'call.answered', 1000, { from_: '+15550000000' });
    expect((await post(e)).status).toBe(204);
    expect((await post(e)).status).toBe(204); // retried POST: same answer
    const { rows } = await db.query(`select count(*)::int as n from events where room = $1`, [room]);
    expect(rows[0].n).toBe(1);
  });

  it('returns out-of-order events sorted by seq (9 arrives before 8)', async () => {
    const room = newRoom();
    await post(ev(room, 1, 'call.answered', 1000));
    await post(ev(room, 9, 'call.turn_latency', 1002, { started_speaking_at: 1001, e2e_latency: 0.83 }));
    await post(ev(room, 8, 'call.transcript', 1002, { speaker: 'assistant', text: 'Hi!\nHow can I\n help?', interrupted: true }));

    const d = await detail(room);
    expect(d.events.map((e: any) => e.seq)).toEqual([1, 8, 9]);
    expect(d.turns).toEqual([
      { seq: 8, speaker: 'assistant', text: 'Hi! How can I help?', interrupted: true, e2e_latency: 0.83 },
    ]);
  });

  it('rejects a bad or missing token with 401', async () => {
    expect((await post(ev(newRoom(), 1, 'call.answered', 1000), 'wrong')).status).toBe(401);
    const noAuth = await app.request('/internal/events', { method: 'POST', body: '{}' });
    expect(noAuth.status).toBe(401);
    expect((await get('/v1/calls', 'wrong')).status).toBe(401);
    expect((await get('/v1/calls', INTERNAL)).status).toBe(401); // worker token is not an API key
  });

  it('rejects a bad shape with 400', async () => {
    expect((await post({ type: 'call.answered', room: 'x', seq: 0, ts: 1 })).status).toBe(400);
    expect((await post({ type: 'nope', room: 'x', seq: 1, ts: 1 })).status).toBe(400);
  });

  it('skips call.metrics unless STORE_RAW_METRICS', async () => {
    const room = newRoom();
    expect((await post({ type: 'call.metrics', room, seq: 2, ts: 1000, data: { kind: 'VADMetrics' } })).status).toBe(204);
    const { rows } = await db.query(`select count(*)::int as n from events where room = $1`, [room]);
    expect(rows[0].n).toBe(0);
  });

  it('never moves call status backwards; failed stays failed after ended', async () => {
    const a = newRoom();
    await post(ev(a, 1, 'call.answered', 1000));
    await post(ev(a, 30, 'call.ended', 1060));
    await post(ev(a, 2, 'call.transcript', 1001, { speaker: 'user', text: 'late' })); // arrives late
    let d = await detail(a);
    expect(d.call.status).toBe('ended');
    expect(d.call.duration_s).toBeCloseTo(60);

    const b = newRoom();
    await post({ ...ev(b, 1, 'call.ringing', 2000), data: { direction: 'outbound', to: '+15551112222' } });
    await post({ ...ev(b, 2, 'call.failed', 2005), data: { direction: 'outbound', sip_status: '486' } });
    await post({ ...ev(b, 3, 'call.ended', 2006), data: { direction: 'outbound' } });
    d = await detail(b);
    expect(d.call).toMatchObject({ status: 'failed', direction: 'outbound' });
  });
});

describe('GET /v1/calls', () => {
  it('computes answer_time_ms from call.answered ts to the greeting', async () => {
    const room = newRoom();
    await post(ev(room, 1, 'call.answered', 1000.5));
    await post(ev(room, 8, 'call.transcript', 1003, { speaker: 'assistant', text: 'Hello!' }));
    await post(ev(room, 9, 'call.turn_latency', 1003, { started_speaking_at: 1001.75 })); // greeting: no e2e_latency
    const d = await detail(room);
    expect(d.answer_time_ms).toBe(1250);
    expect(d.turns[0].e2e_latency).toBeNull();
  });

  it('answer_time_ms is null without a greeting', async () => {
    const room = newRoom();
    await post(ev(room, 1, 'call.answered', 1000));
    expect((await detail(room)).answer_time_ms).toBeNull();
  });

  it('lists calls newest first and 404s an unknown room', async () => {
    const older = newRoom();
    const newer = newRoom();
    await post(ev(older, 1, 'call.answered', 5000));
    await post(ev(newer, 1, 'call.answered', 6000));
    const { calls } = await (await get('/v1/calls')).json() as any;
    expect(calls.findIndex((c: any) => c.room === newer)).toBeLessThan(calls.findIndex((c: any) => c.room === older));
    expect((await get('/v1/calls/does-not-exist')).status).toBe(404);
  });
});
