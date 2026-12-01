"""Cloud feed — the bridge for Realz Two Server V2 (Vidu) and V3 (Xmax).

Those providers ship BROWSER SDKs (Vidu: AliRTC Web; Xmax: @xmaxai/web-sdk), so
their live session runs in the app window, not in this Python process (unlike
V1/Lucy, which runs here in fal_pro.py). This module is the two-way bridge:

  camera  -> window : the pipeline keeps owning the real webcam (so nothing else
                      fights over it); while a cloud session is active it hands
                      full-resolution camera frames to the window, which feeds
                      them to the provider SDK.
  window  -> vcam   : the window sends the provider's output frames back here and
                      the pipeline publishes them to the virtual camera, with the
                      same watermark rule as Lucy.

Completely separate from Lucy: it only does anything while `active` is True,
and the pipeline checks it before Lucy — the UI never runs both at once.
"""
from __future__ import annotations

import threading
import time

import cv2
import numpy as np

# Lighter for 2-core laptops (owner's laptop froze at 1280 @ 30 fps): 960 wide,
# at most 20 fps, JPEG q80. The AI providers still get a clear 960x540 picture.
CAMERA_WIDTH = 960
MAX_SEND_FPS = 20
STALE_S = 1.5                # output older than this -> show the plain camera instead


class CloudFeed:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.active = False
        self.model = ""                         # "v2" | "v3" — for status only
        self._camera_jpeg: bytes | None = None
        self._camera_at = 0.0
        self._out: np.ndarray | None = None
        self._out_at = 0.0

    # --- lifecycle (called by the window via the API) ------------------------
    def start(self, model: str) -> None:
        with self._lock:
            self.active, self.model = True, model
            self._out, self._out_at = None, 0.0

    def stop(self) -> None:
        with self._lock:
            self.active, self.model = False, ""
            self._out, self._camera_jpeg = None, None

    # --- pipeline side -------------------------------------------------------
    def process(self, frame: np.ndarray) -> np.ndarray:
        """Called by the pipeline for every camera frame while active."""
        h, w = frame.shape[:2]
        now = time.time()
        if now - self._camera_at >= 1.0 / MAX_SEND_FPS:       # don't encode frames nobody needs
            cam = frame
            if w > CAMERA_WIDTH:
                cam = cv2.resize(frame, (CAMERA_WIDTH, int(h * CAMERA_WIDTH / w)), interpolation=cv2.INTER_AREA)
            ok, buf = cv2.imencode(".jpg", cam, [cv2.IMWRITE_JPEG_QUALITY, 80])
            if ok:
                with self._lock:
                    self._camera_jpeg, self._camera_at = buf.tobytes(), now
        with self._lock:
            out, fresh = self._out, time.time() - self._out_at < STALE_S
        if out is None or not fresh:
            return frame                           # no AI output yet -> plain camera
        if out.shape[:2] != (h, w):
            out = cv2.resize(out, (w, h), interpolation=cv2.INTER_LINEAR)
        return out

    # --- window side -----------------------------------------------------------
    def camera_jpeg(self) -> tuple[bytes | None, float]:
        with self._lock:
            return self._camera_jpeg, self._camera_at

    def push_output(self, jpeg: bytes) -> bool:
        if not self.active:
            return False
        img = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            return False
        with self._lock:
            self._out, self._out_at = img, time.time()
        return True

    def status(self) -> dict:
        with self._lock:
            return {"active": self.active, "model": self.model,
                    "has_output": self._out is not None and time.time() - self._out_at < STALE_S}


cloud_feed = CloudFeed()
