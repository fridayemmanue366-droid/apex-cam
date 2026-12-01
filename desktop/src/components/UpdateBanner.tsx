import { useState } from "react";

// "New version available" notice for customers still on an installer older than
// 2.1 (owner, 2026-12-01). The 2.1 preload sets window.apexcam.build; older
// installs don't have it. The button opens the website (system browser) where
// they download the new installer, install it, reopen and sign in again.
const SITE = "https://realztwo.onrender.com/";

function isOldInstall(): boolean {
  const ax = (window as unknown as { apexcam?: { build?: string } }).apexcam;
  return !!ax && !ax.build;          // inside the desktop app, but no 2.1 marker
}

export function UpdateBanner() {
  const [show, setShow] = useState(isOldInstall);
  if (!show) return null;
  return (
    <div className="rz-update" role="status">
      <span className="rz-update-text">
        <b>New version available.</b> Realz Two Cam now shows directly in WhatsApp on Windows 11,
        with lip sync. Install it, then reopen Realz Two and sign in again.
      </span>
      <button type="button" className="rz-update-go" onClick={() => window.open(SITE, "_blank")}>
        Install new version
      </button>
      <button type="button" className="rz-update-later" onClick={() => setShow(false)} aria-label="Later">
        Later
      </button>
    </div>
  );
}
