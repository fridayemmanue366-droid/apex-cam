"""Realz Two Server V2/V3 bridge endpoints — see app/engines/cloud_feed.py."""
from __future__ import annotations

import asyncio

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel

from app.core.logging import get_logger
from app.engines.cloud_feed import cloud_feed

log = get_logger(__name__)
router = APIRouter(prefix="/cloud-feed", tags=["cloud-feed"])


class Start(BaseModel):
    model: str


@router.post("/start")
def start(s: Start) -> dict:
    """Turn the bridge on: camera on, virtual camera on, Lucy and local swap off."""
    if s.model not in ("v2", "v3"):
        raise HTTPException(400, "model must be v2 or v3")
    from app.engines.pro_engine import lucy_pro
    if lucy_pro.ready:
        lucy_pro.stop_cloud()            # never two cloud engines at once
    try:
        from app.api.routes.face import deactivate_local
        deactivate_local()
    except Exception:
        log.exception("cloud feed: could not deactivate local swap")
    from app.core.pipeline import pipeline
    if not pipeline.stats().running:
        pipeline.start()
    pipeline.enable_vcam()
    cloud_feed.start(s.model)
    return cloud_feed.status()


@router.post("/stop")
def stop() -> dict:
    cloud_feed.stop()
    return cloud_feed.status()


@router.get("")
def status() -> dict:
    return cloud_feed.status()


@router.websocket("/ws")
async def ws(sock: WebSocket) -> None:
    """Both directions on one socket: we send camera JPEGs (binary) to the window
    at ~25 fps; the window sends the provider's output frames back (binary JPEG)."""
    await sock.accept()
    last_sent = 0.0

    async def sender() -> None:
        nonlocal last_sent
        while True:
            jpeg, at = cloud_feed.camera_jpeg()
            if cloud_feed.active and jpeg and at > last_sent:
                last_sent = at
                await sock.send_bytes(jpeg)
            await asyncio.sleep(1 / 20)   # matches cloud_feed.MAX_SEND_FPS

    task = asyncio.create_task(sender())
    try:
        while True:
            msg = await sock.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            data = msg.get("bytes")
            if data:
                cloud_feed.push_output(data)
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        log.debug("cloud feed ws closed: %s", exc)
    finally:
        task.cancel()
