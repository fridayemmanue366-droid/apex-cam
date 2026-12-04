"""System + telemetry endpoints: health, capabilities, and live metrics.

The Performance tab polls / subscribes here for FPS, latency, and GPU stats. In
Phase 1 metrics are placeholders wired to the real pipeline in later phases.
"""
from __future__ import annotations

from fastapi import APIRouter

from app import __version__
from app.config import settings

router = APIRouter(tags=["system"])


@router.get("/health")
def health() -> dict[str, str]:
    # "update" = the OTA backend number (backend-version.txt), shown in the app
    # so the owner can see at a glance which engine version is really running.
    try:
        from pathlib import Path
        update = (Path(__file__).resolve().parents[3] / "backend-version.txt").read_text().strip()
    except Exception:
        update = "?"
    return {"status": "ok", "version": __version__, "env": settings.env, "update": update}


@router.get("/capabilities")
def capabilities() -> dict[str, object]:
    """What this machine/build can do — drives which UI options are enabled."""
    gpu = _detect_gpu()
    from app.core.pipeline import pipeline

    return {
        "gpu": gpu,
        "target": {
            "width": settings.target_width,
            "height": settings.target_height,
            "fps": settings.target_fps,
        },
        "responsible_use": {
            "label_output": settings.label_output,
            "audit_log": settings.audit_log,
        },
        "swap_backend": pipeline.swap_backend,
    }


@router.get("/metrics")
def metrics() -> dict[str, float]:
    """Live pipeline telemetry + GPU stats (zeros on machines without NVIDIA)."""
    from app.core.pipeline import pipeline

    stats = pipeline.stats()
    gpu_util, gpu_mem = _gpu_stats()
    return {
        "fps": round(stats.fps, 1),
        "latency_ms": round(stats.latency_ms, 1),
        "gpu_util": gpu_util,
        "gpu_mem_mb": gpu_mem,
    }


_NVIDIA_SMI = __import__("shutil").which("nvidia-smi")


def _gpu_stats() -> tuple[float, float]:
    """Query NVIDIA GPU utilization/memory. Cheap no-op on machines without one;
    on end-user GPU laptops this feeds the Performance tab live."""
    if not _NVIDIA_SMI:
        return 0.0, 0.0
    import subprocess

    try:
        out = subprocess.run(
            [_NVIDIA_SMI, "--query-gpu=utilization.gpu,memory.used",
             "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=2,
        ).stdout.strip().splitlines()
        util, mem = out[0].split(",")
        return float(util), float(mem)
    except Exception:
        return 0.0, 0.0


def _detect_gpu() -> dict[str, object]:
    """Report whichever GPU path is actually active. torch.cuda only covers the
    optional GFPGAN/CodeFormer torch stack; the core swap/enhancer/voice engines
    run on onnxruntime, which is also how DirectML (Intel/AMD/NVIDIA integrated
    or discrete) gets picked up — torch alone would miss that entirely."""
    name = None
    try:
        import torch  # type: ignore

        if torch.cuda.is_available():
            name = torch.cuda.get_device_name(0)
    except Exception:
        pass

    from app.core.onnx_providers import get_providers, on_gpu

    providers = get_providers()
    available = on_gpu(providers)
    if available and name is None:
        name = {
            "TensorrtExecutionProvider": "NVIDIA GPU (TensorRT)",
            "CUDAExecutionProvider": "NVIDIA GPU (CUDA)",
            "DmlExecutionProvider": "GPU (DirectML)",
        }.get(providers[0])
    return {"available": available, "name": name}


# --- Performance report (owner, 2026-12-04) ---------------------------------
# Measures how busy this PC is for a few seconds — processor, graphics chip (3D /
# video decode / video encode), memory, internet traffic, and the programs using
# the most processor — so the owner can see WHY a call lags on a customer's laptop.
# Only numbers and program names: no video, audio, files or personal data.
_PERF_PS = r"""
$ErrorActionPreference = 'SilentlyContinue'
$secs = [int]$env:RZ_SECS; $int = 4
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$os = Get-CimInstance Win32_OperatingSystem
$spec = [ordered]@{
  cpu = $cpu.Name; threads = [Environment]::ProcessorCount
  ram_gb = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB, 1)
  gpu = ((Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join ' | ')
  os = "$($os.Caption) build $($os.BuildNumber)" }
$p0 = @{}; Get-Process | ForEach-Object { if ($_.CPU) { $p0[$_.Id] = $_.CPU } }
$n0 = Get-NetAdapterStatistics; $rx0 = ($n0 | Measure-Object ReceivedBytes -Sum).Sum; $tx0 = ($n0 | Measure-Object SentBytes -Sum).Sum
$t0 = Get-Date; $samples = @()
$ctrs = '\Processor(_Total)\% Processor Time','\GPU Engine(*engtype_3D)\Utilization Percentage',
        '\GPU Engine(*engtype_VideoDecode)\Utilization Percentage','\GPU Engine(*engtype_VideoEncode)\Utilization Percentage'
for ($i = 0; $i -lt [math]::Max(1, [math]::Ceiling($secs / $int)); $i++) {
  $c = (Get-Counter -Counter $ctrs -SampleInterval $int -MaxSamples 1).CounterSamples
  $sum = { param($pat) [math]::Min(100, [math]::Round((($c | Where-Object { $_.Path -like $pat }) | Measure-Object CookedValue -Sum).Sum, 1)) }
  $samples += [ordered]@{
    cpu = [math]::Round((($c | Where-Object { $_.Path -like '*processor(_total)*' }).CookedValue), 1)
    gpu_3d = & $sum '*engtype_3d*'; gpu_decode = & $sum '*engtype_videodecode*'; gpu_encode = & $sum '*engtype_videoencode*'
    free_mb = [int]((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1024) }
}
$el = ((Get-Date) - $t0).TotalSeconds
$n1 = Get-NetAdapterStatistics; $rx1 = ($n1 | Measure-Object ReceivedBytes -Sum).Sum; $tx1 = ($n1 | Measure-Object SentBytes -Sum).Sum
$procs = @{}
Get-Process | ForEach-Object { if ($_.CPU -and $p0.ContainsKey($_.Id)) {
  $pct = ($_.CPU - $p0[$_.Id]) / $el / $spec.threads * 100
  if ($procs.ContainsKey($_.Name)) { $procs[$_.Name] += $pct } else { $procs[$_.Name] = $pct } } }
$top = $procs.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 10 |
  ForEach-Object { [ordered]@{ name = $_.Key; cpu = [math]::Round($_.Value, 1) } }
[ordered]@{ spec = $spec; seconds = [math]::Round($el, 1); samples = $samples; top = @($top)
  net_down_mbps = [math]::Round(($rx1 - $rx0) * 8 / $el / 1e6, 2); net_up_mbps = [math]::Round(($tx1 - $tx0) * 8 / $el / 1e6, 2)
} | ConvertTo-Json -Depth 5 -Compress
"""


@router.post("/system/perf-sample")
def perf_sample(seconds: int = 20) -> dict:
    import json
    import os
    import subprocess

    if os.name != "nt":
        return {"error": "Windows only"}
    secs = max(4, min(60, int(seconds)))
    env = dict(os.environ, RZ_SECS=str(secs))
    try:
        out = subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", _PERF_PS],
                             capture_output=True, text=True, timeout=secs + 60, env=env,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout.strip()
        return json.loads(out[out.index("{"):]) if "{" in out else {"error": "no data"}
    except Exception as exc:
        return {"error": str(exc)[:200]}


_SPEC_CACHE: dict | None = None


@router.get("/system/spec")
def system_spec() -> dict:
    """The PC's processor/graphics/memory, read ONCE per engine run (Windows WMI) and
    remembered — the app uses it to pick "ultra-light" on budget laptops (owner, 2026-12-04)."""
    global _SPEC_CACHE
    if _SPEC_CACHE is not None:
        return _SPEC_CACHE
    import json
    import os
    import subprocess
    spec: dict = {}
    if os.name == "nt":
        ps = ("$c=Get-CimInstance Win32_Processor | Select-Object -First 1; "
              "[ordered]@{cpu=$c.Name; cores=$c.NumberOfCores; threads=$c.NumberOfLogicalProcessors; mhz=$c.MaxClockSpeed; "
              "ram_gb=[math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1GB,1); "
              "gpu=((Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join ' | ')} | ConvertTo-Json -Compress")
        try:
            out = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True, timeout=30,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
            spec = json.loads(out[out.index("{"):]) if "{" in out else {}
        except Exception:
            spec = {}
    _SPEC_CACHE = spec
    return spec


@router.post("/system/net-test")
def net_test() -> dict:
    """"Check my internet" (owner, 2026-12-04): ~1 MB down, ~300 KB up and 3 quick
    round trips to a fast public speed-test server, so customers know BEFORE going live
    whether their connection can carry live AI video + a call. Plain-language verdict."""
    import os
    import time
    import urllib.request

    base = "https://speed.cloudflare.com"
    ua = {"User-Agent": "RealzTwoCam"}
    out: dict = {}
    try:
        pings = []
        for _ in range(3):
            t = time.perf_counter()
            urllib.request.urlopen(urllib.request.Request(f"{base}/__down?bytes=0", headers=ua), timeout=10).read()
            pings.append((time.perf_counter() - t) * 1000)
        out["ping_ms"] = round(min(pings))
        t = time.perf_counter()
        n = len(urllib.request.urlopen(urllib.request.Request(f"{base}/__down?bytes=1000000", headers=ua), timeout=30).read())
        out["down_mbps"] = round(n * 8 / (time.perf_counter() - t) / 1e6, 2)
        body = os.urandom(300_000)
        t = time.perf_counter()
        urllib.request.urlopen(urllib.request.Request(f"{base}/__up", data=body, method="POST", headers=ua), timeout=30).read()
        out["up_mbps"] = round(len(body) * 8 / (time.perf_counter() - t) / 1e6, 2)
    except Exception:
        return {"ok": False, "verdict": "offline", "message": "Couldn't reach the internet — check your connection and try again."}
    d, u, p = out["down_mbps"], out["up_mbps"], out["ping_ms"]
    if d >= 4 and u >= 2 and p < 150:
        v, msg = "great", "Great — your internet is ready for live AI video and WhatsApp calls."
    elif d >= 2 and u >= 1.2 and p < 350:
        v, msg = "ok", "Good enough — Auto quality will keep your call smooth. A faster connection will look even better."
    else:
        v, msg = "weak", ("Weak — the AI video will be slower in calls. Wi-Fi or strong 4G/5G (near a window) helps a lot. "
                          "Realz Two will use its lighter mode automatically.")
    return {"ok": True, "verdict": v, "message": msg, **out}
