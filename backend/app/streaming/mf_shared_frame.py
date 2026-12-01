"""Shares each processed Realz Two frame with the Windows 11 "Realz Two Cam"
(Media Foundation virtual camera — the one WhatsApp Desktop can see).

The camera's media source runs inside Windows' Frame Server service (another
session), so a normal named shared-memory object isn't visible to it. A memory-
mapped FILE in ProgramData is: both sides map the same file, and the data stays
in RAM (the OS page cache) — no disk round-trip per frame.

Layout (must match whatsapp-camera/VCamSampleSource/FrameGenerator.cpp):
  64-byte header, then BGRA pixels (width*height*4, stride = width*4)
  0 u32 magic 'RZ2C' | 4 u32 version=1 | 8 u32 width | 12 u32 height
  16 u32 stride | 24 u64 seq (seqlock: odd while writing) | 32 u64 unix ms
"""
from __future__ import annotations

import mmap
import os
import struct
import subprocess
import time
from pathlib import Path

import cv2
import numpy as np

from app.core.logging import get_logger

log = get_logger(__name__)

DIR = Path(os.environ.get("PROGRAMDATA", r"C:\ProgramData")) / "RealzTwoCam"
FILE = DIR / "frame.bin"
MAGIC = 0x43325A52
HEADER = 64
MAX_W, MAX_H = 1920, 1080
SIZE = HEADER + MAX_W * MAX_H * 4
# Matches the camera (whatsapp-camera MediaStream.cpp): small + 15 fps so a 2-core
# laptop running WhatsApp + Realz Two doesn't freeze. WhatsApp sends ~640x360 anyway.
OUT_W, OUT_H = 640, 360
MAX_FPS = 15


class SharedFrameWriter:
    def __init__(self) -> None:
        self._mm: mmap.mmap | None = None
        self._f = None
        self._seq = 0
        self._failed = False
        self._last = 0.0
        self._view: np.ndarray | None = None

    def _open(self) -> bool:
        if self._mm is not None:
            return True
        if self._failed or os.name != "nt":
            return False
        # Only when the 2.1+ installer set up the Windows 11 camera (it writes this
        # file). Old installs / Windows 10 do no extra work per frame.
        if not (DIR / "vcam-mode.txt").exists():
            self._failed = True
            return False
        try:
            DIR.mkdir(parents=True, exist_ok=True)
            new = not FILE.exists()
            self._f = open(FILE, "r+b" if not new else "w+b")
            if os.path.getsize(FILE) < SIZE:
                self._f.truncate(SIZE)
            self._mm = mmap.mmap(self._f.fileno(), SIZE, access=mmap.ACCESS_WRITE)
            if new:
                # Frame Server (LocalService) must be able to read it.
                subprocess.run(["icacls", str(DIR), "/grant", "*S-1-1-0:(OI)(CI)R"],
                               capture_output=True, timeout=10)
            self._seq = struct.unpack_from("<Q", self._mm, 24)[0] & ~1
            # pixels written IN PLACE through this view — no per-frame copies
            self._view = np.ndarray((OUT_H, OUT_W, 4), np.uint8, buffer=self._mm, offset=HEADER)
            log.info("MF shared frame ready: %s", FILE)
            return True
        except Exception as exc:  # never break the normal virtual camera
            log.warning("MF shared frame unavailable: %s", exc)
            self._failed = True
            self.close()
            return False

    def write(self, frame_bgr: np.ndarray) -> None:
        now = time.monotonic()
        if now - self._last < 1.0 / MAX_FPS:                 # the camera only needs 15 fps
            return
        if not self._open():
            return
        self._last = now
        try:
            h, w = frame_bgr.shape[:2]
            small = frame_bgr if (w, h) == (OUT_W, OUT_H) else                 cv2.resize(frame_bgr, (OUT_W, OUT_H), interpolation=cv2.INTER_LINEAR)
            mm = self._mm
            self._seq += 1                                   # odd = writing
            struct.pack_into("<Q", mm, 24, self._seq)
            struct.pack_into("<IIIII", mm, 0, MAGIC, 1, OUT_W, OUT_H, OUT_W * 4)
            cv2.cvtColor(small, cv2.COLOR_BGR2BGRA, dst=self._view)   # straight into shared memory
            struct.pack_into("<Q", mm, 32, int(time.time() * 1000))
            self._seq += 1                                   # even = complete
            struct.pack_into("<Q", mm, 24, self._seq)
        except Exception as exc:
            log.warning("MF shared frame write failed: %s", exc)

    def close(self) -> None:
        try:
            self._view = None
            if self._mm is not None:
                self._mm.close()
        finally:
            self._mm = None
        try:
            if self._f is not None:
                self._f.close()
        finally:
            self._f = None


shared_frame = SharedFrameWriter()
