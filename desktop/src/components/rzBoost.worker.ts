// V3 Low-light boost — rebuilt (2026-12-04).
//
// WHY: V3's AI copies what the webcam sees; in a dim room the picture is dark and
// grainy and V3 looks soft or glitches. This worker measures the brightness about
// twice a second and, only when it is dim, brightens the picture (up to x1.8, a
// touch of contrast).
//
// HOW (fixed): the first version handed V3 a MediaStreamTrackGenerator track and
// V3's video connection (Agora) refused it ("Agora operation failed"). Now the
// worker only PROCESSES frames and sends each one back to the page, which draws it
// on an ordinary canvas; V3 gets canvas.captureStream()'s standard video track.
// Good light: the original frame is passed back untouched (no extra work).
// Flow control: at most 2 frames in flight, so a busy PC drops frames instead of
// piling them up in memory.

const bs = self as unknown as {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
};

const TARGET = 0.45;      // aim for a mid-bright picture (0 = black, 1 = white)
const MAX_GAIN = 1.8;
const PROBE_MS = 500;
const MAX_IN_FLIGHT = 2;

let running = false;
let inFlight = 0;

bs.onmessage = async (e: MessageEvent) => {
  const m = e.data as { type: "start"; readable: ReadableStream<VideoFrame> } | { type: "ack" } | { type: "stop" };
  if (m.type === "ack") { inFlight = Math.max(0, inFlight - 1); return; }
  if (m.type === "stop") { running = false; return; }
  if (m.type !== "start") return;

  running = true;
  const reader = m.readable.getReader();
  const probe = new OffscreenCanvas(32, 18);
  const pctx = probe.getContext("2d", { willReadFrequently: true })!;
  let canvas: OffscreenCanvas | null = null;
  let ctx: OffscreenCanvasRenderingContext2D | null = null;
  let gain = 1, lastProbe = 0, lastReport = 0;

  try {
    while (running) {
      const { value: frame, done } = await reader.read();
      if (done || !frame) break;
      if (inFlight >= MAX_IN_FLIGHT) { frame.close(); continue; }      // page busy: drop
      const now = performance.now();

      if (now - lastProbe >= PROBE_MS) {
        lastProbe = now;
        pctx.drawImage(frame, 0, 0, 32, 18);
        const d = pctx.getImageData(0, 0, 32, 18).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        const luma = sum / (d.length / 4) / 255;
        const want = Math.min(MAX_GAIN, Math.max(1, TARGET / Math.max(luma, 0.05)));
        gain += (want - gain) * 0.3;                                    // ease in/out, no flicker
      }
      if (now - lastReport >= 1000) {
        lastReport = now;
        bs.postMessage({ type: "gain", gain: Math.round(gain * 100) / 100 });
      }

      inFlight++;
      if (gain < 1.04) {                                                // good light: as is
        bs.postMessage({ type: "frame", frame }, [frame]);
        continue;
      }
      const w = frame.displayWidth, h = frame.displayHeight;
      if (!canvas || canvas.width !== w || canvas.height !== h) {
        canvas = new OffscreenCanvas(w, h);
        ctx = canvas.getContext("2d")!;
      }
      ctx!.filter = `brightness(${gain.toFixed(2)}) contrast(1.08) saturate(1.05)`;
      ctx!.drawImage(frame, 0, 0, w, h);
      frame.close();
      const bitmap = canvas.transferToImageBitmap();
      bs.postMessage({ type: "bitmap", bitmap }, [bitmap]);
    }
  } catch { /* track ended */ } finally {
    try { await reader.cancel(); } catch { /* */ }
  }
};

export {};   // module scope (keeps names separate from rzLive.worker)
