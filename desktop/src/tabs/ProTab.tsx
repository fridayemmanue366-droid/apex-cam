import { useEffect, useRef, useState } from "react";
import { api, getAiCameraIndex, setAiCameraIndex, type CameraInfo, type ProStatus } from "../api/client";
import NetSignal from "../components/NetSignal";
import { cloud, getToken, signedIn, type Account, type LicensePricing, type Pkg } from "../api/cloud";
import { DualPreview } from "../components/DualPreview";
import { ProAuth } from "../components/ProAuth";
import { WatermarkNoticeModal } from "../components/WatermarkNoticeModal";
import { CloudPausedModal } from "../components/CloudPausedModal";
import { SafeSharePicker, type PickerHandle } from "../components/SafeSharePicker";
import { RealzLive } from "../components/RealzLive";
import { RealzCredits } from "../components/RealzCredits";
import { usePipeline } from "../context/PipelineContext";
import {
  MIN_REFERENCE_S,
  MicRecorder,
  decodeToMonoPCM,
  encodeWav,
  rms,
} from "../lib/audioRecorder";
import frontendVersionTxt from "../../public/frontend-version.txt?raw";
import { RealzLogoMark } from "../components/RealzLogo";

// Apex Pro — its OWN universe, separate from local Apex Cam: its own sign-in,
// its own pay-per-call credits, its own cloud engine (currently Lucy Realtime,
// via fal). Each model gets its own tab, each tab its own Playground / About /
// Privacy pages — only models that are actually built and verified are listed;
// nothing here is a stub for something half-working.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Baked in at build time (publish-update.ps1 bumps it before building), so the
// screen always shows the version it really is -- proof an update landed.
const SCREEN_VERSION = frontendVersionTxt.trim() || "?";

// What the customer sees while GO LIVE is still setting up (engine `stage`).
const STAGE_TEXT: Record<string, string> = {
  camera: "Starting your camera…",
  connecting: "Connecting to Realz Two V1…",
  busy: "Realz Two V1 is currently serving a high number of users — retrying for you…",
  starting: "Realz Two V1 is getting ready — your video appears in a few seconds…",
  reconnecting: "Reconnecting to Realz Two V1…",
};

type SubPage = "playground" | "about" | "privacy";

interface ModelDef {
  id: string;
  name: string;
  icon: string;
  tag: string;
  status: "available";
}

// Add a new model here ONLY once it's actually wired, verified, and (per the
// design decision) has its own independent reference photo + prompt — not a
// slot shared with another model. Today there is exactly one.
// Owner decision (2026-11-27): Apex Pro is Lucy Realtime only. Apex Image,
// Lucy Restyle and Voice Note are removed (step 1: hidden here; their code is
// still in this file until step 2 deletes it once the owner is happy).
// Realz Two Server (2026-11-28): three cloud engines under our own names — the
// providers are only named in the Privacy Policy / Terms. V1 = Lucy (fal),
// V2 = Vidu S2-Editing, V3 = Xmax X2.1. Each has its own page and session.
const MODELS: ModelDef[] = [
  { id: "lucy-realtime", name: "Realz Two V1", icon: "①",
    tag: "Great quality · sharp and detailed", status: "available" },
  { id: "rz-v2", name: "Realz Two V2", icon: "②",
    tag: "Cheaper · good quality · may refuse celebrity look-alikes", status: "available" },
  { id: "rz-v3", name: "Realz Two V3", icon: "③",
    tag: "Cheapest · great quality · needs good lighting and a steady pose", status: "available" },
];

// Ready-made faces to test Lucy Realtime with, no upload needed. Every one
// is AI-generated — a person who does not exist, not a real photo of a real
// person — specifically so there's no likeness/publicity-rights question at
// all, unlike even a "free to use" stock photo of an actual person (that
// license usually covers copying the image, not using someone's real
// identity for face-swapping, which is a separate legal question the
// license doesn't answer).
const PERSONA_GALLERY = [
  { name: "woman_professional", label: "Woman (professional)" },
  { name: "man_young", label: "Man (young)" },
  { name: "woman_older", label: "Woman (older)" },
  { name: "man_older", label: "Man (older)" },
  { name: "woman_casual", label: "Woman (casual)" },
];

// Real, working presets — a live pitch shift on the same local engine the
// Voice tab uses (no cloud call, no missing model, works on any machine).
// Labeled by what the tech actually does, not a specific cloned identity.
const VOICES = [
  { name: "Slightly Deeper", semitones: -2 },
  { name: "Deeper", semitones: -5 },
  { name: "Slightly Higher", semitones: 2 },
  { name: "Higher", semitones: 5 },
];

// Click-to-fill examples — proof the prompt box isn't a fixed menu, shown as
// real instructions rather than described in prose.
const IMAGE_PRESETS = [
  "Swap this face for the reference photo",
  "Make them hold a red umbrella",
  "Change the background to a beach at sunset",
  "Remove the person on the left",
  "Give her a short black bob",
  "Add sunglasses and a leather jacket",
  "Make it look like a rainy night in Tokyo",
  "Turn this into a professional studio headshot",
];

// Spec-sheet tags for the About page — a capability list, not a paragraph.
const IMAGE_CAPS = [
  "Face swap", "Object add / remove / replace", "Background change",
  "Hair & clothing restyle", "Lighting & weather", "Color grade",
  "Style transfer", "Upscale / cleanup",
];

const RESTYLE_PRESETS = [
  "Anime style, vibrant colors",
  "Oil painting, visible brush strokes",
  "Claymation / stop-motion look",
  "Cyberpunk neon aesthetic",
  "Watercolor sketch",
  "1980s VHS film grain",
];

const RESTYLE_CAPS = [
  "Full art-style transfer", "Anime / cartoon / painterly looks",
  "Color grade & film-stock looks", "Text-prompt OR reference-image style",
];

const SUB_PAGES: { id: SubPage; label: string }[] = [
  { id: "playground", label: "Playground" },
  { id: "about", label: "About" },
  { id: "privacy", label: "Privacy" },
];

export function ProTab({ onExit }: { onExit: () => void }) {
  const pipeline = usePipeline();
  const [pro, setPro] = useState<ProStatus | null>(null);
  const [entered, setEntered] = useState(false);
  // V3 is the default engine (owner, 2026-12-02): cheapest for customers, best margin for us.
  const [modelId, setModelId] = useState<string>("rz-v3");
  const [acctOpen, setAcctOpen] = useState(false);          // header account menu
  // Owner: ONLY the Credits page opens at its top (the shared <main className="content">
  // otherwise keeps the previous page's scroll position).
  useEffect(() => {
    if (modelId === "credits") document.querySelector("main.content")?.scrollTo({ top: 0 });
  }, [modelId]);
  const [sub, setSub] = useState<SubPage>("playground");
  const [prompt, setPrompt] = useState("");
  const [engineVersion, setEngineVersion] = useState("…");
  useEffect(() => {
    fetch("http://127.0.0.1:8790/health").then((r) => r.json())
      .then((h) => setEngineVersion(String(h.update ?? "?"))).catch(() => setEngineVersion("?"));
  }, []);
  const [voice, setVoice] = useState<number>(0);
  const [pricing, setPricing] = useState<{ usd_per_minute: number; charge_currency: string; charge_per_minute: number } | null>(null);
  const [imgPricing, setImgPricing] = useState<{ credits: number; currency: string; usd: number; charge: number } | null>(null);
  // Live per-second sell rate for every metered mode, straight from the cloud
  // server — NOT the local /pro/pricing fallback above, which is a hand-
  // maintained constant that drifts from the real, admin-tunable rate (it
  // was showing $0.05/sec while the real rate was $0.0652/sec at the time
  // this was fixed). video/restyle each have their own independent margin
  // now, not a fixed ratio of live's, so this can't be computed client-side
  // either — it has to be fetched.
  const [rates, setRates] = useState<{ live_usd_per_sec: number; video_usd_per_sec: number;
    restyle_usd_per_sec: number; cloud_paused: boolean; cloud_paused_message: string;
    rz_v2_usd_per_sec?: number; rz_v3_usd_per_sec?: number; rz_v2_rate?: number; rz_v3_rate?: number;
    v1_end_date?: string; v1_retired?: boolean } | null>(null);
  // Once V1 is retired, never sit on its (dead) page — open V2 instead.
  useEffect(() => {
    if (rates?.v1_retired && modelId === "lucy-realtime") setModelId("rz-v3");
  }, [rates?.v1_retired, modelId]);
  const refFile = useRef<PickerHandle>(null);

  // Cloud account — credits live on our server, tied to this login (so they
  // follow the user to any PC and can't be edited locally).
  const [account, setAccount] = useState<Account | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  useEffect(() => {
    if (signedIn()) {
      cloud.me().then(setAccount)
        .catch(() => { cloud.logout(); setAccount(null); })
        .finally(() => setAuthChecked(true));
    } else {
      setAuthChecked(true);
    }
  }, []);

  // Keep the LOCAL backend's per-frame watermark decision in sync whenever
  // `account` is refreshed from anywhere in this tab (many call sites do
  // `cloud.me().then(setAccount)` — watching the value itself here, rather
  // than adding this call at every one of them, means none can be missed).
  //
  // REAL BUG FIXED (2026-09-22): this used to run `?? false` while `account`
  // was still null (e.g. every time this tab remounts, which the sidebar's
  // ternary render does on every navigation away-and-back) and actually
  // push that wrong "unlicensed" false to the local pipeline BEFORE the
  // real value arrived. If the user navigated away again quickly, the
  // corrective real sync (inside cloud.me().then(setAccount)) never landed
  // on a still-mounted component, leaving the local app stuck reporting
  // unlicensed even for a genuinely licensed account. Now this only ever
  // sends a value once we actually HAVE one.
  useEffect(() => {
    if (account) api.setLicensed(account.licensed).catch(() => undefined);
  }, [account]);

  // Packages come LIVE from the cloud server — adding, removing or repricing a
  // package updates every customer instantly, with no app update.
  const [pkgs, setPkgs] = useState<Pkg[]>([]);

  useEffect(() => {
    api.getPro().then((p) => {
      setPro(p);
      setPrompt(p.prompt);
      if (p.enabled) setEntered(true);
    }).catch(() => setPro(null));
    api.getProPricing().then(setPricing).catch(() => undefined);
    cloud.imagePricing().then(setImgPricing).catch(() => undefined);
    cloud.studioPricing().then(setRates).catch(() => undefined);
    cloud.packages().then(setPkgs).catch(() => undefined);
    api.getVoiceParams().then((p) => setVoice(p.pitch)).catch(() => undefined);
  }, []);


  // Poll the balance + engine status while inside the universe. A 401 here
  // means the token just went stale (call() already cleared it) — drop
  // `account` too, so the UI falls back to the sign-in gate immediately
  // instead of showing a cached balance while every real request underneath
  // silently fails with "Not signed in".
  useEffect(() => {
    if (!entered) return;
    const t = setInterval(() => {
      cloud.me().then(setAccount).catch(() => { if (!signedIn()) setAccount(null); });
      api.getPro().then(setPro).catch(() => undefined);
    }, 1500);
    return () => clearInterval(t);
  }, [entered]);

  // Owner (2026-09-24): open the camera as soon as Apex Pro is opened, not at
  // GO LIVE -- the webcam takes ~5s to start, and GO LIVE now waits for a real
  // camera frame before connecting to Lucy. Local only: no credit is used
  // until GO LIVE actually connects. Released again on leaving Apex Pro,
  // unless it was already running before or Lucy is live.
  const proEnabledRef = useRef(false);
  useEffect(() => { proEnabledRef.current = !!pro?.enabled; }, [pro?.enabled]);
  useEffect(() => {
    // DIRECT camera mode (Windows 11 "Realz Two Cam", 2026-12-01): V2/V3 open the webcam
    // themselves and V1 GO LIVE starts the engine camera when needed — so DON'T keep
    // the engine camera + face detection running in the background. Measured: it used
    // 50-60% of a 2-core laptop while idle, and with lip-sync audio on top WhatsApp froze.
    if (typeof (window as unknown as { rzCam?: { frame?: unknown } }).rzCam?.frame === "function") return;
    let startedHere = false;
    if (!pipeline.active && !pipeline.starting) {
      startedHere = true;
      pipeline.start().catch(() => undefined);
    }
    return () => {
      if (startedHere && !proEnabledRef.current) pipeline.stop().catch(() => undefined);
    };
    // Once per visit to Apex Pro, on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Independent of `entered` (the pause banner has to be visible BEFORE
  // someone clicks GO LIVE, not only after) — refreshes the owner's cloud-
  // pause kill switch periodically so it takes effect for people already
  // sitting on this screen, not only on next launch.
  useEffect(() => {
    const t = setInterval(() => {
      cloud.studioPricing().then(setRates).catch(() => undefined);
    }, 15_000);
    return () => clearInterval(t);
  }, []);

  // Live per-second balance display, ticking down while actually live.
  const [secsLeft, setSecsLeft] = useState(0);
  useEffect(() => { setSecsLeft(Math.round(account?.credit_seconds ?? 0)); }, [account?.credit_seconds]);
  useEffect(() => {
    if (!pro?.enabled || !pro?.live) return;
    const id = setInterval(() => setSecsLeft((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(id);
  }, [pro?.enabled, pro?.live]);
  const perSec = rates ? rates.live_usd_per_sec : (pricing ? pricing.usd_per_minute / 60 : 0.05);
  // Customer-facing unit for Lucy Image: credits, never a raw $/₦ amount.
  // The count comes live from the server (today always 1) so this never hardcodes it.
  const imageCredits = imgPricing
    ? `${imgPricing.credits} credit${imgPricing.credits === 1 ? "" : "s"}`
    : "…";
  // Video jobs (restyle) burn wallet-minutes like Lucy Realtime, but has its
  // OWN independent, admin-tunable margin now — not a fixed multiple of
  // live's rate — so this comes straight from the server, never computed
  // client-side.
  const restylePerSec = rates ? rates.restyle_usd_per_sec : perSec * (2 / 3);
  const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

  // GO LIVE / Stop — server mints credentials for whichever provider is active
  // (fal today; Decart stays one env flip away) and this PC uses them directly.
  const [liveSession, setLiveSession] = useState<string | null>(null);
  const [liveErr, setLiveErr] = useState<string | null>(null);
  const [liveProvider, setLiveProvider] = useState<"fal" | "decart" | null>(null);
  const [aiCameras, setAiCameras] = useState<CameraInfo[]>([]);
  const [aiAuto, setAiAuto] = useState(-1);
  const [aiCam, setAiCam] = useState(getAiCameraIndex());
  useEffect(() => {
    api.listCameras().then((r) => {
      setAiCameras(r.cameras);
      setAiAuto(r.auto);
      // A previously-saved pick that turns out to be a virtual camera (YouCam,
      // OBS, Apex Cam's own output) is worse than useless here — it's a
      // feedback loop with no real signal. Snap back to Auto rather than
      // leave the customer stuck on a dead feed with no idea why.
      setAiCam((cur) => {
        const picked = r.cameras.find((c) => c.index === cur);
        if (cur !== -1 && (!picked || picked.virtual)) {
          setAiCameraIndex(-1);
          return -1;
        }
        return cur;
      });
    }).catch(() => undefined);
  }, []);
  const autoName = aiCameras.find((c) => c.index === aiAuto)?.name;
  const changeAiCamera = (index: number) => {
    setAiCam(index);
    setAiCameraIndex(index);   // takes effect on the next GO LIVE
  };

  const save = async (enabled: boolean, p = prompt) => {
    setLiveErr(null);
    try {
      if (enabled && liveSession) {
        // Already live — this is just a prompt/look update.
        if (liveProvider === "fal") {
          // fal's session lives entirely on this PC — update the local engine
          // directly; it sends the new look itself on its own open connection.
          await api.setPro({ enabled: true, prompt: p }).catch(() => undefined);
        } else {
          await cloud.livePrompt(liveSession, p).catch(() => undefined);
        }
        return;
      }
      if (enabled) {
        if ((account?.credit_seconds ?? 0) <= 0) {
          setLiveErr("No credit — buy minutes first, then GO LIVE.");
          return;
        }
        if (!pipeline.active) await pipeline.start();   // release local cam
        let ref: File | null = null;
        try {
          const b = await fetch(api.proReferenceUrl).then((r) => (r.ok ? r.blob() : null));
          if (b) ref = new File([b], "persona.jpg", { type: "image/jpeg" });
        } catch { /* no persona yet — runs prompt-only */ }
        const r = await cloud.liveStart(p, ref);
        setLiveSession(r.session_id);
        setLiveProvider(r.provider);
        await api
          .proLiveCloud({
            provider: r.provider,
            livekit_url: r.livekit_url,
            token: r.token,
            jwt: r.jwt,
            model: r.model,
            session_id: r.session_id,
            cloud_url: cloud.url,
            auth: getToken() ?? undefined,
          })
          .then(setPro);
      } else {
        if (liveSession) cloud.liveStop(liveSession).catch(() => undefined);
        setLiveSession(null);
        setLiveProvider(null);
        await api.proLiveCloudStop().then(setPro).catch(() => undefined);
        if (pipeline.active) await pipeline.stop();
      }
    } catch (e) {
      setLiveErr(e instanceof Error ? e.message : "Could not go live — try again");
      if (liveSession) cloud.liveStop(liveSession).catch(() => undefined);
      setLiveSession(null);
      setLiveProvider(null);
      await api.proLiveCloudStop().catch(() => undefined);
    } finally {
      api.getPro().then(setPro).catch(() => undefined);
      cloud.me().then(setAccount).catch(() => undefined);
    }
  };
  const uploadRef = (f: File | undefined) => {
    if (f) api.uploadProReference(f).then(setPro).catch(() => undefined);
  };
  // Voice is free and local — it must NOT require GO LIVE (which spends paid
  // Lucy video credits). Its own on/off starts the same audio pipeline the
  // Audio tab uses, independent of the video session and its billing.
  const [voiceOn, setVoiceOn] = useState(false);
  useEffect(() => {
    api.audioStatus().then((s) => setVoiceOn(s.running)).catch(() => undefined);
  }, []);
  const toggleVoice = () => {
    (voiceOn ? api.audioStop() : api.audioStart(null, null))
      .then((s) => setVoiceOn(s.running))
      .catch(() => undefined);
  };
  // Real local pitch shift (same engine + endpoint the Voice tab uses under
  // the hood) — not the old fake cloud picker, which never worked.
  const pickVoice = (semitones: number) => {
    setVoice(semitones);
    api.getVoiceParams()
      .then((p) => api.setVoiceParams({ ...p, enabled: true, pitch: semitones }))
      .catch(() => undefined);
  };

  const [buyErr, setBuyErr] = useState<string | null>(null);
  const buy = (min: number) => {
    setBuyErr(null);
    return cloud.startPayment(min)
      .then((r) => { window.open(r.link, "_blank"); })
      .catch((e) => setBuyErr(e instanceof Error ? e.message : "Could not start payment"));
  };

  const [licenseErr, setLicenseErr] = useState<string | null>(null);
  const [buyingLicense, setBuyingLicense] = useState(false);
  const buyLicense = () => {
    setLicenseErr(null);
    setBuyingLicense(true);
    cloud.startLicense()
      .then((r) => { window.open(r.link, "_blank"); })
      .catch((e) => setLicenseErr(e instanceof Error ? e.message : "Could not start payment"))
      .finally(() => setBuyingLicense(false));
  };

  // Upfront watermark notice — shown once each time this tab is entered
  // (re-mounting resets `showWatermarkNotice`, which is intentional: it
  // should keep reminding an unlicensed account, not just once ever) rather
  // than leaving a customer to discover the watermark only by looking at
  // their own output. Price is fetched lazily since it isn't needed until
  // there's actually something unlicensed to show it for.
  const [showWatermarkNotice, setShowWatermarkNotice] = useState(true);
  const [showCloudPausedNotice, setShowCloudPausedNotice] = useState(true);
  const [licensePrice, setLicensePrice] = useState<LicensePricing | null>(null);
  useEffect(() => {
    if (account && !account.licensed && !licensePrice) {
      cloud.licensePricing().then(setLicensePrice).catch(() => undefined);
    }
  }, [account, licensePrice]);

  // Apex Pro requires a cloud account (that's where the credits live).
  if (!authChecked) return (
    <section className="panel">
      <p className="muted">Loading…</p>
      <button type="button" className="pro-linkbtn" onClick={onExit}>← Realz Two</button>
    </section>
  );
  if (!account) {
    return <ProAuth onExit={onExit}
                    onSignedIn={() => { cloud.me().then(setAccount).catch(() => undefined); }} />;
  }
  if (!pro) return <section className="panel"><p className="muted">Backend offline.</p></section>;

  // --- Entry gate: the "door" into the Pro universe ---
  if (!entered) {
    return (
      <div className="pro">
        <div className="pro-hero">
          <RealzLogoMark size={46} />
          <div>
            <h1 className="pro-title">REALZ&nbsp;TWO&nbsp;SERVER</h1>
            <p className="pro-sub">The cloud studio — photorealistic, whole-body, any angle.</p>
          </div>
          <button type="button" className="pro-linkbtn pro-exit" onClick={onExit}>← Realz Two</button>
        </div>
        <div className="pro-card narrow">
          <p className="pro-muted">
            Realz Two Server is a <strong>separate premium space</strong>. Our cloud engines{" "}
            transform your <strong>entire camera</strong> — face, body, scene — into a lifelike
            persona, live, matching your real movements and expressions. Its own face, its own
            voice, its own universe.
          </p>
          <p className="pro-muted">Metered by prepaid minutes, billed by Realz Two. No keys, no setup.</p>
          <button type="button" className="pro-goldbtn" onClick={() => setEntered(true)}>
            ✦ Enter Realz Two Server
          </button>
        </div>
      </div>
    );
  }

  const liveBadge = pro.enabled
    ? <span className="pro-pill live">● LIVE</span>
    : <span className="pro-pill">Not live</span>;
  const model = MODELS.find((m) => m.id === modelId) ?? MODELS[0];
  // V1 (Lucy on fal) retires on the server's v1_end_date (fal removes Lucy
  // 2026-12-27): the card says when, then greys out and the page moves to V2.
  const v1Retired = !!rates?.v1_retired;
  const v1Ends = rates?.v1_end_date
    ? new Date(`${rates.v1_end_date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })
    : "";
  const engineTag = (m: ModelDef) =>
    m.id !== "lucy-realtime" ? m.tag
      : v1Retired ? "Retired — please use V2 or V3"
      : v1Ends ? `${m.tag} · ends ${v1Ends}` : m.tag;

  return (
    <div className="pro pro-universe">
      {rates?.cloud_paused && showCloudPausedNotice ? (
        <CloudPausedModal message={rates.cloud_paused_message}
                          onDismiss={() => setShowCloudPausedNotice(false)} />
      ) : (
        !account.licensed && showWatermarkNotice && licensePrice && (
          <WatermarkNoticeModal
            priceLabel={licensePrice.currency === "USD" ? `$${licensePrice.charge.toFixed(2)}`
                       : `${licensePrice.currency} ${licensePrice.charge.toLocaleString()}`}
            buying={buyingLicense}
            onBuy={() => { buyLicense(); setShowWatermarkNotice(false); }}
            onDismiss={() => setShowWatermarkNotice(false)}
          />
        )
      )}
      {/* Slim header (owner, 2026-12-04): one clean bar instead of a big title + 6 items. */}
      <div className="pro-hero rz-bar">
        <RealzLogoMark size={28} />
        <div className="rz-bar-title">Realz Two Server</div>
        <div className="pro-hero-right">
          <NetSignal />
          <button type="button" className="rz-bar-balance" onClick={() => setModelId("credits")}
                  title="Your balance — click to add credit">
            ◈ {clock(secsLeft)} <span>left</span>{pro.enabled && pro.live ? " ⏱" : ""}
          </button>
          {account.licensed ? (
            <span className="rz-bar-chip ok" title="Your Realz Two output has no watermark">✓ No watermark</span>
          ) : (
            <button type="button" className="rz-bar-chip" disabled={buyingLicense} onClick={buyLicense}
                    title="Removes the &quot;Made with AI&quot; label from your video for good ($10 once) and adds 3 free minutes">
              {buyingLicense ? "Opening…" : "Remove watermark"}
            </button>
          )}
          <span className="rz-bar-acct">
            <button type="button" className="rz-bar-avatar" onClick={() => setAcctOpen((v) => !v)}
                    title={account.email} aria-label="Account">
              {(account.email || "?").slice(0, 1).toUpperCase()}
            </button>
            {acctOpen && (
              <span className="rz-bar-menu" onMouseLeave={() => setAcctOpen(false)}>
                <span className="pro-muted">{account.email}</span>
                <button type="button" className="pro-linkbtn"
                        onClick={() => { setAcctOpen(false); cloud.logout(); setAccount(null); }}>Sign out</button>
              </span>
            )}
          </span>
          <button type="button" className="rz-bar-back" onClick={onExit} title="Back to the Realz Two home screen">← Home</button>
        </div>
      </div>
      {licenseErr && <p className="error" style={{ margin: "0 24px" }}>{licenseErr}</p>}
      {rates?.cloud_paused && (
        <div style={{
          margin: "0 24px 14px", padding: "12px 16px", borderRadius: 10,
          background: "rgba(230,102,102,0.12)", border: "1px solid rgba(230,102,102,0.4)",
        }}>
          <strong style={{ color: "#e66" }}>⚠ GO LIVE is paused</strong>
          <p className="pro-muted" style={{ margin: "6px 0 0" }}>{rates.cloud_paused_message}</p>
        </div>
      )}

      <div className="pro-shell">
        {/* Model rail — one entry per WORKING model. Credits is account-level,
            not per-model, so it sits pinned below the model list. */}
        <nav className="pro-nav-rail">
          <div className="pro-nav-group-label">Engines</div>
          {MODELS.map((m) => (
            <button key={m.id} type="button"
                    className={`pro-nav-item rz-engine-card${modelId === m.id ? " active" : ""}`}
                    disabled={m.id === "lucy-realtime" && v1Retired}
                    style={m.id === "lucy-realtime" && v1Retired ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
                    onClick={() => { setModelId(m.id); setSub("playground"); }}>
              <span className="rz-engine-name"><span className="pro-nav-ic">{m.icon}</span>{m.name}
                {m.id === "lucy-realtime" && !v1Retired && <span className="rz-hot">Under maintenance</span>}</span>
              <span className="rz-engine-tag">{engineTag(m)}</span>
            </button>
          ))}
          <div className="pro-nav-divider" />
          <button type="button" className={`pro-nav-item${modelId === "credits" ? " active" : ""}`}
                  onClick={() => setModelId("credits")}>
            <span className="pro-nav-ic">◈</span>Credits
          </button>
          <div className="rz-rail-ver">App v{SCREEN_VERSION} · engine v{engineVersion}</div>
        </nav>

        <div className="pro-page">
          {pro.enabled && pro.stage && STAGE_TEXT[pro.stage] ? (
            // The normal few-second GO LIVE wait: friendly progress, not the
            // engine's internal error text (which read like a failure).
            <p className="pro-muted">{STAGE_TEXT[pro.stage]}</p>
          ) : (
            pro.error && <p className="error">{pro.error}</p>
          )}
          {liveErr && <p className="error">{liveErr}</p>}

          {modelId === "credits" ? (
            <>
              {/* Realz Two credits (owner, 2026-11-28): money-value packages, dollars on
                  top and naira underneath, with how long each lasts on every engine —
                  one wallet, each engine burns it at its own speed. */}
              <RealzCredits pkgs={pkgs} account={account} rates={rates} buy={buy} buyErr={buyErr} />
            </>
          ) : model.id === "rz-v2" || model.id === "rz-v3" ? (
            // V2/V3: self-contained page (own photo, session and meter). Switching
            // away unmounts it, which ends its session — never runs beside V1.
            <RealzLive key={model.id} model={model.id === "rz-v2" ? "v2" : "v3"} account={account}
                       refreshAccount={() => cloud.me().then(setAccount).catch(() => undefined)}
                       usdPerSec={model.id === "rz-v2" ? rates?.rz_v2_usd_per_sec : rates?.rz_v3_usd_per_sec}
                       rate={model.id === "rz-v2" ? rates?.rz_v2_rate : rates?.rz_v3_rate}
                       v1Available={!rates?.v1_retired} />
          ) : (
            <>
              {/* Model header: name, status, price, and its own sub-tabs. */}
              <div className="pro-model-head">
                <div className="pro-model-title">
                  <span className="pro-nav-ic">{model.icon}</span>
                  <div>
                    <h2>{model.name}</h2>
                    <p className="pro-muted">{engineTag(model)}</p>
                  </div>
                </div>
                {model.id === "lucy-realtime" && (
                  <div className="rz-v1-meta">
                    <span title="Charged per second while live">${(perSec * 60).toFixed(2)}/min</span>
                    <span>{v1Ends ? `Available until ${v1Ends}` : "Available now"}</span>
                    <span className="rz-v1-warn" title="V1 is being worked on">⚠ Under maintenance — it may not connect right now</span>
                  </div>
                )}
                {model.id === "lucy-image" && (
                  <span className="pro-pill" title="Charged once per successful generation">
                    {imageCredits} / image
                  </span>
                )}
                {model.id === "lucy-restyle" && (
                  <span className="pro-pill" title="Charged for the source video's length while processing">
                    ${restylePerSec.toFixed(3)}/sec of video
                  </span>
                )}
                {model.id === "voice-note" && (
                  <span className="pro-pill" title="Charged once per generated message, by length">
                    priced per message length
                  </span>
                )}
              </div>
              <div className="pro-subtabs">
                {SUB_PAGES.map((s) => (
                  <button key={s.id} type="button"
                          className={`pro-subtab${sub === s.id ? " active" : ""}`}
                          onClick={() => setSub(s.id)}>{s.label}</button>
                ))}
              </div>

              {model.id === "lucy-realtime" && (
                <>
                  {sub === "playground" && (
                    <LucyRealtimePlayground
                      pro={pro} liveBadge={liveBadge} account={account}
                      prompt={prompt} setPrompt={setPrompt} save={save}
                      refFile={refFile} uploadRef={uploadRef}
                      voice={voice} pickVoice={pickVoice}
                      voiceOn={voiceOn} toggleVoice={toggleVoice}
                      aiCameras={aiCameras} aiCam={aiCam} autoName={autoName}
                      changeAiCamera={changeAiCamera}
                    />
                  )}
                  {sub === "about" && <LucyRealtimeAbout perSec={perSec} />}
                  {sub === "privacy" && <LucyRealtimePrivacy />}
                </>
              )}
              {model.id === "lucy-image" && (
                <>
                  {sub === "playground" && (
                    <LucyImagePlayground account={account} imageCredits={imageCredits}
                      refreshAccount={() => cloud.me().then(setAccount).catch(() => undefined)} />
                  )}
                  {sub === "about" && <LucyImageAbout imageCredits={imageCredits} />}
                  {sub === "privacy" && <LucyImagePrivacy />}
                </>
              )}
              {model.id === "lucy-restyle" && (
                <>
                  {sub === "playground" && (
                    <RestylePlayground account={account} perSecRate={restylePerSec}
                      refreshAccount={() => cloud.me().then(setAccount).catch(() => undefined)} />
                  )}
                  {sub === "about" && <RestyleAbout perSec={restylePerSec} />}
                  {sub === "privacy" && <RestylePrivacy />}
                </>
              )}
              {model.id === "voice-note" && (
                <>
                  {sub === "playground" && (
                    <VoiceNotePlayground account={account}
                      refreshAccount={() => cloud.me().then(setAccount).catch(() => undefined)} />
                  )}
                  {sub === "about" && <VoiceNoteAbout />}
                  {sub === "privacy" && <VoiceNotePrivacy />}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// --- Playground: reference photo, prompt, and live controls together — the
// full control for THIS model, not split across separate pages and not shared
// with any other model. -------------------------------------------------
function LucyRealtimePlayground(props: {
  pro: ProStatus;
  liveBadge: JSX.Element;
  account: Account;
  prompt: string;
  setPrompt: (p: string) => void;
  save: (enabled: boolean, p?: string) => void;
  refFile: React.RefObject<PickerHandle>;
  uploadRef: (f: File | undefined) => void;
  voice: number;
  pickVoice: (semitones: number) => void;
  voiceOn: boolean;
  toggleVoice: () => void;
  aiCameras: CameraInfo[];
  aiCam: number;
  autoName: string | undefined;
  changeAiCamera: (i: number) => void;
}) {
  const { pro, liveBadge, account, prompt, setPrompt, save, refFile, uploadRef,
          voice, pickVoice, voiceOn, toggleVoice,
          aiCameras, aiCam, autoName, changeAiCamera } = props;
  const [personaErr, setPersonaErr] = useState<string | null>(null);
  const pickPersona = async (name: string) => {
    setPersonaErr(null);
    try {
      const blob = await fetch(`/persona-presets/${name}.jpg`).then((r) => r.blob());
      uploadRef(new File([blob], `${name}.jpg`, { type: "image/jpeg" }));
    } catch {
      setPersonaErr("Could not load that preset — try again");
    }
  };
  return (
    <>
      <div className="pro-status">
        {liveBadge}
        {pro.enabled ? (
          <button type="button" className="btn danger" onClick={() => save(false)}>■ Stop</button>
        ) : (
          <button type="button" className="pro-goldbtn"
                  disabled={(account.credit_seconds ?? 0) <= 0}
                  onClick={() => save(true)}>✦ GO LIVE</button>
        )}
      </div>

      <div className="pro-card">
        <h3>Preview — the real you vs your AI persona</h3>
        <DualPreview />
      </div>

      <div className="pro-card">
        <h3>Persona</h3>
        <div className="pro-persona">
          {pro.has_reference ? (
            <img className="pro-face" src={`http://127.0.0.1:8790/pro/reference?t=${Date.now()}`}
                 alt="" onClick={() => refFile.current?.click()} />
          ) : (
            <div className="pro-face empty" onClick={() => refFile.current?.click()}>
              + Add<br />face
            </div>
          )}
          <div>
            <p className="pro-muted">
              The identity you become — a clear, front-facing photo works best. Optional: leave
              it unset and drive the look with the prompt alone.
            </p>
            <button type="button" className="pro-chip" onClick={() => refFile.current?.click()}>
              {pro.has_reference ? "Change face" : "Upload face"}
            </button>
          </div>
          <SafeSharePicker ref={refFile} kind="image" onPick={uploadRef} />
        </div>
        <p className="pro-muted" style={{ marginTop: 10 }}>Or try one of these — every face here is
          AI-generated, not a real person, so there's no likeness/rights question testing with them:</p>
        <div className="row preset-row" style={{ marginTop: 6 }}>
          {PERSONA_GALLERY.map((p) => (
            <button key={p.name} type="button" className="pro-chip" onClick={() => pickPersona(p.name)}>
              {p.label}
            </button>
          ))}
        </div>
        {personaErr && <p className="error">{personaErr}</p>}
      </div>

      <div className="pro-card">
        <h3>Prompt (optional)</h3>
        {/* Owner: no ready-made prompt buttons. Empty = the engine's own
            "swap me with the person in the reference image" instruction. */}
        <input className="pro-input" type="text" value={prompt}
               placeholder="Swap me with this person"
               onChange={(e) => setPrompt(e.target.value)} onBlur={() => save(pro.enabled)} />
        <p className="pro-muted pro-note">
          Leave it empty to simply swap you with the person in your reference photo. Changes
          apply live while you're already GO LIVE.
        </p>
      </div>

      <div className="pro-card">
        <h3>Camera</h3>
        <div className="pro-camrow" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <select value={aiCam} onChange={(e) => changeAiCamera(Number(e.target.value))}>
            <option value={-1}>Auto{autoName ? ` — ${autoName}` : " — real webcam"}</option>
            {aiCameras.map((c) => (
              <option key={c.index} value={c.index}>
                {c.name}{c.virtual ? " (virtual — not recommended)" : ""}
              </option>
            ))}
          </select>
          <span className="pro-muted" style={{ fontSize: 12 }}>
            The real webcam Realz Two V1 reads — skips YouCam &amp; virtual cams. Applies on the next GO LIVE.
          </span>
        </div>
      </div>

      <div className="pro-card">
        <h3>Voice</h3>
        <p className="pro-muted">
          Real-time pitch shift, applied live — runs locally on this machine (not the cloud), so
          it works on any hardware with no extra setup. <strong>Free</strong> — independent of
          GO LIVE and your cloud minutes; turn it on any time, with or without video running.
        </p>
        <div className="pro-status" style={{ marginBottom: 4 }}>
          <span className={`pro-pill${voiceOn ? " live" : ""}`}>{voiceOn ? "● Voice on" : "Voice off"}</span>
          <button type="button" className="pro-chip" onClick={toggleVoice}>
            {voiceOn ? "Turn off" : "Turn on"}
          </button>
        </div>
        <div className="row preset-row" style={{ marginTop: 10 }}>
          <button type="button" className={`pro-chip${voice === 0 ? " on" : ""}`}
                  onClick={() => pickVoice(0)}>Natural (off)</button>
          {VOICES.map((v) => (
            <button key={v.name} type="button"
                    className={`pro-chip${voice === v.semitones ? " on" : ""}`}
                    onClick={() => pickVoice(v.semitones)}>{v.name}</button>
          ))}
        </div>
      </div>
    </>
  );
}

// --- About: what it is, how it works, price, requirements. -----------------
function LucyRealtimeAbout({ perSec }: { perSec: number }) {
  return (
    <div className="pro-card narrow">
      <h3>What Realz Two V1 does</h3>
      <p className="pro-muted">
        Transforms your <strong>entire camera</strong> — face, body, and scene — into a chosen
        persona, live. It's not a filter over a static photo: it tracks your real head turns,
        expressions, and movement, and renders the persona doing the same thing, frame by frame,
        as you stream.
      </p>
      <h3 style={{ marginTop: 18 }}>How it works</h3>
      <p className="pro-muted">
        Your camera streams to our cloud AI engine, and the result
        streams back in real time and feeds Realz Two's virtual camera, so any app that lets you
        pick a camera — Zoom, Discord, Meet, Teams — shows the transformed you.
      </p>
      <p className="pro-muted">
        Realz Two adds its own small "Made with AI" label to the output (see Privacy), so the
        people you share with know it's AI-generated.
      </p>
      <h3 style={{ marginTop: 18 }}>What you need</h3>
      <p className="pro-muted">
        One clear, front-facing reference photo (optional — you can drive the look with just a
        text prompt), a working webcam, and a reasonably stable internet connection. Prepaid
        minutes come from your Realz Two Server wallet, shared across every model.
      </p>
      <h3 style={{ marginTop: 18 }}>Price</h3>
      <p className="pro-muted">
        <strong>${perSec.toFixed(2)}/sec (${(perSec * 60).toFixed(2)}/min)</strong>, charged only
        while frames are actually streaming back — connecting or a stalled reconnect doesn't
        burn your balance.
      </p>
    </div>
  );
}

// --- Privacy: honest, model-specific data/consent/risk policy. -------------
function LucyRealtimePrivacy() {
  return (
    <div className="pro-card narrow">
      <h3>Where your data goes</h3>
      <p className="pro-muted">
        Unlike Realz Two's <strong>local</strong> face swap (processed entirely on your own PC),
        Lucy Realtime sends your live camera feed and reference photo to our cloud processing
        provider (fal, running Decart's Lucy model) for transformation. That's inherent to how a
        cloud model works — video has to leave your device to be processed there. Realz Two does
        not itself record or store your live stream; for how the processing provider handles data
        on their end, their own policies apply — we don't control or see behind that boundary.
      </p>
      <h3 style={{ marginTop: 18 }}>Consent — read this before you use it</h3>
      <p className="pro-muted">
        <strong>Only use your own face, or a face you have explicit permission to use.</strong>{" "}
        Using someone else's likeness to deceive, defraud, harass, or misrepresent them is
        prohibited here and may be illegal in your jurisdiction. Realz Two can restrict or block
        accounts over confirmed misuse.
      </p>
      <h3 style={{ marginTop: 18 }}>Labeling is mandatory, not optional</h3>
      <p className="pro-muted">
        Realz Two labels processed video as AI-generated. You may not remove, obscure, or
        misrepresent that labeling — this is a core, non-optional part of the product, matching
        the same responsible-use policy that covers local swapping (see Settings).
      </p>
      <h3 style={{ marginTop: 18 }}>Risk</h3>
      <p className="pro-muted">
        A convincing live persona swap makes impersonation more believable, not less risky. You
        are responsible for how you use the output, including the terms of whatever platform
        (video call, stream, recording) you use it on.
      </p>
    </div>
  );
}

// --- Lucy Image: a real editing tool, not a landing page. Upload, instruct,
// generate, download — left panel is input, right panel is output, same
// shape as Decart's own playground. -----------------------------------------
function LucyImagePlayground(props: {
  account: Account;
  imageCredits: string;
  refreshAccount: () => void;
}) {
  const { account, imageCredits, refreshAccount } = props;
  const mainInput = useRef<PickerHandle>(null);
  const refInput = useRef<PickerHandle>(null);
  const [mainFile, setMainFile] = useState<File | null>(null);
  const [refFile, setRefFile] = useState<File | null>(null);
  const [mainPreview, setMainPreview] = useState<string | null>(null);
  const [refPreview, setRefPreview] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [usedAsLive, setUsedAsLive] = useState(false);

  const pickMain = (f: File | undefined) => {
    if (!f) return;
    setMainFile(f);
    setMainPreview(URL.createObjectURL(f));
    setResultUrl(null);
  };
  const pickRef = (f: File | undefined) => {
    if (!f) return;
    setRefFile(f);
    setRefPreview(URL.createObjectURL(f));
  };
  const clearRef = () => { setRefFile(null); setRefPreview(null); };

  const generate = async () => {
    if (!mainFile || !prompt.trim() || busy) return;
    setErr(null);
    setBusy(true);
    setUsedAsLive(false);
    try {
      // A real photo can take Decart 30-90+ seconds — this is a background job,
      // not one long-held request, so a network blip while waiting doesn't lose
      // the result: the job keeps running server-side and polling just resumes.
      const { job_id } = await cloud.photoStart(mainFile, prompt.trim(), false, refFile);
      // Longer than the server's own stuck-job self-heal window (4 min), so a
      // genuinely orphaned job (a deploy landing mid-generation) reaches
      // "error" — and gets refunded server-side — before the client gives up,
      // instead of abandoning the poll with the charge stuck in limbo.
      const deadline = Date.now() + 5 * 60 * 1000;
      let status: "processing" | "done" | "error" = "processing";
      while (status === "processing") {
        if (Date.now() > deadline) throw new Error("Taking too long — try again");
        await sleep(2000);
        status = (await cloud.photoStatus(job_id)).status;
      }
      if (status === "error") throw new Error("Could not generate the image");
      setResultUrl(await cloud.photoContent(job_id));
      refreshAccount();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not generate the image");
    } finally {
      setBusy(false);
    }
  };

  const useAsLiveCharacter = async () => {
    if (!resultUrl) return;
    try {
      const blob = await fetch(resultUrl).then((r) => r.blob());
      await api.uploadProReference(new File([blob], "persona.jpg", { type: "image/jpeg" }));
      setUsedAsLive(true);
    } catch {
      setErr("Could not set this as your Live Character");
    }
  };

  const noCredit = (account.credit_seconds ?? 0) <= 0;

  return (
    <div className="pro-card">
      <div className="pro-editor">
        <div className="pro-editor-inputs">
          <div className="pro-uploads">
            <div>
              <div className="pro-uplabel">Input</div>
              <div className="pro-photo-slot" onClick={() => mainInput.current?.click()}>
                {mainPreview ? <img src={mainPreview} alt="" /> : <span className="pro-muted">+ Upload photo</span>}
              </div>
            </div>
            <div>
              <div className="pro-uplabel">Reference · optional</div>
              {refPreview ? (
                <div className="pro-slot-wrap">
                  <div className="pro-photo-slot small" onClick={() => refInput.current?.click()}>
                    <img src={refPreview} alt="" />
                  </div>
                  <button type="button" className="pro-slot-x" onClick={clearRef}>✕</button>
                </div>
              ) : (
                <div className="pro-photo-slot small" onClick={() => refInput.current?.click()}>
                  <span className="pro-muted">+ Face / style</span>
                </div>
              )}
            </div>
          </div>
          <SafeSharePicker ref={mainInput} kind="image" onPick={pickMain} />
          <SafeSharePicker ref={refInput} kind="image" onPick={pickRef} />

          <div className="pro-uplabel" style={{ marginTop: 4 }}>Instruction</div>
          <textarea className="pro-input pro-photo-prompt" rows={3} value={prompt}
                    placeholder='Type exactly what to change — "swap this face for the reference photo"…'
                    onChange={(e) => setPrompt(e.target.value)} />
          <div className="row preset-row pro-photo-presets">
            {IMAGE_PRESETS.map((p) => (
              <button key={p} type="button" className="pro-chip" onClick={() => setPrompt(p)}>{p}</button>
            ))}
          </div>

          {err && <p className="error">{err}</p>}
          <button type="button" className="pro-goldbtn"
                  disabled={!mainFile || !prompt.trim() || busy || noCredit}
                  onClick={generate}>
            {busy ? "Generating…" : `✦ Generate — ${imageCredits}`}
          </button>
          {noCredit && <p className="pro-muted pro-note">No credit — buy minutes on the Credits tab.</p>}
        </div>

        <div>
          <div className="pro-uplabel">Output</div>
          <div className="pro-result-slot">
            {busy ? <span className="pro-muted">Generating… can take up to a minute or two</span>
             : resultUrl ? <img src={resultUrl} alt="Result" />
             : <span className="pro-muted">Result appears here</span>}
          </div>
          {resultUrl && (
            <div className="row preset-row" style={{ marginTop: 10 }}>
              <a className="pro-chip pro-dl" href={resultUrl} download="realz-two-image.png">⬇ Download</a>
              <button type="button" className="pro-chip" onClick={useAsLiveCharacter} disabled={usedAsLive}>
                {usedAsLive ? "✓ Set as Live Character" : "→ Use as Live Character"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// --- About: a spec sheet — capabilities, inputs/outputs, price. No prose. --
function LucyImageAbout({ imageCredits }: { imageCredits: string }) {
  return (
    <div className="pro-card narrow">
      <h3>Capabilities</h3>
      <div className="row preset-row">
        {IMAGE_CAPS.map((c) => <span key={c} className="pro-chip">{c}</span>)}
      </div>

      <h3 style={{ marginTop: 18 }}>Spec</h3>
      <div className="pro-grid3">
        <div><div className="pro-uplabel">Input</div><p className="pro-muted">1 photo + optional reference</p></div>
        <div><div className="pro-uplabel">Instruction</div><p className="pro-muted">Free-text, no fixed menu</p></div>
        <div><div className="pro-uplabel">Output</div><p className="pro-muted">1 edited photo, 720p</p></div>
        <div><div className="pro-uplabel">Provider</div><p className="pro-muted">Nano Banana 2 (Google, via fal)</p></div>
        <div><div className="pro-uplabel">Speed</div><p className="pro-muted">Seconds, not a live stream</p></div>
        <div><div className="pro-uplabel">Cost</div><p className="pro-muted">{imageCredits} / image, on success only</p></div>
      </div>

      <h3 style={{ marginTop: 18 }}>Bridge to Lucy Realtime</h3>
      <p className="pro-muted">
        "Use as Live Character" on a result sends it straight to Lucy Realtime's persona slot —
        no re-upload.
      </p>
    </div>
  );
}

// --- Privacy: honest, model-specific data/consent/risk policy. -------------
function LucyImagePrivacy() {
  return (
    <div className="pro-card narrow">
      <h3>Where your data goes</h3>
      <p className="pro-muted">
        Your uploaded photo and any reference photo go to our cloud processing provider (fal,
        running Google's Nano Banana 2 model) for editing — that's inherent to how a cloud model
        works. Realz Two does not itself store your uploaded or generated photos beyond what's
        needed to return the result to you.
      </p>
      <h3 style={{ marginTop: 18 }}>Consent</h3>
      <p className="pro-muted">
        <strong>Only use your own likeness, or one you have explicit permission to use.</strong>{" "}
        Using someone else's photo to deceive, defraud, harass, or misrepresent them is prohibited
        here and may be illegal in your jurisdiction. Accounts can be restricted over confirmed
        misuse.
      </p>
      <h3 style={{ marginTop: 18 }}>Labeling</h3>
      <p className="pro-muted">
        Edited/generated photos are labeled AI-generated. You may not remove or misrepresent that
        labeling — same policy that covers Lucy Realtime and local face swapping.
      </p>
    </div>
  );
}

// --- Lucy Restyle: a background VIDEO job (submit -> poll -> download).
// Real preset gallery (clickable sample-style thumbnails shipped with the
// app, not just text prompts) plus a before/after view so the change is
// actually visible, not just a file dropped in your downloads. -----------
const RESTYLE_GALLERY = [
  { name: "anime", label: "Anime" },
  { name: "oilpainting", label: "Oil Painting" },
  { name: "claymation", label: "Claymation" },
  { name: "cyberpunk", label: "Cyberpunk" },
  { name: "watercolor", label: "Watercolor" },
  { name: "vhs", label: "Retro VHS" },
];

function RestylePlayground(props: {
  account: Account;
  perSecRate: number;
  refreshAccount: () => void;
}) {
  const { account, perSecRate, refreshAccount } = props;
  const videoInput = useRef<PickerHandle>(null);
  const refInput = useRef<PickerHandle>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoPreview, setVideoPreview] = useState<string | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [refFile, setRefFile] = useState<File | null>(null);
  const [refPreview, setRefPreview] = useState<string | null>(null);
  const [presetName, setPresetName] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  // Restyle takes a text style XOR a reference image, never both — matches
  // Decart's own restyle API constraint.
  const [styleBy, setStyleBy] = useState<"prompt" | "reference">("prompt");
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState("");
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [costMinutes, setCostMinutes] = useState<number | null>(null);

  const pickVideo = (f: File | undefined) => {
    if (!f) return;
    setVideoFile(f);
    setVideoPreview(URL.createObjectURL(f));
    setDuration(null);
    setResultUrl(null);
  };
  const pickRef = (f: File | undefined) => {
    if (!f) return;
    setRefFile(f);
    setRefPreview(URL.createObjectURL(f));
    setPresetName(null);
  };
  const clearRef = () => { setRefFile(null); setRefPreview(null); setPresetName(null); };
  const pickPreset = async (name: string) => {
    try {
      const blob = await fetch(`/restyle-presets/${name}.jpg`).then((r) => r.blob());
      setRefFile(new File([blob], `${name}.jpg`, { type: "image/jpeg" }));
      setRefPreview(URL.createObjectURL(blob));
      setPresetName(name);
    } catch {
      setErr("Could not load that preset — try again");
    }
  };

  const showRefSlot = styleBy === "reference";
  const showPrompt = styleBy === "prompt";
  const canGenerate = !!videoFile && !busy &&
    (styleBy === "prompt" ? !!prompt.trim() : !!refFile);
  const noCredit = (account.credit_seconds ?? 0) <= 0;

  const estCost = duration != null ? duration * perSecRate : null;
  const estMinutes = duration != null ? (duration * (2 / 3)) / 60 : null;

  const generate = async () => {
    if (!canGenerate || !videoFile) return;
    setErr(null);
    setBusy(true);
    setResultUrl(null);
    setStatusText("Uploading…");
    try {
      const sendPrompt = showPrompt ? prompt.trim() : "";
      const sendRef = showRefSlot ? refFile : null;
      const { job_id, cost_minutes } =
        await cloud.videoStart(videoFile, sendPrompt, "restyle", false, sendRef);
      setCostMinutes(cost_minutes);
      refreshAccount();
      setStatusText("Processing…");
      // Video jobs run much longer than a photo edit — minutes, not seconds.
      const deadline = Date.now() + 10 * 60 * 1000;
      let status = "processing";
      while (status !== "completed" && status !== "failed") {
        if (Date.now() > deadline) throw new Error("Taking too long — try again");
        await sleep(3000);
        status = (await cloud.jobStatus(job_id)).status;
      }
      if (status === "failed") throw new Error("Could not process the video");
      setStatusText("Fetching result…");
      setResultUrl(await cloud.jobContent(job_id));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not process the video");
    } finally {
      setBusy(false);
      setStatusText("");
    }
  };

  return (
    <div className="pro-card">
      <div className="pro-editor">
        <div className="pro-editor-inputs">
          <div className="pro-uploads">
            <div>
              <div className="pro-uplabel">Video</div>
              <div className="pro-photo-slot" onClick={() => videoInput.current?.click()}>
                {videoPreview
                  ? <video src={videoPreview} muted
                           onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)} />
                  : <span className="pro-muted">+ Upload video</span>}
              </div>
            </div>
            {showRefSlot && (
              <div>
                <div className="pro-uplabel">Style reference</div>
                {refPreview ? (
                  <div className="pro-slot-wrap">
                    <div className="pro-photo-slot small" onClick={() => refInput.current?.click()}>
                      <img src={refPreview} alt="" />
                    </div>
                    <button type="button" className="pro-slot-x" onClick={clearRef}>✕</button>
                  </div>
                ) : (
                  <div className="pro-photo-slot small" onClick={() => refInput.current?.click()}>
                    <span className="pro-muted">+ Style image</span>
                  </div>
                )}
              </div>
            )}
          </div>
          <SafeSharePicker ref={videoInput} kind="video" onPick={pickVideo} />
          <SafeSharePicker ref={refInput} kind="image" onPick={pickRef} />

          <div className="row preset-row" style={{ marginTop: 4 }}>
            <button type="button" className={`pro-chip${styleBy === "prompt" ? " on" : ""}`}
                    onClick={() => setStyleBy("prompt")}>Describe a style</button>
            <button type="button" className={`pro-chip${styleBy === "reference" ? " on" : ""}`}
                    onClick={() => setStyleBy("reference")}>Pick a style</button>
          </div>

          {showPrompt && (
            <>
              <div className="pro-uplabel" style={{ marginTop: 4 }}>Style</div>
              <textarea className="pro-input pro-photo-prompt" rows={3} value={prompt}
                        placeholder='e.g. "Anime style, vibrant colors"'
                        onChange={(e) => setPrompt(e.target.value)} />
              <div className="row preset-row pro-photo-presets">
                {RESTYLE_PRESETS.map((p) => (
                  <button key={p} type="button" className="pro-chip" onClick={() => setPrompt(p)}>{p}</button>
                ))}
              </div>
            </>
          )}

          {showRefSlot && (
            <>
              <div className="pro-uplabel" style={{ marginTop: 4 }}>Sample styles</div>
              <div className="restyle-gallery">
                {RESTYLE_GALLERY.map((g) => (
                  <button key={g.name} type="button"
                          className={`restyle-gallery-item${presetName === g.name ? " on" : ""}`}
                          onClick={() => pickPreset(g.name)}>
                    <img src={`/restyle-presets/${g.name}.jpg`} alt={g.label} />
                    <span>{g.label}</span>
                  </button>
                ))}
              </div>
            </>
          )}

          {duration != null && (
            <p className="pro-muted pro-note">
              {duration.toFixed(0)}s video ≈ {estCost !== null ? `$${estCost.toFixed(2)}` : "…"}
              {" "}({estMinutes !== null ? estMinutes.toFixed(2) : "…"} wallet-min)
            </p>
          )}

          {err && <p className="error">{err}</p>}
          <button type="button" className="pro-goldbtn"
                  disabled={!canGenerate || noCredit}
                  onClick={generate}>
            {busy ? (statusText || "Working…") : "✦ Generate"}
          </button>
          {noCredit && <p className="pro-muted pro-note">No credit — buy minutes on the Credits tab.</p>}
          {costMinutes != null && !busy && (
            <p className="pro-muted pro-note">Last job charged {costMinutes.toFixed(2)} minutes.</p>
          )}
        </div>

        <div>
          <div className="pro-uplabel">{resultUrl ? "Before / After" : "Result"}</div>
          {resultUrl ? (
            <div className="restyle-compare">
              <div>
                <div className="pro-uplabel" style={{ marginTop: 0 }}>Before</div>
                <div className="pro-result-slot small">
                  <video src={videoPreview ?? undefined} controls muted />
                </div>
              </div>
              <div>
                <div className="pro-uplabel" style={{ marginTop: 0 }}>After</div>
                <div className="pro-result-slot small"><video src={resultUrl} controls /></div>
              </div>
            </div>
          ) : (
            <div className="pro-result-slot">
              {busy ? <span className="pro-muted">{statusText || "Working…"} — can take a few minutes</span>
               : <span className="pro-muted">Result appears here</span>}
            </div>
          )}
          {resultUrl && (
            <div className="row preset-row" style={{ marginTop: 10 }}>
              <a className="pro-chip pro-dl" href={resultUrl} download="realz-two-restyle.mp4">⬇ Download</a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// --- About: spec sheet, matching the Lucy Image pattern. -------------------
function RestyleAbout({ perSec }: { perSec: number }) {
  return (
    <div className="pro-card narrow">
      <h3>Capabilities</h3>
      <div className="row preset-row">
        {RESTYLE_CAPS.map((c) => <span key={c} className="pro-chip">{c}</span>)}
      </div>

      <h3 style={{ marginTop: 18 }}>Spec</h3>
      <div className="pro-grid3">
        <div><div className="pro-uplabel">Input</div><p className="pro-muted">1 recorded video</p></div>
        <div><div className="pro-uplabel">Style source</div><p className="pro-muted">Text prompt OR reference image</p></div>
        <div><div className="pro-uplabel">Output</div><p className="pro-muted">1 restyled video, 720p</p></div>
        <div><div className="pro-uplabel">Provider</div><p className="pro-muted">Decart Lucy Restyle 2</p></div>
        <div><div className="pro-uplabel">Speed</div><p className="pro-muted">Background job — minutes, not live</p></div>
        <div><div className="pro-uplabel">Cost</div><p className="pro-muted">${perSec.toFixed(3)}/sec of source video</p></div>
      </div>

      <h3 style={{ marginTop: 18 }}>How it's different from Lucy Realtime</h3>
      <p className="pro-muted">
        Restyle works on a video you already recorded, not your live camera — upload a clip, choose
        a style (describe it, hand it a reference image, or pick a sample), and get back a fully
        restyled version, shown side-by-side with your original so you can see exactly what changed.
        No live streaming, no persona photo.
      </p>
    </div>
  );
}

// --- Privacy: honest, model-specific data/consent/risk policy. -------------
function RestylePrivacy() {
  return (
    <div className="pro-card narrow">
      <h3>Where your data goes</h3>
      <p className="pro-muted">
        Your uploaded video (and any reference image) goes to our cloud processing provider
        (Decart) for processing — that's inherent to how a cloud model works. Realz Two does not
        itself store your uploaded or restyled videos beyond what's needed to return the result
        to you.
      </p>
      <h3 style={{ marginTop: 18 }}>Consent</h3>
      <p className="pro-muted">
        <strong>Only use video of yourself, or footage you have explicit permission to use.</strong>{" "}
        Using someone else's likeness to deceive, defraud, harass, or misrepresent them is
        prohibited here and may be illegal in your jurisdiction. Accounts can be restricted over
        confirmed misuse.
      </p>
      <h3 style={{ marginTop: 18 }}>Labeling</h3>
      <p className="pro-muted">
        Processed videos are labeled AI-generated. You may not remove or misrepresent that
        labeling — same policy that covers every other model here.
      </p>
    </div>
  );
}

// --- Voice Note: clone a voice from a sample, type a message, get an audio
// file (e.g. to send as a WhatsApp voice note). NOT live/real-time — that's
// Cloud Voice on the Voice tab (paused pending cloud billing). This is
// type-and-get-a-file, running on ElevenLabs via fal. ------------------------
function VoiceNotePlayground(props: { account: Account; refreshAccount: () => void }) {
  const { account, refreshAccount } = props;
  const micRef = useRef<MicRecorder | null>(null);
  // Voice clip upload (normal file explorer since 2026-11-28; was SafeShare); the
  // mobile /voicenote web page keeps the phone's own library.
  const clipPicker = useRef<PickerHandle>(null);
  const recordTimerRef = useRef<number | null>(null);
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [refBlob, setRefBlob] = useState<Blob | null>(null);
  const [refUrl, setRefUrl] = useState<string | null>(null);
  const [refSeconds, setRefSeconds] = useState(0);
  const [text, setText] = useState("");
  const [credits, setCredits] = useState(0);
  const [maxChars, setMaxChars] = useState(5000);
  const [busy, setBusy] = useState(false);
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    return () => { if (refUrl) URL.revokeObjectURL(refUrl); };
  }, [refUrl]);

  // Live credit count as the customer types — never hardcode the rate here.
  useEffect(() => {
    const id = setTimeout(() => {
      cloud.voicenotePricing(text.length).then((p) => {
        setCredits(p.credits);
        setMaxChars(p.max_chars);
      }).catch(() => undefined);
    }, 250);
    return () => clearTimeout(id);
  }, [text.length]);

  const setReference = async (raw: Blob) => {
    setErr(null);
    try {
      const pcm = await decodeToMonoPCM(raw);
      const seconds = pcm.length / 48000;
      if (seconds < MIN_REFERENCE_S) {
        setErr(`That clip is only ${seconds.toFixed(0)}s — use at least ${MIN_REFERENCE_S}s for a good clone.`);
        return;
      }
      if (rms(pcm) < 0.002) {
        setErr("That clip sounds silent — check your microphone and try again.");
        return;
      }
      const wav = encodeWav(pcm);
      if (refUrl) URL.revokeObjectURL(refUrl);
      setRefBlob(wav);
      setRefSeconds(seconds);
      setRefUrl(URL.createObjectURL(wav));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not read that audio");
    }
  };

  const stopRecordingNow = async () => {
    if (recordTimerRef.current) window.clearInterval(recordTimerRef.current);
    recordTimerRef.current = null;
    setRecording(false);
    const blob = await micRef.current?.stop();
    micRef.current = null;
    if (blob) await setReference(blob);
  };

  const toggleRecording = async () => {
    if (recording) {
      await stopRecordingNow();
      return;
    }
    setErr(null);
    try {
      micRef.current = new MicRecorder();
      await micRef.current.start();
      setRecording(true);
      setRecordSeconds(0);
      recordTimerRef.current = window.setInterval(() => {
        setRecordSeconds((s) => {
          if (s + 1 >= 120) stopRecordingNow();
          return s + 1;
        });
      }, 1000);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not access the microphone");
    }
  };

  const uploadReference = (f: File | undefined) => {
    if (f) setReference(f);
  };

  const generate = async () => {
    if (!refBlob || !text.trim() || busy) return;
    setErr(null);
    setBusy(true);
    try {
      const { job_id } = await cloud.voicenoteStart(refBlob, text.trim());
      // Matches the server's own VOICENOTE_STUCK_S (studio.py) -- a longer
      // message can genuinely take several minutes; giving up here sooner
      // than the server does just means we stop polling before it's actually
      // finished, not that anything is wrong.
      const deadline = Date.now() + 10 * 60 * 1000;
      let status: "processing" | "done" | "error" = "processing";
      let lastError: string | null | undefined;
      while (status === "processing") {
        if (Date.now() > deadline) throw new Error("Taking too long — try again");
        await sleep(1500);
        const s = await cloud.voicenoteStatus(job_id);
        status = s.status;
        lastError = s.error;
      }
      if (status === "error") throw new Error(lastError || "Could not generate that voice note");
      setResultUrl(await cloud.voicenoteContent(job_id));
      refreshAccount();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not generate that voice note");
    } finally {
      setBusy(false);
    }
  };

  const noCredit = (account.credit_seconds ?? 0) <= 0;

  if (!account.voice_licensed) return <VoiceLicenseLock />;

  return (
    <div className="pro-card">
      <div className="pro-editor">
        <div className="pro-editor-inputs">
          <div className="pro-uplabel">Reference voice — the voice to clone</div>
          <div className="row">
            <button type="button" className="pro-chip"
                    style={recording ? { background: "rgba(220,60,60,0.18)", borderColor: "rgba(220,60,60,0.5)", color: "#f08080" } : undefined}
                    disabled={busy} onClick={toggleRecording}>
              {recording ? `■ Stop recording (${recordSeconds}s)` : "🎙 Record"}
            </button>
            <span className="pro-muted">or</span>
            <button type="button" className="pro-chip" disabled={busy}
                    onClick={() => clipPicker.current?.click()}>
              📁 Upload a clip
            </button>
            <SafeSharePicker ref={clipPicker} kind="audio" onPick={uploadReference} />
          </div>
          {refUrl && (
            <div style={{ marginTop: 8 }}>
              <p className="pro-muted">Reference clip ({refSeconds.toFixed(0)}s):</p>
              <audio controls src={refUrl} style={{ width: "100%" }} />
            </div>
          )}

          <div className="pro-uplabel" style={{ marginTop: 12 }}>Message — what the voice should say</div>
          <textarea className="pro-input pro-photo-prompt" rows={4} value={text}
                    maxLength={maxChars}
                    placeholder="Type exactly what you want said…"
                    onChange={(e) => setText(e.target.value)} />
          <p className="pro-muted" style={{ fontSize: 12 }}>{text.length} / {maxChars} characters</p>

          {err && <p className="error">{err}</p>}
          <button type="button" className="pro-goldbtn"
                  disabled={!refBlob || !text.trim() || busy || noCredit}
                  onClick={generate}>
            {busy ? "Generating…" : `✦ Generate — ${credits} credit${credits === 1 ? "" : "s"}`}
          </button>
          {noCredit && <p className="pro-muted pro-note">No credit — buy minutes on the Credits tab.</p>}
        </div>

        <div>
          <div className="pro-uplabel">Output</div>
          <div className="pro-result-slot">
            {busy ? <span className="pro-muted">Generating…</span>
             : resultUrl ? <audio controls src={resultUrl} style={{ width: "100%" }} />
             : <span className="pro-muted">Result appears here</span>}
          </div>
          {resultUrl && (
            <div className="row preset-row" style={{ marginTop: 10 }}>
              <a className="pro-chip pro-dl" href={resultUrl} download="realz-two-voice-note.ogg">⬇ Download</a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// Voice Note is locked until the one-time Apex Voice license is bought (owner
// decision 2026-10-06; the server enforces it too). The account is re-polled
// every 1.5s, so this unlocks on its own once the payment is approved.
function VoiceLicenseLock() {
  const [price, setPrice] = useState<LicensePricing | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { cloud.voiceLicensePricing().then(setPrice).catch(() => undefined); }, []);
  const label = price
    ? (price.currency === "USD" ? `$${price.charge.toFixed(2)}` : `${price.currency} ${price.charge.toLocaleString()}`)
    : "…";
  const buy = () => {
    setMsg(null);
    setBusy(true);
    cloud.startVoiceLicense()
      .then((r) => {
        window.open(r.link, "_blank");
        setMsg(price?.mode === "manual"
          ? "Finish the payment — Voice Note unlocks once your payment is approved."
          : "Finish the payment — Voice Note unlocks here automatically.");
      })
      .catch((e) => setMsg(e instanceof Error ? e.message : "Could not start payment"))
      .finally(() => setBusy(false));
  };
  return (
    <div className="pro-card">
      <h3>🔒 Unlock Voice Note</h3>
      <p className="pro-muted">
        Voice Note needs a one-time <b>Realz Two Voice license</b> — pay once, use it forever.
        Each voice note still uses credits as normal.
      </p>
      <button type="button" className="pro-goldbtn" disabled={busy || !price} onClick={buy}>
        {busy ? "Opening payment…" : `✦ Unlock — ${label} one-time`}
      </button>
      {msg && <p className="pro-muted pro-note">{msg}</p>}
    </div>
  );
}

function VoiceNoteAbout() {
  return (
    <div className="pro-card narrow">
      <h3>Capabilities</h3>
      <div className="row preset-row">
        {["Clone any voice from ~10s+ of audio", "Type a message, get it spoken",
          "Download and send it yourself (e.g. as a WhatsApp voice note)",
          "No training wait"].map((c) => <span key={c} className="pro-chip">{c}</span>)}
      </div>
      <h3 style={{ marginTop: 18 }}>How it's different from Cloud Voice</h3>
      <p className="pro-muted">
        This is <strong>type-and-get-a-file</strong> — you write the message, it speaks it in the
        cloned voice, and you download the result. It is not live: it can't change your voice
        while you talk on a call. That's a separate, currently-paused feature (Cloud Voice, on the
        Voice tab).
      </p>
      <h3 style={{ marginTop: 18 }}>Provider</h3>
      <p className="pro-muted">ElevenLabs (via fal) — priced per character, shown live as you type.</p>
    </div>
  );
}

function VoiceNotePrivacy() {
  return (
    <div className="pro-card narrow">
      <h3>Where your data goes</h3>
      <p className="pro-muted">
        Your reference clip and typed message go to our cloud processing provider (fal, running
        ElevenLabs) to generate the result — that's inherent to how a cloud model works. Realz Two does
        not itself store your reference clips or generated audio beyond what's needed to return
        the result to you.
      </p>
      <h3 style={{ marginTop: 18 }}>Consent</h3>
      <p className="pro-muted">
        <strong>Only clone your own voice, or a voice you have explicit permission to use.</strong>{" "}
        Using someone else's voice to deceive, defraud, harass, or impersonate them is prohibited
        here and may be illegal in your jurisdiction. Accounts can be restricted over confirmed
        misuse.
      </p>
    </div>
  );
}
