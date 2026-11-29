"""Server-side payments (Flutterwave) — credit lands on the user's account here.

The secret key is server-side (env FLW_SECRET). A purchase is only credited after
we VERIFY it with Flutterwave and the amount matches the package (tamper-proof),
and crediting is idempotent by tx_ref so a repeated webhook/callback can't
double-credit.
"""
from __future__ import annotations

import json
import os
import urllib.request
import uuid

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import HTMLResponse
from pydantic import BaseModel

from app import db
from app.deps import current_user
from app.pricing import (PACKAGES, charge_amount, credits_available, currency,
                         license_charge_amount, license_mode, license_pay_amount,
                         license_usd, pay_charge_amount, pay_currency,
                         sub_charge_amount, sub_pay_amount, usd_price,
                         voice_license_charge_amount, voice_license_pay_amount,
                         voice_license_usd)

router = APIRouter(prefix="/pay", tags=["pay"])

WATERMARK_BONUS_SECONDS = 180.0   # 3 wallet-minutes (V1 rate; lasts longer on V2/V3)
FLW_BASE = "https://api.flutterwave.com/v3"
FLW_SECRET = os.environ.get("FLW_SECRET", "").strip()
# Where Flutterwave redirects after payment (this server's public URL).
PUBLIC_URL = os.environ.get("APEXCAM_PUBLIC_URL", "http://127.0.0.1:8900")


def _flw(method: str, path: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        f"{FLW_BASE}{path}", data=data, method=method,
        headers={"Authorization": f"Bearer {FLW_SECRET}", "Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=25))


@router.get("/packages")
def packages() -> list[dict]:
    # `credits` shows the SAME balance the customer is actually buying, just
    # in the other unit — so someone who thinks in Image/Voice-Note credits
    # can see what a minutes package is worth without doing the math
    # themselves (owner request, 2026-09-16).
    # Realz Two: dollar packages; `minutes` = wallet minutes incl. bonus (what
    # /pay/start takes), `bonus` = free extra share. The app turns the wallet
    # into "≈ minutes on V1/V2/V3" with /studio/pricing's per-engine rates.
    from app.pricing import package_list
    return [{"minutes": p["minutes"], "usd": usd_price(p["minutes"]), "charge": charge_amount(p["minutes"]),
             "currency": currency(), "credits": credits_available(p["minutes"] * 60.0),
             "bonus": p["bonus"],
             # What Flutterwave actually charges (NGN by default) — shown under the $ price.
             "pay_charge": pay_charge_amount(p["minutes"]), "pay_currency": pay_currency()}
            for p in package_list()]


class Buy(BaseModel):
    minutes: float


@router.post("/start")
def start(b: Buy, uid: int = Depends(current_user)) -> dict:
    """Create a checkout for the signed-in user. The user + seconds ride in meta,
    so the callback credits the right account."""
    if not FLW_SECRET:
        raise HTTPException(503, "Payments not configured")
    u = db.get_user(uid)
    tx_ref = f"apex-{uid}-{uuid.uuid4().hex[:12]}"
    # The customer SEES charge_amount()/currency() (e.g. USD) on the packages
    # page, but the actual Flutterwave charge always goes out in
    # pay_charge_amount()/pay_currency() -- see pay_currency()'s docstring:
    # a USD Flutterwave checkout drops to card-only, losing bank
    # transfer/USSD for customers who pay that way.
    quoted = pay_charge_amount(b.minutes)     # lock the price NOW (rate may drift later)
    body = {
        "tx_ref": tx_ref,
        "amount": quoted,
        "currency": pay_currency(),
        "redirect_url": f"{PUBLIC_URL}/pay/callback",
        "customer": {"email": u["email"]},
        "customizations": {"title": "Realz Two credit",
                           "description": f"{b.minutes} minutes"},
        # `charge` freezes the quoted price into the payment so verification checks
        # against what the customer was actually shown — immune to the live rate
        # refreshing between start and completion.
        "meta": {"user_id": uid, "seconds": float(b.minutes) * 60.0, "charge": quoted},
    }
    resp = _flw("POST", "/payments", body)
    if resp.get("status") != "success":
        raise HTTPException(502, "Could not start payment")
    return {"link": resp["data"]["link"], "tx_ref": tx_ref}


@router.get("/license/pricing")
def license_pricing(uid: int = Depends(current_user)) -> dict:
    return {"usd": license_usd(), "charge": license_charge_amount(), "currency": currency(),
            "mode": license_mode(), "licensed": db.is_licensed(uid)}


@router.post("/license/start")
def license_start(uid: int = Depends(current_user)) -> dict:
    """One-time $10 checkout that removes the watermark from Lucy Realtime and
    local face swap. Same currency()/pay_currency() split as every other
    payment here (display vs what Flutterwave is actually charged)."""
    if not FLW_SECRET:
        raise HTTPException(503, "Payments not configured")
    if db.is_licensed(uid):
        raise HTTPException(400, "Already licensed")
    u = db.get_user(uid)
    tx_ref = f"apexlic-{uid}-{uuid.uuid4().hex[:12]}"
    quoted = license_pay_amount()
    body = {
        "tx_ref": tx_ref,
        "amount": quoted,
        "currency": pay_currency(),
        "redirect_url": f"{PUBLIC_URL}/pay/callback",
        "customer": {"email": u["email"]},
        "customizations": {"title": "Realz Two watermark license",
                           "description": "One-time: removes the AI-generated watermark"},
        "meta": {"user_id": uid, "license": True, "charge": quoted},
    }
    resp = _flw("POST", "/payments", body)
    if resp.get("status") != "success":
        raise HTTPException(502, "Could not start payment")
    return {"link": resp["data"]["link"], "tx_ref": tx_ref}


@router.get("/voice-license/pricing")
def voice_license_pricing(uid: int = Depends(current_user)) -> dict:
    return {"usd": voice_license_usd(), "charge": voice_license_charge_amount(),
            "currency": currency(), "mode": license_mode(),
            "licensed": db.is_voice_licensed(uid)}


@router.post("/voice-license/start")
def voice_license_start(uid: int = Depends(current_user)) -> dict:
    """One-time checkout (owner set $5) that unlocks Voice Note."""
    if not FLW_SECRET:
        raise HTTPException(503, "Payments not configured")
    if db.is_voice_licensed(uid):
        raise HTTPException(400, "Voice Note is already unlocked")
    u = db.get_user(uid)
    tx_ref = f"apexvlic-{uid}-{uuid.uuid4().hex[:12]}"
    quoted = voice_license_pay_amount()
    body = {
        "tx_ref": tx_ref,
        "amount": quoted,
        "currency": pay_currency(),
        "redirect_url": f"{PUBLIC_URL}/pay/callback",
        "customer": {"email": u["email"]},
        "customizations": {"title": "Apex Voice license",
                           "description": "One-time: unlocks Voice Note (voice clone)"},
        "meta": {"user_id": uid, "voice_license": True, "charge": quoted},
    }
    resp = _flw("POST", "/payments", body)
    if resp.get("status") != "success":
        raise HTTPException(502, "Could not start payment")
    return {"link": resp["data"]["link"], "tx_ref": tx_ref}


def _apply(transaction_id: str) -> bool:
    """Verify a transaction and credit the user. Idempotent. Returns True if it
    resulted in (or already was) a successful, correctly-priced payment."""
    resp = _flw("GET", f"/transactions/{transaction_id}/verify")
    d = resp.get("data", {}) if resp.get("status") == "success" else {}
    if d.get("status") != "successful":
        return False
    meta = d.get("meta") or {}
    # SafeShare (owner's 2nd product) shares this Flutterwave account + webhook;
    # its payments are kept entirely in its own tables (app/safeshare.py).
    if meta.get("app") == "safeshare":
        from app import safeshare
        return safeshare.apply_verified(d)
    uid = int(meta.get("user_id", 0))
    # Flutterwave was charged in pay_currency() (see /start), not the
    # DISPLAY currency() -- verify against what was actually sent.
    if uid <= 0 or d.get("currency") != pay_currency():
        return False
    tx_ref = d.get("tx_ref", transaction_id)
    amount = float(d.get("amount", 0))

    # Three kinds of payment share this callback, told apart by the meta:
    #   sub_days -> a local-app subscription (extend access)
    #   license  -> one-time watermark removal
    #   seconds  -> a Pro credit top-up (add wallet seconds)
    sub_days = float(meta.get("sub_days", 0) or 0)
    if sub_days > 0:
        # Must match the price quoted at checkout (meta.charge, set by our server);
        # older checkouts without it fall back to the current price.
        expected = float(meta.get("charge", 0) or 0) or sub_pay_amount()
        if abs(amount - expected) > 1.0:   # amount must match the plan
            return False
        db.extend_subscription(uid, sub_days, tx_ref=tx_ref, detail="subscription")
        return True

    if meta.get("voice_license"):
        expected = float(meta.get("charge", 0)) or voice_license_pay_amount()
        if abs(amount - expected) > max(1.0, expected * 0.02):
            return False
        db.record_voice_license_payment(uid, tx_ref, detail="voice license")   # idempotent
        if license_mode() == "auto":
            db.set_voice_license(uid, True)
        return True

    if meta.get("license"):
        expected = float(meta.get("charge", 0)) or license_pay_amount()
        if abs(amount - expected) > max(1.0, expected * 0.02):
            return False
        db.record_license_payment(uid, tx_ref, detail="watermark license")   # idempotent
        # Owner (2026-11-29): a thank-you of 3 free minutes with every watermark
        # payment. Own tx_ref suffix keeps it idempotent (a repeated webhook can't
        # double-credit) and separate from the license record.
        db.topup(uid, WATERMARK_BONUS_SECONDS, tx_ref=f"{tx_ref}-bonus",
                 detail="watermark bonus: 3 free minutes")
        if license_mode() == "auto":
            db.set_license(uid, True)
        return True

    seconds = float(meta.get("seconds", 0))
    minutes = seconds / 60.0
    # Validate against the price QUOTED at checkout (frozen in meta), so a live-rate
    # refresh between start and completion can never reject a real payment. Older
    # payments (no frozen price) fall back to recomputing. Tolerance is small but
    # scales a touch with size to absorb rounding.
    expected = float(meta.get("charge", 0)) or pay_charge_amount(minutes)
    if seconds <= 0 or abs(amount - expected) > max(1.0, expected * 0.02):
        return False
    db.topup(uid, seconds, tx_ref=tx_ref, detail=f"{minutes:g} min")   # idempotent
    return True


@router.get("/callback")
def callback(status: str = "", tx_ref: str = "", transaction_id: str = "") -> HTMLResponse:
    ok = False
    if status in ("successful", "completed") and transaction_id:
        try:
            ok = _apply(transaction_id)
        except Exception:
            ok = False
    msg = ("<h1 style='color:#f4d06f'>Payment successful ✓</h1><p>Your credit has been "
           "added. Return to Realz Two Cam.</p>") if ok else \
          ("<h1 style='color:#e66'>Payment not completed</h1><p>No credit added.</p>")
    return HTMLResponse(
        f"<html><body style='font-family:sans-serif;background:#14152b;color:#f0ead9;"
        f"text-align:center;padding:60px'>{msg}</body></html>")


@router.post("/webhook")
async def webhook(payload: dict) -> dict:
    """Flutterwave server-to-server confirmation (more reliable than the redirect).
    Verify the event's transaction and credit — idempotent."""
    data = payload.get("data", payload)
    tid = data.get("id") or data.get("transaction_id")
    if tid:
        try:
            _apply(str(tid))
        except Exception:
            pass
    return {"received": True}
