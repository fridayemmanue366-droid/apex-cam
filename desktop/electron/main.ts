import { app, BrowserWindow, session, shell } from "electron";
import { startUpdateChecks } from "./updater";
import { registerRzCam } from "./rzcam";
import { resolveFrontend, checkFrontendUpdate } from "./appUpdater";
import {
  applyStagedBackendUpdate, checkBackendUpdate, dropBackendBackup, rollbackBackend,
} from "./backendUpdater";
import { spawn, ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

// The Electron main process owns the window and supervises the Python AI
// backend lifecycle.
let backend: ChildProcess | null = null;

// Real gap found 2026-09-18: if the Python backend crashed on its own (not
// from us quitting/updating it), NOTHING noticed or restarted it -- the app
// window kept running but every feature that talks to 127.0.0.1:8790 (face
// swap, Lucy, credits, everything) went silently dead with no way for a
// customer to recover short of a full reinstall. `intentionallyKilled` lets
// killBackend() mark a PID as an expected exit (quit, staged-update swap,
// rollback) so the exit handler below only auto-restarts a genuine crash.
const intentionallyKilled = new Set<number>();
let backendRestartAttempts = 0;
const MAX_BACKEND_RESTARTS = 5;   // give up after this many crashes in a row

// Locate the Python + backend to run. In a packaged install we ship a private
// (bundled) Python next to the app, so the customer never installs Python. In
// dev we fall back to the project venv, then a system uvicorn.
function resolveBackend(): { py: string | null; dir: string; bundled: boolean } {
  const exeDir = path.dirname(app.getPath("exe"));
  // 1) Bundled runtime (consumer install): <appRoot>/python + <appRoot>/backend
  const bundledPy = path.join(exeDir, "python", "python.exe");
  const bundledDir = path.join(exeDir, "backend");
  if (existsSync(bundledPy) && existsSync(bundledDir)) {
    return { py: bundledPy, dir: bundledDir, bundled: true };
  }
  // 2) Dev venv
  const devDir = path.resolve(__dirname, "../../backend");
  const venvPy = path.join(devDir, ".venv311", "Scripts", "python.exe");
  if (existsSync(venvPy)) return { py: venvPy, dir: devDir, bundled: false };
  // 3) System uvicorn (last resort)
  return { py: null, dir: devDir, bundled: false };
}

/**
 * After a backend update is applied, make sure it actually starts. If it never
 * answers /health we put the previous backend back and restart — a bad publish
 * costs the customer one slow launch, not a broken app.
 */
async function verifyBackendOrRollback(dir: string, version: number): Promise<void> {
  const deadline = Date.now() + 120_000;   // generous: a cold start loads the AI libs
  while (Date.now() < deadline) {
    try {
      const res = await fetch("http://127.0.0.1:8790/health");
      if (res.ok) { dropBackendBackup(dir); return; }    // the new backend is good
    } catch { /* not up yet — keep waiting */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  killBackend();
  if (rollbackBackend(dir, version)) startBackend();
}

function startBackend() {
  if (process.env.APEXCAM_NO_BACKEND) return;
  const { py, dir } = resolveBackend();
  let proc: ChildProcess;
  try {
    if (py) {
      proc = spawn(py, ["-m", "uvicorn", "app.main:app", "--port", "8790"], {
        cwd: dir,
        stdio: "inherit",
      });
    } else {
      proc = spawn("uvicorn", ["app.main:app", "--port", "8790"], {
        cwd: dir,
        stdio: "inherit",
        shell: true,
      });
    }
  } catch {
    return; /* dev: backend started manually */
  }
  backend = proc;

  // Uptime past 30s means this launch was healthy -- give a LATER, unrelated
  // crash its own full restart budget instead of inheriting a used-up one.
  const upTimer = setTimeout(() => { backendRestartAttempts = 0; }, 30_000);

  proc.on("exit", (code) => {
    clearTimeout(upTimer);
    if (backend !== proc) return;   // superseded by a newer spawn already
    backend = null;
    if (proc.pid !== undefined && intentionallyKilled.has(proc.pid)) {
      intentionallyKilled.delete(proc.pid);
      return;                       // we killed this on purpose -- not a crash
    }
    backendRestartAttempts += 1;
    if (backendRestartAttempts > MAX_BACKEND_RESTARTS) {
      console.error(
        `Realz Two engine crashed ${backendRestartAttempts} times in a row -- ` +
        "giving up on auto-restart. The app will keep running but AI features are unavailable."
      );
      return;
    }
    const delay = Math.min(2000 * backendRestartAttempts, 15_000);
    console.error(
      `Realz Two engine exited unexpectedly (code ${code}) -- ` +
      `restarting in ${delay}ms (attempt ${backendRestartAttempts}/${MAX_BACKEND_RESTARTS})`
    );
    setTimeout(startBackend, delay);
  });
}

function killBackend() {
  const proc = backend;
  backend = null;
  if (!proc || proc.killed || proc.pid === undefined) return;
  intentionallyKilled.add(proc.pid);
  if (process.platform === "win32") {
    // On Windows a plain .kill() can leave the Python child (and the camera handle)
    // alive — the webcam light then stays on after the app closes. Force-kill the
    // whole tree so the device is released.
    try {
      spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      proc.kill();
    }
  } else {
    proc.kill();
  }
}

function appIcon(): string | undefined {
  // Bundle: resources/app/apexcam.ico; dev: desktop/build/apexcam.ico.
  // Realz Two icon (realz.ico) first; the old apexcam.ico is the fallback.
  for (const p of [
    path.join(__dirname, "..", "realz.ico"),
    path.join(__dirname, "..", "build", "realz.ico"),
    path.join(__dirname, "..", "apexcam.ico"),
    path.join(__dirname, "..", "build", "apexcam.ico"),
  ]) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1024,
    minHeight: 680,
    title: "Realz Two Cam",
    icon: appIcon(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // Customers minimize/cover this window while WhatsApp/Zoom is in front.
      // Chromium then throttles timers to one wake-up per MINUTE (measured
      // 2026-11-29), which froze the V2/V3 frame pump and slowed billing ticks.
      backgroundThrottling: false,
    },
  });

  // Open external links (e.g. the Flutterwave checkout) in the system browser,
  // not inside the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost")) {
      return { action: "allow" };
    }
    if (url.startsWith("https://") || url.startsWith("http://")) {
      shell.openExternal(url);
      return { action: "deny" };
    }
    return { action: "deny" };
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    win.loadURL(devUrl);
  } else {
    // Load the newest UI: a small downloaded update if present, else the bundled one.
    win.loadFile(resolveFrontend());
  }

  // Keep the app fresh, Chrome-style. Three layers:
  //  - full installer update (Python runtime/models — rare, big)
  //  - frontend-only update (UI/features/fixes — tiny ~230KB, applies next launch)
  //  - backend-only update (Python source fixes — ~500KB, applies next launch)
  if (!devUrl) {
    startUpdateChecks(win);
    setTimeout(() => void checkFrontendUpdate(), 8000);
    const be = resolveBackend();
    if (be.bundled) setTimeout(() => void checkBackendUpdate(be.dir), 15000);
  }
}

app.whenReady().then(() => {
  registerRzCam();   // V2/V3 AI frames -> Windows 11 'Realz Two Cam' (WhatsApp)
  // The renderer needs camera/mic for live preview; grant only media requests.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === "media");
  });
  // Swap in a staged backend update BEFORE Python starts — never while it is
  // running and holding the camera. Almost always a no-op.
  const be = resolveBackend();
  const applied = be.bundled ? applyStagedBackendUpdate(be.dir) : null;
  startBackend();
  if (applied) void verifyBackendOrRollback(be.dir, applied);
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  killBackend();
  if (process.platform !== "darwin") app.quit();
});

// Belt-and-suspenders: also release the backend/camera on any quit path.
app.on("before-quit", killBackend);
