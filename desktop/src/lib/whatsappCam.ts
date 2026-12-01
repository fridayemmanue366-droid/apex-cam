// True when this install has the Windows 11 "Realz Two Cam" that WhatsApp Desktop
// lists directly (installer 2.1+ on Windows 11 — the preload only exposes rzCam
// then). Otherwise WhatsApp still needs YouCam in between.
export const WHATSAPP_DIRECT =
  typeof (window as unknown as { rzCam?: { frame?: unknown } }).rzCam?.frame === "function";
