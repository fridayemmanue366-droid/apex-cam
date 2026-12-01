"""Builds the static public website (served by Render as the free static site
"realztwo" -> https://realztwo.onrender.com) from the SAME page design the API
server uses (server/app/routes/site.py PAGE).

Prices, trial, Local price and the download button are baked in as sensible
defaults AND refreshed in the visitor's browser from the live server
(GET https://apexcam-api.onrender.com/site/info), so the page never goes stale.

Run after changing the page:   python site/build_static.py
"""
from __future__ import annotations

import html
import json
import shutil
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT / "server"))
from app.routes.site import PAGE  # noqa: E402

SITE = "https://realztwo.onrender.com"
# Google Search Console ownership (owner's property, HTML-tag method, 2026-11-30).
GOOGLE_VERIFY = '<meta name="google-site-verification" content="0JLTBh3MbBuyM9xnbZ_JTNuFj1M0UHoWlIsAgvCpSM0">'
API = "https://apexcam-api.onrender.com"


def live_info() -> dict:
    try:
        with urllib.request.urlopen(API + "/site/info", timeout=20) as r:
            return json.load(r)
    except Exception:
        return {"installer_url": "https://github.com/fridayemmanue366-droid/apex-cam/releases/download/v2.0/RealzTwo-Setup.exe",
                "installer_version": "2.0", "trial_days": 1, "local_price": "₦10,000", "engines": []}


def main() -> None:
    info = live_info()
    url, ver = info["installer_url"], info["installer_version"]
    button = (f'<a class="btn" href="{html.escape(url, quote=True)}" rel="noopener">⬇ Download for Windows</a>'
              if url else '<span class="btn off">Download coming soon</span>')
    meta = (f"Version {html.escape(ver)} · " if ver else "") + "Windows 10/11, 64-bit · about 465 MB"
    t = info.get("trial_days") or 0
    trial_txt = f"{t:g}-day" if t else ""
    engines = "".join(f"<tr><td><b>{html.escape(e['name'])}</b> — {html.escape(e['desc'])}</td><td>{html.escape(e['price'])}</td></tr>"
                      for e in info.get("engines", []))
    jsonld = json.dumps({
        "@context": "https://schema.org", "@type": "SoftwareApplication", "name": "Realz Two Cam",
        "operatingSystem": "Windows 10, Windows 11 (64-bit)", "applicationCategory": "MultimediaApplication",
        "description": "Real-time AI face and full-body swap virtual camera for Windows. Shows directly in "
                       "WhatsApp Desktop on Windows 11 with built-in lip sync; also Zoom, Google Meet, OBS Studio, "
                       "Discord and TikTok Live.",
        "featureList": ["Live AI face swap", "Live full-body swap: face, hair, body and outfit",
                        "Directly in WhatsApp Desktop on Windows 11", "Built-in lip sync with Auto-sync",
                        "Works in Zoom, Google Meet, OBS Studio, TikTok Live, Discord, Teams and Telegram",
                        "Cloud engines run on any Windows laptop", "Local GPU face swap with unlimited use",
                        "Pay in naira by card, bank transfer or USSD"],
        "url": SITE + "/", "image": SITE + "/static/realz-512.png",
        "offers": {"@type": "Offer", "price": "10000", "priceCurrency": "NGN",
                   "description": "7-day free trial for Local GPU Face Swap; pay-as-you-go credits for Cloud Body Swap."},
        **({"downloadUrl": url, "softwareVersion": ver} if url else {}),
    }).replace("</", "<\\/")
    page = (PAGE.replace("{{BASE}}", SITE).replace("{{VERIFY}}", GOOGLE_VERIFY)
            .replace("{{JSONLD}}", jsonld)
            .replace("{{BUTTON}}", f'<span id="rz-dl">{button}</span>')
            .replace("{{META}}", f'<span id="rz-meta">{meta}</span>')
            .replace("{{ENGINES}}", f'<tbody id="rz-eng">{engines}</tbody>')
            .replace("{{LOCAL_PRICE}}", f'<span id="rz-local">{html.escape(info.get("local_price", "₦10,000"))}</span>')
            .replace("{{TRIAL_LINE}}", f'<span id="rz-trial">{" · " + trial_txt + " free trial" if trial_txt else ""}</span>')
            .replace("{{TRIAL_FAQ}}", (f"Yes — every new account gets a {trial_txt} free trial of Realz Two Local. "
                                       if trial_txt else "") + "Cloud Body Swap is pay-as-you-go: buy a small amount of "
                                       "credit and only pay for the minutes you use.")
            .replace("{{EMAIL}}", "support@apexcam.app"))
    live_js = """<script>
// Keep prices / trial / download button current from the live server.
fetch("%s/site/info").then(r => r.json()).then(d => {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]));
  if (d.installer_url) document.getElementById("rz-dl").innerHTML =
    '<a class="btn" href="' + esc(d.installer_url) + '" rel="noopener">⬇ Download for Windows</a>';
  document.getElementById("rz-meta").textContent =
    (d.installer_version ? "Version " + d.installer_version + " · " : "") + "Windows 10/11, 64-bit · about 465 MB";
  if (d.engines && d.engines.length) document.getElementById("rz-eng").innerHTML = d.engines.map(e =>
    "<tr><td><b>" + esc(e.name) + "</b> — " + esc(e.desc) + "</td><td>" + esc(e.price) + "</td></tr>").join("");
  if (d.local_price) document.getElementById("rz-local").textContent = d.local_price;
  document.getElementById("rz-trial").textContent = d.trial_days ? " · " + d.trial_days + "-day free trial" : "";
}).catch(() => {});
</script>
</body></html>""" % API
    # FAQ structured data (Google can show these as rich results), built from the
    # page's own questions so the two never disagree.
    import re
    faqs = [{"@type": "Question", "name": html.unescape(re.sub("<[^>]+>", "", q)),
             "acceptedAnswer": {"@type": "Answer", "text": html.unescape(re.sub("<[^>]+>", "", a))}}
            for q, a in re.findall(r"<details><summary>(.*?)</summary><p>(.*?)</p></details>", page, re.S)]
    faq_ld = json.dumps({"@context": "https://schema.org", "@type": "FAQPage", "mainEntity": faqs}).replace("</", "<\\/")
    page = page.replace("</head>", f'<script type="application/ld+json">{faq_ld}</script>\n</head>', 1)
    page = page.replace("</body></html>", live_js)
    (HERE / "public").mkdir(exist_ok=True)
    (HERE / "public" / "index.html").write_text(page, encoding="utf-8")
    st = HERE / "public" / "static"
    st.mkdir(exist_ok=True)
    for f in ("realz-192.png", "realz-512.png"):
        shutil.copy(ROOT / "server" / "app" / "static" / f, st / f)
    # Help & guide page: knowledge base baked in (searchable in the browser) + FAQ
    # structured data so Google can show the answers.
    kb = json.loads((HERE / "guide_kb.json").read_text(encoding="utf-8"))
    import re as _re
    guide_faq = [{"@type": "Question", "name": x["q"],
                  "acceptedAnswer": {"@type": "Answer",
                                     "text": html.unescape(_re.sub("<[^>]+>", " ", x["a"])).replace("{{ENGINE_PRICES}}", "See the current prices on realztwo.onrender.com.")
                                     .replace("{{LOCAL_PRICE}}", info.get("local_price", "₦10,000")).replace("{{TRIAL}}", trial_txt or "free")}}
                 for x in kb["qa"]]
    gl = json.dumps({"@context": "https://schema.org", "@type": "FAQPage", "mainEntity": guide_faq}).replace("</", "<\\/")
    g = (HERE / "guide.html").read_text(encoding="utf-8")
    g = g.replace("<!--FAQ_LD-->", f'<script type="application/ld+json">{gl}</script>\n{GOOGLE_VERIFY}')
    g = g.replace("<!--KB-->", json.dumps(kb, ensure_ascii=False).replace("</", "<\\/"))
    (HERE / "public" / "guide").mkdir(exist_ok=True)
    (HERE / "public" / "guide" / "index.html").write_text(g, encoding="utf-8")

    (HERE / "public" / "robots.txt").write_text(f"User-agent: *\nAllow: /\nSitemap: {SITE}/sitemap.xml\n", encoding="utf-8")
    (HERE / "public" / "sitemap.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
        f'  <url><loc>{SITE}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>\n'
        f'  <url><loc>{SITE}/guide/</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>\n</urlset>\n',
        encoding="utf-8")
    print("built site/public:", sorted(p.name for p in (HERE / "public").iterdir()))


if __name__ == "__main__":
    main()
