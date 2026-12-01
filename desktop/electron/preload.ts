import { contextBridge, ipcRenderer } from "electron";

// Minimal, safe bridge. The renderer talks to the AI backend over HTTP/WS
// directly; this bridge is reserved for privileged desktop actions.
contextBridge.exposeInMainWorld("apexcam", {
  version: "0.1.0",
  platform: process.platform,
  // Installer generation. Absent on installs before 2.1 -> the app shows a
  // "New version available" notice there (see UpdateBanner).
  build: "2.1",
});

// Realz Two Cam (Windows 11 camera WhatsApp can see): the V2/V3 page sends small
// BGRA frames here; the main process writes them into the camera's frame file.
// Only frame data goes through — no file paths or other access are exposed.
// Exposed ONLY when the Windows 11 camera is installed; otherwise the page keeps
// the classic path (engine + Unity Capture camera), exactly as before.
if (ipcRenderer.sendSync("rzcam-ready") === true) {
  contextBridge.exposeInMainWorld("rzCam", {
    frame: (buf: ArrayBuffer, w: number, h: number) => ipcRenderer.send("rzcam-frame", buf, w, h),
  });
}
