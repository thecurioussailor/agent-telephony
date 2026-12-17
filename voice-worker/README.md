# voice-worker

LiveKit Agents (Python) worker that answers and places phone calls.

```
caller ⇄ Twilio Elastic SIP trunk ⇄ LiveKit SIP ⇄ room ⇄ this worker (agent "agentphone")
                                                        STT deepgram/nova-3 → LLM openai/gpt-4.1-mini → TTS cartesia/sonic-3
```

The worker posts call events (`call.ringing`, `call.answered`, `call.failed`, `call.transcript`,
`call.turn_latency`, `call.metrics`, `call.ended`) to `$CONTROL_PLANE_URL/internal/events`
(default `http://localhost:8787`), with `Authorization: Bearer $INTERNAL_TOKEN`.
Each event is `{type, room, seq, ts, data}`. `seq` starts at 1 and increments per room, so dedupe on
`room + seq`. Call events carry `data.direction` (`inbound` | `outbound`). Raw `call.metrics` events do not.

## Run

Env comes from the repo-root `.env` (see `.env.example`).

```bash
cd voice-worker
uv sync
uv run python -m agent.main console                      # talk to it in the terminal, no phone
lk agent dev --deployment production agent/main.py      # take real phone calls, hot reload
```

`INTERNAL_TOKEN` must be set in `.env`. `agent/events.py` loads `.env` itself before reading it.

The worker only joins rooms it is explicitly dispatched to (`agent_name="agentphone"`),
so it must be running before a call comes in.

**Why `--deployment production`:** `lk agent dev` registers under a random `dev-…` deployment by
default. The SIP dispatch rule and `lk dispatch create` name no deployment, so they go to the
production deployment and would never reach a `dev-…` worker. Two cautions:
- Once a worker is deployed to LiveKit Cloud, a local `--deployment production` worker competes
  with it for real calls. Drop the flag then, and test through the Agent Console link that
  `lk agent dev` prints.
- Hot reload restarts the worker when a file changes, which drops any call in progress.

`uv run python -m agent.main dev` still works on livekit-agents 1.9.2. LiveKit has deprecated it
in favour of `lk agent dev`, and it has no hot reload.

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

## Security

### Inbound trunk lockdown (not applied yet)

The inbound trunk `ST_utZzqXHTHqXc` has no `allowed_addresses`, so LiveKit accepts INVITEs
for +12195166462 from any source IP. Restrict it to Twilio's Elastic SIP Trunking signaling
gateways.

Source: https://www.twilio.com/docs/sip-trunking/ip-addresses ("Regional signaling IP gateways",
page last modified 2026-03-09).

Our trunk's origination URI does not pin an `edge`, so it uses Twilio's default US1 region:
North America Virginia (54.172.60.0/30), which fails over to North America Oregon (54.244.51.0/30).
`lk sip inbound update` has no flag for allowed addresses, so the change goes in as an
`UpdateSIPInboundTrunkRequest` on stdin:

```bash
lk sip inbound update --id ST_utZzqXHTHqXc - <<'EOF'
{
  "sip_trunk_id": "ST_utZzqXHTHqXc",
  "update": {
    "allowed_addresses": {
      "set": ["54.172.60.0/30", "54.244.51.0/30"]
    }
  }
}
EOF
```

**Caveat:** Twilio's page says it does not guarantee the edge location unless you set `edge`.
It also says your infrastructure "should be prepared to accept signaling traffic from any of
these IP addresses at all times". If US-only rejects real calls, allow all eight regional ranges:

```json
"set": ["54.172.60.0/30", "54.244.51.0/30", "54.171.127.192/30", "35.156.191.128/30",
        "54.65.63.192/30", "54.169.127.128/30", "54.252.254.64/30", "177.71.206.192/30"]
```

After applying, place a test call to the number, then check with `lk sip inbound list`. To undo,
send the same request with `"set": []`.
