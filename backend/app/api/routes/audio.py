"""Virtual microphone control (Phase 5).

Mirrors the video pipeline routes: list audio devices, start/stop the audio
pipeline that publishes processed voice to the virtual mic (VB-CABLE), report
status/level, and tune the voice params. Only processed audio is published; the
raw mic is never exposed to call apps.
"""
from __future__ import annotations

import threading
from pathlib import Path

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from pydantic import BaseModel

from app.core.audio_pipeline import SAMPLE_RATE, audio_pipeline
from app.core.logging import get_logger

log = get_logger(__name__)

router = APIRouter(prefix="/audio", tags=["audio"])


class AudioDevice(BaseModel):
    index: int
    name: str


class AudioDevices(BaseModel):
    inputs: list[AudioDevice]
    outputs: list[AudioDevice]
    cable_output: int | None = None


class AudioStatus(BaseModel):
    running: bool
    level: float
    input_device: int | None = None
    output_device: int | None = None
    output_name: str | None = None
    error: str | None = None


class AudioStart(BaseModel):
    input_device: int | None = None
    output_device: int | None = None
    low_latency: bool = True      # False = lip sync (bigger blocks, fewer wake-ups)


class VoiceParams(BaseModel):
    enabled: bool = True
    noise_reduction: bool = True
    gain: float = 1.0
    pitch: float = 0.0


def _status() -> AudioStatus:
    return AudioStatus(**vars(audio_pipeline.stats()))


@router.get("/devices")
def devices() -> AudioDevices:
    try:
        d = audio_pipeline.list_devices()
        return AudioDevices(
            inputs=[AudioDevice(**x) for x in d["inputs"]],
            outputs=[AudioDevice(**x) for x in d["outputs"]],
            cable_output=audio_pipeline.find_cable_output(),
        )
    except Exception:
        return AudioDevices(inputs=[], outputs=[], cable_output=None)


@router.get("")
def status() -> AudioStatus:
    return _status()


# --- VB-CABLE one-click install (owner, 2026-12-04) ---------------------------
# VB-Audio's licensing page allows shipping VB-CABLE "AS IS together with your
# application (freeware or commercial software)" while the donationware model stays
# visible (credit www.vb-cable.com, "VB-CABLE is a donationware, all participations
# are welcome"). We download the OFFICIAL pack from VB-Audio's server, check that
# the installer carries VB-Audio's valid signature, and open VB-Audio's own setup
# window (the customer approves Windows' prompt and clicks "Install Driver").
CABLE_URL = "https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip"
CABLE_SIGNER = "BUREL VINCENT"          # VB-Audio's code-signing certificate holder


@router.get("/cable")
def cable_status(rescan: bool = False) -> dict:
    """Is the VB-CABLE virtual microphone installed? rescan=true re-reads Windows'
    audio devices (a cable installed while the engine runs appears without a restart)."""
    if rescan and not audio_pipeline.stats().running:
        try:
            import sounddevice as sd
            sd._terminate()
            sd._initialize()
        except Exception:
            pass
    try:
        return {"installed": audio_pipeline.find_cable_output() is not None}
    except Exception:
        return {"installed": False}


@router.post("/cable/install")
def cable_install() -> dict:
    import ctypes
    import io
    import os
    import platform
    import subprocess
    import tempfile
    import urllib.request
    import zipfile

    if os.name != "nt":
        raise HTTPException(400, "VB-CABLE is for Windows")
    dest = Path(tempfile.gettempdir()) / "RealzTwo-VBCABLE"
    dest.mkdir(parents=True, exist_ok=True)
    data = b""
    for attempt in range(2):                                # one retry for weak internet
        try:
            req = urllib.request.Request(CABLE_URL, headers={"User-Agent": "RealzTwoCam"})
            data = urllib.request.urlopen(req, timeout=60).read()
            break
        except Exception as exc:
            if attempt == 1:
                raise HTTPException(502, "Couldn't download the audio cable — check your internet and try again.") from exc
    if len(data) < 200_000:
        raise HTTPException(502, "The audio cable download looks incomplete — please try again.")
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for m in z.infolist():                              # never write outside the folder
            name = m.filename.replace("\\", "/")
            if name.startswith("/") or ".." in name.split("/"):
                raise HTTPException(502, "Unexpected file in the audio cable download.")
        z.extractall(dest)
    exe = dest / ("VBCABLE_Setup_x64.exe" if platform.machine().endswith("64") else "VBCABLE_Setup.exe")
    if not exe.exists():
        raise HTTPException(502, "The audio cable installer wasn't found in the download.")
    # Only open it if it's VB-Audio's genuine, validly signed installer.
    ps = (f"$s=Get-AuthenticodeSignature -LiteralPath '{exe}'; "
          "Write-Output ($s.Status.ToString() + '|' + $s.SignerCertificate.Subject)")
    try:
        out = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True,
                             timeout=60, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout.strip()
    except Exception:
        out = ""
    if not (out.startswith("Valid|") and CABLE_SIGNER in out.upper()):
        log.warning("VB-CABLE signature check failed: %s", out[:200])
        raise HTTPException(502, "The audio cable installer couldn't be verified, so it wasn't opened. "
                                 "Please install it from vb-audio.com/Cable instead.")
    rc = ctypes.windll.shell32.ShellExecuteW(None, "runas", str(exe), None, str(dest), 1)
    if rc <= 32:
        return {"started": False, "reason": "declined" if rc == 5 else f"error {rc}"}
    return {"started": True}


@router.post("/start")
def start(req: AudioStart) -> AudioStatus:
    audio_pipeline.start(req.input_device, req.output_device, low_latency=req.low_latency)
    return _status()


@router.post("/stop")
def stop() -> AudioStatus:
    audio_pipeline.stop()
    return _status()


class RVCStatus(BaseModel):
    base_present: bool          # shared content + pitch models installed
    voices: list[str]           # available voice models
    enabled: bool
    voice: str | None = None
    pitch_shift: int = 0
    on_gpu: bool = False


class RVCSettings(BaseModel):
    enabled: bool = False
    voice: str | None = None
    pitch_shift: int = 0


@router.get("/rvc")
def rvc_status() -> RVCStatus:
    from app.engines.voice.rvc import rvc, base_models_present, list_voices

    return RVCStatus(
        base_present=base_models_present(),
        voices=list_voices(),
        enabled=rvc.enabled,
        voice=rvc.voice_name,
        pitch_shift=rvc.pitch_shift,
        on_gpu=rvc.on_gpu,
    )


@router.put("/rvc")
def set_rvc(s: RVCSettings) -> RVCStatus:
    from app.engines.voice.rvc import rvc

    if s.voice and s.voice != rvc.voice_name:
        rvc.set_voice(s.voice)
    rvc.pitch_shift = max(-12, min(s.pitch_shift, 12))
    rvc.enabled = s.enabled and rvc.ready
    if rvc.enabled:
        # Local RVC and cloud voice never run together — same rule as Pro vs
        # the local face swap elsewhere in this app.
        _cloud_tick_stop.set()
        from app.engines.voice.cloud_rvc import cloud_rvc
        cloud_rvc.enabled = False
        cloud_rvc.stop()
    return rvc_status()


@router.post("/rvc/voice")
async def import_voice(file: UploadFile) -> RVCStatus:
    """Add a trained RVC voice model (.onnx). It's saved into models/rvc/voices/
    and becomes selectable. (You train/source one .onnx per target voice.)"""
    from app.engines.voice.rvc import VOICES_DIR

    name = Path(file.filename or "voice.onnx").name
    if not name.lower().endswith(".onnx"):
        raise HTTPException(400, "Voice model must be an .onnx file")
    VOICES_DIR.mkdir(parents=True, exist_ok=True)
    (VOICES_DIR / name).write_bytes(await file.read())
    return rvc_status()


@router.get("/params")
def get_params() -> VoiceParams:
    p = audio_pipeline.params
    return VoiceParams(enabled=p.enabled, noise_reduction=p.noise_reduction,
                       gain=p.gain, pitch=p.pitch)


@router.put("/params")
def set_params(p: VoiceParams) -> VoiceParams:
    ap = audio_pipeline.params
    ap.enabled = p.enabled
    ap.noise_reduction = p.noise_reduction
    ap.gain = max(0.0, min(p.gain, 4.0))
    ap.pitch = max(-12.0, min(p.pitch, 12.0))
    return get_params()


class SyncDelay(BaseModel):
    delay_ms: float = 0.0


@router.get("/sync")
def get_sync() -> SyncDelay:
    """Lip-sync voice delay (so the voice matches the cloud-AI-delayed video)."""
    return SyncDelay(delay_ms=audio_pipeline.sync.delay_ms)


@router.put("/sync")
def set_sync(p: SyncDelay) -> SyncDelay:
    audio_pipeline.sync.delay_ms = max(0.0, min(float(p.delay_ms), 4000.0))
    return get_sync()


# --- Cloud voice cloning (Apex Pro) ------------------------------------------
# Same split as pro.py's live/cloud: the desktop app calls OUR SERVER
# (/studio/voice/cloud/start) with the account's bearer token to mint a
# short-lived Modal token + get the wallet session id, then hands the result
# here — ALONGSIDE the customer's reference clip (~1-2 min of any voice to
# clone; recorded/uploaded in the desktop UI, sent here as a 16-bit mono WAV
# at SAMPLE_RATE). This machine never sees the account's real auth secret
# beyond the one bearer token it was given for the heartbeat, and never
# talks to the server except to heartbeat/stop this one session. The
# reference clip goes straight from here to Modal over the WebSocket — it
# never passes through our own server.
class CloudVoiceStatus(BaseModel):
    enabled: bool
    connected: bool
    error: str | None = None


def _decode_reference_wav(data: bytes) -> "np.ndarray":
    """Reference clips arrive as a 16-bit mono PCM WAV at SAMPLE_RATE (the
    desktop encodes it that way so this stays a stdlib-only decode — no
    extra audio-decoding dependency needed here)."""
    import io
    import wave

    import numpy as np

    with wave.open(io.BytesIO(data), "rb") as w:
        if w.getsampwidth() != 2:
            raise HTTPException(400, "Reference clip must be 16-bit PCM WAV")
        raw = w.readframes(w.getnframes())
        pcm16 = np.frombuffer(raw, dtype=np.int16)
        if w.getnchannels() > 1:
            pcm16 = pcm16.reshape(-1, w.getnchannels()).mean(axis=1)
        wav_sr = w.getframerate()
    audio = (pcm16.astype(np.float32) / 32768.0)
    if wav_sr != SAMPLE_RATE:
        # Cheap linear resample — reference clips are short (~1-2 min) and
        # this only runs once per session, so simplicity beats speed here.
        n = int(round(len(audio) * SAMPLE_RATE / wav_sr))
        audio = np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio).astype(np.float32)
    return audio


_cloud_tick_stop = threading.Event()
_cloud_tick_thread: threading.Thread | None = None


def _cloud_heartbeat(session_id: str, cloud_url: str, auth: str) -> None:
    """Ping /studio/voice/cloud/tick every ~2s — mirrors pro.py's _heartbeat.
    Reports `streaming` only for audio that actually flowed since the last
    tick (cloud_clone.consume_live()), so connecting/idle time is never billed."""
    import requests

    from app.engines.voice.cloud_clone import cloud_clone

    url = cloud_url.rstrip("/") + "/studio/voice/cloud/tick"
    headers = {"Authorization": f"Bearer {auth}"}
    while not _cloud_tick_stop.wait(2.0):
        if not cloud_clone.enabled:
            break
        try:
            r = requests.post(url, headers=headers, timeout=8,
                              data={"session_id": session_id,
                                    "streaming": "true" if cloud_clone.consume_live() else "false"})
            if r.status_code == 200 and r.json().get("stopped"):
                cloud_clone.enabled = False
                cloud_clone.stop()
                break
        except Exception:
            pass   # a dropped beat just isn't billed


def _cloud_status() -> CloudVoiceStatus:
    from app.engines.voice.cloud_clone import cloud_clone

    return CloudVoiceStatus(enabled=cloud_clone.enabled, connected=cloud_clone.ready,
                            error=cloud_clone.error)


@router.get("/cloud")
def cloud_status() -> CloudVoiceStatus:
    return _cloud_status()


@router.post("/cloud/start")
async def cloud_start(
    ws_url: str = Form(...),
    token: str = Form(...),         # short-lived Modal token, from /studio/voice/cloud/start
    session_id: str = Form(...),
    cloud_url: str = Form(...),      # e.g. https://apexcam-api.onrender.com
    auth: str = Form(...),           # this account's bearer token, for the heartbeat only
    reference: UploadFile = File(...),   # ~1-2 min WAV of the voice to clone
) -> CloudVoiceStatus:
    global _cloud_tick_thread
    from app.engines.voice.cloud_clone import cloud_clone
    from app.engines.voice.rvc import rvc

    reference_wav = _decode_reference_wav(await reference.read())
    if len(reference_wav) < SAMPLE_RATE:   # need at least ~1s to be usable
        raise HTTPException(400, "Reference clip is too short")

    # Local RVC and cloud voice never run together — same rule as Pro vs the
    # local face swap elsewhere in this app.
    rvc.enabled = False
    cloud_clone.start(ws_url, token, reference_wav, sample_rate=SAMPLE_RATE)
    cloud_clone.enabled = True

    _cloud_tick_stop.set()
    if _cloud_tick_thread and _cloud_tick_thread.is_alive():
        _cloud_tick_thread.join(timeout=3.0)
    _cloud_tick_stop.clear()
    _cloud_tick_thread = threading.Thread(
        target=_cloud_heartbeat, args=(session_id, cloud_url, auth), daemon=True)
    _cloud_tick_thread.start()

    try:
        if not audio_pipeline.stats().running:
            audio_pipeline.start()
    except Exception:
        log.exception("cloud voice start: audio pipeline start failed")
    return _cloud_status()


@router.post("/cloud/stop")
def cloud_stop() -> CloudVoiceStatus:
    from app.engines.voice.cloud_clone import cloud_clone

    _cloud_tick_stop.set()
    cloud_clone.enabled = False
    cloud_clone.stop()
    return _cloud_status()
