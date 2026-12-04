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
let rawPaused = false;       // installer 2.3+: no app is reading "Realz Two Cam" -> send nothing
const pool: ArrayBuffer[] = [];   // reused picture buffers (the page hands them back)

type Msg =
  | { type: "tick"; url: string; token: string; sessionId: string }
  | { type: "pump"; readable: ReadableStream<VideoFrame>; w: number; h: number; fps: number }
  | { type: "rawpump"; readable: ReadableStream<VideoFrame>; w: number; h: number; fps: number; rgbaOk?: boolean }
  | { type: "fps"; fps: number }
  | { type: "pause"; paused: boolean }
  | { type: "giveback"; buf: ArrayBuffer }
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
  if (m.type === "pause") { rawPaused = !!m.paused; return; }
  if (m.type === "giveback") { if (m.buf && pool.length < 4) pool.push(m.buf); return; }
  if (m.type === "rawpump") {
    // DIRECT mode (Windows 11 "Realz Two Cam"): raw BGRA pictures for the camera file.
    // Lighter (owner, 2026-12-04): the picture is read back from the graphics chip
    // ASYNCHRONOUSLY (VideoFrame.copyTo) instead of getImageData — which made the GPU
    // stop and wait every frame (holding up WhatsApp's video too) — and comes out
    // directly as BGRA (no per-pixel conversion loop). Buffers are reused.
    pumping = true;
    const reader = m.readable.getReader();
    const oc = new OffscreenCanvas(m.w, m.h);
    const ctx = oc.getContext("2d")!;
    const size = m.w * m.h * 4;
    rawGap = 1000 / m.fps;
    let last = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type CopyTo = (b: ArrayBuffer, o?: any) => Promise<unknown>;
    // Which byte order does copyTo really give? (Chrome 126 accepts {format:"BGRA"} but
    // still returns RGBA.) Test once with a pure-red pixel.
    let order: "BGRA" | "RGBA" = "RGBA";
    try {
      const t = new OffscreenCanvas(2, 2); const tc = t.getContext("2d")!;
      tc.fillStyle = "rgb(255,0,0)"; tc.fillRect(0, 0, 2, 2);
      const tf = new VideoFrame(t, { timestamp: 0 }); const tb = new ArrayBuffer(16);
      try { await (tf.copyTo.bind(tf) as CopyTo)(tb, { format: "BGRA" }); }
      catch { await (tf.copyTo.bind(tf) as CopyTo)(tb); }
      tf.close();
      order = new Uint8Array(tb)[2] === 255 ? "BGRA" : "RGBA";   // BGRA: red is the 3rd byte
    } catch { /* keep RGBA + swap: always correct */ }
    // installer 2.3+ camera reads RGBA directly -> no conversion at all
    const sendRgba = order === "RGBA" && !!m.rgbaOk;
    try {
      while (pumping) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        const now = performance.now();
        if (rawPaused || now - last < rawGap) { frame.close(); continue; }
        last = now;
        ctx.drawImage(frame, 0, 0, m.w, m.h);
        frame.close();
        const vf = new VideoFrame(oc, { timestamp: 0 });
        let buf = pool.pop();
        if (!buf || buf.byteLength !== size) buf = new ArrayBuffer(size);
        try {
          const copyTo = vf.copyTo.bind(vf) as CopyTo;
          try { await copyTo(buf, { format: "BGRA" }); } catch { await copyTo(buf); }
          if (order === "RGBA" && !sendRgba) {                // RGBA -> BGRA (older cameras)
            const px = new Uint32Array(buf);
            for (let k = 0; k < px.length; k++) {
              const q = px[k];
              px[k] = (q & 0xff00ff00) | ((q & 0xff) << 16) | ((q >>> 16) & 0xff);
            }
          }
        } finally {
          vf.close();
        }
        ws.postMessage({ type: "raw", buf, w: m.w, h: m.h, fmt: sendRgba ? 1 : 0 }, [buf]);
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
