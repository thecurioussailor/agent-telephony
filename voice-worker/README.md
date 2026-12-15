# voice-worker

LiveKit Agents (Python) worker that answers and places phone calls.

```
caller ⇄ Twilio Elastic SIP trunk ⇄ LiveKit SIP ⇄ room ⇄ this worker (agent "agentphone")
                                                        STT deepgram/nova-3 → LLM openai/gpt-4.1-mini → TTS cartesia/sonic-3
```

The worker posts call events (`call.answered`, `call.transcript`, `call.turn_latency`,
`call.metrics`, `call.ended`, `call.failed`) to `$AGENTPHONE_API_URL/internal/events`.

## Run

Env comes from the repo-root `.env` (see `.env.example`).

```bash
cd voice-worker
uv sync
INTERNAL_TOKEN=dev uv run python -m agent.main console   # talk to it in the terminal, no phone
INTERNAL_TOKEN=dev uv run python -m agent.main dev       # register with LiveKit Cloud for real calls
```

`INTERNAL_TOKEN` is passed inline because `agent/events.py` reads it before `load_dotenv()` runs.

The worker only joins rooms it is explicitly dispatched to (`agent_name="agentphone"`),
so it must be running in `dev` mode before a call comes in.

## Calls

**Inbound:** call the Twilio number. The dispatch rule creates a room `call-_<caller>_<random>`
and dispatches `agentphone`; the agent greets the caller.

**Outbound:** dispatch with `phone_number` in the metadata:

```bash
lk dispatch create --new-room --agent-name agentphone \
  --metadata '{"phone_number": "+15551234567", "owner": "Ashu", "goal": "Confirm the Friday 3pm meeting"}'
```

| Metadata key   | Meaning                                            |
|----------------|----------------------------------------------------|
| `phone_number` | Number to dial (E.164). Its presence makes the call outbound. |
| `owner`        | Who the agent works for (used in the prompt).      |
| `goal`         | What the outbound call should accomplish.          |
| `context`      | Optional extra context, e.g. an SMS thread.        |

## Telephony setup (one-time, lives in the cloud dashboards)

**Twilio**
- Number: +1 219 516 6462
- Elastic SIP trunk `agentphone`
  - Termination (outbound) URI: `agentphone-ashu.pstn.twilio.com`, with a credential list (`TWILIO_SIP_USER` / `TWILIO_SIP_PASS`)
  - Origination (inbound) URI: `sip:ypctkr8ucxe.sip.livekit.cloud`
  - The number is attached to the trunk
- Voice geo permissions: enable each destination country you call.

**LiveKit** (project `agent-telephony`)

```bash
# outbound trunk → put the returned ST_ id in LIVEKIT_SIP_OUTBOUND_TRUNK_ID
lk sip outbound create --name twilio-out \
  --address agentphone-ashu.pstn.twilio.com --numbers +12195166462 \
  --auth-user "$TWILIO_SIP_USER" --auth-pass "$TWILIO_SIP_PASS"

# inbound trunk + dispatch rule (put the inbound ST_ id into sip/dispatch-inbound.json)
lk sip inbound create --name twilio-in --numbers +12195166462
lk sip dispatch create sip/dispatch-inbound.json
```

Current IDs: outbound trunk `ST_X4mLAoonMJqA`, inbound trunk `ST_utZzqXHTHqXc`,
dispatch rule `SDR_EcgMSqqvLQYH`.
