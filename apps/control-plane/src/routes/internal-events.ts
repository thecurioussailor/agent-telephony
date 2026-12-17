import { Hono } from 'hono';
import { ulid } from 'ulid';
import { z } from 'zod';
import type { Db } from '../db.js';

const Direction = z.enum(['inbound', 'outbound']);

export const WorkerEvent = z.looseObject({
  type: z.enum([
    'call.ringing', 'call.answered', 'call.failed', 'call.transcript',
    'call.turn_latency', 'call.metrics', 'call.ended',
  ]),
  room: z.string().min(1).max(256),
  seq: z.number().int().positive(),
  ts: z.number().positive(),                       // Unix seconds (float)
  direction: Direction.optional(),                 // the worker puts it in data.direction; accept either
  data: z.looseObject({ direction: Direction.optional() }).default({}),
});
export type WorkerEvent = z.infer<typeof WorkerEvent>;

// Event -> status it implies for its call. Talking implies the call was answered.
const STATUS: Record<string, string> = {
  'call.ringing': 'ringing', 'call.answered': 'answered', 'call.failed': 'failed', 'call.ended': 'ended',
  'call.transcript': 'answered', 'call.turn_latency': 'answered', 'call.metrics': 'answered',
};
// status only moves forward; a late event never moves a call backwards. failed and ended are both final.
const RANK = (s: string) => `(case ${s} when 'ringing' then 1 when 'answered' then 2 else 3 end)`;

// One round trip: store the event (deduped on provider_ref = room:seq) and upsert its call row.
const INSERT_SQL = `
with ev as (
  insert into events (id, type, direction, payload, provider, provider_ref, occurred_at, room, seq)
  values ($1, $2, $3::text, $4::jsonb, 'livekit', $10, to_timestamp($7::float8), $5, $6::int)
  on conflict (provider, provider_ref, type) do nothing
  returning id
)
insert into calls (id, room, direction, status, started_at, ended_at)
select $8, $5, $3::text, $9, to_timestamp($7::float8),
       case when $2 = 'call.ended' then to_timestamp($7::float8) end
where $3::text is not null
on conflict (room) do update set
  status     = case when ${RANK('excluded.status')} > ${RANK('calls.status')} then excluded.status else calls.status end,
  started_at = least(calls.started_at, excluded.started_at),
  ended_at   = coalesce(calls.ended_at, excluded.ended_at)`;

export function internalEventRoutes(deps: { db: Db; storeRawMetrics: boolean }) {
  const r = new Hono();

  r.post('/events', async (c) => {
    const body = await c.req.json().catch(() => undefined);
    const parsed = WorkerEvent.safeParse(body);
    if (!parsed.success) return c.json({ error: 'invalid event', issues: parsed.error.issues }, 400);
    const e = parsed.data;

    if (e.type === 'call.metrics' && !deps.storeRawMetrics) return c.body(null, 204);

    const direction = e.direction ?? e.data.direction ?? null;
    try {
      await deps.db.query(INSERT_SQL, [
        `evt_${ulid()}`, e.type, direction, JSON.stringify(e), e.room, e.seq, e.ts,
        `call_${ulid()}`, STATUS[e.type], `${e.room}:${e.seq}`,
      ]);
    } catch (err) {
      console.error('internal/events insert failed', { room: e.room, seq: e.seq, type: e.type, err: (err as Error).message });
      return c.json({ error: 'storage unavailable' }, 503);
    }
    return c.body(null, 204); // new or duplicate: same answer
  });

  return r;
}
