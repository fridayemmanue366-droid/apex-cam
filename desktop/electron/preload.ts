import { contextBridge, ipcRenderer } from "electron";

// Minimal, safe bridge. The renderer talks to the AI backend over HTTP/WS
// directly; this bridge is reserved for privileged desktop actions.
contextBridge.exposeInMainWorld("apexcam", {
  version: "0.1.0",
  platform: process.platform,
});

// Realz Two Cam (Windows 11 camera WhatsApp can see): the V2/V3 page sends small
// BGRA frames here; the main process writes them into the camera's frame file.
// Only frame data goes through — no file paths or other access are exposed.
contextBridge.exposeInMainWorld("rzCam", {
  frame: (buf: ArrayBuffer, w: number, h: number) => ipcRenderer.send("rzcam-frame", buf, w, h),
});
