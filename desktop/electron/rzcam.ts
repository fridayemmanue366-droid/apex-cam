// Realz Two Cam (Windows 11 Media Foundation camera — the one WhatsApp Desktop
// can see): the app window hands us small BGRA frames (V2/V3 AI output) and we
// write them into the shared frame file the camera reads. Same layout as
// backend/app/streaming/mf_shared_frame.py and whatsapp-camera FrameGenerator.cpp:
//   64-byte header, then BGRA pixels (stride = width*4)
//   0 u32 magic 'RZ2C' | 4 u32 version=1 | 8 u32 width | 12 u32 height
//   16 u32 stride | 24 u64 seq (seqlock: odd while writing) | 32 u64 unix ms
// Windows keeps mapped views and normal file writes coherent for local files, so
// plain fs writes here are seen immediately by the camera's memory mapping.
import { app, ipcMain, type WebContents } from "electron";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = path.join(process.env.PROGRAMDATA || "C:\\ProgramData", "RealzTwoCam");
const FILE = path.join(DIR, "frame.bin");
const MAGIC = 0x43325a52;
const HEADER = 64;
const MAX_W = 1920, MAX_H = 1080;
const SIZE = HEADER + MAX_W * MAX_H * 4;

let fd: number | null = null;
let failed = false;
let seq = 0;

function open(): boolean {
  if (fd !== null) return true;
  if (failed || process.platform !== "win32") return false;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const isNew = !fs.existsSync(FILE);
    fd = fs.openSync(FILE, isNew ? "w+" : "r+");
    if (fs.fstatSync(fd).size < SIZE) fs.ftruncateSync(fd, SIZE);
    // The camera runs inside Windows' Frame Server service: it must be able to read.
    if (isNew) execFile("icacls", [DIR, "/grant", "*S-1-1-0:(OI)(CI)R"], () => undefined);
    const b = Buffer.alloc(8);
    fs.readSync(fd, b, 0, 8, 24);
    seq = Number(b.readBigUInt64LE(0) & ~1n);
    return true;
  } catch {
    failed = true;          // never crash the app over the camera
    fd = null;
    return false;
  }
}

function writeFrame(pixels: Buffer, w: number, h: number, fmt = 0): void {
  if (!open() || fd === null) return;
  const u64 = Buffer.alloc(8);
  seq += 1;                                         // odd = writing
  u64.writeBigUInt64LE(BigInt(seq));
  fs.writeSync(fd, u64, 0, 8, 24);
  const head = Buffer.alloc(24);
  head.writeUInt32LE(MAGIC, 0); head.writeUInt32LE(1, 4);
  head.writeUInt32LE(w, 8); head.writeUInt32LE(h, 12); head.writeUInt32LE(w * 4, 16);
  head.writeUInt32LE(fmt === 1 ? 1 : 0, 20);            // 2.3+ camera: 1 = RGBA (no conversion)
  fs.writeSync(fd, head, 0, 24, 0);
  fs.writeSync(fd, pixels, 0, w * h * 4, HEADER);
  const t = Buffer.alloc(8);
  t.writeBigUInt64LE(BigInt(Date.now()));
  fs.writeSync(fd, t, 0, 8, 32);
  seq += 1;                                         // even = complete
  u64.writeBigUInt64LE(BigInt(seq));
  fs.writeSync(fd, u64, 0, 8, 24);
}

/**
 * Is the Windows 11 "Realz Two Cam" installed? The 2.1+ installer writes
 * C:\ProgramData\RealzTwoCam\vcam-mode.txt = "system|<dir>" (permanent camera) or
 * "session|<dir>" (keep it alive from here while the app runs). Windows 10 / older
 * installs have no file -> the app keeps the classic camera path, unchanged.
 */
function cameraReady(): boolean {
  try {
    if (process.platform !== "win32") return false;
    const build = Number(os.release().split(".")[2] || 0);
    if (build < 22000) return false;                         // Windows 10
    const [mode, dir] = fs.readFileSync(path.join(DIR, "vcam-mode.txt"), "utf8").trim().split("|");
    if (mode.trim() === "system") return true;
    if (mode.trim() === "session" && dir) {
      const host = path.join(dir.trim(), "RealzTwoCam.exe");
      if (!fs.existsSync(host)) return false;
      // The host watches our PID and removes the camera when Realz Two closes.
      const p = spawn(host, ["/session", String(process.pid)], { stdio: "ignore", windowsHide: true });
      p.on("error", () => undefined);
      return true;
    }
  } catch { /* no camera file -> classic path */ }
  return false;
}

let ready: boolean | null = null;

// ---------------------------------------------------------------------------
// Keep WhatsApp smooth on weaker laptops (2026-12-01). While V2/V3 is live in
// DIRECT mode:
//  1) (REMOVED 2026-12-01 after the owner's live test: lowering Realz Two's
//     priority starved our window on a 2-core laptop during a WhatsApp call — the
//     AI video stalled for ~10 s at a time. Priority stays NORMAL.)
//  2) Every 2 s we sample whole-PC CPU and free RAM. Overloaded for ~6 s -> tell
//     the page to send 10 fps instead of 15 (and show a tip); calm for ~10 s ->
//     back to 15. Low RAM -> a tip to close other apps.
let guard: ReturnType<typeof setInterval> | null = null;

function cpuTimes(): { idle: number; total: number } {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle; total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function startGuard(wc: WebContents): void {
  stopGuard();
  let prev = cpuTimes();
  let hot = 0, cool = 0, busy = false, lowMem = false;
  guard = setInterval(() => {
    if (wc.isDestroyed()) { stopGuard(); return; }
    const cur = cpuTimes();
    const dt = cur.total - prev.total;
    const usage = dt > 0 ? 1 - (cur.idle - prev.idle) / dt : 0;
    prev = cur;
    if (usage >= 0.9) { hot += 1; cool = 0; } else if (usage < 0.7) { cool += 1; hot = 0; } else { hot = 0; cool = 0; }
    const freeMb = os.freemem() / (1024 * 1024);
    const nowLow = freeMb < 700;
    const nowBusy = busy ? cool < 5 : hot >= 3;
    if (nowBusy !== busy || nowLow !== lowMem) {
      busy = nowBusy; lowMem = nowLow;
      wc.send("rzcam-load", { busy, lowMem, cpu: Math.round(usage * 100), freeMb: Math.round(freeMb) });
    }
  }, 2000);
}

function stopGuard(): void {
  if (guard) { clearInterval(guard); guard = null; }
}

export function registerRzCam(): void {
  ipcMain.on("rzcam-live", (e, on: boolean) => {
    try { if (on === true) startGuard(e.sender); else stopGuard(); } catch { /* never break live */ }
  });
  app.on("before-quit", () => { try { stopGuard(); } catch { /* */ } });
  // 2.3+ camera abilities, from caps.txt next to the installed camera ("rgba reader").
  ipcMain.on("rzcam-caps", (e) => {
    let caps = { rgba: false, reader: false };
    try {
      const dir = fs.readFileSync(path.join(DIR, "vcam-mode.txt"), "utf8").trim().split("|")[1]?.trim();
      const t = dir ? fs.readFileSync(path.join(dir, "caps.txt"), "utf8") : "";
      caps = { rgba: /\brgba\b/.test(t), reader: /\breader\b/.test(t) };
    } catch { /* older camera: no caps file */ }
    e.returnValue = caps;
  });
  // How long ago an app (WhatsApp, Zoom...) last pulled a picture from Realz Two Cam.
  const HB = path.join(DIR, "reader.bin");
  const hb = Buffer.alloc(8);
  ipcMain.on("rzcam-reader", (e) => {
    try {
      const fdr = fs.openSync(HB, "r");
      try { fs.readSync(fdr, hb, 0, 8, 0); } finally { fs.closeSync(fdr); }
      e.returnValue = Math.max(0, Date.now() - Number(hb.readBigUInt64LE(0)));
    } catch { e.returnValue = 1e12; }
  });
  ipcMain.on("rzcam-ready", (e) => {
    if (ready === null) ready = cameraReady();
    e.returnValue = ready;
  });
  ipcMain.on("rzcam-frame", (_e, data: ArrayBuffer | Uint8Array, w: number, h: number, fmt?: number) => {
    try {
      if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || w > MAX_W || h > MAX_H) return;
      const buf = Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
      if (buf.length !== w * h * 4) return;
      writeFrame(buf, w, h, fmt === 1 ? 1 : 0);
    } catch { /* ignore a bad frame */ }
  });
}
