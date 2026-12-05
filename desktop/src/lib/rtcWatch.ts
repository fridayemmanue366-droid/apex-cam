// Remembers the app's live video connections (V2 Vidu / V3 Xmax create them inside
// their SDKs) so the signal meter can show the delay of the REAL AI connection while
// live, instead of the long trip to our billing server (owner, 2026-12-05: "CODM shows
// 45 ms, why is Realz Two 300-400?"). Only reads connection stats; changes nothing.
const pcs: RTCPeerConnection[] = [];

(() => {
  const w = window as unknown as { RTCPeerConnection?: typeof RTCPeerConnection; __rzRtcWatch?: boolean };
  if (!w.RTCPeerConnection || w.__rzRtcWatch) return;
  w.__rzRtcWatch = true;
  const P = w.RTCPeerConnection;
  const Wrapped = function (this: unknown, ...a: ConstructorParameters<typeof RTCPeerConnection>) {
    const pc = new P(...a);
    pcs.push(pc);
    return pc;
  } as unknown as typeof RTCPeerConnection;
  Wrapped.prototype = P.prototype;
  Object.setPrototypeOf(Wrapped, P);
  w.RTCPeerConnection = Wrapped;
})();

/** Delay (ms) of the live AI video connection, or null when nothing is live. */
export async function aiRttMs(): Promise<number | null> {
  for (let i = pcs.length - 1; i >= 0; i--) if (pcs[i].connectionState === "closed") pcs.splice(i, 1);
  let best: number | null = null;
  for (const pc of pcs) {
    if (pc.connectionState !== "connected") continue;
    try {
      const st = await pc.getStats();
      st.forEach((r) => {
        const x = r as { type: string; nominated?: boolean; state?: string; currentRoundTripTime?: number };
        if (x.type === "candidate-pair" && x.nominated && x.state === "succeeded" && x.currentRoundTripTime) {
          const ms = Math.round(x.currentRoundTripTime * 1000);
          best = best == null ? ms : Math.min(best, ms);
        }
      });
    } catch { /* closed meanwhile */ }
  }
  return best;
}

/** Total AI video frames RECEIVED + decoded on live connections (independent of whether
 *  the preview is painted — a covered window stops painting but keeps decoding). */
export async function aiFramesDecoded(): Promise<number | null> {
  let total: number | null = null;
  for (const pc of pcs) {
    if (pc.connectionState === "closed") continue;
    try {
      const st = await pc.getStats();
      st.forEach((r) => {
        const x = r as { type: string; kind?: string; framesDecoded?: number };
        if (x.type === "inbound-rtp" && x.kind === "video") total = (total ?? 0) + (x.framesDecoded || 0);
      });
    } catch { /* closed meanwhile */ }
  }
  return total;
}
