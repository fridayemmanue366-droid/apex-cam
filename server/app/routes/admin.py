"""Owner-only admin actions — granting promo/test credit and comping customers.

SECURITY: this endpoint hands out real money's worth of credit, so it is locked
down three ways:
  1. FAIL CLOSED — if APEXCAM_ADMIN_KEY is not set in the environment the route
     returns 404 and cannot be used at all. A forgotten config can never expose it.
  2. Constant-time key comparison (no timing oracle).
  3. A hard per-call cap, so even a leaked key can't drain the account in one shot.
Every grant is written to the transactions table (kind=topup, tx_ref=admin-…) so
the books stay auditable — a grant looks exactly like a payment, minus the payment.
"""
from __future__ import annotations

import hmac
import re
import time
import os
import uuid

from fastapi import APIRouter, Form, HTTPException
from fastapi.responses import HTMLResponse

from app import db

router = APIRouter(prefix="/admin", tags=["admin"])

MAX_GRANT_MINUTES = 600.0        # blast-radius cap for a single call


def _require_admin(key: str) -> None:
    admin = os.environ.get("APEXCAM_ADMIN_KEY") or ""
    if not admin:
        # Not configured -> behave as if the route does not exist.
        raise HTTPException(404, "Not found")
    if not hmac.compare_digest(key or "", admin):
        raise HTTPException(403, "Forbidden")


@router.post("/grant")
def grant(key: str = Form(...), email: str = Form(...), minutes: float = Form(...),
          note: str = Form("")) -> dict:
    """Add cloud credit to an account without a payment (promo, testing, refund)."""
    _require_admin(key)
    if minutes <= 0 or minutes > MAX_GRANT_MINUTES:
        raise HTTPException(400, f"minutes must be between 0 and {MAX_GRANT_MINUTES:g}")
    user = db.get_user_by_email(email)
    if not user:
        raise HTTPException(404, f"No account for {email}")
    uid = int(user["id"])
    seconds = float(minutes) * 60.0
    db.topup(uid, seconds, tx_ref=f"admin-{uuid.uuid4().hex}",
             detail=note or f"admin grant {minutes:g} min")
    total = db.credit_seconds(uid)
    return {"email": email, "granted_minutes": minutes,
            "credit_seconds": total, "credit_minutes": round(total / 60.0, 2)}


@router.post("/perf-reports")
def perf_reports(key: str = Form(...), limit: int = Form(10), email: str = Form("")) -> dict:
    """READ-ONLY: latest performance reports sent from customers' apps."""
    import json as _json
    _require_admin(key)
    from app.routes.studio import _perf_table
    _perf_table()
    q = ("SELECT p.created, p.data, u.email FROM perf_reports p LEFT JOIN users u ON u.id=p.user_id")
    args: list = []
    if email.strip():
        q += " WHERE lower(u.email)=lower(?)"
        args.append(email.strip())
    q += " ORDER BY p.created DESC LIMIT ?"
    args.append(max(1, min(int(limit), 50)))
    out = []
    for r in db._connect().execute(q, args).fetchall():
        try:
            data = _json.loads(r["data"])
        except Exception:
            data = r["data"]
        out.append({"email": r["email"], "created": float(r["created"]), "report": data})
    return {"reports": out}


@router.post("/test-package")
def test_package_admin(key: str = Form(...), ngn: float = Form(0.0), minutes: float = Form(0.0),
                       hours: float = Form(72.0)) -> dict:
    """Owner's TEMPORARY credit package: `ngn` naira for `minutes` wallet minutes,
    shown to everyone on the Credits page for `hours` (default 3 days). ngn=0 removes it."""
    _require_admin(key)
    from app import pricing
    if ngn <= 0:
        db.set_setting("test_pkg_ngn", "0")
        return {"test_package": None}
    if minutes <= 0 or minutes > 600 or ngn > 1_000_000 or hours <= 0 or hours > 24 * 30:
        raise HTTPException(400, "Use ngn > 0, 0 < minutes <= 600, 0 < hours <= 720")
    db.set_setting("test_pkg_ngn", str(float(ngn)))
    db.set_setting("test_pkg_minutes", str(float(minutes)))
    db.set_setting("test_pkg_until", str(time.time() + hours * 3600.0))
    return {"test_package": pricing.test_package(), "expires_in_hours": hours}


@router.post("/usage")
def usage(key: str = Form(...), email: str = Form(""), since: float = Form(0.0)) -> dict:
    """READ-ONLY usage report (owner, 2026-12-02): live minutes per engine since
    `since` (unix time), what they cost US at the providers, and what a customer
    would have paid. One account (email) or everyone (blank). Changes nothing."""
    _require_admin(key)
    from app import pricing
    q = ("SELECT t.kind, t.seconds, t.detail, t.created, u.email FROM transactions t"
         " LEFT JOIN users u ON u.id=t.user_id WHERE t.created >= ?")
    args: list = [float(since)]
    if email.strip():
        q += " AND lower(u.email)=lower(?)"
        args.append(email.strip())
    rows = db._connect().execute(q, args).fetchall()
    engines: dict = {}
    topups = 0.0
    for r in rows:
        if r["kind"] == "topup":
            topups += float(r["seconds"])
            continue
        if r["kind"] != "spend":
            continue
        detail = r["detail"] or ""
        mode = detail if detail in ("rz_v2", "rz_v3") else ("live" if detail in ("live", "fal", "decart") else None)
        e = engines.setdefault(detail or "other", {"ticks": 0, "wallet_seconds": 0.0, "mode": mode})
        e["ticks"] += 1
        e["wallet_seconds"] += -float(r["seconds"])
    out, tot_cost, tot_sell, tot_min = {}, 0.0, 0.0, 0.0
    for name, e in engines.items():
        mode = e["mode"]
        if not mode:
            out[name] = {"ticks": e["ticks"], "wallet_minutes": round(e["wallet_seconds"] / 60, 2)}
            continue
        rate = pricing.mode_rate(mode) or 1.0
        real = e["wallet_seconds"] / rate                     # wallet-seconds -> real live seconds
        cost = real * pricing.COST_USD_PER_SEC[mode]
        sell = real * pricing.mode_sell_usd_per_sec(mode)
        tot_cost += cost; tot_sell += sell; tot_min += real / 60
        out[name] = {"live_minutes": round(real / 60, 2), "ticks": e["ticks"],
                     "provider_cost_usd": round(cost, 2), "customer_price_usd": round(sell, 2)}
    return {"email": email or "(all accounts)", "since": since, "engines": out,
            "total_live_minutes": round(tot_min, 2), "total_provider_cost_usd": round(tot_cost, 2),
            "total_customer_price_usd": round(tot_sell, 2), "credit_added_minutes": round(topups / 60, 2)}


@router.post("/balance")
def balance(key: str = Form(...), email: str = Form(...)) -> dict:
    """Look up an account's credit (support: 'my credit didn't show')."""
    _require_admin(key)
    user = db.get_user_by_email(email)
    if not user:
        raise HTTPException(404, f"No account for {email}")
    secs = db.credit_seconds(int(user["id"]))
    return {"email": email, "credit_seconds": secs, "credit_minutes": round(secs / 60.0, 2)}


@router.post("/subscription")
def grant_subscription(key: str = Form(...), email: str = Form(...),
                       days: float = Form(...), note: str = Form("")) -> dict:
    """Extend a customer's LOCAL-APP access (the monthly subscription) by hand —
    for comping, fixing a failed payment, or giving a longer trial."""
    _require_admin(key)
    if days <= 0 or days > 400:
        raise HTTPException(400, "days must be between 0 and 400")
    user = db.get_user_by_email(email)
    if not user:
        raise HTTPException(404, f"No account for {email}")
    uid = int(user["id"])
    db.extend_subscription(uid, days, tx_ref=f"admin-{uuid.uuid4().hex}",
                           detail=note or f"admin grant {days:g} days")
    return {"email": email, "granted_days": days, "access_until": db.access_until(uid)}


@router.post("/settings")
def settings(key: str = Form(...), trial_days: float | None = Form(None),
             installer_url: str | None = Form(None),
             installer_version: str | None = Form(None),
             cloud_paused: bool | None = Form(None),
             cloud_paused_message: str | None = Form(None),
             cloud_paused_bypass_emails: str | None = Form(None),
             v1_end_date: str | None = Form(None),
             sub_ngn: float | None = Form(None),
             google_site_verification: str | None = Form(None)) -> dict:
    """Read or change owner settings: the free-trial length for NEW signups, the
    download link + version label shown on the public /download page, and the
    cloud-features pause kill switch — editable here so none of them needs a
    Render restart. Existing customers are unaffected by the trial; extend
    them individually with the subscription action. An empty installer_url
    clears the link (page shows "coming soon")."""
    _require_admin(key)
    from app import pricing
    if trial_days is not None:
        if trial_days < 0 or trial_days > 365:
            raise HTTPException(400, "trial_days must be between 0 and 365")
        db.set_setting("trial_days", str(trial_days))
    if installer_url is not None:
        url = installer_url.strip()
        if url and not url.lower().startswith("https://"):
            raise HTTPException(400, "installer_url must start with https://")
        if len(url) > 500:
            raise HTTPException(400, "installer_url is too long")
        db.set_setting("installer_url", url)
    if installer_version is not None:
        db.set_setting("installer_version", installer_version.strip()[:40])
    if cloud_paused is not None:
        # Kill switch for every fal-backed action (Live, Image, Voice Note --
        # NOT Video/Restyle, which run on Decart and are unaffected). See
        # studio.py's _require_not_paused().
        db.set_setting("cloud_paused", "1" if cloud_paused else "0")
    if cloud_paused_message is not None:
        msg = cloud_paused_message.strip()[:500]
        if msg:
            db.set_setting("cloud_paused_message", msg)
    if cloud_paused_bypass_emails is not None:
        # Accounts let through even while paused -- so the owner can test a
        # fix live on their own account without reopening the block to every
        # customer. Comma-separated; not validated as real emails since a
        # typo here just means that address stays blocked, not a security issue.
        db.set_setting("cloud_paused_bypass_emails", cloud_paused_bypass_emails.strip()[:1000])
    if v1_end_date is not None:
        # Day V1 (Lucy on fal) stops taking new sessions -- fal retires Lucy on
        # 2026-12-27. "YYYY-MM-DD" (UTC midnight). To undo a change, set it back to 2026-12-27.
        d = v1_end_date.strip()
        if d:
            try:
                time.strptime(d, "%Y-%m-%d")
            except ValueError:
                raise HTTPException(400, "v1_end_date must look like 2026-12-27")
        db.set_setting("v1_end_date", d)
    if google_site_verification is not None:
        # Google Search Console "HTML tag" code for the public home page. Accepts the
        # bare code or the whole <meta ... content="CODE"> tag the console shows.
        code = google_site_verification.strip()
        m = re.search(r'content="([^"]+)"', code)
        code = (m.group(1) if m else code)[:120]
        if code and not re.fullmatch(r"[A-Za-z0-9_\-]+", code):
            raise HTTPException(400, "That doesn't look like a Google verification code")
        db.set_setting("google_site_verification", code)
    if sub_ngn is not None:
        # Local (GPU face swap) monthly price in naira -- wins over the Render env.
        if sub_ngn < 1000 or sub_ngn > 200000:
            raise HTTPException(400, "sub_ngn must be between 1000 and 200000 naira")
        db.set_setting("sub_ngn", str(float(sub_ngn)))
    return {"trial_days": db.trial_days(),
            "google_site_verification": db.get_setting("google_site_verification", ""),
            "local_sub_ngn": pricing.sub_monthly_ngn(),
            "v1_end_date": pricing.v1_end_date(),
            "v1_retired": pricing.v1_retired(),
            "installer_url": db.get_setting("installer_url", ""),
            "installer_version": db.get_setting("installer_version", ""),
            "cloud_paused_bypass_emails": db.get_setting("cloud_paused_bypass_emails", ""),
            "cloud_paused": pricing.cloud_paused(),
            "cloud_paused_message": pricing.cloud_paused_message()}


@router.post("/pricing")
def pricing_admin(key: str = Form(...),
                  margin: float | None = Form(None),
                  margin_video: float | None = Form(None),
                  margin_restyle: float | None = Form(None),
                  margin_cloud_voice: float | None = Form(None),
                  margin_rz_v2: float | None = Form(None),
                  margin_rz_v3: float | None = Form(None),
                  credit_usd: float | None = Form(None),
                  voicenote_credits_per_block: int | None = Form(None),
                  voicenote_chars_per_block: int | None = Form(None),
                  rate_buffer: float | None = Form(None),
                  rate_mode: str | None = Form(None),
                  manual_rate: float | None = Form(None),
                  currency: str | None = Form(None),
                  pay_currency: str | None = Form(None),
                  license_usd: float | None = Form(None),
                  license_mode: str | None = Form(None),
                  voice_license_usd: float | None = Form(None)) -> dict:
    """Read or change pricing knobs live — each model's own margin, the rate
    buffer, and whether the dollar rate auto-tracks the live market or is set
    by hand. Returns a full snapshot (cost, live rate, effective rate, every
    model's price + profit, and every package's price + profit)."""
    _require_admin(key)
    from app import pricing
    if margin is not None:
        if margin < 1.0 or margin > 5.0:
            raise HTTPException(400, "margin must be between 1.0 and 5.0")
        db.set_setting("pricing_margin", str(margin))
    for mode, val in (("video", margin_video), ("restyle", margin_restyle),
                     ("cloud_voice", margin_cloud_voice), ("rz_v2", margin_rz_v2),
                     ("rz_v3", margin_rz_v3)):
        if val is not None:
            if val < 1.0 or val > 10.0:
                raise HTTPException(400, f"margin_{mode} must be between 1.0 and 10.0")
            db.set_setting(f"margin_{mode}", str(val))
    if credit_usd is not None:
        if credit_usd < 0.01 or credit_usd > 5.0:
            raise HTTPException(400, "credit_usd must be between 0.01 and 5.0")
        db.set_setting("credit_usd", str(credit_usd))
    if voicenote_credits_per_block is not None:
        if voicenote_credits_per_block < 1 or voicenote_credits_per_block > 100:
            raise HTTPException(400, "voicenote_credits_per_block must be between 1 and 100")
        db.set_setting("voicenote_credits_per_block", str(voicenote_credits_per_block))
    if voicenote_chars_per_block is not None:
        if voicenote_chars_per_block < 10 or voicenote_chars_per_block > 5000:
            raise HTTPException(400, "voicenote_chars_per_block must be between 10 and 5000")
        db.set_setting("voicenote_chars_per_block", str(voicenote_chars_per_block))
    if rate_buffer is not None:
        if rate_buffer < 1.0 or rate_buffer > 3.0:
            raise HTTPException(400, "rate_buffer must be between 1.0 and 3.0")
        db.set_setting("rate_buffer", str(rate_buffer))
    if rate_mode in ("auto", "manual"):
        db.set_setting("rate_mode", rate_mode)
    if manual_rate is not None:
        if manual_rate < 100 or manual_rate > 10000:
            raise HTTPException(400, "manual_rate looks wrong (100..10000)")
        db.set_setting("manual_rate", str(manual_rate))
    if currency is not None:
        cur = currency.strip().upper()
        if cur not in ("NGN", "USD"):
            raise HTTPException(400, "currency must be NGN or USD")
        # This only controls what price customers SEE (packages list, this
        # panel). It does NOT change what Flutterwave actually charges —
        # see pay_currency below.
        db.set_setting("currency", cur)
    if pay_currency is not None:
        pcur = pay_currency.strip().upper()
        if pcur not in ("NGN", "USD"):
            raise HTTPException(400, "pay_currency must be NGN or USD")
        # What's ACTUALLY sent to Flutterwave for the real charge. Confirmed
        # live (2026-09-17): a USD-denominated Flutterwave checkout drops to
        # card-only — bank transfer/USSD/etc. disappear, since those rails
        # are NGN-only. Keep this NGN (default) to preserve every payment
        # method, even while displaying prices in USD above.
        db.set_setting("pay_currency", pcur)
    if license_usd is not None:
        if license_usd < 0 or license_usd > 200:
            raise HTTPException(400, "license_usd must be between 0 and 200")
        db.set_setting("license_usd", str(license_usd))
    if license_mode is not None:
        lm = license_mode.strip().lower()
        if lm not in ("auto", "manual"):
            raise HTTPException(400, "license_mode must be auto or manual")
        # "auto" removes the watermark the instant payment clears; "manual"
        # (safer default) records the payment but leaves the owner to grant it
        # from the pending-licenses list below, e.g. after personally
        # confirming the customer / doing it face to face.
        db.set_setting("license_mode", lm)
    if voice_license_usd is not None:
        if voice_license_usd < 0 or voice_license_usd > 200:
            raise HTTPException(400, "voice_license_usd must be between 0 and 200")
        db.set_setting("voice_license_usd", str(voice_license_usd))
    return pricing.pricing_snapshot()


@router.post("/license")
def license_admin(key: str = Form(...), email: str = Form(...),
                  action: str = Form(...), which: str = Form("watermark")) -> dict:
    """Grant or revoke a license for one customer by hand — for a free comp, or
    to approve a MANUAL-mode payment from the pending list. `which` is
    "watermark" (default, for older panels) or "voice" (Voice Note)."""
    _require_admin(key)
    if action not in ("grant", "revoke"):
        raise HTTPException(400, "action must be grant or revoke")
    if which not in ("watermark", "voice"):
        raise HTTPException(400, "which must be watermark or voice")
    user = db.get_user_by_email(email)
    if not user:
        raise HTTPException(404, f"No account for {email}")
    if which == "voice":
        db.set_voice_license(int(user["id"]), action == "grant")
    else:
        db.set_license(int(user["id"]), action == "grant")
    return {"email": email, "which": which, "licensed": action == "grant"}


@router.post("/safeshare/overview")
def safeshare_overview(key: str = Form(...)) -> dict:
    """SafeShare (separate product, same server): accounts, payments, price."""
    _require_admin(key)
    from app import safeshare
    return safeshare.admin_overview()


@router.post("/safeshare/grant")
def safeshare_grant(key: str = Form(...), email: str = Form(...), days: float = Form(...)) -> dict:
    _require_admin(key)
    if not 0 < days <= 3650:
        raise HTTPException(400, "days must be between 1 and 3650")
    from app import safeshare
    return safeshare.admin_grant(email, days)


@router.post("/safeshare/delete")
def safeshare_delete(key: str = Form(...), email: str = Form(...)) -> dict:
    _require_admin(key)
    from app import safeshare
    return safeshare.admin_delete(email)


@router.post("/safeshare/settings")
def safeshare_settings(key: str = Form(...), price_usd: float | None = Form(None),
                       trial_days: float | None = Form(None)) -> dict:
    _require_admin(key)
    from app import safeshare
    return safeshare.admin_settings(price_usd, trial_days)


@router.post("/license/pending")
def license_pending(key: str = Form(...)) -> dict:
    """Customers who paid the $10 in MANUAL mode and are waiting for the owner
    to personally grant them — the review queue."""
    _require_admin(key)
    return {"pending": [{"email": r["email"], "paid_at": r["paid_at"]}
                        for r in db.pending_licenses()]}


@router.post("/fal-check")
def fal_check(key: str = Form(...)) -> dict:
    """Diagnostic: confirms which fal.ai account/balance our server's configured
    APEXCAM_LUCY_KEY actually belongs to (2026-09-22, prompted by fal support's
    own suggestion to verify the app is using the same account that was topped
    up). Never returns the key itself -- only what fal's own billing API says
    about the account behind it."""
    _require_admin(key)
    from app import fal_lucy
    import hashlib
    k = fal_lucy.FAL_KEY
    # A one-way fingerprint so the owner can compare against the key they topped
    # up / tested with locally -- the key itself is never returned.
    ident = {"key_fingerprint": hashlib.sha256(k.encode()).hexdigest()[:12] if k else None,
             "key_len": len(k), "live_model": fal_lucy.LIVE_MODEL}
    try:
        return {"ok": True, **ident, "billing": fal_lucy.check_billing()}
    except Exception as exc:
        return {"ok": False, **ident, "error": str(exc)}


@router.post("/overview")
def overview(key: str = Form(...), limit: int = Form(60)) -> dict:
    """Everything the owner needs on one screen: totals, accounts, recent activity."""
    _require_admin(key)
    from app import pricing
    return {
        "trial_days": db.trial_days(),
        "local_sub_ngn": pricing.sub_monthly_ngn(),
        "installer_url": db.get_setting("installer_url", ""),
        "installer_version": db.get_setting("installer_version", ""),
        "license_mode": db.get_setting("license_mode", "manual") or "manual",
        "cloud_paused": pricing.cloud_paused(),
        "cloud_paused_message": pricing.cloud_paused_message(),
        "cloud_paused_bypass_emails": db.get_setting("cloud_paused_bypass_emails", ""),
        "pending_licenses": [{"email": r["email"], "paid_at": r["paid_at"], "which": "watermark"}
                             for r in db.pending_licenses()]
                            + [{"email": r["email"], "paid_at": r["paid_at"], "which": "voice"}
                               for r in db.pending_voice_licenses()],
        "totals": db.totals(),
        "users": [
            {"email": r["email"], "credit_minutes": round(float(r["credit_seconds"]) / 60.0, 2),
             "created": float(r["created"]),
             "access_until": float(r["access_until"] or 0.0),
             "licensed": bool(r["licensed"]),
             "voice_licensed": bool(r["voice_licensed"])}
            for r in db.all_users()
        ],
        "transactions": [
            {"email": r["email"], "kind": r["kind"], "seconds": float(r["seconds"]),
             "detail": r["detail"] or "", "created": float(r["created"]),
             "comped": bool(r["tx_ref"] and str(r["tx_ref"]).startswith("admin-"))}
            for r in db.recent_transactions(min(int(limit), 200))
        ],
    }


# --- Owner's control panel --------------------------------------------------
# A plain page so the owner can run the business from a phone or laptop instead
# of needing curl. The page holds NO secret: the admin key is typed by the owner
# and kept only in their own browser, so serving this HTML publicly is harmless —
# every action still has to pass the key check above.
PANEL = """<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Realz Two — Owner Panel</title><style>
*{box-sizing:border-box}
body{margin:0;padding:18px;background:#0f1115;color:#e8eaed;
  font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.wrap{max-width:1200px;margin:0 auto}
header{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:6px}
h1{font-size:20px;margin:0}
.sub{color:#9aa0a6;font-size:13px;margin:0 0 16px}
.card{background:#171a21;border:1px solid #2a2f3a;border-radius:10px;padding:16px;
  margin-bottom:16px}
.card h2{font-size:14px;margin:0 0 12px;color:#9aa0a6;font-weight:600;
  text-transform:uppercase;letter-spacing:.5px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.stat{background:#12151b;border:1px solid #2a2f3a;border-radius:8px;padding:12px}
.stat .n{font-size:22px;font-weight:700} .stat .l{font-size:12px;color:#9aa0a6}
.gold{color:#d4af37} .green{color:#4ade80} .red{color:#f87171} .blue{color:#60a5fa}
label{display:block;margin:0 0 6px;font-size:12px;color:#9aa0a6}
/* font-size:16px on inputs is deliberate, not cosmetic — anything smaller
   makes iOS Safari auto-zoom the whole page on focus, which is what a lot
   of "the page is broken on my phone" reports actually turn out to be. */
input,select{width:100%;padding:12px;border-radius:8px;border:1px solid #2a2f3a;
  background:#12151b;color:#e8eaed;font-size:16px;min-height:44px}
.fields{display:grid;grid-template-columns:2fr 1fr 1fr;gap:12px;align-items:end}
.btns{display:flex;gap:10px;flex-wrap:wrap;margin-top:14px}
button{padding:12px 18px;border:0;border-radius:8px;font-size:15px;font-weight:600;
  cursor:pointer;min-height:44px}
.grant{background:#d4af37;color:#1a1a1a} .sub2{background:#60a5fa;color:#0f1115}
.check{background:#2a2f3a;color:#e8eaed} .ghost{background:transparent;
  border:1px solid #2a2f3a;color:#9aa0a6}
.danger{background:#e66;color:#1a1a1a}
#out{margin-top:12px;padding:12px;border-radius:8px;background:#12151b;
  border:1px solid #2a2f3a;white-space:pre-wrap;font-size:14px}
table{width:100%;border-collapse:collapse;font-size:14px}
th{text-align:left;color:#9aa0a6;font-size:12px;font-weight:600;padding:8px;
  border-bottom:1px solid #2a2f3a;text-transform:uppercase}
td{padding:8px;border-bottom:1px solid #1e222b}
tr:last-child td{border-bottom:0}
.scroll{overflow-x:auto}
.pill{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px}
.p-topup{background:#14532d;color:#4ade80} .p-spend{background:#3f1d1d;color:#f87171}
.p-refund{background:#1e3a5f;color:#60a5fa} .p-subscription{background:#3f3416;color:#d4af37}
.muted{color:#6b7280} .right{text-align:right}
@media(max-width:700px){.fields{grid-template-columns:1fr}}
</style></head><body><div class="wrap">

<header><h1>Realz Two — Owner Panel</h1>
<button class="ghost" onclick="load()">↻ Refresh</button></header>
<p class="sub">Your key is stored only in this browser. Nothing here is on the server.</p>

<div class="card">
  <h2>Admin key</h2>
  <input id="k" type="password" placeholder="APEXCAM_ADMIN_KEY" autocomplete="off">
</div>

<div class="card"><h2>Business at a glance</h2><div class="stats" id="stats">
  <div class="stat"><div class="n muted">—</div><div class="l">load with your key</div></div>
</div></div>

<div class="card">
  <h2>Actions</h2>
  <div class="fields">
    <div><label>Customer email</label>
      <input id="e" type="email" placeholder="customer@example.com"></div>
    <div><label>Minutes</label><input id="m" type="number" value="6" min="0.1" step="0.1"></div>
    <div><label>Sub days</label><input id="d" type="number" value="30" min="1" step="1"></div>
  </div>
  <div class="btns">
    <button class="check" onclick="go('balance')">Check balance</button>
    <button class="grant" onclick="go('grant')">Grant credit (minutes)</button>
    <button class="sub2" onclick="go('subscription')">Extend subscription (days)</button>
  </div>
  <div id="out">Enter your key, then pick an action.</div>
</div>

<div class="card">
  <h2>Settings</h2>
  <div class="fields">
    <div><label>Free trial for NEW signups (days)</label>
      <input id="trial" type="number" min="0" max="365" step="1" placeholder="7"></div>
    <div style="align-self:end"><button class="sub2" onclick="saveTrial()">Save trial length</button></div>
    <div></div>
  </div>
  <p class="sub" style="margin:10px 0 0">Only affects people who sign up after you save.
    To give an existing customer more time, use "Extend subscription" above.</p>
</div>

<div class="card">
  <h2>Download page (/download)</h2>
  <div class="fields">
    <div style="grid-column:1/-1"><label>Installer link (https://… to RealzTwo-Setup.exe)</label>
      <input id="instUrl" type="url" placeholder="https://github.com/…/releases/download/…/RealzTwo-Setup.exe"></div>
    <div><label>Version label shown on the page</label>
      <input id="instVer" type="text" maxlength="40" placeholder="1.0"></div>
    <div style="align-self:end"><button class="sub2" onclick="saveInstaller()">Save download link</button></div>
  </div>
  <p class="sub" style="margin:10px 0 0">Leave the link empty and the page shows "coming soon"
    instead of a dead button.</p>
</div>

<div class="card">
  <h2>Pause cloud AI features</h2>
  <p class="sub" style="margin:0 0 12px">Kill switch for GO LIVE / Apex Image / Voice Note (all
    fal-backed). Video/Restyle keep working — they run on Decart, a separate provider. Turn this
    on the instant a provider issue starts costing you money on failed attempts; turn it off the
    moment it's actually fixed. No redeploy either way.</p>
  <div class="fields">
    <div><label>Status</label>
      <select id="cpaused"><option value="0">Running normally</option>
        <option value="1">Paused</option></select></div>
    <div style="grid-column:2/-1"><label>Message shown to customers while paused</label>
      <input id="cpausedMsg" type="text" maxlength="500"></div>
  </div>
  <div class="fields" style="margin-top:12px">
    <div style="grid-column:1/-1"><label>Let these accounts through anyway (comma-separated emails)</label>
      <input id="cpausedBypass" type="text" maxlength="1000" placeholder="you@example.com, tester@example.com"></div>
  </div>
  <p class="sub" style="margin:6px 0 0">Use this to test a fix live on your own account while
    everyone else stays blocked — nobody else needs to see the fix work before you trust it.</p>
  <div class="fields" style="margin-top:12px">
    <div style="align-self:end"><button class="grant" onclick="saveCloudPause()">Save</button></div>
  </div>
</div>

<div class="card">
  <h2>Pricing (dollar rate &amp; profit)</h2>
  <div class="stats" id="pstats">
    <div class="stat"><div class="n muted">—</div><div class="l">load with your key</div></div>
  </div>
  <div class="fields" style="margin-top:14px">
    <div><label>Show prices to customers in</label>
      <select id="curr"><option value="USD">USD ($)</option>
        <option value="NGN">NGN (₦)</option></select></div>
    <div><label>Profit multiplier (sell = Decart cost × this)</label>
      <input id="margin" type="number" min="1" max="5" step="0.05" placeholder="1.3"></div>
    <div><label>Rate mode</label>
      <select id="rmode"><option value="auto">Auto (live rate × buffer)</option>
        <option value="manual">Manual</option></select></div>
  </div>
  <div class="fields" style="margin-top:12px">
    <div id="bufwrap"><label>Rate buffer (× live rate)</label>
      <input id="rbuf" type="number" min="1" max="3" step="0.01" placeholder="1.18"></div>
    <div id="manwrap" style="display:none"><label>Manual rate (₦ per $)</label>
      <input id="mrate" type="number" min="100" max="10000" step="1" placeholder="1650"></div>
    <div><label>Actually charge via Flutterwave in</label>
      <select id="paycurr"><option value="NGN">NGN — keeps bank transfer/USSD</option>
        <option value="USD">USD — card only</option></select></div>
  </div>
  <p class="sub" style="margin:8px 0 0">A USD Flutterwave checkout only offers card payment —
    bank transfer, USSD and other local rails disappear. Keep this on NGN so every payment
    method still works, even while prices are shown to customers in dollars above.</p>
  <div class="fields" style="margin-top:12px">
    <div style="align-self:end"><button class="grant" onclick="savePricing()">Save pricing</button></div>
  </div>
  <p class="sub" style="margin:10px 0 0">Switching to USD only actually charges customers in USD
    if your Flutterwave account is enabled for USD settlement — that's set on Flutterwave's side,
    not here. NGN still needs the rate mode/buffer below; USD ignores them (no conversion needed).</p>
  <div class="scroll" style="margin-top:14px">
    <table><thead><tr><th>Package</th><th class="right">Customer pays</th>
    <th class="right">Decart cost</th><th class="right">Your profit</th></tr></thead>
    <tbody id="pkgs"><tr><td colspan="4" class="muted">—</td></tr></tbody></table>
  </div>
  <p class="sub" style="margin:10px 0 0">Prices update instantly for every customer — no reinstall.
    You can never sell below Decart's cost.</p>
</div>

<div class="card">
  <h2>Licenses (one-time payments)</h2>
  <p class="sub" style="margin:0 0 12px"><b>Watermark license</b>: Lucy Realtime and local face swap burn an
    "AI-GENERATED" watermark into the output unless the account has it.
    <b>Voice license</b>: unlocks Voice Note (voice clone). Both are one-time, not monthly.</p>
  <div class="fields">
    <div><label>Watermark license price (USD)</label>
      <input id="licUsd" type="number" min="0" max="200" step="0.5" placeholder="10"></div>
    <div><label>Voice license price (USD)</label>
      <input id="vlicUsd" type="number" min="0" max="200" step="0.5" placeholder="5"></div>
    <div><label>When payment clears (both licenses)</label>
      <select id="licMode">
        <option value="manual">Manual — I review and grant it myself</option>
        <option value="auto">Auto — unlocked instantly</option>
      </select></div>
    <div style="align-self:end"><button class="grant" onclick="saveLicense()">Save</button></div>
  </div>
  <div class="fields" style="margin-top:14px">
    <div><label>Customer email</label><input id="licEmail" type="email" placeholder="name@example.com"></div>
    <div><label>Which license</label>
      <select id="licWhich">
        <option value="watermark">Watermark license</option>
        <option value="voice">Voice license (Voice Note)</option>
      </select></div>
    <div style="align-self:end;display:flex;gap:8px">
      <button class="grant" onclick="licenseAction('grant')">Grant (free)</button>
      <button class="danger" onclick="licenseAction('revoke')">Revoke</button>
    </div>
  </div>
  <div class="scroll" style="margin-top:14px">
    <h3 style="font-size:13px;color:#9aa0a6;margin:0 0 8px">Paid, waiting for manual approval</h3>
    <table><thead><tr><th>Email</th><th>License</th><th>Paid</th><th></th></tr></thead>
    <tbody id="licPending"><tr><td colspan="4" class="muted">load with your key</td></tr></tbody></table>
  </div>
</div>

<div class="card">
  <h2>SafeShare (separate app, same server)</h2>
  <p class="sub" style="margin:0 0 12px">Monthly subscription for SafeShare, paid through the same Flutterwave
    account. Separate accounts from Apex Cam. Public download page:
    <a href="/safeshare/download" target="_blank">/safeshare/download</a></p>
  <div id="ssStats" class="stats"></div>
  <div class="fields" style="margin-top:12px">
    <div><label>Price per month (USD)</label><input id="ssPrice" type="number" min="0" max="100" step="0.01" placeholder="1.66"></div>
    <div><label>Free trial for new accounts (days)</label><input id="ssTrial" type="number" min="0" max="365" step="1" placeholder="0"></div>
    <div style="align-self:end"><button class="grant" onclick="ssSave()">Save</button></div>
  </div>
  <div class="fields" style="margin-top:12px">
    <div><label>SafeShare customer email</label><input id="ssEmail" type="email" placeholder="name@example.com"></div>
    <div><label>Days to add (free)</label><input id="ssDays" type="number" min="1" max="3650" value="30"></div>
    <div style="align-self:end"><button class="sub2" onclick="ssGrant()">Add days</button></div>
  </div>
  <div class="scroll" style="margin-top:12px"><table><thead><tr><th>Email</th><th>Status</th><th>Joined</th></tr></thead>
    <tbody id="ssUsers"><tr><td colspan="3" class="muted">load with your key</td></tr></tbody></table></div>
</div>

<div class="card">
  <h2>Credits (Lucy Image)</h2>
  <div class="stats" id="imgstats">
    <div class="stat"><div class="n muted">—</div><div class="l">load with your key</div></div>
  </div>
  <div class="fields" style="margin-top:14px">
    <div><label>Price per credit (USD)</label>
      <input id="creditusd" type="number" min="0.01" max="5" step="0.01" placeholder="0.05"></div>
    <div style="align-self:end"><button class="grant" onclick="saveImagePricing()">Save credit price</button></div>
    <div></div>
  </div>
  <p class="sub" style="margin:10px 0 0">Customers see "N credits" — never a raw $ or ₦ amount — for a
    Lucy Image generation (today: <span id="imgcredits">—</span> credits/image, set in code). Deducted
    from the same balance as live minutes, converted at whatever the live rate is worth right now.
    The price per credit is fixed in dollars, independent of the live-minute margin above, so tuning
    one never silently moves the other.</p>
</div>

<div class="card">
  <h2>Voice Note pricing</h2>
  <div class="stats" id="vnstats">
    <div class="stat"><div class="n muted">—</div><div class="l">load with your key</div></div>
  </div>
  <div class="fields" style="margin-top:14px">
    <div><label>Characters per block</label>
      <input id="vnchars" type="number" min="10" max="5000" step="1" placeholder="250"></div>
    <div><label>Credits per block</label>
      <input id="vncredits" type="number" min="1" max="100" step="1" placeholder="4"></div>
    <div style="align-self:end"><button class="grant" onclick="saveVoiceNotePricing()">Save</button></div>
  </div>
  <p class="sub" style="margin:10px 0 0">A message is billed in whole blocks, rounded up — a 1-character
    message still costs a full block. Uses the SAME price-per-credit as Lucy Image above (change it
    there to move both together); these two fields only control how many credits one block of Voice
    Note costs.</p>
</div>

<div class="card">
  <h2>Per-model pricing (video jobs + cloud voice)</h2>
  <div class="scroll">
    <table><thead><tr><th>Model</th><th class="right">Cost/sec</th>
    <th class="right">Margin</th><th class="right">Sell/sec</th>
    <th class="right">Profit</th><th></th></tr></thead>
    <tbody id="modeRows"><tr><td colspan="6" class="muted">—</td></tr></tbody></table>
  </div>
  <p class="sub" style="margin:10px 0 0">Each model — Lucy Video, Lucy Restyle, Cloud Voice — has its
    OWN margin, priced independently of Lucy Realtime above. A restyle job's final charge is its video
    length x this rate; Cloud Voice bills per second while a session is actually streaming (heartbeat-
    metered, same pattern as Lucy Realtime) — all billed from the same minutes balance as everything
    else.</p>
</div>

<div class="card"><h2>Accounts</h2><div class="scroll">
  <table><thead><tr><th>Email</th><th class="right">Credit</th>
  <th>App access</th><th>Joined</th></tr></thead>
  <tbody id="users"><tr><td colspan="4" class="muted">—</td></tr></tbody></table>
</div></div>

<div class="card"><h2>Recent activity</h2><div class="scroll">
  <table><thead><tr><th>When</th><th>Email</th><th>Type</th>
  <th class="right">Amount</th><th>Detail</th></tr></thead>
  <tbody id="tx"><tr><td colspan="5" class="muted">—</td></tr></tbody></table>
</div></div>

</div><script>
const $=i=>document.getElementById(i), out=$('out');
$('k').value = localStorage.getItem('apexAdminKey') || '';
$('k').oninput = e => { localStorage.setItem('apexAdminKey', e.target.value.trim()); load(); };
const esc = s => String(s==null?'':s).replace(/[&<>"]/g, c =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const when = s => s ? new Date(s*1000).toLocaleString() : '—';
const mins = s => (s/60).toFixed(1);

function stat(n, l, cls){ return '<div class="stat"><div class="n '+(cls||'')+'">'+n+
  '</div><div class="l">'+l+'</div></div>'; }

async function post(action, extra){
  const key = $('k').value.trim();
  if(!key) throw new Error('Enter your admin key first.');
  const f = new FormData(); f.append('key', key);
  for(const k in (extra||{})) f.append(k, extra[k]);
  // A slow/flaky mobile connection can otherwise hang forever with no
  // feedback at all ("not answering") — force a clear timeout instead.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  let r;
  try{
    r = await fetch('/admin/'+action, {method:'POST', body:f, signal: ctrl.signal});
  }catch(err){
    if(err.name === 'AbortError') throw new Error('Timed out — check your connection and try again.');
    throw new Error('Network error — check your connection and try again.');
  }finally{
    clearTimeout(timer);
  }
  const d = await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(r.status===403 ? 'Wrong admin key.'
    : (d.detail || ('Error '+r.status)));
  return d;
}

async function load(){
  if(!$('k').value.trim()) return;
  ssLoad();
  try{
    const d = await post('overview', {limit:60});
    const t = d.totals;
    $('stats').innerHTML =
      stat(t.users, 'accounts', 'blue') +
      stat(t.subscribers, 'active app subs', 'gold') +
      stat(mins(t.outstanding_seconds), 'minutes owed to customers') +
      stat(mins(t.paid_seconds), 'minutes sold (paid)', 'green') +
      stat(mins(t.granted_seconds), 'minutes comped (free)', 'gold') +
      stat(mins(t.used_seconds), 'minutes used', 'red');
    if(document.activeElement !== $('trial')) $('trial').value = d.trial_days;
    if(document.activeElement !== $('instUrl')) $('instUrl').value = d.installer_url || '';
    if(document.activeElement !== $('instVer')) $('instVer').value = d.installer_version || '';
    if(document.activeElement !== $('cpaused')) $('cpaused').value = d.cloud_paused ? '1' : '0';
    if(document.activeElement !== $('cpausedMsg')) $('cpausedMsg').value = d.cloud_paused_message || '';
    if(document.activeElement !== $('cpausedBypass')) $('cpausedBypass').value = d.cloud_paused_bypass_emails || '';
    const now = Date.now()/1000;
    $('users').innerHTML = d.users.length ? d.users.map(u =>
      '<tr><td>'+esc(u.email)+(u.licensed?' <span class="pill p-topup" title="Watermark license">no watermark</span>':'')+
      (u.voice_licensed?' <span class="pill p-refund" title="Voice license">voice</span>':'')+
      '</td><td class="right">'+u.credit_minutes.toFixed(1)+
      ' min</td><td>'+(u.access_until>now
        ? '<span class="pill p-topup">until '+when(u.access_until)+'</span>'
        : '<span class="muted">expired</span>')+
      '</td><td class="muted">'+when(u.created)+'</td></tr>').join('')
      : '<tr><td colspan="4" class="muted">No accounts yet</td></tr>';
    $('licPending').innerHTML = (d.pending_licenses && d.pending_licenses.length)
      ? d.pending_licenses.map(x =>
        '<tr><td>'+esc(x.email)+'</td><td>'+(x.which==='voice'?'Voice':'Watermark')+
        '</td><td class="muted">'+when(x.paid_at)+
        '</td><td><button class="grant" data-email="'+esc(x.email)+'" data-which="'+esc(x.which||'watermark')+
        '" onclick="grantPending(this.dataset.email, this.dataset.which)">Grant</button></td></tr>').join('')
      : '<tr><td colspan="4" class="muted">Nobody waiting</td></tr>';
    $('tx').innerHTML = d.transactions.length ? d.transactions.map(x =>
      '<tr><td class="muted">'+when(x.created)+'</td><td>'+esc(x.email)+
      '</td><td><span class="pill p-'+esc(x.kind)+'">'+esc(x.kind)+
      (x.comped?' (free)':'')+'</span></td><td class="right">'+
      (x.kind==='subscription' ? (x.seconds/86400).toFixed(0)+' days'
                               : mins(x.seconds)+' min')+
      '</td><td class="muted">'+esc(x.detail)+'</td></tr>').join('')
      : '<tr><td colspan="5" class="muted">No activity yet</td></tr>';
    renderPricing(await post('pricing', {}));
  }catch(err){ out.className=''; out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}

async function go(action){
  const email = $('e').value.trim();
  if(!email){ out.innerHTML='<span class="red">Enter a customer email.</span>'; return; }
  out.textContent='Working…';
  try{
    let d, msg;
    if(action==='grant'){
      d = await post('grant', {email, minutes:$('m').value});
      msg = 'Granted '+d.granted_minutes+' min to '+d.email+
            ' — balance now '+d.credit_minutes+' minutes.';
    } else if(action==='subscription'){
      d = await post('subscription', {email, days:$('d').value});
      msg = 'Extended '+d.email+' by '+d.granted_days+' days — app access until '+
            when(d.access_until)+'.';
    } else {
      d = await post('balance', {email});
      msg = d.email+' has '+d.credit_minutes+' minutes ('+
            Math.round(d.credit_seconds)+' seconds).';
    }
    out.innerHTML = '<span class="green">'+esc(msg)+'</span>';
    load();
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}

async function saveInstaller(){
  out.textContent='Working…';
  try{
    const d = await post('settings', {installer_url:$('instUrl').value, installer_version:$('instVer').value});
    out.innerHTML = '<span class="green">'+(d.installer_url
      ? 'Download page now points to your installer.' : 'Download link cleared — page shows "coming soon".')+'</span>';
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}

async function saveCloudPause(){
  out.textContent='Working…';
  try{
    const d = await post('settings', {cloud_paused:$('cpaused').value==='1', cloud_paused_message:$('cpausedMsg').value,
      cloud_paused_bypass_emails:$('cpausedBypass').value});
    out.innerHTML = '<span class="green">'+(d.cloud_paused
      ? 'Cloud AI features are now PAUSED for every customer.' : 'Cloud AI features are running normally again.')+
      (d.cloud_paused_bypass_emails ? ' Bypassed: '+esc(d.cloud_paused_bypass_emails)+'.' : '')+'</span>';
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}

async function saveTrial(){
  out.textContent='Working…';
  try{
    const d = await post('settings', {trial_days:$('trial').value});
    out.innerHTML = '<span class="green">New signups now get a '+d.trial_days+
      '-day free trial.</span>';
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}

let currentCurrency = 'NGN';
const money = n => currentCurrency==='USD'
  ? '$'+Number(n).toFixed(2)
  : '₦'+Math.round(n).toLocaleString();
const MODE_LABELS = {video:'Lucy Video', restyle:'Lucy Restyle', cloud_voice:'Cloud Voice',
  rz_v2:'Realz Two V2 (Vidu S2)', rz_v3:'Realz Two V3 (Xmax X2.1)'};
function renderPricing(p){
  currentCurrency = p.currency;
  const active = document.activeElement;
  if(active!==$('curr'))   $('curr').value   = p.currency;
  if(active!==$('paycurr')) $('paycurr').value = p.pay_currency;
  if(active!==$('margin')) $('margin').value = p.margin;
  if(active!==$('rbuf'))   $('rbuf').value   = p.rate_buffer;
  if(active!==$('mrate'))  $('mrate').value  = p.manual_rate;
  $('rmode').value = p.rate_mode;
  $('manwrap').style.display = p.rate_mode==='manual' ? '' : 'none';
  $('bufwrap').style.display = p.rate_mode==='manual' ? 'none' : '';
  $('pstats').innerHTML =
    stat('$'+p.live_cost_usd_per_min, 'Live (fal) cost / min', 'red') +
    stat(money(p.live_rate), 'live $ rate', 'blue') +
    stat(money(p.effective_rate), 'rate used', 'gold') +
    stat(p.profit_pct+'%', 'your profit', 'green');
  $('pkgs').innerHTML = p.packages.map(k =>
    '<tr><td>'+k.minutes+' min</td><td class="right">'+money(k.charge)+
    '</td><td class="right muted">'+money(k.cost)+
    '</td><td class="right green">'+money(k.profit)+'</td></tr>').join('');
  const activeLic = document.activeElement;
  if(activeLic!==$('licUsd')) $('licUsd').value = p.license_usd;
  if(activeLic!==$('licMode')) $('licMode').value = p.license_mode;
  if(activeLic!==$('vlicUsd')) $('vlicUsd').value = p.voice_license_usd;
  const activeImg = document.activeElement;
  if(activeImg!==$('creditusd')) $('creditusd').value = p.credit_usd;
  $('imgcredits').textContent = p.image_credits;
  $('imgstats').innerHTML =
    stat('$'+p.image_cost_usd, 'Decart cost / image', 'red') +
    stat('$'+p.credit_usd, '1 credit', 'gold') +
    stat(p.image_credits+' credits', 'per image', 'blue') +
    stat(money(p.image_charge), 'customer pays', 'blue') +
    stat(p.image_profit_pct+'%', 'your profit', 'green');
  const activeVn = document.activeElement;
  if(activeVn!==$('vnchars'))   $('vnchars').value   = p.voicenote_chars_per_block;
  if(activeVn!==$('vncredits')) $('vncredits').value = p.voicenote_credits_per_block;
  $('vnstats').innerHTML =
    stat('$'+p.voicenote_cost_usd_per_block, 'fal cost / block', 'red') +
    stat(p.voicenote_credits_per_block+' credits', 'per block', 'gold') +
    stat(p.voicenote_chars_per_block+' chars', 'per block', 'blue') +
    stat(money(p.voicenote_charge_per_block), 'customer pays / block', 'blue') +
    stat(p.voicenote_profit_pct+'%', 'your profit', 'green');
  $('modeRows').innerHTML = ['rz_v2','rz_v3','video','restyle','cloud_voice'].map(m => {
    const d = p.modes[m], id = 'margin_'+m;
    return '<tr><td>'+MODE_LABELS[m]+'</td><td class="right muted">$'+d.cost_usd_per_sec+'</td>'+
      '<td class="right"><input id="'+id+'" type="number" min="1" max="10" step="0.05" '+
      'value="'+d.margin+'" style="width:70px"></td>'+
      '<td class="right">$'+d.sell_usd_per_sec+'/s</td>'+
      '<td class="right green">'+d.profit_pct+'%</td>'+
      // data-mode, not a quoted JS argument: this page lives in a Python
      // string, where an escaped quote collapses to a bare one -- that broke
      // the WHOLE panel script (every box showed "—"; found 2026-10-01).
      '<td><button class="grant" data-mode="'+m+'" onclick="saveModeMargin(this.dataset.mode)">Save</button></td></tr>';
  }).join('');
}
$('rmode').onchange = () => {
  $('manwrap').style.display = $('rmode').value==='manual' ? '' : 'none';
  $('bufwrap').style.display = $('rmode').value==='manual' ? 'none' : '';
};
async function savePricing(){
  out.textContent='Working…';
  try{
    const d = await post('pricing', {margin:$('margin').value, rate_buffer:$('rbuf').value,
      rate_mode:$('rmode').value, manual_rate:$('mrate').value||1650, currency:$('curr').value,
      pay_currency:$('paycurr').value});
    renderPricing(d);
    out.innerHTML = '<span class="green">Pricing saved — live for all customers. '+
      'Profit '+d.profit_pct+'%, rate used '+money(d.effective_rate)+'/$.</span>';
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}
async function saveImagePricing(){
  out.textContent='Working…';
  try{
    const d = await post('pricing', {credit_usd:$('creditusd').value});
    renderPricing(d);
    out.innerHTML = '<span class="green">Credit price saved — $'+d.credit_usd+
      '/credit ('+money(d.image_charge)+' per image), profit '+d.image_profit_pct+'%.</span>';
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}
async function saveLicense(){
  out.textContent='Working…';
  try{
    const d = await post('pricing', {license_usd:$('licUsd').value, license_mode:$('licMode').value,
      voice_license_usd:$('vlicUsd').value});
    renderPricing(d);
    out.innerHTML = '<span class="green">Licenses saved — watermark $'+d.license_usd+
      ', voice $'+d.voice_license_usd+' (one-time), '+d.license_mode+' mode.</span>';
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}
async function licenseAction(action){
  const email = $('licEmail').value.trim();
  if(!email){ out.innerHTML='<span class="red">Enter a customer email.</span>'; return; }
  out.textContent='Working…';
  try{
    const which = $('licWhich').value;
    const d = await post('license', {email, action, which});
    const name = which==='voice' ? 'voice license' : 'watermark license';
    out.innerHTML = '<span class="green">'+esc(email)+(d.licensed
      ? ' now has the '+name+'.' : ' had the '+name+' revoked.')+'</span>';
    load();
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}
function ssRender(d){
  const now = Date.now()/1000, active = d.users.filter(u => u.active).length;
  const rev = Object.keys(d.revenue||{}).map(c => c+' '+Math.round(d.revenue[c]).toLocaleString()).join(', ') || '0';
  $('ssStats').innerHTML = stat(d.users.length, 'accounts', 'blue') + stat(active, 'paid up', 'green') +
    stat(d.currency==='USD' ? '$'+d.price_usd : d.currency+' '+Math.round(d.price).toLocaleString(), 'per month', 'gold') +
    stat(rev, 'revenue', 'green') + stat(d.download_ready ? 'ready' : 'missing', 'download file', d.download_ready ? 'green' : 'red');
  const act = document.activeElement;
  if(act!==$('ssPrice')) $('ssPrice').value = d.price_usd;
  if(act!==$('ssTrial')) $('ssTrial').value = d.trial_days;
  $('ssUsers').innerHTML = d.users.length ? d.users.map(u =>
    '<tr><td>'+esc(u.email)+'</td><td>'+(u.paid_until>now
      ? '<span class="pill p-topup">until '+when(u.paid_until)+'</span>' : '<span class="muted">not paid</span>')+
    '</td><td class="muted">'+when(u.created)+'</td></tr>').join('')
    : '<tr><td colspan="3" class="muted">No SafeShare accounts yet</td></tr>';
}
async function ssLoad(){ try{ ssRender(await post('safeshare/overview', {})); }catch(err){} }
async function ssSave(){
  out.textContent='Working…';
  try{ const d = await post('safeshare/settings', {price_usd:$('ssPrice').value, trial_days:$('ssTrial').value});
    ssRender(d); out.innerHTML='<span class="green">SafeShare saved — $'+d.price_usd+'/month, '+d.trial_days+'-day trial.</span>';
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}
async function ssGrant(){
  const email = $('ssEmail').value.trim();
  if(!email){ out.innerHTML='<span class="red">Enter a SafeShare email.</span>'; return; }
  out.textContent='Working…';
  try{ const d = await post('safeshare/grant', {email, days:$('ssDays').value});
    out.innerHTML='<span class="green">'+esc(email)+' — SafeShare active for '+d.days_left+' days.</span>'; ssLoad();
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}
function grantPending(email, which){
  $('licEmail').value = email; $('licWhich').value = which || 'watermark'; licenseAction('grant');
}
async function saveVoiceNotePricing(){
  out.textContent='Working…';
  try{
    const d = await post('pricing', {voicenote_chars_per_block:$('vnchars').value,
      voicenote_credits_per_block:$('vncredits').value});
    renderPricing(d);
    out.innerHTML = '<span class="green">Voice Note pricing saved — '+
      d.voicenote_credits_per_block+' credits per '+d.voicenote_chars_per_block+
      ' characters ('+money(d.voicenote_charge_per_block)+'/block), profit '+
      d.voicenote_profit_pct+'%.</span>';
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}
async function saveModeMargin(mode){
  out.textContent='Working…';
  try{
    const extra = {}; extra['margin_'+mode] = $('margin_'+mode).value;
    const d = await post('pricing', extra);
    renderPricing(d);
    const md = d.modes[mode];
    out.innerHTML = '<span class="green">'+MODE_LABELS[mode]+' saved — $'+md.sell_usd_per_sec+
      '/sec, profit '+md.profit_pct+'%.</span>';
  }catch(err){ out.innerHTML='<span class="red">'+esc(err.message)+'</span>'; }
}
load();
</script></body></html>"""


@router.get("/panel", response_class=HTMLResponse)
def panel() -> HTMLResponse:
    """The owner's control panel (the key is entered in-browser, never stored here)."""
    return HTMLResponse(PANEL)
