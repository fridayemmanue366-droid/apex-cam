import { contextBridge, ipcRenderer } from "electron";

// Minimal, safe bridge. The renderer talks to the AI backend over HTTP/WS
// directly; this bridge is reserved for privileged desktop actions.
contextBridge.exposeInMainWorld("apexcam", {
  version: "0.1.0",
  platform: process.platform,
  // Installer generation. Absent on installs before 2.1 -> the app shows a
  // "New version available" notice there (see UpdateBanner).
  build: "2.3",
});

// Realz Two Cam (Windows 11 camera WhatsApp can see): the V2/V3 page sends small
// BGRA frames here; the main process writes them into the camera's frame file.
// Only frame data goes through — no file paths or other access are exposed.
// Exposed ONLY when the Windows 11 camera is installed; otherwise the page keeps
// the classic path (engine + Unity Capture camera), exactly as before.
if (ipcRenderer.sendSync("rzcam-ready") === true) {
  contextBridge.exposeInMainWorld("rzCam", {
    frame: (buf: ArrayBuffer, w: number, h: number, fmt?: number) => ipcRenderer.send("rzcam-frame", buf, w, h, fmt === 1 ? 1 : 0),
    // 2.3+ camera: { rgba: takes RGBA directly, reader: signals when an app is using it }.
    caps: ipcRenderer.sendSync("rzcam-caps") as { rgba: boolean; reader: boolean },
    // ms since an app (WhatsApp, Zoom...) last pulled a picture from "Realz Two Cam".
    readerAge: () => ipcRenderer.sendSync("rzcam-reader") as number,
    // Live on/off -> the main process lowers Realz Two's priority + watches PC load.
    live: (on: boolean) => ipcRenderer.send("rzcam-live", on === true),
    // PC load reports while live: { busy, lowMem, cpu, freeMb }. Returns an unsubscribe.
    onLoad: (cb: (d: { busy: boolean; lowMem: boolean; cpu: number; freeMb: number }) => void) => {
      const h = (_e: unknown, d: { busy: boolean; lowMem: boolean; cpu: number; freeMb: number }) => cb(d);
      ipcRenderer.on("rzcam-load", h);
      return () => { ipcRenderer.removeListener("rzcam-load", h); };
    },
  });
}
