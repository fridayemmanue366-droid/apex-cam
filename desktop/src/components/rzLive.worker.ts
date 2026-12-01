// Realz Two V2/V3 background worker (2026-11-29).
//
// WHY: customers minimize or cover the Realz Two window while WhatsApp/Zoom is in
// front. Chromium then throttles the PAGE's timers to one wake-up per minute
// (measured on our Electron 31: the 25 fps frame pump froze and the 2 s billing
// tick arrived every 60 s). A dedicated worker is NOT throttled (measured: full
// rate for 4.5 min minimized), so the two things that must keep running live here:
//   - "tick":  the 2 s billing heartbeat to our server (/studio/live/tick)
//   - "pump":  the provider's AI output track -> JPEG frames for the virtual camera
// The page forwards the JPEGs to the local engine's WebSocket.

// Typed view of the worker global (the project compiles with the DOM lib, whose
// window-style postMessage signature doesn't match a worker's).
const ws = self as unknown as {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
  close: () => void;
};

let tickTimer: ReturnType<typeof setInterval> | undefined;
let pumping = false;
let rawGap = 1000 / 15;      // DIRECT camera frame gap; lowered to 10 fps when the PC is overloaded

type Msg =
  | { type: "tick"; url: string; token: string; sessionId: string }
  | { type: "pump"; readable: ReadableStream<VideoFrame>; w: number; h: number; fps: number }
  | { type: "rawpump"; readable: ReadableStream<VideoFrame>; w: number; h: number; fps: number }
  | { type: "fps"; fps: number }
  | { type: "stop" };

ws.onmessage = async (e: MessageEvent) => {
  const m = e.data as Msg;
  if (m.type === "tick") {
    if (tickTimer) clearInterval(tickTimer);
    const send = async () => {
      try {
        const f = new FormData();
        f.append("session_id", m.sessionId);
        f.append("streaming", "true");
        const r = await fetch(`${m.url}/studio/live/tick`, {
          method: "POST", body: f, headers: { Authorization: `Bearer ${m.token}` },
        });
        if (r.ok && (await r.json()).stopped) ws.postMessage({ type: "stopped" });
      } catch { /* network blip: the next tick bills the gap (server caps it) */ }
    };
    tickTimer = setInterval(send, 2000);
    return;
  }
  if (m.type === "pump") {
    pumping = true;
    const reader = m.readable.getReader();
    const oc = new OffscreenCanvas(m.w, m.h);
    const ctx = oc.getContext("2d")!;
    const minGap = 1000 / m.fps;
    let last = 0;
    try {
      while (pumping) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        const now = performance.now();
        if (now - last < minGap) { frame.close(); continue; }
        last = now;
        ctx.drawImage(frame, 0, 0, m.w, m.h);
        frame.close();
        const buf = await (await oc.convertToBlob({ type: "image/jpeg", quality: 0.85 })).arrayBuffer();
        ws.postMessage({ type: "frame", buf }, [buf]);
      }
    } finally {
      try { await reader.cancel(); } catch { /* already closed */ }
    }
    return;
  }
  if (m.type === "fps") {
    if (m.fps >= 5 && m.fps <= 30) rawGap = 1000 / m.fps;
    return;
  }
  if (m.type === "rawpump") {
    // DIRECT mode (Windows 11 "Realz Two Cam"): small raw BGRA frames for the camera
    // file — no JPEG encode here and no JPEG decode in the engine (the old path did
    // ~4 extra conversions per frame and froze 2-core laptops).
    pumping = true;
    const reader = m.readable.getReader();
    const oc = new OffscreenCanvas(m.w, m.h);
    const ctx = oc.getContext("2d", { willReadFrequently: true })!;
    rawGap = 1000 / m.fps;
    let last = 0;
    try {
      while (pumping) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        const now = performance.now();
        if (now - last < rawGap) { frame.close(); continue; }
        last = now;
        ctx.drawImage(frame, 0, 0, m.w, m.h);
        frame.close();
        const img = ctx.getImageData(0, 0, m.w, m.h);
        const px = new Uint32Array(img.data.buffer);
        for (let i = 0; i < px.length; i++) {          // RGBA -> BGRA (what the camera expects)
          const p = px[i];
          px[i] = (p & 0xff00ff00) | ((p & 0xff) << 16) | ((p >>> 16) & 0xff);
        }
        ws.postMessage({ type: "raw", buf: img.data.buffer, w: m.w, h: m.h }, [img.data.buffer]);
      }
    } finally {
      try { await reader.cancel(); } catch { /* already closed */ }
    }
    return;
  }
  if (m.type === "stop") {
    if (tickTimer) clearInterval(tickTimer);
    pumping = false;
    ws.close();
  }
};
