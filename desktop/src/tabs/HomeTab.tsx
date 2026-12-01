import { useEffect, useState } from "react";
import { api, type Capabilities } from "../api/client";
import { AiEngineControl } from "../components/AiEngineControl";
import { DualPreview } from "../components/DualPreview";
import { useMedia } from "../context/MediaContext";
import { goToTab } from "./nav";
import { WHATSAPP_DIRECT } from "../lib/whatsappCam";

export function HomeTab() {
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const { running, stop } = useMedia();

  useEffect(() => {
    api.capabilities().then(setCaps).catch(() => setCaps(null));
  }, []);

  return (
    <>
      <section className="preview">
        <DualPreview />
        {running && (
          <button type="button" className="btn stop-btn" onClick={stop}>
            Stop camera
          </button>
        )}
      </section>

      <AiEngineControl />

      {/* Owner redesign (2026-11-29): a plain 3-step guide instead of the old
          technical "System / Roadmap" box. Each step jumps to its page. */}
      <section className="panel">
        <h3>How to use it — 3 steps</h3>
        <div className="rz-steps">
          <div className="rz-step">
            <span className="rz-step-n">1</span>
            <h4>Choose a face</h4>
            <p>Add a photo of the face you want to become and turn face swap on.</p>
            <button type="button" className="btn primary" onClick={() => goToTab("Face")}>Open Face Swap</button>
          </div>
          <div className="rz-step">
            <span className="rz-step-n">2</span>
            <h4>Check your camera</h4>
            <p>Pick your webcam and, if you like, blur or replace your background.</p>
            <button type="button" className="btn" onClick={() => goToTab("Camera")}>Open Camera</button>
          </div>
          <div className="rz-step">
            <span className="rz-step-n">3</span>
            <h4>Use it in your apps</h4>
            <p>In WhatsApp, Zoom, Meet, OBS or TikTok Live, choose <b>“Realz Two Cam”</b> as your camera.{WHATSAPP_DIRECT ? "" : " For WhatsApp, go through YouCam."}</p>
            <button type="button" className="btn" onClick={() => goToTab("Streaming")}>Show me how</button>
          </div>
        </div>
        <p className="muted" style={{ margin: "14px 0 0" }}>
          Your graphics card:{" "}
          {caps
            ? caps.gpu.available ? caps.gpu.name : "not detected — face swap will run slower on the processor"
            : "checking…"}
        </p>
      </section>
    </>
  );
}
