import { useEffect, useRef, useState } from "react";
import { CLOUD } from "../api/cloud";
import { aiRttMs } from "../lib/rtcWatch";

// Always-on signal indicator (owner, 2026-12-04: "automatic, like CODM shows its own").
// Every 5 s: while LIVE, the delay of the real AI video connection; otherwise one tiny
// request to the nearest internet edge (Cloudflare, e.g. Cape Town for Nigeria) — not the
// long trip to our billing server in Frankfurt, which made good lines look weak.
// Clicking it runs the full internet check in the engine (download / upload Mbps).
const ENGINE = "http://127.0.0.1:8790";

// Steadiness of the line (owner, 2026-12-05: Starlink was fast but lost 37% of packets
// with big delay spikes, and the old "slow internet" rule never noticed). Uses only the
// tiny idle checks below (no extra data): the last minute of samples, failures = -1.
const idle: number[] = [];
export function lineUnsteady(): boolean {
  const ok = idle.filter((x) => x >= 0);
  const fails = idle.length - ok.length;
  if (idle.length < 4) return false;                    // not enough to judge: assume fine
  if (fails >= 2) return true;
  const sorted = [...ok].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  let jit = 0;
  for (let i = 1; i < ok.length; i++) jit += Math.abs(ok[i] - ok[i - 1]);
  jit = ok.length > 1 ? jit / (ok.length - 1) : 0;
  return median > 400 || jit > 60;
}
const note = (v: number) => { idle.push(v); if (idle.length > 12) idle.shift(); };

type Full = { state: "idle" | "checking" | "done"; verdict?: string; message?: string;
              down?: number; up?: number; ping?: number };

export default function NetSignal() {
  const [ms, setMs] = useState<number | null>(null);      // null = not measured yet
  const [offline, setOffline] = useState(false);
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<Full>({ state: "idle" });
  const hist = useRef<number[]>([]);

  useEffect(() => {
    let alive = true;
    let busy = false;
    const ping = async () => {
      if (busy || document.hidden) return;                // no pings while the window is hidden
      busy = true;
      const live = await aiRttMs().catch(() => null);
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 4000);
      const t0 = performance.now();
      try {
        if (live == null) await fetch(`${CLOUD}/cdn-cgi/trace`, { cache: "no-store", mode: "no-cors", signal: ctl.signal });
        const d = live ?? Math.round(performance.now() - t0);
        if (live == null) note(d);
        hist.current = [...hist.current.slice(-2), d];    // smooth over the last 3
        if (alive) { setMs(Math.round(hist.current.reduce((a, b) => a + b, 0) / hist.current.length)); setOffline(false); }
      } catch {
        if (live == null) note(-1);
        if (alive) setOffline(true);
      } finally { clearTimeout(to); busy = false; }
    };
    void ping();
    const t = setInterval(ping, 5000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const level = offline ? 0 : ms == null ? -1 : ms < 150 ? 4 : ms < 300 ? 3 : ms < 500 ? 2 : 1;
  const cls = level <= 1 ? "bad" : level === 2 ? "mid" : "good";
  const word = offline ? "No internet" : ms == null ? "Checking…" :
    level === 4 ? "Great connection" : level === 3 ? "Good connection" : level === 2 ? "Okay connection" : "Weak connection — the video may lag";

  const runFull = async () => {
    setFull({ state: "checking" });
    try {
      const r = await fetch(`${ENGINE}/system/net-test`, { method: "POST" });
      if (r.status === 404) {
        setFull({ state: "done", verdict: "weak", message: "Close and reopen Realz Two once to get the speed test." });
        return;
      }
      const d = await r.json();
      setFull({ state: "done", verdict: d.verdict, message: d.message, down: d.down_mbps, up: d.up_mbps, ping: d.ping_ms });
    } catch {
      setFull({ state: "done", verdict: "weak", message: "Couldn't check right now — please try again." });
    }
  };

  return (
    <span className="rz-sig-wrap">
      <button type="button" className={`rz-sig ${cls}`} onClick={() => setOpen((v) => !v)}
              title={`${word}${ms != null && !offline ? ` · ${ms} ms delay` : ""} — click for a full internet check`}>
        <span className="rz-sig-bars" aria-hidden>
          {[1, 2, 3, 4].map((i) => <i key={i} className={i <= level ? "on" : ""} style={{ height: 3 + i * 3 }} />)}
        </span>
        <span className="rz-sig-ms">{offline ? "offline" : ms == null ? "…" : `${ms} ms`}</span>
      </button>
      {open && (
        <span className="rz-sig-pop">
          <b>{word}</b>
          <span className="pro-muted">
            This shows how fast your internet answers, checked by itself every few seconds. More green bars and a smaller number are better. Above 500 ms the AI video may lag. Tap the button for your full speed.
          </span>
          <button type="button" className="rz-bar-chip" disabled={full.state === "checking"} onClick={() => void runFull()}>
            {full.state === "checking" ? "Testing your speed… (about 10 s)" : "📶 Test my internet speed"}
          </button>
          {full.state === "done" && (
            <span className={`rz-netcheck-result ${full.verdict}`}>
              {full.message}
              {full.down != null && <><br /><b>{full.down} Mbps</b> download · <b>{full.up} Mbps</b> upload · {full.ping} ms delay</>}
            </span>
          )}
          <button type="button" className="pro-linkbtn" onClick={() => setOpen(false)}>Close</button>
        </span>
      )}
    </span>
  );
}
