import asyncio, os, time, logging
import httpx
import json

log = logging.getLogger("events")
_client = httpx.AsyncClient(
    base_url=os.environ.get("CONTROL_PLANE_URL", "http://localhost:8787"),
    headers={"Authorization": f"Bearer {os.environ['INTERNAL_TOKEN']}"},
    timeout=3.0,
)

async def _post(event: dict) -> None:
    try:
        await _client.post("/internal/events", json=event)
    except Exception as e:  # never raise into the voice pipeline
        log.warning("event post failed: %s", e)

def emit(type_: str, room: str, **data) -> None:
    # never raise into the voice pipeline (non-JSON data, no running loop, etc.)
    try:
        safe = json.loads(json.dumps(data, default=str))
        asyncio.create_task(_post({"type": type_, "room": room, "ts": time.time(), "data": safe}))
    except Exception as e:
        log.warning("event emit failed for %s: %s", type_, e)