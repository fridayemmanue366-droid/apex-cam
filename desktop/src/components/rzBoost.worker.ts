// V3 Low-light boost (2026-12-02, live; built and parked as a test on 2026-12-01).
//
// WHY: V3's AI copies what the webcam sees. In a dim room the webcam picture is
// dark and grainy, and V3 looks soft or glitches. This worker sits between the
// webcam and V3: about twice a second it measures how bright the picture is and,
// only when it is dim, brightens it (up to x1.8) with a touch of contrast before
// V3 receives it. In good light it passes frames through untouched (no work).
// Runs in a worker so the window (and WhatsApp) aren't slowed down.

const bs = self as unknown as {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage: (msg: unknown) => void;
};

const TARGET = 0.45;     // aim for a mid-bright picture (0 = black, 1 = white)
const MAX_GAIN = 1.8;
const PROBE_MS = 500;

let running = false;

bs.onmessage = async (e: MessageEvent) => {
  const m = e.data as { type: "start"; readable: ReadableStream<VideoFrame>; writable: WritableStream<VideoFrame> }
    | { type: "stop" };
  if (m.type === "stop") { running = false; return; }
  if (m.type !== "start") return;

  running = true;
  const reader = m.readable.getReader();
  const writer = m.writable.getWriter();
  const probe = new OffscreenCanvas(32, 18);
  const pctx = probe.getContext("2d", { willReadFrequently: true })!;
  let canvas: OffscreenCanvas | null = null;
  let ctx: OffscreenCanvasRenderingContext2D | null = null;
  let gain = 1, lastProbe = 0, lastReport = 0;

  try {
    while (running) {
      const { value: frame, done } = await reader.read();
      if (done || !frame) break;
      const now = performance.now();

      if (now - lastProbe >= PROBE_MS) {
        lastProbe = now;
        pctx.drawImage(frame, 0, 0, 32, 18);
        const d = pctx.getImageData(0, 0, 32, 18).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        const luma = sum / (d.length / 4) / 255;
        const want = Math.min(MAX_GAIN, Math.max(1, TARGET / Math.max(luma, 0.05)));
        gain += (want - gain) * 0.3;                       // ease in/out, no flicker
      }
      if (now - lastReport >= 1000) {
        lastReport = now;
        bs.postMessage({ type: "gain", gain: Math.round(gain * 100) / 100 });
      }

      if (gain < 1.04) {                                   // good light: pass through
        await writer.write(frame);
        continue;
      }
      const w = frame.displayWidth, h = frame.displayHeight;
      if (!canvas || canvas.width !== w || canvas.height !== h) {
        canvas = new OffscreenCanvas(w, h);
        ctx = canvas.getContext("2d")!;
      }
      ctx!.filter = `brightness(${gain.toFixed(2)}) contrast(1.08) saturate(1.05)`;
      ctx!.drawImage(frame, 0, 0, w, h);
      const out = new VideoFrame(canvas, { timestamp: frame.timestamp });
      frame.close();
      await writer.write(out);
    }
  } catch { /* track ended */ } finally {
    try { await reader.cancel(); } catch { /* */ }
    try { await writer.close(); } catch { /* */ }
  }
};

export {};   // module scope (keeps names separate from rzLive.worker)
