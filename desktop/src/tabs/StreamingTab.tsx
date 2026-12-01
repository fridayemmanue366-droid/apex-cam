import { useEffect, useState } from "react";
import { api, type AudioStatus } from "../api/client";
import { usePipeline } from "../context/PipelineContext";
import { WHATSAPP_DIRECT } from "../lib/whatsappCam";

export function StreamingTab() {
  const { vcamActive, vcamDevice, vcamError, goLive, stopLive } = usePipeline();
  const [audio, setAudio] = useState<AudioStatus | null>(null);

  useEffect(() => {
    const id = setInterval(() => {
      api.audioStatus().then(setAudio).catch(() => setAudio(null));
    }, 1000);
    return () => clearInterval(id);
  }, []);

  return (
    <>
      <section className="panel">
        <h3>Virtual devices</h3>
        <div className="kv">
          <span>Virtual camera</span>
          <span>
            {vcamActive ? (
              <span className="pill ok">LIVE — “{vcamDevice}”</span>
            ) : (
              <span className="pill">Off</span>
            )}
          </span>
          <span>Virtual microphone</span>
          <span>
            {audio?.running ? (
              <span className="pill ok">LIVE — “{audio.output_name}”</span>
            ) : (
              <span className="pill">Off — turn it on in Voice Changer</span>
            )}
          </span>
        </div>
        <div className="row">
          {vcamActive ? (
            <button type="button" className="btn danger" onClick={() => void stopLive()}>
              Stop virtual camera
            </button>
          ) : (
            <button type="button" className="btn primary" onClick={() => void goLive()}>
              📡 Go Live
            </button>
          )}
        </div>
        {vcamError && <p className="error">{vcamError}</p>}
        <p className="muted">
          Going live starts the AI engine (if needed) and publishes its output as a standard
          system camera — Realz Two's virtual camera, listed in your apps as <strong>“Realz Two Cam”</strong> (or <strong>“Apex Cam”</strong> on older installs).
          The camera driver installs with Realz Two — no OBS needed. If you see a driver error above,
          re-run the Realz Two installer and keep the virtual camera option ticked.
        </p>
        <p className="muted">
          <strong>Privacy by design:</strong> the virtual devices carry only the processed Realz Two
          output. Your raw camera feed is never exposed to WhatsApp, Telegram, Zoom, YouCam, or any
          other app.
        </p>
      </section>

      <section className="panel">
        <h3>Selecting Realz Two in your apps</h3>
        <p className="muted">In each app's camera list, pick <strong>“Realz Two Cam”</strong> (older installs: “Apex Cam”) — that's Realz Two's camera.</p>
        {WHATSAPP_DIRECT ? (
          <p className="muted">
            <strong>WhatsApp Desktop</strong> lists “Realz Two Cam” directly on this PC (Windows 11) — no YouCam needed.
            YouCam and OBS still work too if you prefer them.
          </p>
        ) : (
          <p className="muted">
            <strong>Don't see “Realz Two Cam” in an app?</strong> Some newer apps — <strong>WhatsApp Desktop</strong> is
            one — only list certain camera types. For those, use <strong>YouCam</strong> as a bridge: YouCam shows
            Realz Two Cam, and the app shows YouCam. (On Windows 11, the newest Realz Two installer adds a
            camera WhatsApp sees directly.)
          </p>
        )}
        <ul className="list">
          <li><strong>Zoom</strong> — Settings → Video → Camera → “Realz Two Cam”.</li>
          <li><strong>YouCam</strong> — camera/source list → “Realz Two Cam”.</li>
          <li><strong>Discord</strong> — User Settings → Voice &amp; Video → Camera.</li>
          <li><strong>Google Meet</strong> — gear icon → Video → Camera.</li>
          <li><strong>Microsoft Teams</strong> — Settings → Devices → Camera.</li>
          {WHATSAPP_DIRECT ? (
            <li><strong>WhatsApp Desktop</strong> — in a video call, camera → <strong>“Realz Two Cam”</strong>.
              For your voice in sync, turn on <strong>Lip sync</strong> on the V2/V3 page and pick the microphone
              “CABLE Output” in WhatsApp.</li>
          ) : (
            <li><strong>WhatsApp Desktop</strong> — does <em>not</em> list “Realz Two Cam” directly. Use YouCam
              in between: open <strong>YouCam</strong> and choose “Realz Two Cam” as its camera, then in WhatsApp go to
              Settings → Video &amp; audio → Camera → <strong>“CyberLink YouCam”</strong>.</li>
          )}
          <li><strong>Telegram Desktop</strong> — Settings → Calls → Camera.</li>
        </ul>
        <p className="muted">
          For the processed voice, also set the app's <strong>microphone</strong> to
          “CABLE Output (VB-Audio Virtual Cable)” after starting the virtual microphone on the
          Voice Changer page.
        </p>
        <p className="muted">
          While Realz Two is live, pick the virtual camera device in the app's camera list. The
          device is provided through standard OS camera interfaces only — Realz Two never hooks
          into or reverse-engineers specific apps.
        </p>
      </section>
    </>
  );
}
