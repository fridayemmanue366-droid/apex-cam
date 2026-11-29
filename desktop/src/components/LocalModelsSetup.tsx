// Realz Two Local — AI model setup (owner, 2026-11-29).
//
// The installer no longer downloads the ~3 GB of AI models: most customers use
// the Cloud engines, which don't need them. Instead, the FIRST thing a customer
// sees on entering Realz Two Local (while the essential models are missing) is
// this page: what the models are, how big, and "Download now" / "Skip for now".
// Skipping lets them look around Local, with <LocalModelsNotice> pinned at the
// top until the models are in. The download itself is the engine's existing,
// resumable downloader (/setup/models) — finished files are skipped and
// half-finished ones continue, so a dropped connection never starts over.

import { useEffect, useRef, useState } from "react";
import { api, type ModelsStatus } from "../api/client";

const gb = (mb: number) => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.max(1, Math.round(mb))} MB`);

/** MB still to download (everything the downloader will fetch: core + extra). */
function remainingMb(s: ModelsStatus): number {
  return s.models.filter((m) => m.status !== "installed").reduce((t, m) => t + m.mb, 0);
}

/** Polls the local engine's model status (the engine can take a few seconds to start). */
function useModelsStatus(intervalMs: number) {
  const [s, setS] = useState<ModelsStatus | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const fails = useRef(0);
  useEffect(() => {
    let alive = true;
    const poll = () => api.modelsStatus()
      .then((r) => { if (alive) { fails.current = 0; setUnreachable(false); setS(r); } })
      .catch(() => { if (alive && ++fails.current >= 8) setUnreachable(true); });
    poll();
    const t = window.setInterval(poll, intervalMs);
    return () => { alive = false; window.clearInterval(t); };
  }, [intervalMs]);
  return { s, unreachable };
}

export function LocalModelsSetup({ onContinue }: { onContinue: () => void }) {
  const { s, unreachable } = useModelsStatus(1000);
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ready = !!s && s.core_missing.length === 0 && !s.running;
  // Opened while everything is already installed (e.g. a returning customer):
  // nothing to set up, go straight in.
  const sawMissing = useRef(false);
  if (s && s.core_missing.length > 0) sawMissing.current = true;
  useEffect(() => { if (ready && !sawMissing.current) onContinue(); }, [ready, onContinue]);

  const start = () => {
    setStarting(true); setErr(null);
    api.modelsDownload()
      .catch(() => setErr("Couldn't start the download — please check your internet connection and try again."))
      .finally(() => setStarting(false));
  };

  let body;
  if (!s) {
    body = unreachable ? (
      <>
        <h1>We couldn't check the AI models</h1>
        <p className="rz-setup-lead">The Realz Two engine didn't respond. Please close and reopen Realz Two Cam.
          You can still look around in the meantime.</p>
        <div className="rz-setup-actions">
          <button type="button" className="rz-setup-skip" onClick={onContinue}>Continue to Realz Two Local</button>
        </div>
      </>
    ) : <p className="rz-setup-lead">Checking your AI models…</p>;
  } else if (ready && sawMissing.current) {
    body = (
      <>
        <div className="rz-setup-badge ok">✓ Ready</div>
        <h1>You're all set</h1>
        <p className="rz-setup-lead">The AI models are installed. GPU face swap is ready to use.</p>
        <div className="rz-setup-actions">
          <button type="button" className="rz-setup-primary" onClick={onContinue}>Start Realz Two Local →</button>
        </div>
      </>
    );
  } else if (s.running) {
    const pct = Math.round(s.progress * 100);
    body = (
      <>
        <div className="rz-setup-badge">Downloading</div>
        <h1>Downloading the AI models</h1>
        <p className="rz-setup-lead">This happens only once. If your connection drops, it picks up where it
          stopped — nothing is lost.</p>
        <div className="rz-setup-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <div style={{ width: `${pct}%` }} />
        </div>
        <div className="rz-setup-progress-line">
          <span>{pct}%</span>
          <span>{s.current ? `Now: ${s.current}` : "Preparing…"}</span>
        </div>
        <ModelList s={s} />
        <div className="rz-setup-actions">
          <button type="button" className="rz-setup-skip" onClick={onContinue}>
            Continue in the background
          </button>
        </div>
        <p className="rz-setup-fine">You can keep using Realz Two while this runs. GPU face swap starts working
          as soon as the download finishes.</p>
      </>
    );
  } else {
    const failed = s.failed.length > 0;
    const left = remainingMb(s);
    body = (
      <>
        <div className="rz-setup-badge">One-time setup</div>
        <h1>Set up Realz Two Local</h1>
        <p className="rz-setup-lead">GPU face swap runs entirely on your own computer, so it needs its AI models
          on your PC first. This is a one-time download.</p>
        <ul className="rz-setup-points">
          <li><b>Size:</b> about {gb(left)} — Wi-Fi or a strong connection is recommended.</li>
          <li><b>Safe to interrupt:</b> if your connection drops, it resumes where it stopped.</li>
          <li><b>Private:</b> once downloaded, face swap works offline — your camera never leaves your PC.</li>
          <li><b>Not needed for Cloud:</b> Realz Two Server (V1, V2, V3) works without this download.</li>
        </ul>
        {failed && (
          <p className="rz-setup-warn">The last download didn't finish ({s.failed.join(", ")}). Press the button to
            resume — finished files are kept.</p>
        )}
        {err && <p className="rz-setup-warn">{err}</p>}
        <div className="rz-setup-actions">
          <button type="button" className="rz-setup-primary" disabled={starting} onClick={start}>
            {starting ? "Starting…" : failed ? `Resume download (${gb(left)})` : `Download AI models (${gb(left)})`}
          </button>
          <button type="button" className="rz-setup-skip" onClick={onContinue}>Skip for now</button>
        </div>
        <p className="rz-setup-fine">If you skip, you can look around Realz Two Local, but GPU face swap won't work
          until the models are downloaded. You can start the download any time from the notice at the top.</p>
      </>
    );
  }

  return (
    <div className="rz-home rz-setup">
      <div className="rz-setup-card">{body}</div>
    </div>
  );
}

function ModelList({ s }: { s: ModelsStatus }) {
  return (
    <ul className="rz-setup-models">
      {s.models.map((m) => (
        <li key={m.name} className={m.status}>
          <span>{m.status === "installed" ? "✓" : m.name === s.current ? "↓" : "·"}</span>
          <span className="name">{m.name}</span>
          <span className="size">{gb(m.mb)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Pinned at the top of every Realz Two Local page while the essential models are missing. */
export function LocalModelsNotice({ onOpenSetup }: { onOpenSetup: () => void }) {
  const { s } = useModelsStatus(4000);
  if (!s || (s.core_missing.length === 0 && !s.running)) return null;
  const pct = Math.round(s.progress * 100);
  return (
    <div className="rz-models-notice">
      {s.running ? (
        <span><b>Downloading AI models… {pct}%</b> — GPU face swap starts working when this finishes.</span>
      ) : (
        <span><b>AI models not installed.</b> GPU face swap won't work until you download them
          (about {gb(remainingMb(s))}, one time).</span>
      )}
      <button type="button" onClick={onOpenSetup}>{s.running ? "View progress" : "Download now"}</button>
    </div>
  );
}
