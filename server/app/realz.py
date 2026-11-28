"""Realz Two Server V2 (Vidu S2-Editing) and V3 (Xmax X2.1) — session broker.

The provider keys live HERE (env APEXCAM_VIDU_KEY / APEXCAM_XMAX_KEY), never in
the app. For each GO LIVE the server creates a short-lived, single-session
credential and hands only that to the customer's app, exactly like the fal JWT
for V1 (Lucy). Billing reuses the same /studio/live/tick meter as V1, at each
model's own rate (pricing.mode_rate("rz_v2"/"rz_v3")).

Protocol notes: Cam/docs/realtime-providers-research.md.
"""
from __future__ import annotations

import json
import math
import os
import urllib.error
import urllib.request

XMAX_BASE = os.environ.get("APEXCAM_XMAX_BASE", "https://api.xmax.ai/open/api/v1")
VIDU_BASE = os.environ.get("APEXCAM_VIDU_BASE", "https://api.vidu.com")
SESSION_MAX_S = 3600            # one GO LIVE never runs longer than an hour


def _key(name: str) -> str:
    return os.environ.get(name, "").strip()


def configured(model: str) -> bool:
    return bool(_key("APEXCAM_VIDU_KEY" if model == "v2" else "APEXCAM_XMAX_KEY"))


def _call(url: str, method: str, headers: dict, body: dict | None = None, timeout: int = 30) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Content-Type": "application/json", **headers})
    try:
        return json.loads(urllib.request.urlopen(req, timeout=timeout).read().decode() or "{}")
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"HTTP {e.code}: {e.read().decode()[:300]}") from None


def start_v3(affordable_seconds: float) -> dict:
    """Xmax: a temporary key (tk-…) capped to what the customer can pay for, valid
    for one session. The customer's app uses it with @xmaxai/web-sdk."""
    secs = max(10, min(SESSION_MAX_S, int(affordable_seconds)))
    r = _call(f"{XMAX_BASE}/temporary-api-key", "POST", {"X-Api-Key": _key("APEXCAM_XMAX_KEY")},
              {"expireSeconds": SESSION_MAX_S,
               # Points cap = our own safety net on Xmax's side too: even if our
               # meter failed, this key can't burn more than the customer's credit.
               "pointsLimit": int(math.ceil(secs * 1.1)) + 5,
               "temporaryApiKeySessionLimit": 1})
    if not r.get("success"):
        raise RuntimeError(f"Xmax refused: {r.get('message') or r}")
    d = r["data"]
    return {"temporary_api_key": d["temporaryApiKey"], "model": "x2_1", "environment": "global",
            "expires": d.get("expireTimestamp"), "provider_ref": d.get("uid")}


def start_v2(reference_data_uri: str, affordable_seconds: float, resolution: str = "720p") -> dict:
    """Vidu: create the live (subject replacement from the reference photo). Billing
    on Vidu's side only starts when the app's WebSocket gets conn_init_ack."""
    secs = max(10, min(SESSION_MAX_S, int(affordable_seconds)))
    r = _call(f"{VIDU_BASE}/live/s_editing/realtime", "POST",
              {"Authorization": _key("APEXCAM_VIDU_KEY")},
              {"image_url": reference_data_uri, "editing_type": "subject_replacement",
               "resolution": resolution, "live_duration": secs}, timeout=45)
    live = r.get("live") or {}
    if not live.get("id") or not r.get("client_secret"):
        raise RuntimeError(f"Vidu refused: {str(r)[:300]}")
    return {"live_id": str(live["id"]), "client_secret": r["client_secret"], "rtc": r.get("rtc") or {},
            "render_uid": r.get("render_uid"),
            "ws_url": VIDU_BASE.replace("https://", "wss://") + "/live/ws/live/connect",
            "provider_ref": str(live["id"])}
