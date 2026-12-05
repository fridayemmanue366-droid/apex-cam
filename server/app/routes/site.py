"""Public website for Realz Two Cam (owner, 2026-11-30): a real, search-engine
friendly home page at "/", plus robots.txt, sitemap.xml and the logo images.

Everything that changes (prices, trial length, installer link/version, V1 end,
Google Search Console code) is read live from settings, so the page never goes
stale and the owner can update it from the admin panel without a deploy.
"/download" serves the same page so existing links keep working.
"""
from __future__ import annotations

import html
import json
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, HTMLResponse, PlainTextResponse, RedirectResponse, Response

from app import db, pricing

router = APIRouter(tags=["site"])
STATIC = Path(__file__).resolve().parent.parent / "static"
CONTACT_EMAIL = "support@apexcam.app"


def _base(request: Request) -> str:
    # Render terminates TLS in front of us; trust its forwarded scheme/host.
    proto = request.headers.get("x-forwarded-proto", request.url.scheme)
    host = request.headers.get("x-forwarded-host", request.url.netloc)
    return f"{proto}://{host}"


def _usd_per_10min(mode: str) -> str:
    try:
        return f"${pricing.mode_sell_usd_per_sec(mode) * 600:.0f}"
    except Exception:
        return ""


def _engines() -> list[tuple[str, str, str]]:
    rows = []
    if not pricing.v1_retired():
        rows.append(("Realz Two V1", "Great quality, sharp and detailed", _usd_per_10min("live")))
    # V2/V3: the price buys 11 minutes = 10 min + 1 FREE minute for connecting (owner, 2026-12-05).
    def p11(mode: str) -> str:
        try:
            return f"${pricing.mode_sell_usd_per_sec(mode) * 660:.0f}"
        except Exception:
            return ""
    rows.append(("Realz Two V2", "Great quality, better price — plus 1 FREE minute to cover connecting time", p11("rz_v2")))
    rows.append(("Realz Two V3", "Best value, lasts the longest — plus 1 FREE minute to cover connecting time", p11("rz_v3")))
    return rows


PAGE = """<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<!-- Primary SEO tags (owner's set, 2026-12-01 — addresses corrected to the real site) -->
<title>Realz Two Cam – AI Face &amp; Body Swap Camera for WhatsApp, Zoom &amp; OBS, with Lip Sync</title>
<meta name="title" content="Realz Two Cam – AI Face &amp; Body Swap Camera for WhatsApp, Zoom &amp; OBS, with Lip Sync">
<meta name="description" content="Live AI face and full-body swap camera for Windows. Shows directly in WhatsApp Desktop on Windows 11, with built-in lip sync. Also Zoom, Google Meet, OBS and TikTok Live. Pay in naira.">
<meta name="keywords" content="Realz Two Cam, AI camera for WhatsApp video call, WhatsApp face swap, live face swap, AI body swap camera, lip sync virtual camera, virtual webcam AI Windows, Zoom AI camera, OBS face swap, TikTok Live face swap, AI face swap Nigeria, pay in naira">
<meta name="robots" content="index, follow">
<link rel="canonical" href="{{BASE}}/">
{{VERIFY}}
<!-- Open Graph / social sharing (Facebook, WhatsApp, LinkedIn) -->
<meta property="og:type" content="website">
<meta property="og:site_name" content="Realz Two Cam">
<meta property="og:url" content="{{BASE}}/">
<meta property="og:title" content="Realz Two Cam – AI Face &amp; Body Swap, directly in WhatsApp">
<meta property="og:description" content="Become anyone on camera, live: face, hair, body and outfit. Directly in WhatsApp Desktop (Windows 11) with lip sync, plus Zoom, OBS and TikTok Live.">
<meta property="og:image" content="{{BASE}}/static/realz-512.png">
<!-- Twitter / X card -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:url" content="{{BASE}}/">
<meta name="twitter:title" content="Realz Two Cam – AI Face &amp; Body Swap, directly in WhatsApp">
<meta name="twitter:description" content="Become anyone on camera, live — directly in WhatsApp Desktop (Windows 11) with lip sync. Also Zoom, Meet, OBS and TikTok Live.">
<meta name="twitter:image" content="{{BASE}}/static/realz-512.png">
<link rel="icon" type="image/png" href="/static/realz-192.png">
<link rel="apple-touch-icon" href="/static/realz-192.png">
<script type="application/ld+json">{{JSONLD}}</script>
<style>
:root{--bg:#07080b;--panel:#11141b;--line:rgba(255,255,255,.08);--text:#f2f5fa;--muted:#a4adbd;--blue:#2f6bff;--blue2:#6aa0ff}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.6 "Segoe UI",system-ui,-apple-system,Roboto,sans-serif}
a{color:var(--blue2)}
.wrap{max-width:1080px;margin:0 auto;padding:0 20px}
header.top{display:flex;align-items:center;justify-content:space-between;padding:18px 0}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:18px;color:var(--text);text-decoration:none}
.brand img{width:34px;height:34px;border-radius:9px}
.nav a{color:var(--muted);text-decoration:none;margin-left:22px;font-size:15px}
.nav a:hover{color:var(--text)}
.hero{padding:56px 0 64px;text-align:center;background:radial-gradient(900px 500px at 70% -10%,rgba(47,107,255,.22),transparent 60%)}
.hero img.logo{width:96px;height:96px;border-radius:24px;box-shadow:0 18px 50px rgba(47,107,255,.35)}
.hero h1{font-size:clamp(34px,6vw,56px);line-height:1.08;margin:22px 0 14px;letter-spacing:-.5px}
.hero p.lead{font-size:clamp(16px,2.2vw,20px);color:#c3cbd8;max-width:720px;margin:0 auto 28px}
.btn{display:inline-block;background:var(--blue);color:#fff;font-weight:700;font-size:17px;padding:15px 30px;border-radius:999px;text-decoration:none;min-height:48px}
.btn:hover{background:#4a7fff}
.btn.off{background:#262b35;color:var(--muted);cursor:default}
.meta{color:var(--muted);font-size:14px;margin-top:12px}
section{padding:56px 0;border-top:1px solid var(--line)}
h2{font-size:clamp(26px,3.6vw,36px);margin:0 0 10px;letter-spacing:-.3px}
.sub{color:var(--muted);margin:0 0 28px;font-size:17px}
.cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:20px;padding:26px}
.card.cloud{background:linear-gradient(160deg,#0f2a6b 0%,#0b1736 45%,#0b0e16 100%)}
.eyebrow{font-size:12px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:#8fb4ff}
.card h3{font-size:26px;margin:6px 0 8px}
.card ul{list-style:none;padding:0;margin:14px 0 0;display:grid;gap:9px}
.card li{padding-left:24px;position:relative;color:#dde3ee;font-size:15px}
.card li::before{content:"✓";position:absolute;left:0;color:var(--blue2);font-weight:700}
.price{margin-top:18px;padding-top:14px;border-top:1px solid var(--line);color:var(--muted);font-size:15px}
.price b{color:var(--text)}
table.eng{width:100%;border-collapse:collapse;margin-top:12px;font-size:14.5px}
table.eng td{padding:8px 0;border-bottom:1px solid var(--line)}
table.eng td:last-child{text-align:right;color:var(--text);font-weight:700;white-space:nowrap}
.steps{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px}
.step{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:22px}
.step .n{display:inline-grid;place-items:center;width:32px;height:32px;border-radius:50%;background:var(--blue);font-weight:700}
.step h4{margin:12px 0 6px;font-size:18px}
.step p{margin:0;color:var(--muted);font-size:15px}
.apps{display:flex;flex-wrap:wrap;gap:10px}
.apps span{background:var(--panel);border:1px solid var(--line);border-radius:999px;padding:8px 16px;font-size:15px}
.note{color:var(--muted);font-size:14px;margin-top:14px}
details{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px 20px;margin-bottom:10px}
summary{cursor:pointer;font-weight:600;font-size:16px}
details p{color:#c3cbd8;margin:10px 0 0}
.req{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}
.why{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px}
.why div{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:20px}
.why .ic{font-size:26px}
.why h3{font-size:17px;margin:8px 0 6px}
.why p{margin:0;color:var(--muted);font-size:14.5px}
.new{display:inline-block;background:rgba(53,196,106,.16);color:#5fdc8c;font-weight:700;font-size:13px;padding:5px 12px;border-radius:999px;margin-bottom:6px}
footer{padding:34px 0 50px;border-top:1px solid var(--line);color:var(--muted);font-size:14px;text-align:center}
@media (max-width:980px){.why{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:820px){.cards,.steps,.req,.why{grid-template-columns:1fr}.nav{display:none}.hero{padding:36px 0 44px}}
</style>
</head>
<body>
<div class="wrap">
<header class="top">
  <a class="brand" href="/"><img src="/static/realz-192.png" alt="" width="34" height="34">Realz Two Cam</a>
  <nav class="nav"><a href="#features">Features</a><a href="#pricing">Pricing</a><a href="#how">How it works</a><a href="#faq">FAQ</a><a href="/guide/">Help</a><a href="#download">Download</a></nav>
</header>
</div>

<div class="hero" id="download">
  <div class="wrap">
    <img class="logo" src="/static/realz-192.png" alt="Realz Two Cam logo" width="96" height="96">
    <div class="new">NEW · Directly in WhatsApp + Lip sync</div>
    <h1>Become anyone on camera — live. Now directly in WhatsApp.</h1>
    <p class="lead">Realz Two Cam is the AI camera for Windows that changes your face — or your whole look:
      face, hair, body and outfit — in real time. It shows up <b>directly in WhatsApp Desktop</b> on Windows 11,
      keeps your <b>voice in sync</b> with your AI video, and works in Zoom, Google Meet, OBS, TikTok Live and more.</p>
    {{BUTTON}}
    <div class="meta">{{META}}</div>
  </div>
</div>

<div class="wrap">
<section id="why">
  <h2>Why Realz Two Cam</h2>
  <p class="sub">Everything you need for a real live AI video call — in one app.</p>
  <div class="why">
    <div><div class="ic">💬</div><h3>Directly in WhatsApp</h3><p>On Windows 11, pick “Realz Two Cam” right inside your WhatsApp video call. No YouCam, no OBS, no extra apps in between.</p></div>
    <div><div class="ic">👄</div><h3>Built-in lip sync</h3><p>Your voice is held back just enough to arrive together with your AI video, so your lips match your words. One click to turn on.</p></div>
    <div><div class="ic">⟲</div><h3>Auto-sync</h3><p>Not sure how much delay you need? Auto-sync measures it for you in about 6 seconds while you're live.</p></div>
    <div><div class="ic">✦</div><h3>Full body, any laptop</h3><p>Face, hair, body and outfit — not just the face. The Cloud engines run on our servers, so even a small laptop can do it. Pay in naira.</p></div>
  </div>
</section>

<section id="features">
  <h2>Two ways to transform</h2>
  <p class="sub">Pick the one that fits your computer. One account, one app.</p>
  <div class="cards">
    <div class="card cloud">
      <div class="eyebrow">Realz Two Server</div>
      <h3>Cloud Body Swap</h3>
      <p style="color:#c3cbd8;margin:0">Full transformation from one reference photo. The heavy AI runs on our servers.</p>
      <ul>
        <li>Works on any Windows PC — even small or older laptops</li>
        <li>Face, hair, body and outfit, not just the face</li>
        <li>Follows your real head turns, expressions and movement</li>
        <li>Three AI engines to choose from</li>
        <li>Pay only for what you use — no monthly fee</li>
      </ul>
      <div class="price" id="pricing">Pay as you go, per minute live:
        <table class="eng">{{ENGINES}}</table>
        <div class="note">Prices are per 10 minutes live. Paid in naira by card, bank transfer or USSD.</div>
      </div>
    </div>
    <div class="card">
      <div class="eyebrow" style="color:#c9d2e0">Realz Two Local</div>
      <h3>GPU Face Swap</h3>
      <p style="color:#c3cbd8;margin:0">Unlimited face swap that runs entirely on your own computer.</p>
      <ul>
        <li>Built for gaming laptops and PCs with a strong graphics card</li>
        <li>Unlimited use — no per-minute credits</li>
        <li>Private: your camera never leaves your computer</li>
        <li>Keeps your own hair and body, swaps the face naturally</li>
        <li>Voice changer, background blur / green screen and recording included</li>
        <li>One-time AI download (about 3 GB) the first time you open it</li>
      </ul>
      <div class="price"><b>{{LOCAL_PRICE}}</b> / month{{TRIAL_LINE}}</div>
    </div>
  </div>
</section>

<section id="how">
  <h2>How it works</h2>
  <p class="sub">From download to live in a few minutes.</p>
  <div class="steps">
    <div class="step"><span class="n">1</span><h4>Install</h4><p>Download Realz Two Cam for Windows and run the installer. Create your account inside the app.</p></div>
    <div class="step"><span class="n">2</span><h4>Choose who you become</h4><p>Add one clear photo of the look you want, pick Cloud or Local, and press GO LIVE.</p></div>
    <div class="step"><span class="n">3</span><h4>Use it in your apps</h4><p>In WhatsApp, Zoom, Meet or OBS, choose <b>“Realz Two Cam”</b> as the camera. Turn on lip sync so your voice matches your lips.</p></div>
  </div>
</section>

<section id="apps">
  <h2>Works with your favourite apps</h2>
  <p class="sub">Realz Two Cam appears as a normal camera on your PC — including in WhatsApp.</p>
  <div class="apps"><span>WhatsApp Desktop*</span><span>Zoom</span><span>Google Meet</span><span>OBS Studio</span><span>TikTok Live Studio</span><span>Discord</span><span>Microsoft Teams</span><span>Telegram Desktop</span><span>YouCam</span></div>
  <p class="note">* Directly in WhatsApp Desktop on Windows 11 with the latest version of Realz Two Cam. On Windows 10, WhatsApp works through YouCam (choose “Realz Two Cam” inside YouCam, then YouCam in WhatsApp). OBS and YouCam keep working on both.</p>
</section>

<section id="faq">
  <h2>Questions</h2>
  <p class="sub">More answers in the <a href="/guide/">Help &amp; guide</a> — type any question and get an instant answer.</p>
  <details><summary>Is there a free trial?</summary><p>{{TRIAL_FAQ}}</p></details>
  <details><summary>Do I need a gaming PC?</summary><p>No — Cloud Body Swap works on any Windows 10/11 PC because the AI runs on our servers; you just need a webcam and a stable internet connection. Realz Two Local (GPU face swap) is for gaming laptops and PCs with a strong graphics card.</p></details>
  <details><summary>How do I pay?</summary><p>Inside the app, in naira, by card, bank transfer or USSD through Flutterwave. Cloud is pay-as-you-go credit; Local is a monthly plan you renew yourself — nothing is charged automatically.</p></details>
  <details><summary>Does it show a watermark?</summary><p>Your video carries a small “Made with AI | Realz Two” label so viewers know it's AI-generated. You can remove it once, for good, with a one-time payment inside the app.</p></details>
  <details><summary>Can I use it in WhatsApp video calls?</summary><p>Yes. On Windows 11, the latest Realz Two Cam shows up directly in WhatsApp Desktop: start your video call and choose “Realz Two Cam” as the camera. On Windows 10, use YouCam in between: choose “Realz Two Cam” inside YouCam, then YouCam in WhatsApp.</p></details>
  <details><summary>What is lip sync?</summary><p>Cloud AI video takes a moment to make, so normally people hear you before they see your lips move. Realz Two Cam's lip sync sends your voice slightly delayed so voice and video arrive together. Turn it on with one click on the V2 or V3 page, fine-tune it with a slider, or press Auto-sync and it measures the delay for you. Lip sync uses the free VB-CABLE virtual microphone (the app shows you how to get it) and needs Windows 11.</p></details>
  <details><summary>What is it allowed to be used for?</summary><p>Realz Two Cam is made for streaming, content creation, video calls and fun. It must never be used for scams, fraud, impersonating real people to deceive, or anything illegal. Misuse leads to account blocking.</p></details>
</section>

<section id="requirements">
  <h2>System requirements</h2>
  <div class="req">
    <div class="card"><h3 style="font-size:20px">Cloud Body Swap</h3><ul>
      <li>Windows 10 or 11 (64-bit)</li><li>A webcam</li><li>Stable internet (Wi-Fi or strong mobile data)</li><li>About 1 GB of free disk space</li><li>Directly in WhatsApp + lip sync: Windows 11</li><li>For a smooth WhatsApp call with live AI: about 2 Mbps internet both ways (Wi-Fi or strong 4G) and a Core i3 / Ryzen 3 processor or better — slower laptops and weak internet automatically use the lighter “ultra-light” mode</li></ul></div>
    <div class="card"><h3 style="font-size:20px">Local GPU Face Swap</h3><ul>
      <li>Windows 10 or 11 (64-bit)</li><li>A webcam</li><li>A strong graphics card recommended (NVIDIA)</li><li>About 5 GB of free disk space (AI models download once)</li></ul></div>
  </div>
</section>
</div>

<footer>
  <div class="wrap">
    <p><a href="#download">Download Realz Two Cam for Windows</a> · <a href="/guide/">Help &amp; guide — ask anything</a></p>
    <p>© Realz Two · Contact: <a href="mailto:{{EMAIL}}">{{EMAIL}}</a></p>
  </div>
</footer>
</body></html>"""


def _page(request: Request) -> str:
    base = _base(request)
    url = (db.get_setting("installer_url", "") or "").strip()
    ver = (db.get_setting("installer_version", "") or "").strip()
    if url.lower().startswith("https://"):
        button = ('<a class="btn" href="%s" rel="noopener">⬇ Download for Windows</a>'
                  % html.escape(url, quote=True))
        meta = ("Version %s · " % html.escape(ver) if ver else "") + "Windows 10/11, 64-bit · about 465 MB"
    else:
        button = '<span class="btn off">Download coming soon</span>'
        meta = "The installer is being finalised. Check back shortly."
    try:
        trial = float(db.trial_days())
    except Exception:
        trial = 0.0
    trial_txt = ("%g-day" % trial) if trial > 0 else ""
    trial_line = (" · %s free trial" % trial_txt) if trial_txt else ""
    trial_faq = (f"Yes — every new account gets a {trial_txt} free trial of Realz Two Local. Cloud Body Swap is "
                 "pay-as-you-go: buy a small amount of credit and only pay for the minutes you use.") if trial_txt else \
                ("Cloud Body Swap is pay-as-you-go: buy a small amount of credit and only pay for the minutes you use.")
    engines = "".join(f"<tr><td><b>{html.escape(n)}</b> — {html.escape(d)}</td><td>{html.escape(p)}</td></tr>"
                      for n, d, p in _engines())
    try:
        local_price = f"₦{pricing.sub_monthly_ngn():,.0f}"
    except Exception:
        local_price = "₦10,000"
    code = (db.get_setting("google_site_verification", "") or "").strip()
    verify = (f'<meta name="google-site-verification" content="{html.escape(code, quote=True)}">' if code else "")
    jsonld = json.dumps({
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        "name": "Realz Two Cam",
        "operatingSystem": "Windows 10, Windows 11",
        "applicationCategory": "MultimediaApplication",
        "description": "Live AI face and full-body swap camera for Windows. Works in Zoom, Google Meet, OBS, TikTok Live and more.",
        "url": base + "/",
        "image": base + "/static/realz-512.png",
        "offers": {"@type": "Offer", "price": "0", "priceCurrency": "USD",
                   "description": "Free download and trial; pay-as-you-go cloud credit or monthly Local plan"},
        **({"downloadUrl": url, "softwareVersion": ver} if url.lower().startswith("https://") else {}),
    }).replace("</", "<\\/")
    return (PAGE.replace("{{BASE}}", base).replace("{{VERIFY}}", verify).replace("{{JSONLD}}", jsonld)
            .replace("{{BUTTON}}", button).replace("{{META}}", meta).replace("{{ENGINES}}", engines)
            .replace("{{LOCAL_PRICE}}", local_price).replace("{{TRIAL_LINE}}", trial_line)
            .replace("{{TRIAL_FAQ}}", trial_faq).replace("{{EMAIL}}", CONTACT_EMAIL))


# The official public website is now the free Render static site (owner, 2026-11-30).
# This server's "/" and "/download" permanently forward there, so Google sees ONE
# site (no duplicate pages) and old links still land on the right page. The app
# never uses these two pages — only the API routes — so customers are unaffected.
PUBLIC_SITE = "https://realztwo.onrender.com/"


@router.get("/", include_in_schema=False)
def home() -> RedirectResponse:
    return RedirectResponse(PUBLIC_SITE, status_code=301)


@router.get("/download", include_in_schema=False)
def download() -> RedirectResponse:
    return RedirectResponse(PUBLIC_SITE, status_code=301)


@router.get("/robots.txt", response_class=PlainTextResponse, include_in_schema=False)
def robots(request: Request) -> str:
    return ("User-agent: *\n"
            "Allow: /$\nAllow: /download\nAllow: /static/\n"
            "Disallow: /admin\nDisallow: /pay\nDisallow: /studio\nDisallow: /subscription\n"
            "Disallow: /update\nDisallow: /auth\nDisallow: /me\n"
            "Sitemap: https://realztwo.onrender.com/sitemap.xml\n")


@router.get("/sitemap.xml", include_in_schema=False)
def sitemap(request: Request) -> Response:
    b = _base(request)
    xml = ('<?xml version="1.0" encoding="UTF-8"?>\n'
           '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
           f'  <url><loc>{b}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>\n'
           '</urlset>\n')
    return Response(xml, media_type="application/xml")


@router.get("/static/{name}", include_in_schema=False)
def static_file(name: str):
    # Only the logo files we ship — no path tricks.
    if name not in ("realz-192.png", "realz-512.png"):
        return Response(status_code=404)
    return FileResponse(STATIC / name, media_type="image/png",
                        headers={"Cache-Control": "public, max-age=86400"})


@router.get("/site/info", include_in_schema=False)
def site_info() -> dict:
    """Live data for the separate static website (realztwo.onrender.com): it reads
    this so its prices / trial / download button never go stale. Public, read-only."""
    url = (db.get_setting("installer_url", "") or "").strip()
    try:
        trial = float(db.trial_days())
    except Exception:
        trial = 0.0
    try:
        local = f"₦{pricing.sub_monthly_ngn():,.0f}"
    except Exception:
        local = "₦10,000"
    return {
        "installer_url": url if url.lower().startswith("https://") else "",
        "installer_version": (db.get_setting("installer_version", "") or "").strip(),
        "trial_days": trial,
        "local_price": local,
        "engines": [{"name": n, "desc": d, "price": p} for n, d, p in _engines()],
    }
