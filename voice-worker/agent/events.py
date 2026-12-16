import asyncio, os, time, logging
from collections import defaultdict
import httpx
import json
from dotenv import load_dotenv

# load the repo .env before reading INTERNAL_TOKEN below (this module is imported before main.py's load_dotenv)
load_dotenv()

log = logging.getLogger("events")
_client = httpx.AsyncClient(
    base_url=os.environ.get("CONTROL_PLANE_URL", "http://localhost:8787"),
    headers={"Authorization": f"Bearer {os.environ['INTERNAL_TOKEN']}"},
    timeout=3.0,
)
# per-room event sequence (1, 2, 3, ...); the control plane dedupes on room + seq
_seq: defaultdict[str, int] = defaultdict(int)

async def _post(event: dict) -> None:
    try:
        await _client.post("/internal/events", json=event)
    except Exception as e:  # never raise into the voice pipeline
        log.warning("event post failed: %s", e)

def emit(type_: str, room: str, **data) -> None:
    # never raise into the voice pipeline (non-JSON data, no running loop, etc.)
    try:
        safe = json.loads(json.dumps(data, default=str))
        _seq[room] += 1
        asyncio.create_task(_post({"type": type_, "room": room, "seq": _seq[room], "ts": time.time(), "data": safe}))
    except Exception as e:
        log.warning("event emit failed for %s: %s", type_, e)
