"""Server-side Decart studio — every call is authenticated and metered against
the user's server credits. The Decart key stays on the server.

Modes:
  photo         POST /studio/photo/start      (job) -> GET /studio/photo/{id}[/content]
  video/restyle POST /studio/video/start      (job) -> GET /studio/job/{id}[/content]
  live cam      POST /studio/live/start       -> LiveKit room the client joins direct
                POST /studio/live/prompt, POST /studio/live/stop
Live is metered by a background task that debits 1 wallet-sec/sec and cuts the
session the moment credit runs out — so a customer can never exceed what they paid.

Photo is a JOB, not a plain synchronous POST, even though Decart's own image
endpoint has no async variant to delegate to (video/restyle do). A real photo
can take Decart 30–90+ seconds, and holding one client HTTP connection open
that whole time behind Render's reverse proxy is fragile — a dropped
connection loses nothing here (the job keeps running server-side; the client
just polls the same job id again), and it stops one slow generation from
blocking FastAPI's event loop for every other request in flight.
"""
from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import Response

from app import db, decart, fal_image, fal_lucy, fal_voice_note, pricing
from app.deps import current_user

router = APIRouter(prefix="/studio", tags=["studio"])


def _require_not_paused(uid: int) -> None:
    """Owner kill switch (admin panel) for every fal-backed action -- see
    pricing.cloud_paused(). Checked at the top of every route that would
    actually spend real fal cost, so nothing can trigger one while paused.
    Accounts in cloud_paused_bypass_emails() (admin-panel editable) get
    through anyway -- lets the owner test a fix live on their own account
    without reopening the block to every customer."""
    if _paused_for(uid):
        raise HTTPException(503, pricing.cloud_paused_message())


def _paused_for(uid: int | None) -> bool:
    """Is the kill switch on FOR THIS CALLER (None = not signed in)?"""
    if not pricing.cloud_paused():
        return False
    u = db.get_user(uid) if uid is not None else None
    email = (u["email"] if u else "").lower()
    return email not in pricing.cloud_paused_bypass_emails()

# Which realtime engine /live/start hands out. Must match the customer app's
# default (backend/app/engines/pro_engine.py) or a customer gets credentials
# for a provider their local app isn't configured to use.
LIVE_PROVIDER = os.environ.get("APEXCAM_PRO_PROVIDER", "fal").strip().lower()
# Which engine Lucy Image runs on. "fal" (Nano Banana 2 — better instruction-
# following and identity-preserving face swap) is the default; "decart" stays
# a one-env-var rollback if fal ever needs to be pulled.
IMAGE_PROVIDER = os.environ.get("APEXCAM_IMAGE_PROVIDER", "fal").strip().lower()

# job_id -> user_id (so only the owner can fetch a result)
_jobs: dict[str, int] = {}
# session_id -> {uid, provider, stop, ...provider-specific state}
_live: dict[str, dict] = {}

# Photo jobs live on the SAME persistent disk as the database (db.DB_PATH),
# not in memory — a job started right before a deploy/restart (which happens
# routinely: every push redeploys the service) would otherwise vanish mid-air,
# surfacing as a 404 "Not found" to a client that's still polling the id it
# was given. Unlike video/restyle, Decart itself has no async job store to
# fall back to for a photo edit, so WE are the only place the result exists —
# it has to survive a restart on our own.
PHOTO_DIR = db.DB_PATH.parent / "photo_jobs"
PHOTO_JOB_TTL_S = 15 * 60      # an unfetched result older than this is dropped
PHOTO_STUCK_S = 4 * 60         # a "processing" job stuck this long self-heals to "error"


def _photo_meta_path(job_id: str) -> Path:
    return PHOTO_DIR / f"{job_id}.json"


def _photo_data_path(job_id: str) -> Path:
    return PHOTO_DIR / f"{job_id}.png"


def _write_photo_meta(job_id: str, uid: int, status: str, cost: float) -> None:
    PHOTO_DIR.mkdir(parents=True, exist_ok=True)
    _photo_meta_path(job_id).write_text(json.dumps(
        {"uid": uid, "status": status, "cost": cost, "created": time.time()}))


def _read_photo_meta(job_id: str) -> dict | None:
    try:
        return json.loads(_photo_meta_path(job_id).read_text())
    except Exception:
        return None


def _drop_photo_job(job_id: str) -> None:
    _photo_meta_path(job_id).unlink(missing_ok=True)
    _photo_data_path(job_id).unlink(missing_ok=True)


def _drop_stale_photo_jobs() -> None:
    if not PHOTO_DIR.exists():
        return
    now = time.time()
    for p in PHOTO_DIR.glob("*.json"):
        meta = None
        try:
            meta = json.loads(p.read_text())
        except Exception:
            pass
        if not meta or now - meta.get("created", 0) > PHOTO_JOB_TTL_S:
            _drop_photo_job(p.stem)


@router.get("/pricing")
def studio_pricing(authorization: str = Header(default="")) -> dict:
    """Live per-second sell rate for every metered mode — the client reads
    THIS instead of hardcoding a ratio to the live rate (video/restyle each
    have their own independent, admin-tunable margin now, not a fixed
    multiple of live's).

    `cloud_paused` is per caller: a bypass-list account (signed in — the app
    sends its token here) sees False, or its own app kept showing the pause
    lightbox and banner even though the server would let it through."""
    try:
        uid = current_user(authorization) if authorization else None
    except HTTPException:
        uid = None
    return {
        "currency": pricing.currency(),
        "live_usd_per_sec": pricing.mode_sell_usd_per_sec("live"),
        "video_usd_per_sec": pricing.mode_sell_usd_per_sec("video"),
        "restyle_usd_per_sec": pricing.mode_sell_usd_per_sec("restyle"),
        "cloud_voice_usd_per_sec": pricing.mode_sell_usd_per_sec("cloud_voice"),
        # Realz Two Server V2 (Vidu) / V3 (Xmax): own per-second price, and the
        # wallet-seconds each real second burns (V1 = live = 1.0).
        "rz_v2_usd_per_sec": pricing.mode_sell_usd_per_sec("rz_v2"),
        "rz_v3_usd_per_sec": pricing.mode_sell_usd_per_sec("rz_v3"),
        "rz_v2_rate": pricing.mode_rate("rz_v2"),
        "rz_v3_rate": pricing.mode_rate("rz_v3"),
        # Live/Image/Voice Note only -- Video/Restyle run on Decart, unaffected.
        "cloud_paused": _paused_for(uid),
        "cloud_paused_message": pricing.cloud_paused_message(),
        # V1 (Lucy on fal) end date -- the app shows "available until ..." and
        # greys V1 out once retired.
        "v1_end_date": pricing.v1_end_date(),
        "v1_retired": pricing.v1_retired(),
    }


@router.get("/image/pricing")
def image_pricing() -> dict:
    """What Lucy Image currently costs, in CREDITS — the customer-facing unit.
    The client shows "N credit(s)", never a raw $/₦ amount; the dollar/NGN
    values here are for the admin panel's own display, not the playground."""
    return {
        "credits": pricing.IMAGE_CREDITS,
        "currency": pricing.currency(),
        "usd": pricing.image_sell_usd(),
        "charge": pricing.image_charge_amount(),
    }


# --- Photo (Lucy Image) ---------------------------------------------------
@router.post("/photo/start")
async def photo_start(file: UploadFile, reference: UploadFile | None = File(None),
                      prompt: str = Form(""), face_swap: bool = Form(False),
                      uid: int = Depends(current_user)) -> dict:
    _require_not_paused(uid)
    # Recomputed on every call, never cached — reflects the owner's current
    # credit price from the admin panel immediately, no redeploy needed.
    cost = pricing.image_cost_wallet_seconds()
    if not db.spend(uid, cost, "image"):
        raise HTTPException(402, "Not enough credit — top up first")
    img = await file.read()
    ref = await reference.read() if reference else None
    _drop_stale_photo_jobs()
    jid = uuid.uuid4().hex
    _write_photo_meta(jid, uid, "processing", cost)

    async def run() -> None:
        try:
            # No prompt filtering/limiting here on purpose — the whole point of
            # Lucy Image is natural-language editing ("swap this face", "make
            # them hold X"); the provider's own model is what interprets it.
            # Runs off the event loop thread — both providers' clients here are
            # synchronous, and this can take well over a minute for a big photo.
            engine = fal_image if IMAGE_PROVIDER == "fal" else decart
            out = await asyncio.to_thread(engine.generate_photo, img, prompt or None,
                                          ref if (ref or face_swap) else None)
            _photo_data_path(jid).write_bytes(out)
            _write_photo_meta(jid, uid, "done", cost)
        except Exception:
            db.refund(uid, cost, "image failed")
            _write_photo_meta(jid, uid, "error", cost)

    asyncio.create_task(run())
    return {"job_id": jid}


@router.get("/photo/{job_id}")
def photo_status(job_id: str, uid: int = Depends(current_user)) -> dict:
    meta = _read_photo_meta(job_id)
    if not meta or meta["uid"] != uid:
        raise HTTPException(404, "Not found")
    # Self-heal: the ONLY way a job can stay "processing" forever is if the
    # server restarted mid-generation (a deploy lands while Decart is still
    # working) — the in-flight asyncio task is gone with it. Refund rather
    # than leave the customer's credit stuck on a job that will never finish.
    if meta["status"] == "processing" and time.time() - meta["created"] > PHOTO_STUCK_S:
        db.refund(uid, meta["cost"], "image job lost in a restart")
        meta["status"] = "error"
        _write_photo_meta(job_id, uid, "error", meta["cost"])
    return {"status": meta["status"]}


@router.get("/photo/{job_id}/content")
def photo_content(job_id: str, uid: int = Depends(current_user)) -> Response:
    meta = _read_photo_meta(job_id)
    if not meta or meta["uid"] != uid:
        raise HTTPException(404, "Not found")
    if meta["status"] != "done":
        raise HTTPException(404, "Not ready")
    try:
        data = _photo_data_path(job_id).read_bytes()
    except Exception:
        raise HTTPException(404, "Not ready")
    _drop_photo_job(job_id)
    return Response(content=data, media_type="image/png")


# --- Voice Notes (clone a voice from a sample, type a message, get audio) ---
# Same job shape as Photo above (the TTS provider has no async job variant
# either, and even though it's usually fast, a long message is worth the
# same Render-proxy safety margin). NOT the live/real-time voice changer
# (that's Cloud Voice, paused pending Modal billing) — this is
# type-a-message-get-a-file, meant for sending as e.g. a WhatsApp voice
# note. Provider switched F5-TTS -> ElevenLabs 2026-09-18, see
# fal_voice_note.py's module docstring.
VOICENOTE_DIR = db.DB_PATH.parent / "voicenote_jobs"
# Genuinely hit in testing: a longer message (the provider has no async job
# variant, so this whole request runs synchronously against fal inside the
# background task) can legitimately take well over 3 minutes -- that used to
# self-heal (mark "error", refund) a job that was actually still working,
# racing against its own real completion moments later. 10 minutes gives
# real long-message jobs enough room while still catching a truly abandoned
# one (e.g. from a server restart mid-generation) in reasonable time.
VOICENOTE_STUCK_S = 10 * 60


def _vn_meta_path(job_id: str) -> Path:
    return VOICENOTE_DIR / f"{job_id}.json"


def _vn_data_path(job_id: str) -> Path:
    # .ogg (mono Opus) -- fal_voice_note.generate_voice_note() re-encodes
    # the provider's raw output (MP3, on ElevenLabs) into WhatsApp's native
    # voice-note format before this ever gets written.
    return VOICENOTE_DIR / f"{job_id}.ogg"


def _write_vn_meta(job_id: str, uid: int, status: str, cost: float, error: str | None = None) -> None:
    VOICENOTE_DIR.mkdir(parents=True, exist_ok=True)
    _vn_meta_path(job_id).write_text(json.dumps(
        {"uid": uid, "status": status, "cost": cost, "created": time.time(), "error": error}))


def _read_vn_meta(job_id: str) -> dict | None:
    try:
        return json.loads(_vn_meta_path(job_id).read_text())
    except Exception:
        return None


def _drop_vn_job(job_id: str) -> None:
    _vn_meta_path(job_id).unlink(missing_ok=True)
    _vn_data_path(job_id).unlink(missing_ok=True)


def _drop_stale_vn_jobs() -> None:
    if not VOICENOTE_DIR.exists():
        return
    now = time.time()
    for p in VOICENOTE_DIR.glob("*.json"):
        meta = None
        try:
            meta = json.loads(p.read_text())
        except Exception:
            pass
        if not meta or now - meta.get("created", 0) > PHOTO_JOB_TTL_S:
            _drop_vn_job(p.stem)


@router.get("/voicenote/pricing")
def voicenote_pricing(chars: int = 0) -> dict:
    """Credits for a message of `chars` length — the client recomputes this
    live as the customer types, never hardcodes the per-character rate."""
    return {
        "credits": pricing.voicenote_credits(chars),
        "currency": pricing.currency(),
        "usd": pricing.voicenote_sell_usd(chars),
        "charge": pricing.voicenote_charge_amount(chars),
        "max_chars": fal_voice_note.MAX_CHARS,
        "license_usd": pricing.voice_license_usd(),
    }


@router.post("/voicenote/start")
async def voicenote_start(reference: UploadFile, text: str = Form(...),
                          uid: int = Depends(current_user)) -> dict:
    _require_not_paused(uid)
    if not db.is_voice_licensed(uid):
        # Owner decision (2026-10-06): Voice Note needs a one-time voice license.
        # Checked BEFORE any credit is spent.
        raise HTTPException(403, f"Voice Note needs the one-time Apex Voice license "
                                 f"(${pricing.voice_license_usd():g}). Unlock it first.")
    text = text.strip()
    if not text:
        raise HTTPException(400, "Type something for the voice to say.")
    if len(text) > fal_voice_note.MAX_CHARS:
        raise HTTPException(400, f"That message is too long — max {fal_voice_note.MAX_CHARS} characters.")
    cost = pricing.voicenote_cost_wallet_seconds(len(text))
    if not db.spend(uid, cost, "voicenote"):
        raise HTTPException(402, "Not enough credit — top up first")
    ref = await reference.read()
    _drop_stale_vn_jobs()
    jid = uuid.uuid4().hex
    _write_vn_meta(jid, uid, "processing", cost)

    async def run() -> None:
        try:
            out = await asyncio.to_thread(fal_voice_note.generate_voice_note, ref, text)
            # Real race, actually hit in testing: a long message can legitimately
            # take longer than VOICENOTE_STUCK_S, so voicenote_status()'s self-heal
            # can mark this job "error" and refund it WHILE this call is still
            # running. If that already happened, don't silently flip it back to
            # "done" without telling the customer — they were already told it
            # failed and already refunded; leave that as the final word rather
            # than confusingly resurrecting a job they've moved on from.
            cur = _read_vn_meta(jid)
            if cur and cur.get("status") == "error":
                return
            _vn_data_path(jid).write_bytes(out)
            _write_vn_meta(jid, uid, "done", cost)
        except Exception as exc:
            cur = _read_vn_meta(jid)
            if cur and cur.get("status") == "error":
                return   # already self-healed/refunded -- don't refund twice
            db.refund(uid, cost, "voicenote failed")
            _write_vn_meta(jid, uid, "error", cost, error=str(exc)[:300])

    asyncio.create_task(run())
    return {"job_id": jid, "cost_credits": pricing.voicenote_credits(len(text))}


@router.get("/voicenote/{job_id}")
def voicenote_status(job_id: str, uid: int = Depends(current_user)) -> dict:
    meta = _read_vn_meta(job_id)
    if not meta or meta["uid"] != uid:
        raise HTTPException(404, "Not found")
    if meta["status"] == "processing" and time.time() - meta["created"] > VOICENOTE_STUCK_S:
        db.refund(uid, meta["cost"], "voice note job lost in a restart")
        meta = {**meta, "status": "error", "error": "timed out"}
        _write_vn_meta(job_id, uid, "error", meta["cost"], error="timed out")
    return {"status": meta["status"], "error": meta.get("error")}


@router.get("/voicenote/{job_id}/content")
def voicenote_content(job_id: str, uid: int = Depends(current_user)) -> Response:
    meta = _read_vn_meta(job_id)
    if not meta or meta["uid"] != uid:
        raise HTTPException(404, "Not found")
    if meta["status"] != "done":
        raise HTTPException(404, "Not ready")
    try:
        data = _vn_data_path(job_id).read_bytes()
    except Exception:
        raise HTTPException(404, "Not ready")
    _drop_vn_job(job_id)
    return Response(content=data, media_type="audio/ogg")


# --- Video / Restyle jobs -------------------------------------------------
@router.post("/video/start")
async def video_start(file: UploadFile, reference: UploadFile | None = File(None),
                      prompt: str = Form(""), mode: str = Form("video"),
                      face_swap: bool = Form(False),
                      uid: int = Depends(current_user)) -> dict:
    # NOT gated by _require_not_paused(): video/restyle run on Decart, a
    # completely separate provider from fal -- unaffected by the fal account
    # issue this pause exists for, so blocking them too would just cost
    # revenue on a feature that still works fine.
    if mode not in ("video", "restyle"):
        raise HTTPException(400, "Unknown mode")
    video_bytes = await file.read()
    dur = decart.video_duration(video_bytes)
    cost = dur * pricing.mode_rate(mode)
    if not db.spend(uid, cost, f"{mode} {dur:.0f}s"):
        raise HTTPException(402, "Not enough credit — top up first")
    # video: reference is a face (only meaningful when actually swapping).
    # restyle: a style source. Both legitimately use it, unlike before, where
    # restyle's reference upload was silently dropped.
    ref = None
    if reference and (mode == "restyle" or face_swap):
        ref = await reference.read()
    model = {"video": decart.VIDEO_MODEL, "restyle": decart.RESTYLE_MODEL}[mode]
    try:
        jid = decart.submit_job(model, video_bytes, prompt or None, ref,
                                filename=file.filename or "in.mp4",
                                content_type=file.content_type or "video/mp4")
    except Exception as exc:
        db.refund(uid, cost, f"{mode} submit failed")
        raise HTTPException(502, str(exc) or "Could not start the video")
    _jobs[jid] = uid
    return {"job_id": jid, "cost_minutes": round(cost / 60.0, 2)}


@router.get("/job/{job_id}")
def job_stat(job_id: str, uid: int = Depends(current_user)) -> dict:
    if _jobs.get(job_id) not in (uid, None):
        raise HTTPException(404, "Not found")
    return {"status": decart.job_status(job_id)}


@router.get("/job/{job_id}/content")
def job_result(job_id: str, uid: int = Depends(current_user)) -> Response:
    if _jobs.get(job_id) not in (uid, None):
        raise HTTPException(404, "Not found")
    try:
        return Response(content=decart.job_content(job_id), media_type="video/mp4")
    except Exception:
        raise HTTPException(404, "Result not ready")


# --- Live cam ------------------------------------------------------------
# Two metering strategies, because the two providers hand off media differently:
#
#  decart: this server holds the Decart control WS open for the whole session,
#          so it can debit on its own per-second timer and KNOWS immediately if
#          the connection drops.
#  fal:    media and signaling go directly customer<->fal after the initial JWT
#          mint — this server holds nothing open, so it has no way to know the
#          session is still alive on its own. The customer's app heartbeats
#          /live/tick every ~2s reporting whether Lucy is actually streaming;
#          we debit exactly the elapsed time since the last tick, only while
#          streaming=true. If ticks stop (crash, network drop), billing simply
#          stops — nothing runs away, it just goes quiet in _live.
TICK_STALE_S = 20.0   # a fal session with no tick this long is treated as dead


async def _meter_live_decart(session_id: str) -> None:
    """Debit 1 wallet-sec/sec while the live session runs; end it at zero."""
    sess = _live.get(session_id)
    if not sess:
        return
    uid = sess["uid"]
    last = time.monotonic()
    while not sess["stop"].is_set():
        await asyncio.sleep(1.0)
        now = time.monotonic()
        dt = now - last
        last = now
        if not db.spend(uid, dt, "live"):          # out of credit -> cut the session
            break
    await _close_live(session_id)


async def _close_live(session_id: str) -> None:
    sess = _live.pop(session_id, None)
    if not sess:
        return
    sess["stop"].set()
    ws = sess.get("ws")
    if ws is not None:
        try:
            await ws.close()
        except Exception:
            pass


# --- Customer-facing "engine busy / unavailable" messages (owner, 2026-11-29) ---
# One professional wording for every engine; it only suggests engines that are
# actually open (V1 drops out of the suggestions once retired).
_BUSY_HINTS = ("429", "concurren", "too many", "busy", "session limit", "rate limit",
               "capacity", "overload", "exceed", "max session", "limit reached")
_NOT_BUSY_HINTS = ("insufficient", "balance", "credit", "unauthor", "forbidden", "invalid key")


def _is_busy(text: str) -> bool:
    t = (text or "").lower()
    return any(h in t for h in _BUSY_HINTS) and not any(h in t for h in _NOT_BUSY_HINTS)


def _alternatives(engine: str) -> str:
    alts = [e for e in ("V3", "V2", "V1") if e != engine]
    if pricing.v1_retired():
        alts = [e for e in alts if e != "V1"]
    return " or ".join(alts)


def engine_busy_message(engine: str) -> str:
    return (f"Realz Two {engine} is currently serving a high number of users. Please switch to "
            f"{_alternatives(engine)}, or try {engine} again in a few minutes. "
            "Your credit is safe — nothing was charged.")


def engine_unavailable_message(engine: str) -> str:
    return (f"Realz Two {engine} is temporarily unavailable. Please switch to "
            f"{_alternatives(engine)}, or try again shortly. "
            "Your credit is safe — nothing was charged.")


@router.post("/rz/start")
async def rz_start(model: str = Form(...), reference: UploadFile | None = File(None),
                   resolution: str = Form("720p"),
                   uid: int = Depends(current_user)) -> dict:
    """Realz Two Server V2 (Vidu) / V3 (Xmax) GO LIVE. V1 (Lucy) keeps using
    /live/start unchanged. Same meter as V1: the app ticks /live/tick from the
    moment GO LIVE is pressed and stops with /live/stop; each model bills at
    its own rate (pricing.mode_rate)."""
    from app import realz
    if model not in ("v2", "v3"):
        raise HTTPException(400, "model must be v2 or v3")
    _require_not_paused(uid)
    if not realz.configured(model):
        raise HTTPException(503, engine_unavailable_message(model.upper()))
    mode = "rz_" + model
    factor = pricing.mode_rate(mode)
    credit = db.credit_seconds(uid)
    if credit < 1.0 or factor <= 0:
        raise HTTPException(402, "Not enough credit — top up first")
    affordable = credit / factor
    try:
        if model == "v3":
            creds = await asyncio.to_thread(realz.start_v3, affordable)
        else:
            raw = await reference.read() if reference else b""
            if not raw:
                raise HTTPException(400, "Add a reference photo first — V2 swaps you into that person.")
            if len(raw) > 3_500_000:
                raise HTTPException(400, "That photo is too large — use one under 3.5 MB.")
            import base64
            uri = "data:image/jpeg;base64," + base64.b64encode(raw).decode()
            # Customer's V2 picture quality (owner, 2026-12-01): 720p default (sharper),
            # 540p lighter for slower PCs. Same price; old app versions send nothing -> 720p.
            res = resolution if resolution in ("540p", "720p") else "720p"
            creds = await asyncio.to_thread(realz.start_v2, uri, affordable, res)
    except HTTPException:
        raise
    except Exception as exc:
        print(f"rz/start {model}: provider refused: {exc}", flush=True)
        engine = model.upper()
        raise HTTPException(503, engine_busy_message(engine) if _is_busy(str(exc))
                            else engine_unavailable_message(engine))
    sid = uuid.uuid4().hex
    _live[sid] = {"uid": uid, "provider": mode, "factor": factor, "stop": asyncio.Event(),
                  "last_tick": time.monotonic(), "provider_ref": creds.get("provider_ref")}
    creds.pop("provider_ref", None)
    return {"session_id": sid, "model": model, "usd_per_sec": pricing.mode_sell_usd_per_sec(mode), **creds}


@router.post("/live/start")
async def live_start(prompt: str = Form(""), reference: UploadFile | None = File(None),
                     uid: int = Depends(current_user)) -> dict:
    """Begin a live session. Requires credit. Returns credentials shaped for
    whichever provider is active (LIVE_PROVIDER) — the client checks `provider`
    in the response to know which fields it got and which local endpoint to
    hand them to."""
    _require_not_paused(uid)
    if LIVE_PROVIDER == "fal" and pricing.v1_retired():
        raise HTTPException(410, "Realz Two V1 has been retired. Please use V2 or V3 — "
                                 "your credit works on both. Nothing was charged.")
    if db.credit_seconds(uid) < 1.0:
        raise HTTPException(402, "Not enough credit — top up first")
    sid = uuid.uuid4().hex

    if LIVE_PROVIDER == "fal":
        if not fal_lucy.configured():
            raise HTTPException(503, "Live (fal) not configured")
        try:
            jwt = fal_lucy.mint_token()
        except Exception as exc:
            # A provider-side block (e.g. fal "User is locked ... Exhausted balance",
            # HTTP 403) used to reach customers as a raw "HTTP Error 403". Nothing is
            # billed here -- billing only starts once Lucy actually connects.
            print(f"live/start: fal token mint failed: {exc}", flush=True)
            raise HTTPException(503, engine_busy_message("V1") if _is_busy(str(exc))
                                else engine_unavailable_message("V1"))
        _live[sid] = {"uid": uid, "provider": "fal", "stop": asyncio.Event(),
                      "last_tick": time.monotonic()}
        return {"session_id": sid, "provider": "fal", "jwt": jwt, "model": fal_lucy.LIVE_MODEL}

    # decart
    ref = await reference.read() if reference else None
    try:
        room = await decart.live_room(ref, prompt or None)
    except Exception as exc:
        raise HTTPException(502, f"Could not start live: {exc}")
    _live[sid] = {"ws": room["ws"], "uid": uid, "provider": "decart", "stop": asyncio.Event()}
    _live[sid]["task"] = asyncio.create_task(_meter_live_decart(sid))
    info = room["info"]
    return {"session_id": sid, "provider": "decart", "livekit_url": info["livekit_url"],
            "token": info["token"], "room_name": info.get("room_name")}


@router.post("/live/tick")
async def live_tick(session_id: str = Form(...), streaming: str = Form("false"),
                    uid: int = Depends(current_user)) -> dict:
    """fal-provider heartbeat: the customer's app posts this ~every 2s.

    OWNER DECISION (2026-10-06): bill from the moment GO LIVE is pressed, not only
    while video is flowing. fal's own records showed it charges for every second a
    session is open -- connecting time and failed/retried connections included --
    and billing only "streaming" time left ~23% of real fal cost unbilled
    (384s charged by fal vs 296s billed for one customer). So `streaming` is now
    ignored: the whole time since /live/start is billed, tick by tick.

    Each tick debits the elapsed time since the previous one, capped (TICK_CAP_S)
    so a long gap -- e.g. this server restarting -- can't over-bill in one jump.
    The cap was 5s, which also LOST real time on weak networks (one customer's
    ticks averaged ~4.6s apart)."""
    sess = _live.get(session_id)
    if not sess or sess["uid"] != uid:
        raise HTTPException(404, "No such session")
    if not await _bill_live_until_now(session_id, sess):
        return {"stopped": True}
    return {"stopped": False}


# 75s, not 15 (2026-11-29): measured on Electron 31 -- a minimized window's
# timers drop to ONE wake-up per 60s after ~1 minute, so V2/V3 ticks arrive
# 60s apart; a 15s cap billed only 25% of real time while the provider charged
# us for all of it. 75s covers that with margin; a server restart still drops
# the session entirely, so this can't over-bill across one.
TICK_CAP_S = 75.0


async def _bill_live_until_now(session_id: str, sess: dict) -> bool:
    """Debit the time since the last tick. False if the customer ran out (session cut)."""
    now = time.monotonic()
    dt = min(now - sess.get("last_tick", now), TICK_CAP_S)
    sess["last_tick"] = now
    # V2/V3 (Realz Two Server) burn the wallet at their own rate; V1/Lucy = 1.0.
    factor = float(sess.get("factor", 1.0))
    detail = "live" if sess.get("provider") in (None, "fal", "decart") else sess["provider"]
    if dt > 0 and not db.spend(sess["uid"], dt * factor, detail):   # out of credit -> cut the session
        await _close_live(session_id)
        return False
    return True


@router.post("/live/token")
async def live_token(session_id: str = Form(...), uid: int = Depends(current_user)) -> dict:
    """fal only: a FRESH short-lived JWT for a session that's already running.
    The app reconnects on its own when a connection drops, and used to reuse
    the token it was handed at /live/start -- which expires after 5 minutes,
    so any reconnect after that could never succeed. Only for the caller's own
    live session; no credit changes hands here (the tick meter does that)."""
    sess = _live.get(session_id)
    if not sess or sess["uid"] != uid or sess.get("provider") != "fal":
        raise HTTPException(404, "No such session")
    _require_not_paused(uid)
    if db.credit_seconds(uid) < 1.0:
        raise HTTPException(402, "Not enough credit — top up first")
    try:
        return {"jwt": fal_lucy.mint_token(), "model": fal_lucy.LIVE_MODEL}
    except Exception as exc:
        raise HTTPException(502, f"Could not refresh live token: {exc}")


@router.post("/live/prompt")
async def live_prompt(session_id: str = Form(...), prompt: str = Form(...),
                      uid: int = Depends(current_user)) -> dict:
    """decart only — its session lives server-side so we relay into the held-open
    control WS. fal sessions live entirely on the customer's app: prompt changes
    there are set locally (see engines/fal_pro.py) and never touch this route."""
    import json
    sess = _live.get(session_id)
    if not sess or sess["uid"] != uid:
        raise HTTPException(404, "No such session")
    if sess.get("provider") != "decart":
        return {"ok": True}   # no-op: fal updates its own look locally
    try:
        await sess["ws"].send(json.dumps({"type": "prompt", "prompt": prompt,
                                          "enhance_prompt": True}))
    except Exception:
        raise HTTPException(502, "Could not update the look")
    return {"ok": True}


@router.post("/live/stop")
async def live_stop(session_id: str = Form(...), uid: int = Depends(current_user)) -> dict:
    sess = _live.get(session_id)
    if sess and sess["uid"] == uid:
        if sess.get("provider") in ("fal", "rz_v2", "rz_v3"):
            await _bill_live_until_now(session_id, sess)   # the last seconds before Stop
        await _close_live(session_id)
    return {"stopped": True}


# --- Cloud voice cloning (Modal GPU) --------------------------------------
# Same broker shape as /live/*: this server mints a short-lived credential
# and hands off a URL; the actual audio stream goes customer<->Modal
# directly, never through here. Billed the same way as the fal live path for
# the same reason — this server holds nothing open, so it can't meter time
# directly; the client's app heartbeats /voice/cloud/tick every ~2s.
#
# Points at cloud-voice/clone_app.py — clones a customer-supplied reference
# clip (~1-2 min of ANY voice, no training step), NOT cloud-voice/app.py's
# fixed-preset-voice RVC service, which this replaces for cloud voice.
CLOUD_VOICE_WS_URL = os.environ.get(
    "APEXCAM_CLOUD_VOICE_WS",
    "wss://fridayemmanue366--apexcam-voice-clone-voicecloneserver-web.modal.run/ws")

_voice_sessions: dict[str, dict] = {}   # session_id -> {uid, last_tick}


@router.post("/voice/cloud/start")
async def voice_cloud_start(uid: int = Depends(current_user)) -> dict:
    """Mint a short-lived (5 min) token scoped to the cloud-voice Modal
    service and hand back its URL. The token is signed with a SEPARATE
    secret from the main session token (security.make_voice_token) — Modal
    verifies it independently, no callback to this server."""
    if db.credit_seconds(uid) < 1.0:
        raise HTTPException(402, "Not enough credit — top up first")
    from app import security
    token = security.make_voice_token(uid)
    sid = uuid.uuid4().hex
    _voice_sessions[sid] = {"uid": uid, "last_tick": time.monotonic()}
    return {"session_id": sid, "token": token, "url": CLOUD_VOICE_WS_URL}


@router.post("/voice/cloud/tick")
async def voice_cloud_tick(session_id: str = Form(...), streaming: str = Form("false"),
                           uid: int = Depends(current_user)) -> dict:
    """Heartbeat metering, same pattern as /live/tick: the client posts this
    ~every 2s reporting whether audio is actually flowing. Debits only the
    elapsed time since the last tick, converted into wallet-seconds at
    cloud_voice's own rate (pricing.mode_rate) — connecting/idle time costs
    nothing."""
    sess = _voice_sessions.get(session_id)
    if not sess or sess["uid"] != uid:
        raise HTTPException(404, "No such session")
    now = time.monotonic()
    dt = min(now - sess.get("last_tick", now), 5.0)
    sess["last_tick"] = now
    if streaming == "true" and dt > 0:
        if not db.spend(uid, dt * pricing.mode_rate("cloud_voice"), "cloud_voice"):
            _voice_sessions.pop(session_id, None)
            return {"stopped": True}
    return {"stopped": False}


@router.post("/voice/cloud/stop")
async def voice_cloud_stop(session_id: str = Form(...), uid: int = Depends(current_user)) -> dict:
    sess = _voice_sessions.pop(session_id, None)
    return {"stopped": bool(sess and sess["uid"] == uid)}


# --- Performance reports (owner, 2026-12-04) ---------------------------------
# The app sends a short report (processor/graphics/memory/internet numbers + the
# busiest program names, plus the live engine settings) when a customer presses
# "Send a performance report". No video/audio/personal data. Read in the admin.
def _perf_table() -> None:
    db._connect().execute(
        "CREATE TABLE IF NOT EXISTS perf_reports (id INTEGER PRIMARY KEY AUTOINCREMENT,"
        " user_id INTEGER NOT NULL, created REAL NOT NULL, data TEXT NOT NULL)")


@router.post("/perf-report")
async def perf_report(report: str = Form(...), uid: int = Depends(current_user)) -> dict:
    if len(report) > 60_000:
        raise HTTPException(413, "Report too large")
    try:
        json.loads(report)
    except Exception:
        raise HTTPException(400, "Report must be JSON")
    with db._lock:
        _perf_table()
        c = db._connect()
        c.execute("INSERT INTO perf_reports (user_id, created, data) VALUES (?,?,?)", (uid, time.time(), report))
        c.commit()
    return {"ok": True}
