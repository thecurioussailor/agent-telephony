-- 001_init: numbers, threads, events, calls (Phase 2a)

create table numbers (
  id text primary key,                 -- num_...
  e164 text not null unique,
  provider text not null,              -- twilio | telnyx | livekit
  provider_ref text not null,          -- PN sid / number id
  capabilities text[] not null default '{voice,sms}',
  owner_label text,
  created_at timestamptz not null default now()
);

create table threads (
  id text primary key,                 -- thr_...
  number_id text not null references numbers(id),
  counterparty text not null,          -- +E164 or whatsapp:+E164
  channel text not null,               -- sms | whatsapp | voice
  last_event_at timestamptz,
  unique (number_id, counterparty, channel)
);

create table events (
  id text primary key,                 -- evt_ ULID = outbound idempotency key
  type text not null,
  thread_id text references threads(id),
  number_id text references numbers(id),
  direction text,
  payload jsonb not null,
  provider text not null,
  provider_ref text not null,          -- MessageSid, Telnyx id, '<room>:<seq>' for voice
  occurred_at timestamptz not null,
  room text,                           -- voice only
  seq int,                             -- voice only: per-room order, set by the worker
  unique (provider, provider_ref, type) -- duplicate callbacks / retried POSTs die here
);
create index on events (thread_id, occurred_at);
create index on events (room, seq) where room is not null; -- call timelines: order by seq

create table calls (
  id text primary key,                 -- call_...
  room text not null unique,
  number_id text references numbers(id),
  thread_id text references threads(id),
  direction text not null,
  status text not null,                -- ringing|answered|ended|failed
  started_at timestamptz default now(),
  ended_at timestamptz
);
create index on calls (started_at desc);
