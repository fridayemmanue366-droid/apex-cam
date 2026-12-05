import { aiRttMs, aiFramesDecoded } from "../lib/rtcWatch";
import { lineUnsteady } from "./NetSignal";
import { useEffect, useRef, useState } from "react";
import { cloud, CLOUD, getToken, type Account, type RzSession } from "../api/cloud";
import frontendVersionTxt from "../../public/frontend-version.txt?raw";
const frontendVersion = frontendVersionTxt.trim();
import { api } from "../api/client";
import RzWorker from "./rzLive.worker?worker&inline";
import BoostWorker from "./rzBoost.worker?worker&inline";
import { SafeSharePicker, type PickerHandle } from "./SafeSharePicker";

// Realz Two Server V2 (Vidu S2-Editing) and V3 (Xmax X2.1) — live body swap.
//
// Each model is fully self-contained (own reference photo, own session, own
// meter), so it never touches V1/Lucy or the local face swap. How the video flows:
//   real webcam -> local engine (pipeline owns the camera, as always)
//     -> /cloud-feed/ws camera frames -> <canvas> -> captureStream() track
//     -> provider SDK (Xmax web-sdk / Vidu AliRTC) -> AI output <video>
//     -> frames back over /cloud-feed/ws -> engine -> virtual camera.
// The provider key never reaches this app: the server mints a one-session
// credential (/studio/rz/start) and meters it (/studio/live/tick + /live/stop).

const ENGINE = "http://127.0.0.1:8790";
const ENGINE_WS = "ws://127.0.0.1:8790/cloud-feed/ws";
// 960x540 @ 20 fps (was 1280x720 @ 25): about half the work, still sharp on a call.
const OUT_W = 960, OUT_H = 540, FPS = 20;
// Owner's default (2026-12-05): swap + match the room's light, no plastic look.
const DEFAULT_PROMPT = "Replace the person in the video with the person in the reference image. " +
  "Match the original scene's lighting direction, brightness, color temperature, and contrast. " +
  "Preserve natural shadows and reflections on the transformed character and objects. " +
  "The character must appear naturally positioned within the original environment. " +
  "Avoid artificial shine, plastic-looking skin, excessive smoothing, metallic reflections, " +
  "floating shadows, harsh outlines, and lighting that does not match the scene.";

// Chromium-only "insertable streams" (Electron 31 has them; TS's DOM lib doesn't).
// They move video frames without page timers, so a minimized window keeps flowing.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const W = window as any;
const HAS_INSERTABLE = typeof W.MediaStreamTrackGenerator === "function"
  && typeof W.MediaStreamTrackProcessor === "function";

// DIRECT mode (2026-12-01): when the app has the Windows 11 camera channel
// (window.rzCam, new installer / test build), V2/V3 skip the Python engine
// entirely: the window opens the webcam itself (shared, hardware-decoded — WhatsApp
// can use the same webcam at once), sends it straight to the AI, and hands small
// BGRA frames of the result to "Realz Two Cam". Older installs keep the old path.
type PcLoad = { busy: boolean; lowMem: boolean; cpu: number; freeMb: number };
const RZCAM = (window as unknown as { rzCam?: {
  frame: (b: ArrayBuffer, w: number, h: number, fmt?: number) => void;
  caps?: { rgba: boolean; reader: boolean };          // installer 2.3+
  readerAge?: () => number;                           // installer 2.3+
  live?: (on: boolean) => void;                                  // installer 2.1+
  onLoad?: (cb: (d: PcLoad) => void) => () => void;
} }).rzCam;
const DIRECT = typeof RZCAM?.frame === "function";
const CAM_W = 640, CAM_H = 360, CAM_FPS = 15;          // what "Realz Two Cam" shows (light)
const CAM_FPS_BUSY = 10;                               // when the PC is overloaded (WhatsApp first)
const CAM_FPS_CALL = 12;                               // "call mode": the customer switched to WhatsApp/Zoom
// Very weak PCs (2 threads): V2 starts at 540p unless the customer already chose.
const WEAK_PC = (navigator.hardwareConcurrency || 4) <= 2;
const VIRTUAL_HINTS = ["youcam", "cyberlink", "realz", "apex", "obs", "unity", "virtual", "manycam",
  "xsplit", "snap camera", "droidcam", "iriun", "ivcam", "broadcast", "e2esoft", "vcam", "infrared", "ir camera"];

/** The real webcam, opened the shared (Media Foundation) way — never a virtual camera. */
async function openRealWebcam(w = 640, h = 360, fps = FPS): Promise<MediaStream> {
  const md = navigator.mediaDevices;
  let devices = (await md.enumerateDevices()).filter((d) => d.kind === "videoinput");
  if (devices.every((d) => !d.label)) {                 // labels appear after the first permission
    const tmp = await md.getUserMedia({ video: true });
    tmp.getTracks().forEach((t) => t.stop());
    devices = (await md.enumerateDevices()).filter((d) => d.kind === "videoinput");
  }
  const isReal = (d: MediaDeviceInfo) => !VIRTUAL_HINTS.some((h) => d.label.toLowerCase().includes(h));
  let want = "";
  try { want = (localStorage.getItem("realz.camName") || "").toLowerCase(); } catch { /* */ }
  const real = (want && devices.find((d) => isReal(d) && d.label.toLowerCase().includes(want)))
    || devices.find(isReal);
  if (!real) throw new Error("No webcam found — please plug in or enable your camera.");
  return md.getUserMedia({
    // 640x360 — what WhatsApp sends anyway: less webcam decode, less WebRTC encode,
    // a smaller upload, so a lighter laptop AND a quicker AI round trip.
    video: { deviceId: { exact: real.deviceId }, width: { ideal: w }, height: { ideal: h },
             frameRate: { ideal: fps, max: fps <= 10 ? 10 : 24 } },
    audio: false,
  });
}

const STOPPED = "__rz_stopped__";
type Model = "v2" | "v3";
type V2Res = "auto" | "720p" | "540p";
type V3Res = "auto" | "720p" | "540p" | "480p";
// V3 video sizes (16:9; 848 keeps the width a multiple of 16 for the video encoder).
const V3_SIZES = { "720p": { w: 1280, h: 720 }, "540p": { w: 960, h: 540 }, "480p": { w: 848, h: 480 } } as const;
type Phase = "idle" | "starting" | "live" | "stopping";

const INFO: Record<Model, { title: string; lines: string[] }> = {
  v2: {
    title: "Realz Two V2",
    lines: ["Cheaper per second, good quality.", "Swaps you into the person in your reference photo.",
            "May refuse celebrity look-alikes (content check)."],
  },
  v3: {
    title: "Realz Two V3",
    lines: ["Our cheapest, great quality, built to last.", "Best with good lighting and a steady pose.",
            "Reference photo + an optional instruction."],
  },
};

function loadRef(model: Model): string | null {
  try { return localStorage.getItem(`realz.ref.${model}`); } catch { return null; }
}

async function fileToDataUrl(f: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });
}

async function dataUrlToBlob(u: string): Promise<Blob> {
  return (await fetch(u)).blob();
}

/** The reference photo for GO LIVE at <= 1024px (faster upload on weak connections). */
async function smallRef(u: string): Promise<Blob> {
  const b = await dataUrlToBlob(u);
  try {
    const bmp = await createImageBitmap(b);
    const s = 1024 / Math.max(bmp.width, bmp.height);
    if (s >= 1) { bmp.close(); return b; }
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
    c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    return await new Promise<Blob>((res) => c.toBlob((x) => res(x || b), "image/jpeg", 0.88));
  } catch { return b; }
}

/** Shrinks a reference photo to <= 1280px JPEG (providers cap size; smaller = faster). */
async function normalizeRef(f: Blob): Promise<Blob> {
  const bmp = await createImageBitmap(f);
  const s = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((res) => c.toBlob((b) => res(b!), "image/jpeg", 0.9));
}

// Customer-facing wording when an engine is full or fails to start (owner,
// 2026-11-29). Same text as the server's; only suggests engines that are open.
const BUSY_HINTS = ["429", "concurren", "too many", "busy", "session limit", "rate limit",
  "capacity", "overload", "exceed", "max session", "limit reached", "resource_exhausted"];
function engineMessage(model: Model, e: unknown, v1Available: boolean): string {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  // Messages that are already written for customers (from our server) pass through.
  if (raw.startsWith("Realz Two ") || raw.includes("credit")) return raw;
  const me = model === "v2" ? "V2" : "V3";
  const alts = ["V3", "V2", "V1"].filter((x) => x !== me && (x !== "V1" || v1Available)).join(" or ");
  const t = raw.toLowerCase();
  return BUSY_HINTS.some((h) => t.includes(h))
    ? `Realz Two ${me} is currently serving a high number of users. Please switch to ${alts}, or try ${me} again in a few minutes. Only the few seconds it spent connecting were charged.`
    : `Realz Two ${me} couldn't start right now. Please try again, or switch to ${alts}. Only the few seconds it spent connecting were charged.`;
}

export function RealzLive({ model, account, refreshAccount, usdPerSec, rate, v1Available = true }: {
  model: Model;
  account: Account;
  refreshAccount: () => void;
  usdPerSec?: number;
  rate?: number;                 // wallet-seconds burned per real second
  v1Available?: boolean;         // false once V1 is retired (not suggested any more)
}) {
  const [refUrl, setRefUrl] = useState<string | null>(() => loadRef(model));
  const [prompt, setPrompt] = useState(DEFAULT_PROMPT);
  const [phase, setPhase] = useState<Phase>("idle");
  const [status, setStatus] = useState<string>("");
  const [loadTip, setLoadTip] = useState<string | null>(null);   // PC busy / low memory hint while live
  // V3 Low-light boost (rebuilt 2026-12-04): the first version fed V3 a
  // MediaStreamTrackGenerator track and V3 refused to start ("Agora operation
  // failed"). Now V3 gets an ordinary canvas.captureStream() track. OFF by default
  // until the owner's live test passes (new storage key so nobody starts with it on).
  const [boost, setBoost] = useState<boolean>(() => {
    try { return localStorage.getItem("realz.v3boost2") !== "off"; } catch { return true; }   // ON by default (owner test passed 2026-12-04)
  });
  const [boostGain, setBoostGain] = useState<number | null>(null);
  const [startTip, setStartTip] = useState(false);               // "close heavy apps" tip for the first seconds live
  // Call mode (owner, 2026-12-04): while the customer is in WhatsApp/Zoom (Realz Two not
  // in front), our own preview is paused and the camera gets 12 pictures/s — the laptop
  // only lagged when the AI video AND the call ran together.
  const [callMode, setCallMode] = useState(false);
  // Performance report: what the live session is doing, for the report the customer sends.
  const liveInfo = useRef<Record<string, unknown>>({});
  const [perf, setPerf] = useState<"idle" | "measuring" | "sent" | "failed">("idle");
  // Automatic report after a call (owner, 2026-12-04): short PC measurements while the
  // customer is in the call, sent when they press Stop. Numbers only; can be turned off.
  const [autoPerf, setAutoPerf] = useState<boolean>(() => {
    try { return localStorage.getItem("realz.autoperf") !== "off"; } catch { return true; }
  });
  const autoPerfRef = useRef(autoPerf);
  autoPerfRef.current = autoPerf;
  // Weak-internet handling (owner, 2026-12-02): message + automatic reconnect.
  const [netTip, setNetTip] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const picker = useRef<PickerHandle>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const stopRef = useRef<(() => Promise<void>) | null>(null);
  // Live sources for Auto lip-sync: the real webcam and the AI output element.
  const liveRef = useRef<{ cam: MediaStreamTrack | null; out: HTMLVideoElement | null }>({ cam: null, out: null });
  // Picture quality (owner, 2026-12-02): Auto (default) or a fixed size the customer
  // picks. V2 accepts only 540p/720p (its service refuses 480p — tested).
  const [v2Res, setV2Res] = useState<V2Res>(() => {
    try { const s = localStorage.getItem("realz.v2res.auto"); if (s === "auto" || s === "720p" || s === "540p") return s; } catch { /* */ }
    return "auto";
  });
  const [v3Res, setV3Res] = useState<V3Res>(() => {
    try { const s = localStorage.getItem("realz.v3res"); if (s === "auto" || s === "720p" || s === "540p" || s === "480p") return s; } catch { /* */ }
    return "auto";
  });

  useEffect(() => { setRefUrl(loadRef(model)); setErr(null); setNetTip(null); }, [model]);
  // V2's video library (~1 MB) used to download only after GO LIVE (4+ s on slow lines).
  // ...and V3's (Xmax + its video library) is prepared as soon as the V3 page opens.
  useEffect(() => {
    if (model === "v2") void loadScript(ALIRTC_SRC).catch(() => undefined);
    else void import("@xmaxai/web-sdk").catch(() => undefined);
  }, [model]);
  // DIRECT mode: make sure the engine's background camera (+ face detection) is off
  // while on V2/V3 — they use the webcam directly, and the engine loop cost 50-60% CPU.
  useEffect(() => { if (DIRECT) fetch(`${ENGINE}/pipeline/stop`, { method: "POST" }).catch(() => undefined); }, []);
  // Ultra-light (owner, 2026-12-04): budget laptops (Celeron/Pentium/Atom… — e.g. the
  // owner's test laptop, Pentium N4200) or weak internet get fewer pictures per second,
  // for V2 AND V3, so the AI video + WhatsApp call fit together.
  const [budgetPc, setBudgetPc] = useState<{ yes: boolean; cpu: string }>({ yes: false, cpu: "" });
  useEffect(() => {
    fetch(`${ENGINE}/system/spec`).then((r) => (r.ok ? r.json() : null)).then((d) => {
      const cpu = String(d?.cpu || "");
      const yes = /celeron|pentium|atom|athlon (silver|gold)|\bN\d{3,4}\b|\bJ\d{4}\b/i.test(cpu) || (Number(d?.threads) > 0 && Number(d?.threads) <= 2);
      setBudgetPc({ yes, cpu });
    }).catch(() => undefined);
  }, []);
  useEffect(() => () => { void stopRef.current?.(); }, []);          // leaving the page ends the session
  useEffect(() => {
    if (phase !== "live") return;
    const t = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [phase]);
  useEffect(() => {                                   // lets other screens stay quiet while live
    const w = window as unknown as { __rzLive?: boolean };
    w.__rzLive = phase === "live" || phase === "starting";
    return () => { w.__rzLive = false; };
  }, [phase]);

  const pickRef = async (f: File | undefined) => {
    if (!f) return;
    const url = await fileToDataUrl(await normalizeRef(f));
    setRefUrl(url);
    try { localStorage.setItem(`realz.ref.${model}`, url); } catch { /* quota: keep in memory only */ }
  };

  const minutesLeft = rate && rate > 0 ? (account.credit_seconds ?? 0) / rate / 60 : null;

  const goLive = async () => {
    if (!refUrl) { setErr("Add a reference photo first."); return; }
    if ((account.credit_seconds ?? 0) <= 0) { setErr("No credit — buy credit first, then GO LIVE."); return; }
    setNetTip(null);
    setErr(null); setPhase("starting"); setElapsed(0);
    setStatus("Starting your camera…");
    // Weak internet? Use lighter settings so the AI video keeps moving. Chromium's
    // own network estimate (no test download, no data used).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const conn = (navigator as any).connection as { downlink?: number; rtt?: number; effectiveType?: string } | undefined;
    const weakNet = !!conn && (((conn.downlink ?? 0) > 0 && (conn.downlink ?? 0) < 1.5) || (conn.rtt ?? 0) > 600 ||
                               conn.effectiveType === "2g" || conn.effectiveType === "slow-2g");
    // Fast but UNSTEADY line (delay spikes / drops, e.g. Starlink): Auto picks the lighter
    // picture size, but keeps the normal pictures per second so movement stays smooth.
    const unsteady = !weakNet && lineUnsteady();
    const strongNet = !unsteady && !!conn && (conn.downlink ?? 0) >= 5 && (conn.rtt ?? 999) <= 200;
    const strongPc = (navigator.hardwareConcurrency || 4) >= 8;
    // Auto picks: V2 720p, or 540p on weak internet. V3 540p normally, 480p on weak
    // internet or a weak PC, 720p only with strong internet AND a strong PC.
    const ultra = weakNet || budgetPc.yes || WEAK_PC;      // ultra-light: V2 and V3
    const v2Eff: "720p" | "540p" = v2Res === "auto" ? (ultra || unsteady ? "540p" : "720p") : v2Res;
    const v3Eff: "720p" | "540p" | "480p" = v3Res === "auto"
      ? (ultra || unsteady ? "480p" : strongNet && strongPc ? "720p" : "540p") : v3Res;
    const sendFps = ultra ? 10 : FPS;                       // webcam pictures/s sent to the AI
    const fpsNormal = ultra ? 12 : CAM_FPS, fpsCall = ultra ? 8 : CAM_FPS_CALL, fpsBusy = ultra ? 8 : CAM_FPS_BUSY;
    const v3Size = V3_SIZES[v3Eff];
    const lighter = model === "v2" ? (v2Res === "auto" && v2Eff === "540p") : (v3Res === "auto" && v3Eff === "480p");
    const WEAK_MSG = ultra
      ? `Ultra-light mode: your ${weakNet ? "internet" : "laptop"} is on the weak side, so Realz Two uses ${model === "v2" ? v2Eff : v3Eff} and fewer pictures per second to keep your call smooth. Wi-Fi or stronger data helps most.`
      : `Your internet looks ${unsteady ? "unsteady" : "weak"}, so Auto is using the lighter ${model === "v2" ? v2Eff : v3Eff} to keep your video moving.`;
    if (lighter || ultra) setNetTip(WEAK_MSG);
    const cleanups: Array<() => void | Promise<void>> = [];
    let session: RzSession | null = null;
    let stopped = false;
    let sessionClosed = false;
    // Stop pressed / page left WHILE still connecting (2026-12-05 fix): anything the
    // start-up registers AFTER that must be torn down at once, or the meter, the worker
    // and the provider's video connection kept running in the background (balance kept
    // dropping, the provider kept charging, the upload stayed busy -> 1000+ ms).
    const pushCleanup = cleanups.push.bind(cleanups);
    cleanups.push = (...fns: Array<() => void | Promise<void>>) => {
      if (stopped) { for (const f of fns) { try { void Promise.resolve(f()).catch(() => undefined); } catch { /* */ } } return cleanups.length; }
      return pushCleanup(...fns);
    };
    let onStop: () => void = () => undefined;
    const stoppedP = new Promise<never>((_, rej) => { onStop = () => rej(new Error(STOPPED)); });
    stoppedP.catch(() => undefined);
    const teardown = async () => {
      while (cleanups.length) { const c = cleanups.pop()!; try { await c(); } catch { /* keep tearing down */ } }
      if (session && !sessionClosed) { sessionClosed = true; await cloud.liveStop(session.session_id).catch(() => undefined); }
    };
    const guard = async () => { if (stopped) { await teardown(); throw new Error(STOPPED); } };
    let pcBusy = false;                                   // set by the PC load guard (DIRECT)
    let away = false;                                     // call mode: Realz Two isn't in front
    let camPaused = false;                                // 2.3+: no app is using Realz Two Cam -> no pictures sent
    const stop = async () => {
      if (stopped) { await teardown(); return; }
      stopped = true;
      onStop();
      setPhase("stopping");
      await teardown();
      if (!DIRECT) await fetch(`${ENGINE}/cloud-feed/stop`, { method: "POST" }).catch(() => undefined);
      refreshAccount();
      setPhase("idle"); setStatus("");
    };
    stopRef.current = stop;
    try {
      let camTrack: MediaStreamTrack;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let ws: any = null;
      // Faster GO LIVE (2026-12-05): ask our server for the session WHILE the webcam
      // opens (they don't depend on each other). A smaller photo uploads faster.
      setStatus("Connecting to " + INFO[model].title + "…");
      const sessP = smallRef(refUrl).then((b) => cloud.rzStart(model, b, model === "v2" ? v2Eff : undefined))
        .then((s) => {
          session = s;
          if (stopped && !sessionClosed) { sessionClosed = true; void cloud.liveStop(s.session_id).catch(() => undefined); }
          return s;
        });
      sessP.catch(() => undefined);
      if (DIRECT) {
        // 1+2) DIRECT: the webcam straight from Windows (shared with WhatsApp).
        // The Cloud section pre-opens the webcam in the engine for V1 (old exclusive
        // DirectShow way) — release it first or Windows would refuse us the camera.
        await fetch(`${ENGINE}/pipeline/stop`, { method: "POST" }).catch(() => undefined);
        // V3 gets a webcam picture as big as the size it works at (owner, 2026-12-02):
        // a 640x360 picture enlarged to 960x540 lost detail. V2 keeps the light 640x360.
        const cam = model === "v3" ? await openRealWebcam(v3Size.w, v3Size.h, sendFps) : await openRealWebcam(640, 360, sendFps);
        camTrack = cam.getVideoTracks()[0];
        cleanups.push(() => cam.getTracks().forEach((t) => t.stop()));
        await guard();
        liveRef.current.cam = camTrack;
        cleanups.push(() => { liveRef.current = { cam: null, out: null }; });
      } else {
      // 1) Engine: camera + virtual camera on, Lucy/local swap off, bridge on.
      const r = await fetch(`${ENGINE}/cloud-feed/start`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model }),
      }).catch(() => {
        // fetch() rejects with a bare "Failed to fetch" when the engine isn't answering
        throw new Error("The Realz Two engine isn't responding — please close Realz Two Cam completely and open it again.");
      });
      if (!r.ok) throw new Error("Couldn't start the camera engine.");
      // 2) Camera frames from the engine -> canvas -> a video track for the SDK.
      const camCanvas = document.createElement("canvas");
      camCanvas.width = OUT_W; camCanvas.height = OUT_H;
      const cctx = camCanvas.getContext("2d")!;
      cctx.fillStyle = "#000"; cctx.fillRect(0, 0, OUT_W, OUT_H);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let camWriter: any = null;
      if (HAS_INSERTABLE) {
        const gen = new W.MediaStreamTrackGenerator({ kind: "video" });
        camWriter = gen.writable.getWriter();
        camTrack = gen as MediaStreamTrack;
      } else {
        camTrack = camCanvas.captureStream(FPS).getVideoTracks()[0];
      }
      cleanups.push(() => camTrack.stop());
      ws = new WebSocket(ENGINE_WS);
      ws.binaryType = "arraybuffer";
      cleanups.push(() => ws.close());
      ws.onmessage = async (ev: MessageEvent) => {
        const bmp = await createImageBitmap(new Blob([ev.data as ArrayBuffer], { type: "image/jpeg" }));
        // cover-crop to 16:9 so any webcam shape fills the frame without stretching
        const s = Math.max(OUT_W / bmp.width, OUT_H / bmp.height);
        const w = bmp.width * s, h = bmp.height * s;
        cctx.drawImage(bmp, (OUT_W - w) / 2, (OUT_H - h) / 2, w, h);
        bmp.close();
        if (camWriter && (camWriter.desiredSize ?? 1) > 0) {
          camWriter.write(new VideoFrame(camCanvas, { timestamp: Math.round(performance.now() * 1000) }))
            .catch(() => undefined);
        }
      };
      await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("Couldn't connect to the camera engine — please close and reopen Realz Two Cam.")); });
      }

      // 3) Server: one-session credential (keys stay on the server), meter starts now.
      session = await sessP;
      await guard();                                       // stopped while connecting -> close it now
      const sid = session.session_id;
      // Heartbeat + frame pump run in a worker: a minimized/covered window throttles
      // page timers to once a minute (see rzLive.worker.ts), a worker isn't.
      const worker = new RzWorker();
      cleanups.push(() => { worker.postMessage({ type: "stop" }); worker.terminate(); });
      let lastFrameAt = 0;                                   // last AI frame (for the weak-internet watchdog)
      worker.onmessage = (ev: MessageEvent) => {
        const d = ev.data as { type: string; buf?: ArrayBuffer };
        if (d.type === "raw" || d.type === "frame") lastFrameAt = performance.now();
        if (d.type === "stopped") { setErr("Your credit ran out."); void stop(); }
        else if (d.type === "frame" && d.buf && ws && ws.readyState === WebSocket.OPEN) ws.send(d.buf);
        else if (d.type === "raw" && d.buf && RZCAM) {
          RZCAM.frame(d.buf, CAM_W, CAM_H, (d as { fmt?: number }).fmt);   // copied to the main process
          worker.postMessage({ type: "giveback", buf: d.buf }, [d.buf]);   // reuse the buffer
        }
      };
      worker.postMessage({ type: "tick", url: CLOUD, token: getToken() ?? "", sessionId: sid });

      // V3 Low-light boost: webcam -> worker (brightens only when dim) -> page draws each
      // frame on a plain canvas -> canvas.captureStream() = a standard track V3 accepts.
      // Any problem -> the plain webcam track, exactly as without the boost.
      const boostTrack = (track: MediaStreamTrack, fps: number): MediaStreamTrack => {
        if (!boost || !HAS_INSERTABLE) return track;
        try {
          const st = track.getSettings();
          const w = st.width || v3Size.w, h = st.height || v3Size.h;
          const canvas = document.createElement("canvas");
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext("2d")!;
          ctx.fillStyle = "#000"; ctx.fillRect(0, 0, w, h);
          const proc = new W.MediaStreamTrackProcessor({ track });
          const bw = new BoostWorker();
          bw.onmessage = (ev: MessageEvent) => {
            const d = ev.data as { type: string; gain?: number; frame?: VideoFrame; bitmap?: ImageBitmap };
            if (d.type === "gain" && typeof d.gain === "number") { setBoostGain(d.gain); return; }
            const img = d.frame ?? d.bitmap;
            if (!img) return;
            try { ctx.drawImage(img, 0, 0, w, h); } catch { /* skip a bad frame */ }
            img.close();
            bw.postMessage({ type: "ack" });
          };
          bw.postMessage({ type: "start", readable: proc.readable }, [proc.readable]);
          const out = canvas.captureStream(fps).getVideoTracks()[0];
          cleanups.push(() => { bw.postMessage({ type: "stop" }); bw.terminate(); out.stop(); setBoostGain(null); });
          return out;
        } catch (err) {
          console.warn("low-light boost unavailable:", err);
          return track;
        }
      };

      // 4) Provider SDK.
      const mount = mountRef.current!;
      let v: HTMLVideoElement;
      try {
        v = await Promise.race([stoppedP, model === "v3"
          ? startXmax(session, boostTrack(camTrack, sendFps), refUrl, prompt.trim() || DEFAULT_PROMPT, mount, cleanups, setStatus,
                      sendFps, v3Size.w, v3Size.h)
          : startVidu(session, camTrack, mount, cleanups, setStatus)]);
        await guard();
      } catch (e) {
        if (stopped) throw new Error(STOPPED);
        console.warn(`Realz Two ${model} provider error:`, e);   // raw detail for support, not the customer
        throw new Error(engineMessage(model, e, v1Available));
      }

      // 5) AI output is already on screen (in `mount`); copy its frames back to
      //    the engine for the virtual camera.
      // Find a REAL MediaStreamTrack for the worker pump. V3's SDK hands back its own
      // wrapper object (no .clone() -> "te.clone is not a function", 2026-11-30), so
      // only accept something that is genuinely a track; otherwise use the element's
      // stream; and if all else fails, the old timer pump (works, just not minimized).
      const isTrack = (t: unknown): t is MediaStreamTrack =>
        !!t && typeof (t as MediaStreamTrack).clone === "function" && (t as MediaStreamTrack).kind === "video";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const wrapped = (v as any).rzTrack;
      const candidates: unknown[] = [
        wrapped, wrapped?.mediaStreamTrack, wrapped?.track, wrapped?._track,
        (v.srcObject as MediaStream | null)?.getVideoTracks?.()[0],
      ];
      let outTrack = candidates.find(isTrack) as MediaStreamTrack | undefined;
      liveRef.current.out = v;
      if (!outTrack && typeof (v as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream === "function") {
        try { outTrack = (v as HTMLVideoElement & { captureStream: () => MediaStream }).captureStream().getVideoTracks()[0]; } catch { /* fall back */ }
      }
      let pumping = false;
      let pumpTrack: MediaStreamTrack | null = null;
      const startPump = (track: MediaStreamTrack): boolean => {
        try {
          const mine = track.clone();               // the on-screen preview keeps the original
          if (pumpTrack) { try { pumpTrack.stop(); } catch { /* */ } }   // ends the old pump loop
          pumpTrack = mine;
          cleanups.push(() => mine.stop());
          const proc = new W.MediaStreamTrackProcessor({ track: mine, maxBufferSize: 2 });
          if (DIRECT) worker.postMessage({ type: "rawpump", readable: proc.readable, w: CAM_W, h: CAM_H, fps: CAM_FPS, rgbaOk: !!RZCAM?.caps?.rgba },
                                         [proc.readable]);
          else worker.postMessage({ type: "pump", readable: proc.readable, w: OUT_W, h: OUT_H, fps: FPS },
                                  [proc.readable]);
          return true;
        } catch (e) {
          console.warn("worker pump unavailable, using timer pump:", e);
          return false;
        }
      };
      if (HAS_INSERTABLE && outTrack) pumping = startPump(outTrack);
      // V2 re-attached its video after a freeze (new track): feed Realz Two Cam from it.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (pumping) (v as any).rzOnTrack = (t: MediaStreamTrack) => { if (!stopped) startPump(t); };
      if (!pumping && DIRECT) {
        const outCanvas = document.createElement("canvas");
        outCanvas.width = CAM_W; outCanvas.height = CAM_H;
        const octx = outCanvas.getContext("2d", { willReadFrequently: true })!;
        let skip = 0;
        const pump = setInterval(() => {
          if (v.readyState < 2) return;
          if (pcBusy && ++skip % 3 === 0) return;              // 15 -> 10 fps while the PC is overloaded
          octx.drawImage(v, 0, 0, CAM_W, CAM_H);
          const img = octx.getImageData(0, 0, CAM_W, CAM_H);
          const px = new Uint32Array(img.data.buffer);
          for (let i = 0; i < px.length; i++) { const p = px[i]; px[i] = (p & 0xff00ff00) | ((p & 0xff) << 16) | ((p >>> 16) & 0xff); }
          RZCAM!.frame(img.data.buffer, CAM_W, CAM_H);
        }, 1000 / CAM_FPS);
        cleanups.push(() => clearInterval(pump));
      } else if (!pumping) {
        const outCanvas = document.createElement("canvas");
        outCanvas.width = OUT_W; outCanvas.height = OUT_H;
        const octx = outCanvas.getContext("2d")!;
        const pump = setInterval(() => {
          if (v.readyState < 2 || ws.readyState !== WebSocket.OPEN) return;
          octx.drawImage(v, 0, 0, OUT_W, OUT_H);
          outCanvas.toBlob((b) => { if (b && ws.readyState === WebSocket.OPEN) b.arrayBuffer().then((a) => ws.send(a)); },
                           "image/jpeg", 0.85);
        }, 1000 / FPS);
        cleanups.push(() => clearInterval(pump));
      }
      // Keep WhatsApp smooth (installer 2.1+): lower our priority + watch PC load.
      if (DIRECT && RZCAM?.live) {
        RZCAM.live(true);
        cleanups.push(() => { RZCAM.live?.(false); setLoadTip(null); });
        const off = RZCAM.onLoad?.((d) => {
          pcBusy = d.busy;
          worker.postMessage({ type: "fps", fps: d.busy ? fpsBusy : away ? fpsCall : fpsNormal });
          setLoadTip(d.busy
            ? "Your PC is very busy, so Realz Two switched to a lighter camera to keep your call smooth. Close other apps you don't need (like ChatGPT, Chrome or other browsers) for the smoothest call."
            : d.lowMem ? "Your PC is low on memory. Close other apps you don't need (like ChatGPT, Chrome or other browsers) for a smoother call." : null);
        });
        if (off) cleanups.push(off);
      }
      // Weak-internet watchdog: only tells the customer — it never restarts the
      // session (an automatic restart looped on weak internet and used up credit;
      // owner, 2026-12-02). The AI video recovers by itself when the internet does,
      // and WhatsApp keeps showing the last picture meanwhile.
      if (pumping) {
        const wd = setInterval(() => {
          if (stopped || !lastFrameAt) return;
          if (camPaused) { lastFrameAt = performance.now(); return; }   // nobody watching: nothing to check
          const gap = performance.now() - lastFrameAt;
          if (gap < 4000) { setNetTip(lighter || ultra ? WEAK_MSG : null); return; }
          setNetTip(navigator.onLine
            ? "Your internet is weak right now — the AI video paused and will continue when your connection improves."
            : "No internet — the AI video will continue when your connection is back.");
        }, 1000);
        cleanups.push(() => clearInterval(wd));
      }
      // Call mode: Realz Two not in front (customer is in WhatsApp/Zoom) -> pause our
      // preview + 12 pictures/s. Back in front -> preview + 15/s again. Only when the
      // worker pump feeds the camera (it doesn't need the preview to be visible).
      if (DIRECT && pumping) {
        let keepPreview = false;          // set if pausing the preview ever stops the AI video
        let guardT: ReturnType<typeof setTimeout> | undefined;
        // 2.3+ camera says exactly when an app is using it; older ones: guess from focus.
        const hasReader = !!RZCAM?.caps?.reader && typeof RZCAM?.readerAge === "function";
        let lightSend: boolean | null = null;
        const callSend = (inCall: boolean) => {
          if (lightSend === inCall) return;
          lightSend = inCall;
          // Owner, 2026-12-05: the friend saw a slower, laggier picture than us because
          // WhatsApp's own upload was squeezed by our upload to the AI. During a call:
          // fewer pictures (and V2: a lower bitrate) to the AI; back to normal after.
          const fps = inCall ? (ultra ? 8 : 10) : sendFps;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rz = v as any;
          // V2: NOT changed while live — Vidu's library re-publishes the camera on every
          // change and the AI video stopped each time (owner v80: "V2 keeps stopping").
          void rz;
          camTrack.applyConstraints({ frameRate: { ideal: fps, max: fps <= 10 ? 10 : 24 } }).catch(() => undefined);
        };
        cleanups.push(() => { lightSend = null; });
        // Only when the line is actually struggling (owner: good connections must keep full
        // quality): ultra-light mode, or the live AI connection's delay > 250 ms (back to
        // full below 150 ms).
        let struggling = ultra;
        const checkLine = () => {
          if (ultra) return;
          void aiRttMs().then((ms) => {
            if (ms == null) return;
            if (ms > 250) struggling = true; else if (ms < 150) struggling = false;
          }).catch(() => undefined);
        };
        const apply = () => {
          const unfocused = document.hidden || !document.hasFocus();
          const reading = hasReader ? RZCAM!.readerAge!() < 2500 : true;
          if (hasReader && camPaused !== !reading) { camPaused = !reading; worker.postMessage({ type: "pause", paused: camPaused }); }
          // 2.3+: a call is on whenever an app uses Realz Two Cam — even with Realz Two in
          // front (customers often keep it big and WhatsApp small beside it). Older
          // cameras: guess from focus.
          away = hasReader ? reading : reading && unfocused;
          checkLine();
          if (hasReader) callSend(reading && struggling);
          setCallMode(away && !keepPreview);
          worker.postMessage({ type: "fps", fps: pcBusy ? fpsBusy : away ? fpsCall : fpsNormal });
          // Self-check: with the preview paused, AI pictures must keep reaching the
          // camera. If they stop within ~4 s, show the preview again for this session.
          if (guardT) clearTimeout(guardT);
          if (away && !keepPreview && !camPaused) {
            const before = lastFrameAt;
            guardT = setTimeout(() => {
              if (!stopped && away && lastFrameAt === before) { keepPreview = true; setCallMode(false); }
            }, 4000);
          }
        };
        cleanups.push(() => { if (guardT) clearTimeout(guardT); });
        window.addEventListener("blur", apply);
        window.addEventListener("focus", apply);
        document.addEventListener("visibilitychange", apply);
        if (hasReader) { const rt = setInterval(apply, 1000); cleanups.push(() => clearInterval(rt)); }
        cleanups.push(() => {
          window.removeEventListener("blur", apply);
          window.removeEventListener("focus", apply);
          document.removeEventListener("visibilitychange", apply);
          setCallMode(false);
        });
        apply();
      }
      // Automatic performance report (owner, 2026-12-04: must add NO load during the
      // call). While live we only count camera pictures (free). After Stop, ONE short
      // PC measurement (specs + busiest programs) is taken and the report is sent.
      let awaySeconds = 0;
      const fpsLog: number[] = [];
      let lastCount = 0;
      const autoT = setInterval(() => {
        if (stopped) return;
        if (away) awaySeconds += 10;
        const now = camFrames; fpsLog.push(Math.round((now - lastCount) / 10 * 10) / 10); lastCount = now;
        if (fpsLog.length > 90) fpsLog.shift();
      }, 10000);
      const startedAt = Date.now();
      cleanups.push(() => {
        clearInterval(autoT);
        const liveSecs = Math.round((Date.now() - startedAt) / 1000);
        if (!autoPerfRef.current || liveSecs < 30) return;
        const session = { engine: model, direct: DIRECT, weak_internet: weakNet, ultra_light: ultra, budget_cpu: budgetPc.cpu, quality: model === "v2" ? v2Eff : v3Eff,
                          quality_setting: model === "v2" ? v2Res : v3Res, boost: model === "v3" ? boost : null,
                          net: conn ? { downlink: conn.downlink, rtt: conn.rtt, type: conn.effectiveType } : null,
                          live_seconds: liveSecs, seconds_in_call_mode: awaySeconds, camera_fps_per_10s: fpsLog };
        void (async () => {
          let pc: unknown = null;
          try { const r = await fetch(`${ENGINE}/system/perf-sample?seconds=8`, { method: "POST" }); pc = r.ok ? await r.json() : null; }
          catch { /* engine busy/old: send the session numbers anyway */ }
          const f = new FormData();
          f.append("report", JSON.stringify({ kind: "auto-after-session", app_version: frontendVersion, at: new Date().toISOString(),
                                              session, pc_after_stop: pc, threads: navigator.hardwareConcurrency }));
          await fetch(`${CLOUD}/studio/perf-report`, { method: "POST", body: f, headers: { Authorization: `Bearer ${getToken() ?? ""}` } })
            .catch(() => undefined);
        })();
      });
      // For the performance report.
      let camFrames = 0;
      const prevOnMsg = worker.onmessage;
      worker.onmessage = (ev: MessageEvent) => { if (ev.data?.type === "raw" || ev.data?.type === "frame") camFrames++; prevOnMsg?.call(worker, ev); };
      liveInfo.current = {
        engine: model, direct: DIRECT, weak_internet: weakNet, ultra_light: ultra, budget_cpu: budgetPc.cpu, quality: model === "v2" ? v2Eff : v3Eff,
        quality_setting: model === "v2" ? v2Res : v3Res, boost: model === "v3" ? boost : null,
        net: conn ? { downlink: conn.downlink, rtt: conn.rtt, type: conn.effectiveType } : null,
        started: Date.now(), camFrames: () => camFrames,
      };
      setStartTip(true);
      const tipT = setTimeout(() => setStartTip(false), 20000);
      cleanups.push(() => { clearTimeout(tipT); setStartTip(false); });
      setPhase("live"); setStatus("");
    } catch (e) {
      if (!(e instanceof Error && e.message === STOPPED)) setErr(e instanceof Error ? e.message : "Couldn't go live — please try again.");
      await stop();
    }
  };

  // "Send a performance report": 20 s of PC numbers from the engine + this session's
  // settings -> our server, so the owner can see why a call lags on this laptop.
  const sendPerfReport = async () => {
    setPerf("measuring");
    const li = liveInfo.current;
    const f0 = typeof li.camFrames === "function" ? (li.camFrames as () => number)() : 0;
    const t0 = Date.now();
    let pc: unknown = null;
    try {
      const r = await fetch(`${ENGINE}/system/perf-sample?seconds=20`, { method: "POST" });
      pc = r.ok ? await r.json() : { error: `engine ${r.status}` };
    } catch { pc = { error: "engine unreachable" }; }
    const f1 = typeof li.camFrames === "function" ? (li.camFrames as () => number)() : 0;
    const secs = Math.max(1, (Date.now() - t0) / 1000);
    const report = {
      app_version: frontendVersion, at: new Date().toISOString(), pc,
      session: { ...li, camFrames: undefined, live_seconds: li.started ? Math.round((Date.now() - (li.started as number)) / 1000) : null,
                 camera_fps: Math.round((f1 - f0) / secs * 10) / 10, call_mode: callMode },
      threads: navigator.hardwareConcurrency,
    };
    try {
      const f = new FormData();
      f.append("report", JSON.stringify(report));
      const r = await fetch(`${CLOUD}/studio/perf-report`, { method: "POST", body: f, headers: { Authorization: `Bearer ${getToken() ?? ""}` } });
      setPerf(r.ok ? "sent" : "failed");
    } catch { setPerf("failed"); }
    setTimeout(() => setPerf("idle"), 8000);
  };

  const info = INFO[model];
  return (
    <div className="rz-live">
      <div className="rz-live-head">
        <div>
          <h2>{info.title}</h2>
          {info.lines.map((l) => <p key={l} className="rz-live-line">{l}</p>)}
        </div>
        {/* Lip sync: small, top middle (owner, 2026-12-04) */}
        {DIRECT && <div className="rz-head-mid"><LipSync model={model} live={phase === "live"} liveRef={liveRef} /></div>}
        <div className="rz-live-meter">
          {usdPerSec != null && <div><span>${usdPerSec.toFixed(4)}</span> / second</div>}
          {usdPerSec != null && (
            <div className="muted">${(usdPerSec * 660).toFixed(0)} = 10 minutes + 1 FREE minute to cover connecting time</div>
          )}
          {minutesLeft != null && <div className="muted">≈ {minutesLeft.toFixed(1)} min on your balance</div>}
            {model === "v3" && (
              <div className="rz-setting rz-switch-row rz-meter-boost">
                <div>
                  <div className="rz-setting-label">Low-light boost</div>
                  <p className="muted rz-hint">
                    {phase === "live" && boost && boostGain !== null
                      ? (boostGain < 1.04 ? "Your light is good — no boost needed right now."
                                          : `Brightening your camera ×${boostGain.toFixed(2)} so V3 sees you clearly.`)
                      : "Brightens a dim room so V3 sees you clearly."}
                  </p>
                </div>
                <button type="button" role="switch" aria-checked={boost} disabled={phase !== "idle"}
                        className={boost ? "rz-switch on" : "rz-switch"}
                        onClick={() => { const v = !boost; setBoost(v); try { localStorage.setItem("realz.v3boost2", v ? "on" : "off"); } catch { /* */ } }}>
                  <span />
                </button>
              </div>
            )}
          {phase === "live" && <div className="rz-live-badge">● LIVE {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}</div>}
        </div>
      </div>

      <div className="rz-live-grid">
        <div className="rz-live-panel rz-steps">
          {/* ① Who you become */}
          <div className="rz-step">
            <div className="rz-step-head"><span className="rz-step-n">1</span>Choose who you become</div>
            <div className="rz-ref-row">
              <div className="rz-live-ref rz-ref-small" onClick={() => phase === "idle" && picker.current?.click()}>
                {refUrl ? <img src={refUrl} alt="" /> : <span>＋ Photo</span>}
              </div>
              <div>
                <button type="button" className="pro-linkbtn" disabled={phase !== "idle"} onClick={() => picker.current?.click()}>
                  {refUrl ? "Change photo" : "Choose a photo"}
                </button>
                <p className="muted rz-hint">A clear, front-facing photo with a plain background works best.</p>
              </div>
            </div>
            <SafeSharePicker ref={picker} kind="image" onPick={pickRef} />
          </div>

          {/* ② Settings — simple defaults, everything optional */}
          <div className="rz-step">
            <div className="rz-step-head"><span className="rz-step-n">2</span>Settings <span className="rz-step-opt">(optional)</span></div>
            <div className="rz-setting">
              <div className="rz-setting-label">Picture quality</div>
              <div className="rz-seg">
                {(model === "v2" ? (["auto", "720p", "540p"] as const) : (["auto", "720p", "540p", "480p"] as const)).map((r) => {
                  const cur = model === "v2" ? v2Res : v3Res;
                  return (
                    <button key={r} type="button" disabled={phase !== "idle"} className={cur === r ? "on" : ""}
                            onClick={() => {
                              if (model === "v2") { setV2Res(r as V2Res); try { localStorage.setItem("realz.v2res.auto", r); } catch { /* */ } }
                              else { setV3Res(r as V3Res); try { localStorage.setItem("realz.v3res", r); } catch { /* */ } }
                            }}>
                      {r === "auto" ? "Auto ✓" : r}
                    </button>
                  );
                })}
              </div>
              <p className="muted rz-hint">Auto picks the best size for your internet and PC. Same price for all.</p>
            </div>
            {model === "v3" && (
              <details className="rz-more">
                <summary>More options</summary>
                <div className="rz-setting-label" style={{ marginTop: 8 }}>Instruction for V3</div>
                <input className="rz-live-input" value={prompt} disabled={phase !== "idle"}
                       onChange={(e) => setPrompt(e.target.value)} placeholder={DEFAULT_PROMPT} />
              </details>
            )}
          </div>

          {/* ③ Go live */}
          <div className="rz-step">
            <div className="rz-step-head"><span className="rz-step-n">3</span>Go live</div>
            {phase === "idle" || phase === "starting" ? (
              <button type="button" className="rz-live-go rz-go-big" disabled={phase === "starting"} onClick={() => void goLive()}>
                {phase === "starting" ? (status || "Starting…") : "✦ GO LIVE"}
              </button>
            ) : (
              <button type="button" className="rz-live-stop rz-go-big" disabled={phase === "stopping"}
                      onClick={() => { setNetTip(null); void stopRef.current?.(); }}>
                {phase === "stopping" ? "Stopping…" : "■ Stop"}
              </button>
            )}
            {err && <p className="error" style={{ marginTop: 10 }}>{err}</p>}
            <p className="muted rz-hint" style={{ marginTop: 10 }}>
              {DIRECT
                ? <>Then pick <b>“Realz Two Cam”</b> as the camera in WhatsApp, Zoom, Meet, OBS or TikTok Live.</>
                : <>Then pick <b>“Realz Two Cam”</b> in Zoom, Meet, OBS or TikTok Live. For WhatsApp, choose it inside YouCam, then pick YouCam in WhatsApp.</>}
              {" "}You pay only while live — from GO LIVE until Stop.
            </p>
          </div>
        </div>

        <div className="rz-live-right">
          <div className="rz-live-panel rz-live-out">
            {/* Call mode no longer hides the preview (owner's V2 test 2026-12-04: the AI video
                stopped while hidden). Call mode = fewer pictures per second only. */}
            <div ref={mountRef} className="rz-live-mount" />
            {phase !== "live" && <div className="rz-live-placeholder">{status || "Your live result appears here"}</div>}
          </div>
          {/* One tip at a time (most important first) */}
          {(() => {
            const tip = phase === "live" && loadTip ? loadTip
              : phase !== "idle" && netTip ? netTip
              : phase === "live" && startTip ? "Tip: for the smoothest WhatsApp call, close apps you don't need — like ChatGPT, Chrome or other browsers."
              : null;
            return tip ? <p className="muted rz-load-tip">{tip}</p> : null;
          })()}
          {/* Lip sync sits right under the result so customers needn't scroll (owner, 2026-12-01).
              Self-contained component: reuse it as-is for V1 later. */}
          {phase !== "idle" && (
            <p className="muted rz-footnote">
              {phase === "live" && (
                <>
                  <button type="button" className="pro-linkbtn" disabled={perf === "measuring"} onClick={() => void sendPerfReport()}>
                    {perf === "measuring" ? "Measuring your PC (20 s) — keep your call going…"
                      : perf === "sent" ? "Report sent ✓ — thank you" : perf === "failed" ? "Couldn't send — try again"
                      : "Call lagging? Send a report"}
                  </button>{" · "}
                </>
              )}
              {autoPerf ? "A short performance report (numbers only) is sent after each session." : "Automatic reports are off."}{" "}
              <button type="button" className="pro-linkbtn"
                      onClick={() => { const v = !autoPerf; setAutoPerf(v); try { localStorage.setItem("realz.autoperf", v ? "on" : "off"); } catch { /* */ } }}>
                {autoPerf ? "Turn off" : "Turn on"}
              </button>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// V3 — Xmax X2.1 via @xmaxai/web-sdk (temporary key from our server).
async function startXmax(session: RzSession, camTrack: MediaStreamTrack, refUrl: string, prompt: string,
                         mount: HTMLElement, cleanups: Array<() => void | Promise<void>>,
                         setStatus: (s: string) => void, fps: number = FPS,
                         w: number = OUT_W, h: number = OUT_H): Promise<HTMLVideoElement> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const X: any = await import("@xmaxai/web-sdk");
  const client = new X.XmaxClient(new X.XmaxConfiguration({
    apiKey: session.temporary_api_key, environment: X.XmaxEnvironment.global,
  }));
  const realtime = client.createRealtimeManager(new X.RealtimeConfiguration({ model: X.RealtimeModel.x2_1 }));
  cleanups.push(() => realtime.close());
  setStatus("Connecting to Realz Two V3…");
  // Photo upload and camera setup at the same time (faster GO LIVE, 2026-12-05).
  const [stored, localStream] = await Promise.all([
    smallRef(refUrl).then((data) => client.createStorageService().uploadImage({
      data, fileName: "reference.jpg", contentType: "image/jpeg",
    })),
    realtime.createExternalVideoStream({
      videoTrack: camTrack, videoFormat: new X.RealtimeVideoFormat({ width: w, height: h, fps }),
    }),
  ]);
  // The SDK only enters "generating" once its own view is mounted on screen.
  const view = new X.XmaxRealtimeVideoView();
  view.attach(mount);
  cleanups.push(() => view.detach());
  setStatus("V3 is getting ready — your video appears in a few seconds…");
  const remote = await realtime.startGeneration({
    localStream, context: new X.RealtimeContext({ prompt, referencePath: stored.url }),
  });
  if (!remote?.videoTrack) throw new Error("V3 didn't return video.");
  view.track = remote.videoTrack;
  const el = view.videoElement as HTMLVideoElement;
  // Hand the raw AI track to the worker pump directly (the SDK's element may not
  // expose it via srcObject).
  (el as HTMLVideoElement & { rzTrack?: MediaStreamTrack }).rzTrack = remote.videoTrack;
  return el;
}

// ---------------------------------------------------------------------------
// V2 — Vidu S2-Editing: control WebSocket + Alibaba Cloud RTC (web SDK).
const ALIRTC_SRC = "https://g.alicdn.com/apsara-media-box/imp-web-rtc/7.1.9/aliyun-rtc-sdk.js";

function loadScript(src: string): Promise<void> {
  return new Promise((res, rej) => {
    if (document.querySelector(`script[src="${src}"]`)) { res(); return; }
    const s = document.createElement("script");
    s.src = src; s.onload = () => res(); s.onerror = () => rej(new Error("Couldn't load the V2 video library."));
    document.head.appendChild(s);
  });
}

async function startVidu(session: RzSession, camTrack: MediaStreamTrack, mount: HTMLElement,
                         cleanups: Array<() => void | Promise<void>>, setStatus: (s: string) => void)
                         : Promise<HTMLVideoElement> {
  await loadScript(ALIRTC_SRC);
  const connId = crypto.randomUUID();
  const url = `${session.ws_url}?live_id=${session.live_id}&conn_id=${connId}&client_secret=${encodeURIComponent(session.client_secret || "")}`;
  const ws = new WebSocket(url);
  let seq = 1;
  const send = (type: number, payload: object) =>
    ws.send(JSON.stringify({ type, live_id: session.live_id, conn_id: connId, seq_id: seq++, payload }));
  cleanups.push(() => {
    try { send(5, { hangup: { hangup_reason: "user_hangup" } }); } catch { /* socket gone */ }
    ws.close();
  });
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("V2 connection failed.")); });

  setStatus("V2 is getting ready…");
  // conn_init until the render node is ready (NOT_READY -> retry).
  await new Promise<void>((res, rej) => {
    let tries = 0;
    ws.onmessage = (ev) => {
      let m: { type?: number; payload?: { conn_init_ack?: { success?: boolean; error_code?: string } } };
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      const ack = m.payload?.conn_init_ack;
      if (m.type !== 2 || !ack) return;
      if (ack.success) { res(); return; }
      if (ack.error_code === "NOT_READY" && tries++ < 60) { setTimeout(() => send(1, { conn_init: { version: 1 } }), 500); return; }   // ask again quickly (was 1.5 s)
      rej(new Error(`V2 couldn't start (${ack.error_code || "error"}).`));
    };
    send(1, { conn_init: { version: 1 } });
  });

  // AliRTC captures with getUserMedia itself and has no "external track" input,
  // so for this call only, hand it our engine camera track instead of the webcam
  // (the engine already owns the real camera; a second open would fail).
  const md = navigator.mediaDevices;
  const realGUM = md.getUserMedia.bind(md);
  md.getUserMedia = async (c?: MediaStreamConstraints) =>
    c && c.video ? new MediaStream([camTrack.clone()]) : realGUM(c);
  cleanups.push(() => { md.getUserMedia = realGUM; });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const Ali: any = (window as any).AliRtcEngine;
  if (!Ali) throw new Error("V2 video library unavailable.");
  const engine = Ali.getInstance();
  cleanups.push(async () => { try { await engine.leaveChannel(); } catch { /* */ } try { engine.destroy(); } catch { /* */ } });
  const rtc = session.rtc || {};
  const outEl = document.createElement("video");
  outEl.muted = true; outEl.playsInline = true; outEl.autoplay = true;
  outEl.style.cssText = "width:100%;height:100%;object-fit:contain;display:block";
  mount.appendChild(outEl);
  cleanups.push(() => outEl.remove());
  // The AI render joins as its own RTC user. Vidu used to give us its id (render_uid);
  // in Dec 2026 it publishes as "live-video-push-…". Accept render_uid OR any remote
  // that isn't us (only the render is in this private channel).
  const me = String(rtc.user_id ?? "");
  const isRender = (uid: string) => {
    const u = String(uid);
    return (!!session.render_uid && u === String(session.render_uid)) || u.includes("video-push") || (u !== me && !!u);
  };
  // Connect on the FIRST GO LIVE (owner, 2026-12-05): on weak lines the first video
  // subscription sometimes failed ("no existing stream info found") and we just waited
  // 45 s while Vidu rendered and charged. Now: grab the AI video the moment Vidu says
  // it's available, and if no picture arrives within 6 s, subscribe again — repeatedly.
  const want = (uid: string) => {
    try { engine.setRemoteViewConfig(outEl, uid, 1); } catch { /* */ }
    try { engine.subscribeRemoteMediaStream?.(uid, 1, true, false); } catch { /* */ }   // 1 = camera track, video on, audio off
  };
  const got = new Promise<HTMLVideoElement>((res, rej) => {
    const seen: Record<string, number> = {};
    const stopAll = () => { clearTimeout(t); clearInterval(poll); clearInterval(kick); };
    const t = setTimeout(() => { stopAll(); rej(new Error("V2 didn't return video in time.")); }, 45000);
    const poll = setInterval(() => {
      const tr = (outEl.srcObject as MediaStream | null)?.getVideoTracks()[0];
      if (tr) { stopAll(); res(outEl); }
    }, 200);
    const kick = setInterval(() => {
      let users: string[] = [];
      try { users = (engine.getOnlineRemoteUsers?.() || []) as string[]; } catch { /* */ }
      for (const u of users) {
        if (!isRender(u)) continue;
        if (seen[u] === undefined) { seen[u] = Date.now(); want(u); continue; }
        if (Date.now() - seen[u] > 6000) {               // offered but still no picture: re-subscribe
          seen[u] = Date.now();
          try { engine.subscribeRemoteMediaStream?.(u, 1, false, false); } catch { /* */ }
          setTimeout(() => want(u), 300);
        }
      }
    }, 2000);
    cleanups.push(stopAll);
    engine.on("remoteTrackAvailableNotify", (uid: string, _a: number, v: number) => {
      if (v && isRender(uid)) { if (seen[uid] === undefined) seen[uid] = Date.now(); want(uid); }
    });
    engine.on("videoSubscribeStateChanged", (uid: string, _o: number, n: number) => {
      if (n === 3 && isRender(uid)) { try { engine.setRemoteViewConfig(outEl, uid, 1); } catch { /* */ } }
    });
  });
  got.catch(() => undefined);
  // While live: if the AI video freezes for 5 s (e.g. a WhatsApp call crowds the line),
  // subscribe again and hand the new track to the Realz Two Cam feed.
  got.then(() => {
    let lastKick = 0;
    let lastCount = -1, lastMove = Date.now(), lastTrack = (outEl.srcObject as MediaStream | null)?.getVideoTracks()[0] || null;
    const keep = setInterval(() => {
      // Judge by frames RECEIVED from Vidu (a covered/minimized window stops painting the
      // preview without any real freeze).
      void aiFramesDecoded().then((n) => {
        if (n == null) return;
        if (n !== lastCount) { lastCount = n; lastMove = Date.now(); }
      }).catch(() => undefined);
      const tr = (outEl.srcObject as MediaStream | null)?.getVideoTracks()[0] || null;
      if (tr && tr !== lastTrack && tr.readyState === "live") {
        lastTrack = tr; lastMove = Date.now();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const cb = (outEl as any).rzOnTrack; if (typeof cb === "function") cb(tr);
      }
      if (Date.now() - lastMove > 6000 && Date.now() - lastKick > 12000) {
        lastMove = Date.now(); lastKick = Date.now();
        let users: string[] = [];
        try { users = (engine.getOnlineRemoteUsers?.() || []) as string[]; } catch { /* */ }
        for (const u of users) if (isRender(u)) {
          try { engine.subscribeRemoteMediaStream?.(u, 1, false, false); } catch { /* */ }
          setTimeout(() => want(u), 300);
        }
      }
    }, 1000);
    cleanups.push(() => clearInterval(keep));
  }).catch(() => undefined);
  // Upload controls for call mode (kbps + pictures per second sent to Vidu).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (outEl as any).rzSend = (kbps: number, fps: number) => {
    try { void Promise.resolve(engine.setCameraCapturerConfiguration?.({ bitrate: kbps, maxSendFrameRate: fps })).catch(() => undefined); } catch { /* */ }
  };
  engine.setDefaultSubscribeAllRemoteVideoStreams?.(true);
  await engine.publishLocalVideoStream(true);
  // Per Vidu's S2 quick start: aliRtc.joinChannel(rtc.token, rtc.user_id).
  await engine.joinChannel(rtc.token, rtc.user_id);
  return got;
}

// ---------------------------------------------------------------------------
// Lip sync (2026-12-01): the AI video reaches the call later than the voice (cloud
// round trip), so viewers heard the voice first. Fix used by OBS/XSplit too: delay
// the VOICE by the same amount, through the virtual microphone (VB-CABLE).
const SYNC_DEFAULT: Record<Model, number> = { v2: 700, v3: 500 };

// Auto lip-sync: measures how late the AI video really is by comparing MOVEMENT in
// the real webcam with movement in the AI output (tiny 48x27 grey frames, 20 per
// second, for 6 s) and finding the time shift where they match best. Mirroring or
// a different face doesn't matter — only WHEN things move.
async function measureVideoDelay(cam: MediaStreamTrack, out: HTMLVideoElement): Promise<{ ms: number; conf: number } | null> {
  const STEP = 50, N = 120, MAX_LAG = 60, W = 48, H = 27;          // 6 s window, up to 3 s lag
  const camV = document.createElement("video");
  camV.muted = true; camV.playsInline = true;
  const mine = cam.clone();
  camV.srcObject = new MediaStream([mine]);
  await camV.play().catch(() => undefined);
  const mk = () => new OffscreenCanvas(W, H).getContext("2d", { willReadFrequently: true })!;
  const ca = mk(), cb = mk();
  let pa: Uint8ClampedArray | null = null, pb: Uint8ClampedArray | null = null;
  const a: number[] = [], b: number[] = [];
  const motion = (ctx: OffscreenCanvasRenderingContext2D, el: HTMLVideoElement, prev: Uint8ClampedArray | null) => {
    ctx.drawImage(el, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data;
    let e = 0;
    if (prev) for (let i = 0; i < d.length; i += 4) e += Math.abs(d[i + 1] - prev[i + 1]);
    return { e: e / (W * H), d };
  };
  try {
    for (let i = 0; i < N; i++) {
      const ra = motion(ca, camV, pa); pa = ra.d; a.push(ra.e);
      const rb = motion(cb, out, pb); pb = rb.d; b.push(rb.e);
      await new Promise((r) => setTimeout(r, STEP));
    }
  } finally {
    mine.stop();
  }
  const norm = (x: number[]) => {
    const m = x.reduce((s, v) => s + v, 0) / x.length;
    const sd = Math.sqrt(x.reduce((s, v) => s + (v - m) ** 2, 0) / x.length) || 1;
    return x.map((v) => (v - m) / sd);
  };
  const A = norm(a.slice(1)), B = norm(b.slice(1));
  let best = -1, bestLag = 0;
  for (let L = 0; L <= MAX_LAG && L < A.length - 20; L++) {
    let c = 0, n = 0;
    for (let t = 0; t + L < B.length; t++) { c += A[t] * B[t + L]; n++; }
    c /= n;
    if (c > best) { best = c; bestLag = L; }
  }
  return best > 0.25 ? { ms: bestLag * STEP, conf: best } : null;
}

function LipSync({ model, live, liveRef }: {
  model: Model;
  live: boolean;
  liveRef: React.MutableRefObject<{ cam: MediaStreamTrack | null; out: HTMLVideoElement | null }>;
}) {
  const key = `realz.sync.${model}`;
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [noCable, setNoCable] = useState(false);   // VB-CABLE missing -> show setup steps
  const [cableBusy, setCableBusy] = useState(false);
  const [cableMsg, setCableMsg] = useState<string | null>(null);
  // One-click VB-CABLE (owner, 2026-12-04): the engine downloads VB-Audio's official
  // pack, checks VB-Audio's signature and opens VB-Audio's own installer. Older
  // engines don't have this -> fall back to the website.
  const installCable = async () => {
    setCableBusy(true); setCableMsg("Downloading the free audio cable from VB-Audio…");
    try {
      const r = await fetch(`${ENGINE}/audio/cable/install`, { method: "POST" });
      if (r.status === 404) { window.open("https://vb-audio.com/Cable/", "_blank"); setCableMsg(null); return; }
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setCableMsg(d.detail || "Couldn't start the installer — please try again."); return; }
      setCableMsg(d.started
        ? "VB-Audio's installer is open: click Yes on Windows' prompt, then “Install Driver”. When it says it's done, restart your PC — then press “I installed it — check again”."
        : "Windows asked for permission and it wasn't allowed. Click “Install it for me” again and choose Yes.");
    } catch {
      setCableMsg("Couldn't start the installer — please close and reopen Realz Two, then try again.");
    } finally {
      setCableBusy(false);
    }
  };
  const checkCable = async () => {
    setCableBusy(true);
    try {
      const d = await (await fetch(`${ENGINE}/audio/cable?rescan=true`)).json();
      if (d.installed) { setNoCable(false); setCableMsg(null); setMsg("The audio cable is ready ✓ — press “Send my voice in sync”."); }
      else setCableMsg("Not found yet. If you just installed it, restart your PC and open Realz Two again.");
    } catch {
      setCableMsg("Couldn't check — please close and reopen Realz Two.");
    } finally {
      setCableBusy(false);
    }
  };
  const [delay, setDelay] = useState<number>(() => {
    try { const v = Number(localStorage.getItem(key)); return v > 0 ? v : SYNC_DEFAULT[model]; } catch { return SYNC_DEFAULT[model]; }
  });

  useEffect(() => {                                   // reflect the engine's current state
    api.audioStatus?.().then((st) => setOn(!!st.running)).catch(() => undefined);
  }, []);

  const apply = (ms: number) => {
    setDelay(ms);
    try { localStorage.setItem(key, String(ms)); } catch { /* per-viewer convenience only */ }
    if (on) api.setSync(ms).catch(() => undefined);
  };

  const [measuring, setMeasuring] = useState(false);
  const autoSync = async () => {
    const { cam, out } = liveRef.current;
    if (!cam || !out) { setMsg("Go live first, then press Auto-sync."); return; }
    setMeasuring(true); setMsg("Measuring… move your head and talk for 6 seconds.");
    try {
      const r = await measureVideoDelay(cam, out);
      if (!r) { setMsg("Couldn't measure — move your head a bit more and try again."); return; }
      apply(Math.min(3000, r.ms));
      setMsg(`Measured: your AI video is ${(r.ms / 1000).toFixed(2)} s behind — voice delay set to match.`
             + (on ? "" : " Now press “Send my voice in sync”."));
    } catch {
      setMsg("Couldn't measure — please try again.");
    } finally {
      setMeasuring(false);
    }
  };

  const toggle = async () => {
    setBusy(true); setMsg(null); setNoCable(false);
    try {
      if (on) {
        await api.setSync(0);
        await api.audioStop();
        setOn(false);
      } else {
        const st = await api.audioStart(null, null, false);   // light mode: 40 ms blocks
        if (!st.running || !st.output_name || !/cable/i.test(st.output_name)) {
          await api.audioStop().catch(() => undefined);
          setNoCable(true);
          return;
        }
        await api.setSync(delay);
        setOn(true);
      }
    } catch {
      setMsg("Couldn't start the voice — please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rz-sync rz-sync-mini">
      {/* Small lip sync box, top right under the low-light boost (owner, 2026-12-04). */}
      <div className="rz-sync-row">
        <span className="rz-setting-label">🎤 Lip sync</span>
        {on ? (
          <span className="rz-sync-row-r">
            <span className="rz-sync-ok">✓ ON</span>
            <button type="button" className="pro-linkbtn rz-sync-off" disabled={busy} onClick={toggle}>{busy ? "…" : "Turn off"}</button>
          </span>
        ) : (
          <button type="button" className="rz-live-go rz-sync-btn" disabled={busy} onClick={toggle}>
            {busy ? "…" : "Send my voice in sync"}
          </button>
        )}
      </div>
      <label className="rz-sync-slider">
        <span className="rz-sync-small">Voice delay <b>{(delay / 1000).toFixed(2)} s</b>
          <button type="button" className="pro-linkbtn rz-sync-auto" disabled={!live || measuring} onClick={(e) => { e.preventDefault(); void autoSync(); }}
                  title={live ? "Measure the exact delay automatically" : "Available once you are live"}>
            {measuring ? "Measuring…" : "⟲ Auto-sync"}
          </button>
        </span>
        <input type="range" min={0} max={3000} step={50} value={delay}
               onChange={(e) => apply(Number(e.target.value))} />
      </label>
      <p className="rz-sync-small muted">
        {on ? <>In WhatsApp/Zoom set the microphone to <b>“CABLE Output”</b>.</>
            : "Your voice arrives together with your AI video."}
      </p>
      {msg && <p className={/Couldn|isn't installed|try again/.test(msg) ? "error" : "muted"} style={{ marginTop: 8 }}>{msg}</p>}
      {noCable && (
        <div className="rz-cable">
          <b>One-time setup: the free virtual audio cable</b>
          <p className="muted" style={{ margin: "4px 0 8px" }}>
            Lip sync sends your voice through a virtual microphone: <b>VB-CABLE</b> by VB-Audio.
          </p>
          <ol className="rz-cable-steps">
            <li>Click <b>Install it for me</b> — Realz Two downloads VB-Audio's official installer and opens it.</li>
            <li>Click <b>Yes</b> on Windows' prompt, then <b>Install Driver</b>.</li>
            <li>Restart your PC, open Realz Two and press <b>Send my voice in sync</b>.</li>
          </ol>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="rz-live-go" style={{ padding: "8px 14px", fontSize: 13.5 }}
                    disabled={cableBusy} onClick={installCable}>
              {cableBusy ? "Please wait…" : "Install it for me"}
            </button>
            <button type="button" className="pro-linkbtn" style={{ padding: "8px 12px", fontSize: 13 }}
                    disabled={cableBusy} onClick={checkCable}>
              I installed it — check again
            </button>
          </div>
          {cableMsg && <p className="muted" style={{ margin: "8px 0 0", fontSize: 13 }}>{cableMsg}</p>}
          <p className="muted" style={{ margin: "10px 0 0", fontSize: 11.5 }}>
            VB-CABLE is made by VB-Audio (<a href="https://vb-audio.com/Cable/" onClick={(e) => { e.preventDefault(); window.open("https://vb-audio.com/Cable/", "_blank"); }}>www.vb-cable.com</a>).
            VB-CABLE is a donationware, all participations are welcome.
          </p>
        </div>
      )}
    </div>
  );
}
