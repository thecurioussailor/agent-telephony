import { Hono } from 'hono';
import type { Db } from '../db.js';

type Row = { seq: number; type: string; payload: { ts: number; data: Record<string, any> } };

export type Turn = {
  seq: number;
  speaker: string;
  text: string;
  interrupted: boolean;
  e2e_latency: number | null; // seconds; assistant turns only, null for the greeting
};

// "\n" from poems/lists -> spaces, so transcripts read as one line
export const normalizeText = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Build the call timeline from events already sorted by seq. */
export function buildTimeline(rows: Row[]) {
  const bySeq = new Map(rows.map((r) => [r.seq, r]));

  // The worker emits a turn's transcript and then its latency back to back, so latency.seq = transcript.seq + 1.
  const turns: Turn[] = rows
    .filter((r) => r.type === 'call.transcript')
    .map((r) => {
      const d = r.payload.data;
      const next = bySeq.get(r.seq + 1);
      const lat = d.speaker === 'assistant' && next?.type === 'call.turn_latency' ? next.payload.data : undefined;
      return {
        seq: r.seq,
        speaker: String(d.speaker ?? ''),
        text: normalizeText(String(d.text ?? '')),
        interrupted: d.interrupted === true,
        e2e_latency: typeof lat?.e2e_latency === 'number' ? lat.e2e_latency : null,
      };
    });

  // Answer time = call.answered ts -> greeting's started_speaking_at (first agent turn after answering).
  const answered = rows.find((r) => r.type === 'call.answered');
  const greeting = answered && rows.find(
    (r) => r.type === 'call.turn_latency' && r.seq > answered.seq && typeof r.payload.data.started_speaking_at === 'number',
  );
  const answer_time_ms = answered && greeting
    ? Math.round((greeting.payload.data.started_speaking_at - answered.payload.ts) * 1000)
    : null;

  const events = rows.map((r) => ({ seq: r.seq, type: r.type, ts: r.payload.ts, data: r.payload.data }));
  return { answer_time_ms, turns, events };
}

const CALL_COLUMNS = `room, direction, status, started_at, ended_at,
  extract(epoch from (ended_at - started_at))::float8 as duration_s`;

export function callRoutes(deps: { db: Db }) {
  const r = new Hono();

  r.get('/calls', async (c) => {
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200);
    const { rows } = await deps.db.query(
      `select ${CALL_COLUMNS} from calls order by started_at desc nulls last limit $1`, [limit]);
    return c.json({ calls: rows });
  });

  r.get('/calls/:room', async (c) => {
    const room = c.req.param('room');
    const { rows: [call] } = await deps.db.query(`select ${CALL_COLUMNS} from calls where room = $1`, [room]);
    if (!call) return c.json({ error: 'not found' }, 404);
    // order by seq, never by occurred_at or insert order: events arrive out of order
    const { rows } = await deps.db.query(
      `select seq, type, payload from events where room = $1 order by seq`, [room]);
    return c.json({ call, ...buildTimeline(rows as Row[]) });
  });

  return r;
}
