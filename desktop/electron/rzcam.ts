// Realz Two Cam (Windows 11 Media Foundation camera — the one WhatsApp Desktop
// can see): the app window hands us small BGRA frames (V2/V3 AI output) and we
// write them into the shared frame file the camera reads. Same layout as
// backend/app/streaming/mf_shared_frame.py and whatsapp-camera FrameGenerator.cpp:
//   64-byte header, then BGRA pixels (stride = width*4)
//   0 u32 magic 'RZ2C' | 4 u32 version=1 | 8 u32 width | 12 u32 height
//   16 u32 stride | 24 u64 seq (seqlock: odd while writing) | 32 u64 unix ms
// Windows keeps mapped views and normal file writes coherent for local files, so
// plain fs writes here are seen immediately by the camera's memory mapping.
import { ipcMain } from "electron";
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

function writeFrame(pixels: Buffer, w: number, h: number): void {
  if (!open() || fd === null) return;
  const u64 = Buffer.alloc(8);
  seq += 1;                                         // odd = writing
  u64.writeBigUInt64LE(BigInt(seq));
  fs.writeSync(fd, u64, 0, 8, 24);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(MAGIC, 0); head.writeUInt32LE(1, 4);
  head.writeUInt32LE(w, 8); head.writeUInt32LE(h, 12); head.writeUInt32LE(w * 4, 16);
  fs.writeSync(fd, head, 0, 20, 0);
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

export function registerRzCam(): void {
  ipcMain.on("rzcam-ready", (e) => {
    if (ready === null) ready = cameraReady();
    e.returnValue = ready;
  });
  ipcMain.on("rzcam-frame", (_e, data: ArrayBuffer | Uint8Array, w: number, h: number) => {
    try {
      if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || w > MAX_W || h > MAX_H) return;
      const buf = Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
      if (buf.length !== w * h * 4) return;
      writeFrame(buf, w, h);
    } catch { /* ignore a bad frame */ }
  });
}
