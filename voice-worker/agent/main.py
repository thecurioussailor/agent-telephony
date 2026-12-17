import asyncio, json, logging, os
from dotenv import load_dotenv
from livekit import api
from livekit.agents import (
    Agent, AgentServer, AgentSession, JobContext, RunContext,
    TurnHandlingOptions, cli, function_tool, get_job_context, inference,
)
from agent.events import emit

load_dotenv()
log = logging.getLogger("agentphone")
OUTBOUND_TRUNK_ID = os.environ["LIVEKIT_SIP_OUTBOUND_TRUNK_ID"]

BASE_PROMPT = (
    "You are the phone agent for {owner}. You are on a live phone call. "
    "Speak in short sentences, one question at a time, no lists or markdown. "
    "If the caller interrupts, stop and listen. "
    "Before ending a call, say a short goodbye, then use end_call."
)


class PhoneAgent(Agent):
    def __init__(self, instructions: str) -> None:
        super().__init__(instructions=instructions)

    @function_tool
    async def end_call(self, ctx: RunContext) -> str:
        """End the call once the caller has confirmed or said goodbye."""
        await ctx.wait_for_playout()  # let the goodbye finish playing
        # The model sometimes calls end_call without speaking first ("hang up" -> instant hangup).
        # Its spoken text for this turn is already in chat_items once wait_for_playout returns.
        spoke = any(
            getattr(i, "type", None) == "message" and i.role == "assistant" and i.text_content
            for i in ctx.speech_handle.chat_items
        )
        if not spoke:
            try:
                bye = ctx.session.say("Okay, goodbye!", allow_interruptions=False)
                await asyncio.wait_for(bye.wait_for_playout(), timeout=5)
            except Exception as e:  # caller already gone, etc.: hang up anyway
                log.warning("goodbye before end_call failed: %s", e)
        job = get_job_context()
        await job.api.room.delete_room(api.DeleteRoomRequest(room=job.room.name))
        return "call ended"


server = AgentServer()


@server.rtc_session(agent_name="agentphone")  # explicit dispatch only
async def entrypoint(ctx: JobContext):
    room = ctx.room.name
    meta = json.loads(ctx.job.metadata or "{}")
    outbound = "phone_number" in meta
    direction = "outbound" if outbound else "inbound"

    instructions = BASE_PROMPT.format(owner=meta.get("owner", "the user"))
    if meta.get("context"):
        instructions += "\n\nContext for this call (from the SMS thread):\n" + meta["context"]
    if meta.get("goal"):
        instructions += (
            "\n\nYou placed this call. Your goal: " + meta["goal"]
            + "\nWork toward it directly. Never say 'thanks for calling'. "
            "When the goal is done, say goodbye and use end_call."
        )

    session = AgentSession(
        vad=inference.VAD(),
        stt=inference.STT("deepgram/nova-3", language="en"),
        llm=inference.LLM("openai/gpt-4.1-mini"),
        tts=inference.TTS("cartesia/sonic-3", voice=os.environ.get("TTS_VOICE", "9626c31c-bec5-4cca-baa8-f8ba9e84c8bc")),
        turn_handling=TurnHandlingOptions(
            turn_detection=inference.TurnDetector(),
            endpointing={"mode": "dynamic", "min_delay": 0.3, "max_delay": 1.2},
            interruption={"mode": "adaptive", "min_duration": 0.5, "resume_false_interruption": True},
        ),
    )

    # live transcript: one event per finalized turn, both speakers
    @session.on("conversation_item_added")
    def _on_item(ev):
        item = ev.item
        if getattr(item, "type", None) != "message":
            return
        text = item.text_content
        if text:
            emit("call.transcript", room, direction=direction, speaker=item.role, text=text, interrupted=getattr(ev.item, "interrupted", False))
        # per-turn latency (ChatMessage.metrics, a MetricsReport TypedDict in livekit-agents 1.9)
        metrics = getattr(item, "metrics", None)
        if item.role == "assistant" and metrics:
            emit("call.turn_latency", room, direction=direction, **{k: v for k, v in metrics.items() if isinstance(v, (int, float))})

    # latency: TTFT (LLM), TTFB (TTS), end-of-utterance delay
    @session.on("metrics_collected")
    def _on_metrics(ev):
        m = ev.metrics
        emit("call.metrics", room, kind=type(m).__name__, **{k: v for k, v in m.model_dump().items() if isinstance(v, (int, float, str))})

    async def _on_shutdown() -> None:
        emit("call.ended", room, direction=direction)

    ctx.add_shutdown_callback(_on_shutdown)

    # start the session first so no early caller audio is lost
    await session.start(agent=PhoneAgent(instructions), room=ctx.room)

    if outbound:
        to = meta["phone_number"]
        emit("call.ringing", room, to=to, direction=direction)
        try:
            await ctx.api.sip.create_sip_participant(api.CreateSIPParticipantRequest(
                room_name=room,
                sip_trunk_id=OUTBOUND_TRUNK_ID,
                sip_call_to=to,
                participant_identity=f"pstn-{to}",
                wait_until_answered=True,
            ))
        except api.TwirpError as e:
            emit("call.failed", room, to=to, direction=direction, sip_status=e.metadata.get("sip_status_code"), reason=e.message)
            ctx.shutdown()
            return
        emit("call.answered", room, to=to, direction=direction)
        await session.generate_reply(instructions=(
            "You just called them and they answered. Say who you are calling for "
            "(use the context if there is any), then pursue your goal."
        ))
    else:
        caller = await ctx.wait_for_participant()
        emit("call.answered", room, direction=direction,
             from_=caller.attributes.get("sip.phoneNumber"),
             to=caller.attributes.get("sip.trunkPhoneNumber"))
        await session.generate_reply(instructions="Answer the phone warmly and ask how you can help.")


if __name__ == "__main__":
    cli.run_app(server)