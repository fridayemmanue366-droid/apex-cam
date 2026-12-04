"""Real-time audio pipeline (Phase 5).

Captures the microphone, runs it through the voice engine chain (noise gate →
voice engine), and writes the processed audio to a virtual audio device
(VB-CABLE Input) so any app that lets you pick a microphone — Zoom, WhatsApp,
Telegram, Meet, Teams, Discord — can select Apex Cam's processed voice. Only the
processed audio is ever published; the raw mic is not.

Runs on a sounddevice callback (its own high-priority audio thread), so it stays
independent of the video pipeline and the HTTP server. Designed to degrade
gracefully: if the virtual device is missing, capture still runs for metering
and the UI shows how to install the driver.
"""
from __future__ import annotations

import threading
from dataclasses import dataclass, field

import numpy as np

from app.core.logging import get_logger
from app.engines.voice import PassthroughVoiceEngine
from app.engines.voice.pitch import PitchShifter

log = get_logger(__name__)

SAMPLE_RATE = 48000
BLOCK = 480  # 10 ms blocks — low latency
CABLE_HINT = (
    "Virtual audio device not found. Install VB-CABLE (free) from "
    "vb-audio.com/Cable, then pick 'CABLE Input' as the output here and "
    "'CABLE Output' as the microphone in your call app."
)


@dataclass
class AudioStats:
    running: bool = False
    level: float = 0.0          # 0..1 output RMS, for the UI meter
    input_device: int | None = None
    output_device: int | None = None
    output_name: str | None = None
    error: str | None = None


@dataclass
class VoiceParams:
    enabled: bool = True
    noise_reduction: bool = True
    gain: float = 1.0           # automatic-gain target multiplier
    pitch: float = 0.0          # semitones (applied by the voice engine, Phase 8)


class DelayLine:
    """Lip sync: holds the voice back by `delay_ms` so it arrives together with the
    (cloud-AI-delayed) video. A ring buffer of up to MAX_MS — just copying samples,
    no processing, so it costs next to nothing."""

    MAX_MS = 4000          # up to 4 s (owner asked for more range; slider goes to 3 s)

    def __init__(self, sample_rate: int) -> None:
        self._sr = sample_rate
        self._buf = np.zeros(int(sample_rate * self.MAX_MS / 1000) + BLOCK * 4, dtype=np.float32)
        self._w = 0
        self.delay_ms = 0.0

    def process(self, x: np.ndarray) -> np.ndarray:
        d = int(self._sr * max(0.0, min(self.delay_ms, self.MAX_MS)) / 1000)
        if d == 0:
            return x
        n, size = len(x), len(self._buf)
        idx = (self._w + np.arange(n)) % size
        self._buf[idx] = x
        out = self._buf[(idx - d) % size].copy()
        self._w = (self._w + n) % size
        return out


@dataclass
class _Shared:
    lock: threading.Lock = field(default_factory=threading.Lock)
    stats: AudioStats = field(default_factory=AudioStats)


class AudioPipeline:
    def __init__(self) -> None:
        self._shared = _Shared()
        self._stream = None
        self.params = VoiceParams()
        self.voice_engine = PassthroughVoiceEngine("passthrough")
        self.voice_engine.load()
        self._noise_floor = 0.0
        self._pitch = PitchShifter(SAMPLE_RATE)
        self.sync = DelayLine(SAMPLE_RATE)          # lip-sync voice delay (0 = off)

    # -- device discovery ---------------------------------------------------

    @staticmethod
    def list_devices() -> dict[str, list[dict]]:
        import sounddevice as sd

        inputs, outputs = [], []
        for i, d in enumerate(sd.query_devices()):
            entry = {"index": i, "name": d["name"]}
            if d["max_input_channels"] > 0:
                inputs.append(entry)
            if d["max_output_channels"] > 0:
                outputs.append(entry)
        return {"inputs": inputs, "outputs": outputs}

    @staticmethod
    def find_cable_output() -> int | None:
        """Locate the VB-CABLE input endpoint (what we write processed audio to;
        the app then reads 'CABLE Output' as its mic)."""
        import sounddevice as sd

        for i, d in enumerate(sd.query_devices()):
            if d["max_output_channels"] > 0 and "cable input" in d["name"].lower():
                return i
        return None

    @staticmethod
    def find_real_mic(output_device: int | None) -> int | None:
        """The user's REAL microphone. Installing VB-CABLE often makes 'CABLE Output'
        the Windows default mic; reading the default would then capture our own cable
        output (silence/echo) instead of the user's voice. Prefer the default mic when
        it is real, else the first real mic — on the same host API as the output so one
        duplex sd.Stream can open both."""
        import sounddevice as sd

        def virtual(name: str) -> bool:
            n = name.lower()
            return any(t in n for t in ("cable", "vb-audio", "voicemeeter", "virtual", "droidcam",
                                        "stereo mix", "what u hear", "sound mapper", "primary sound"))

        devs = sd.query_devices()
        api = devs[output_device]["hostapi"] if output_device is not None else None
        try:
            d_in = sd.default.device[0]
        except Exception:
            d_in = None
        cands = [i for i, d in enumerate(devs) if d["max_input_channels"] > 0 and not virtual(d["name"])
                 and (api is None or d["hostapi"] == api)]
        if not cands:
            return None
        if d_in is not None and d_in >= 0 and d_in in cands:
            return d_in
        return cands[0]

    # -- lifecycle ----------------------------------------------------------

    def start(self, input_device: int | None = None, output_device: int | None = None,
              low_latency: bool = True) -> AudioStats:
        """low_latency=False (lip sync): 40 ms blocks, relaxed buffering -> 4x fewer wake-ups,
        robust on busy 2-core laptops; the lip-sync delay already adds ~0.5 s on purpose."""
        if self._stream is not None:
            return self.stats()
        import sounddevice as sd

        self._pitch.reset()
        if output_device is None:
            output_device = self.find_cable_output()
        if input_device is None:
            try:
                input_device = self.find_real_mic(output_device)
            except Exception:
                input_device = None   # fall back to the Windows default mic

        out_name = None
        if output_device is not None:
            try:
                out_name = sd.query_devices(output_device)["name"]
            except Exception:
                out_name = None

        with self._shared.lock:
            self._shared.stats = AudioStats(
                running=True, input_device=input_device,
                output_device=output_device, output_name=out_name,
                error=None if output_device is not None else CABLE_HINT,
            )

        try:
            self._stream = sd.Stream(
                samplerate=SAMPLE_RATE, blocksize=BLOCK if low_latency else BLOCK * 4, dtype="float32",
                channels=1, device=(input_device, output_device),
                callback=self._callback, latency="low" if low_latency else "high",
            )
            self._stream.start()
            log.info("Audio pipeline started (in=%s out=%s '%s')",
                     input_device, output_device, out_name)
        except Exception as exc:
            self._stream = None
            with self._shared.lock:
                self._shared.stats.running = False
                self._shared.stats.error = f"{exc}"
            log.error("Audio pipeline failed to start: %s", exc)
        return self.stats()

    def stop(self) -> AudioStats:
        if self._stream is not None:
            try:
                self._stream.stop()
                self._stream.close()
            finally:
                self._stream = None
        with self._shared.lock:
            self._shared.stats.running = False
            self._shared.stats.level = 0.0
        return self.stats()

    def stats(self) -> AudioStats:
        with self._shared.lock:
            return AudioStats(**vars(self._shared.stats))

    # -- audio callback -----------------------------------------------------

    def _callback(self, indata, outdata, frames, time_info, status) -> None:  # noqa: ANN001
        if status:
            log.debug("audio status: %s", status)
        mono = indata[:, 0].copy()

        if self.params.enabled:
            mono = self._process(mono)
        mono = self.sync.process(mono)              # lip sync (after all voice effects)

        outdata[:, 0] = mono
        rms = float(np.sqrt(np.mean(mono * mono))) if mono.size else 0.0
        with self._shared.lock:
            self._shared.stats.level = min(1.0, rms * 3)

    def _process(self, samples: np.ndarray) -> np.ndarray:
        if self.params.noise_reduction:
            samples = self._noise_gate(samples)
        # Voice cloning — either the cloud engine (Apex Pro, GPU on Modal,
        # clones any voice from a ~2-minute reference clip) or the local RVC
        # engine (needs models installed). audio.py's routes keep these
        # mutually exclusive, same as Pro vs the local face swap.
        from app.engines.voice.cloud_clone import cloud_clone
        from app.engines.voice.rvc import rvc
        if cloud_clone.enabled and cloud_clone.ready:
            samples = cloud_clone.convert(samples, SAMPLE_RATE)
        elif rvc.enabled and rvc.ready:
            samples = rvc.convert(samples, SAMPLE_RATE)
        # Real-time pitch/voice shift (deeper/higher, incl. gender-ish shifts).
        elif abs(self.params.pitch) > 0.05:
            self._pitch.set_semitones(self.params.pitch)
            samples = self._pitch.process(samples)
        # Automatic gain toward the configured target, softly clamped.
        samples = np.clip(samples * self.params.gain, -1.0, 1.0)
        # Neural voice cloning (OpenVoice/XTTS/Fish Speech) plugs in here on GPU
        # machines; today the engine is a pass-through after the pitch stage.
        return self.voice_engine.process(samples, sample_rate=SAMPLE_RATE)

    def _noise_gate(self, samples: np.ndarray) -> np.ndarray:
        """Simple adaptive noise gate: track the quiet floor and attenuate
        anything close to it. Cheap, real-time, no model required."""
        rms = float(np.sqrt(np.mean(samples * samples))) if samples.size else 0.0
        self._noise_floor = 0.995 * self._noise_floor + 0.005 * rms
        threshold = self._noise_floor * 1.5
        if rms < threshold:
            return samples * 0.15
        return samples


class MicLevelMonitor:
    """Tiny input-only mic stream that only computes a loudness level. Used to
    drive lip-sync from the video pipeline without needing the full virtual-mic
    pipeline running. Independent and cheap; safe to fail (level stays 0)."""

    def __init__(self) -> None:
        self._stream = None
        self.level = 0.0

    def start(self, input_device: int | None = None) -> None:
        if self._stream is not None:
            return
        import sounddevice as sd

        def cb(indata, frames, time_info, status) -> None:  # noqa: ANN001
            rms = float(np.sqrt(np.mean(indata[:, 0] ** 2))) if indata.size else 0.0
            self.level = min(1.0, rms * 3)

        try:
            self._stream = sd.InputStream(
                samplerate=SAMPLE_RATE, blocksize=BLOCK, channels=1,
                dtype="float32", device=input_device, callback=cb, latency="low",
            )
            self._stream.start()
        except Exception as exc:
            log.debug("mic level monitor unavailable: %s", exc)
            self._stream = None

    def stop(self) -> None:
        if self._stream is not None:
            try:
                self._stream.stop()
                self._stream.close()
            finally:
                self._stream = None
        self.level = 0.0


# Singletons used by the API routes / pipeline.
audio_pipeline = AudioPipeline()
mic_level_monitor = MicLevelMonitor()
