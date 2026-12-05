"""Apex Cam cloud — pricing. DYNAMIC: prices follow the live USD->NGN rate and
per-model margins, all editable in the admin panel (no redeploy).

Money model
-----------
The wallet holds "live seconds" — ONE ledger, shared by every model. Each
model (live, video, restyle, image) has its OWN cost floor and its OWN
tunable margin, priced independently: sell = cost x that model's margin. A
non-live model converts into wallet-seconds at whatever its own dollar price
is worth against live's CURRENT price (mode_rate()) — so the ledger stays
internally consistent even as any one model's margin is retuned without
touching the others.

  live     $0.02/s  ($1.20/min)  <- fal's cost for realtime Lucy, reconfirmed
                                     2026-09-18 on fal's own pricing page
  video    $0.04/s     (Decart)
  restyle  $0.01/s     (Decart)
  image    $0.08/image (fal Nano Banana 2 at 1K — see IMAGE_COST_USD)

  sell price (per mode) = cost x that mode's margin
  effective rate         = live_rate x buffer   (buffer default 1.18, covers street gap)
  charge (NGN)            = sell_usd x effective_rate

Every knob (each mode's margin, the credit price, the rate buffer, rate mode,
manual rate) is a DB setting the owner edits in /admin/panel; the env vars
below are only the first-run fallback.
"""
from __future__ import annotations

import json
import os
import threading
import time
import urllib.request

from app import db

# --- Our cost to run each mode (USD) — the floor we can never sell under -----
# "live" (realtime) runs on fal now; video/restyle are still direct Decart,
# untouched by the fal migration. cloud_voice = Modal's real L4 GPU price,
# $0.000222/sec, confirmed on Modal's own pricing page — NOT guessed.
# "live" reconfirmed 2026-09-18 directly on fal's decart/lucy-2-5/realtime
# page: $0.02/s ($1.20/min), down from $0.04/s -- fal moved their own price,
# this isn't a correction of an earlier mistake here.
COST_USD_PER_SEC = {"live": 0.02, "video": 0.04, "restyle": 0.01, "cloud_voice": 0.000222,
                    # Realz Two Server V2 = Vidu S2-Editing: 1 credit/s, Global pack
                    # $20 / 4,000 credits = $0.005/s (owner, 2026-11-28; a $9.90 Black
                    # Friday pack exists — priced on the NORMAL cost on purpose).
                    # V3 = Xmax X2.1 ($0.0016–0.0017/s). V1 = "live" (Lucy).
                    # Verified 2026-12-05 on the owner's Vidu console: Live = exactly 1 credit
                    # per second (163 s = 163 credits), 2,000 credits = $10 -> $0.005/s.
                    # (The 2026-12-02 "$0.01/s" list price was double the real cost.)
                    "rz_v2": 0.005, "rz_v3": 0.0017}
COST_LIVE_PER_MIN = COST_USD_PER_SEC["live"] * 60.0        # $1.20/min

# Lucy Image — the ACTIVE provider's real cost, flat per image, not per
# second. fal's Nano Banana 2 at 1K is $0.08/image (confirmed on fal's
# pricing page) — update this if routes/studio.py's IMAGE_PROVIDER ever
# changes, so the admin panel's profit math stays honest.
IMAGE_COST_USD = 0.08

# Voice Notes — clone a voice from a sample, type a message, get it spoken in
# that voice. Priced per-character rather than flat like Lucy Image, since
# cost scales with message length, not a fixed unit. Owner decision
# (2026-09-16): charge 4 credits per 250-character block, not 1 — raw cost
# per block was $0.0125 on F5-TTS ($0.05/1000 chars), so 4 credits ($0.20 at
# the default credit price) was a 16x margin / ~93.75% profit per block, not
# the 4x/75% every other mode uses. Every block costs the same 4 credits
# (not just the first), so the margin stays consistent whether the message
# is short or long.
#
# SWITCHED TO ELEVENLABS 2026-09-18 (see fal_voice_note.py's module
# docstring for the full reasoning/caveats) — the real per-block cost on
# ElevenLabs hasn't been confirmed yet (no fal credit available to test),
# so this $0.05/1000-char figure is STILL THE OLD F5-TTS NUMBER, left as
# the working assumption for now. Re-check this against a real generation's
# actual fal cost as soon as credit is available, and adjust if it's wrong
# — the margin math above depends on it being roughly accurate.
VOICENOTE_COST_USD_PER_1K_CHARS = 0.05
DEFAULT_VOICENOTE_CHARS_PER_CREDIT = 250     # block size (fallback; owner-tunable below)
DEFAULT_VOICENOTE_CREDITS_PER_BLOCK = 4      # credits charged per block (fallback; owner-tunable below)

# Video/restyle USED to sell at a fixed RATIO of live's price (2x, 0.667x) —
# meaning retuning live's margin silently moved both with it, and there was
# no way to price one independently. Each now has its own margin
# (mode_margin()), defaulting to whatever preserves TODAY's actual sell price
# at live's current 1.63x margin, so this change doesn't silently cut or hike
# anyone's price on deploy — from here, the owner can move either
# independently in the panel. cloud_voice's 4.0 default is a fresh choice
# (new feature, no prior price to preserve) landing on ~$0.05/min at launch
# — cheap enough to encourage trying it, ~4x margin like the others, and
# instantly adjustable in the panel like everything else here.
DEFAULT_MODE_MARGIN = {"video": 3.26, "restyle": 4.35, "cloud_voice": 4.0,
                       # Same 2.5x as Lucy until the owner sets market prices (admin panel).
                       # V2 3.0303 on the real $0.005/s cost = $10 per 11 min: 10 min + 1 free
                       # minute that covers connecting time (owner, 2026-12-05).
                       # V3 6.2389 on $0.0017/s = $7 per 11 min (10 + 1 free; owner 2026-12-05).
                       "rz_v2": 3.0303, "rz_v3": 6.2389}

# Minute packages the app sells (wallet minutes). Owner decision (2026-09-16,
# revised same day): trimmed from a long list [1,5,10,20,30,60,120,300,600]
# down to just two — simpler for a customer to choose from. Drives BOTH the
# desktop app's Credits tab and the mobile Voice Note page's "Buy credit"
# card (both read /pay/packages), so this one list is the single source of
# truth for either.
PACKAGES = [1, 5]   # legacy minute packages (pre-Realz Two) — kept only for old apps' requests

# Realz Two (owner, 2026-11-28): five DOLLAR packages instead of minutes, because
# each cloud engine burns the wallet at its own speed. (usd price, bonus share).
# Bonuses kept small: V1 (Lucy) only earns ~20%, a big bonus would lose money on it.
PACKAGES_USD = [(10.0, 0.0), (20.0, 0.0), (30.0, 0.0), (50.0, 0.05), (100.0, 0.10)]


def test_package() -> dict | None:
    """Owner's TEMPORARY package (2026-12-04): a fixed naira price for fixed wallet
    minutes, until a deadline. Off unless the admin sets it (POST /admin/test-package)."""
    try:
        ngn = _sf("test_pkg_ngn", 0.0)
        mins = _sf("test_pkg_minutes", 0.0)
        until = _sf("test_pkg_until", 0.0)
    except Exception:
        return None
    if ngn <= 0 or mins <= 0 or time.time() > until:
        return None
    rate = effective_rate()
    return {"usd": round(ngn / rate, 2) if rate > 0 else 0.0, "bonus": 0.0, "minutes": mins, "ngn": ngn}


def _test_ngn(minutes: float) -> float | None:
    """Exact naira price when these minutes are the temporary package."""
    t = test_package()
    return t["ngn"] if t and abs(t["minutes"] - minutes) < 0.01 else None


def package_list() -> list[dict]:
    """Each package as wallet minutes (V1-equivalent, bonus included) + its exact price."""
    per_min = sell_usd_per_min()
    out = []
    for usd, bonus in PACKAGES_USD:
        out.append({"usd": usd, "bonus": bonus,
                    "minutes": round(usd / per_min * (1 + bonus), 4) if per_min > 0 else 0.0})
    t = test_package()
    if t:
        out.append({"usd": t["usd"], "bonus": 0.0, "minutes": t["minutes"]})   # listed last
    return out


def package_minutes() -> list[float]:
    return [p["minutes"] for p in package_list()]


def _package_usd(minutes: float) -> float | None:
    """The exact price of the package with these wallet minutes (bonus is free)."""
    for p in package_list():
        if abs(p["minutes"] - minutes) < 0.01:
            return p["usd"]
    return None

# Owner decision (2026-09-16): show/charge in USD, not NGN. This is now a
# live DB setting (currency(), below), not a fixed constant — changeable
# from the admin panel without a redeploy, same as every other pricing knob
# here. IMPORTANT real-world caveat this code can't verify on its own: the
# actual charge amount is sent to Flutterwave as this currency — switching
# to "USD" only works for real payments if the Flutterwave merchant account
# is actually enabled for USD settlement. That's an account-level setting
# on Flutterwave's side, not something this app controls.
DEFAULT_CURRENCY = os.environ.get("APEXCAM_PAY_CURRENCY", "NGN")


def currency() -> str:
    """DISPLAY currency -- what the customer SEES a price labeled in
    (packages list, admin panel, pricing snapshot). Independent of
    pay_currency() below."""
    return (db.get_setting("currency", DEFAULT_CURRENCY) or DEFAULT_CURRENCY).upper()


# Owner discovery (2026-09-17): a USD-denominated Flutterwave checkout drops
# to card-only -- bank transfer, USSD, and other local rails are NGN-only and
# Flutterwave hides them the moment the currency isn't NGN. Most Nigerian
# customers pay by transfer, not a dollar-capable card, so charging in USD
# for real (even while DISPLAYING dollars) would quietly cost conversions.
# Fix: keep the customer-facing price in USD (currency(), above) but always
# send the actual Flutterwave charge in this currency instead -- decoupled
# so the owner can flip it independently if Flutterwave's local-rail-on-USD
# limitation ever changes. Defaults to NGN (every payment method available).
DEFAULT_PAY_CURRENCY = os.environ.get("APEXCAM_FLW_CURRENCY", "NGN")


def pay_currency() -> str:
    """The currency ACTUALLY sent to Flutterwave for real charges -- may
    differ from currency() (what's merely displayed to the customer)."""
    return (db.get_setting("pay_currency", DEFAULT_PAY_CURRENCY) or DEFAULT_PAY_CURRENCY).upper()

# --- owner-tunable knobs (fallback defaults; live values live in db.settings) -
DEFAULT_MARGIN = float(os.environ.get("APEXCAM_MARGIN", "1.25"))       # sell = cost x margin
# Credits — the customer-facing unit for one-off spends (Lucy Image today,
# more later). A flat $ price, NOT a multiple of the live per-minute margin,
# so retuning live pricing never silently changes what a credit costs. The
# owner tunes this separately in the panel; it can't be set below our cost.
DEFAULT_CREDIT_USD = float(os.environ.get("APEXCAM_CREDIT_USD", "0.05"))
IMAGE_CREDITS = 10   # one Lucy Image generation = 10 credits ($0.50 at the default price)
DEFAULT_BUFFER = float(os.environ.get("APEXCAM_RATE_BUFFER", "1.18"))  # cushion on live rate
FALLBACK_RATE = float(os.environ.get("APEXCAM_NGN_PER_USD", "1600"))   # if no live rate yet
RATE_TTL = 6 * 3600.0                 # refresh the live rate at most every 6h


def _sf(key: str, default: float) -> float:
    try:
        v = db.get_setting(key, "")
        return float(v) if v else default
    except Exception:
        return default


def margin() -> float:
    return max(1.0, _sf("pricing_margin", DEFAULT_MARGIN))    # never below cost


def mode_margin(mode: str) -> float:
    """Video/restyle's OWN margin — independent of live's, unlike the old
    fixed-ratio system. "live" routes to margin() so callers don't need to
    special-case it."""
    if mode == "live":
        return margin()
    return max(1.0, _sf(f"margin_{mode}", DEFAULT_MODE_MARGIN.get(mode, 1.25)))


def mode_sell_usd_per_sec(mode: str) -> float:
    """What we sell one second of `mode` for, in USD."""
    return round(COST_USD_PER_SEC[mode] * mode_margin(mode), 4)


def mode_rate(mode: str) -> float:
    """Wallet-seconds (live-equivalent) burned per real second of `mode` — the
    wallet is ONE ledger in live-seconds, so a mode priced differently from
    live converts into however many live-seconds its OWN dollar price is
    worth right now. Replaces the old static MODE_RATE dict: this recomputes
    live from each mode's own tunable margin instead of a fixed ratio."""
    if mode == "live":
        return 1.0
    live_per_sec = mode_sell_usd_per_sec("live")
    return round(mode_sell_usd_per_sec(mode) / live_per_sec, 4) if live_per_sec > 0 else 0.0


def credit_usd() -> float:
    # Floor is cost PER CREDIT (an image costs IMAGE_CREDITS of them), not the
    # whole image's cost — bugged as the latter until caught: once the real
    # provider cost rose above the $0.05 default credit price, that wrongly
    # clamped every credit up to the FULL image cost instead of its 1/10 share.
    floor = IMAGE_COST_USD / IMAGE_CREDITS if IMAGE_CREDITS else IMAGE_COST_USD
    return max(floor, _sf("credit_usd", DEFAULT_CREDIT_USD))


def credits_available(credit_seconds: float) -> int:
    """How many Image/Voice-Note credits a wallet-seconds balance is worth,
    at the CURRENT credit price — floored, so it never overstates what a
    customer can actually afford (matches how /me shows "minutes" as the
    per-second view of the exact same one balance; this is the per-credit
    view of it, not a second balance)."""
    per_sec = sell_usd_per_min() / 60.0
    if per_sec <= 0:
        return 0
    usd = max(0.0, credit_seconds) * per_sec
    c = credit_usd()
    return int(usd / c) if c > 0 else 0


def rate_buffer() -> float:
    return max(1.0, _sf("rate_buffer", DEFAULT_BUFFER))


def rate_mode() -> str:
    return db.get_setting("rate_mode", "auto") or "auto"


def manual_rate() -> float:
    return _sf("manual_rate", FALLBACK_RATE)


# --- live USD->NGN, cached in the DB, refreshed in the background ------------
_rate_lock = threading.Lock()


def _fetch_live_rate() -> float | None:
    try:
        req = urllib.request.Request("https://open.er-api.com/v6/latest/USD",
                                     headers={"User-Agent": "apexcam"})
        d = json.load(urllib.request.urlopen(req, timeout=8))
        r = float(d["rates"]["NGN"])
        return r if 500 < r < 5000 else None      # sanity guard
    except Exception:
        return None


def _refresh_live_rate() -> None:
    if not _rate_lock.acquire(blocking=False):
        return
    try:
        r = _fetch_live_rate()
        if r:
            db.set_setting("live_rate", str(round(r, 2)))
            db.set_setting("live_rate_at", str(time.time()))
    finally:
        _rate_lock.release()


def live_rate() -> float:
    """Last-known live USD->NGN, refreshed at most every 6h in the BACKGROUND so no
    request ever blocks on the network. Falls back to the env default until the
    first fetch lands."""
    cached = _sf("live_rate", 0.0)
    if time.time() - _sf("live_rate_at", 0.0) > RATE_TTL:
        threading.Thread(target=_refresh_live_rate, daemon=True).start()
    return cached or FALLBACK_RATE


def effective_rate() -> float:
    """The NGN-per-USD actually used to price packages."""
    if rate_mode() == "manual":
        return manual_rate()
    return live_rate() * rate_buffer()


# --- prices ------------------------------------------------------------------
def sell_usd_per_min() -> float:
    return COST_LIVE_PER_MIN * margin()


def usd_price(minutes: float) -> float:
    """Display price in USD (what we sell the minutes for). A Realz Two package is
    sold at its own round price (its bonus minutes are free)."""
    pkg = _package_usd(minutes)
    if pkg is not None:
        return pkg
    return round(minutes * sell_usd_per_min(), 2)


def charge_amount(minutes: float) -> float:
    """DISPLAY price, in currency(). NGN tracks the live dollar; USD is the raw sell."""
    ngn = _test_ngn(minutes)
    if ngn is not None and currency() == "NGN":
        return ngn
    usd = usd_price(minutes)
    return float(round(usd * effective_rate())) if currency() == "NGN" else usd


def pay_charge_amount(minutes: float) -> float:
    """What's ACTUALLY sent to Flutterwave, in pay_currency() -- see pay_currency()."""
    ngn = _test_ngn(minutes)
    if ngn is not None and pay_currency() == "NGN":
        return ngn                                    # the temporary package: exact naira price
    usd = usd_price(minutes)
    return float(round(usd * effective_rate())) if pay_currency() == "NGN" else usd


# --- Lucy Image (flat per-image charge, priced in credits) -------------------
def image_sell_usd() -> float:
    """What we sell one 720p image edit for, in USD — IMAGE_CREDITS x one credit."""
    return round(credit_usd() * IMAGE_CREDITS, 4)


def image_charge_amount() -> float:
    """What we charge for one image, in currency()."""
    usd = image_sell_usd()
    return float(round(usd * effective_rate())) if currency() == "NGN" else usd


def image_cost_wallet_seconds() -> float:
    """The wallet is one ledger, denominated in live-equivalent seconds — an
    image is billed by converting its USD sell price into however many
    live-seconds that same money buys AT THE CURRENT live rate, not a fixed
    number. So the ledger stays internally consistent (a customer's minutes
    balance always means the same thing) even as either price is retuned in
    the admin panel independently."""
    per_sec = sell_usd_per_min() / 60.0
    return round(image_sell_usd() / per_sec, 2) if per_sec > 0 else 0.0


# --- Voice Notes (priced per character, charged in credits) ------------------
def voicenote_chars_per_block() -> int:
    return max(1, int(_sf("voicenote_chars_per_block", DEFAULT_VOICENOTE_CHARS_PER_CREDIT)))


def voicenote_credits_per_block() -> int:
    return max(1, int(_sf("voicenote_credits_per_block", DEFAULT_VOICENOTE_CREDITS_PER_BLOCK)))


def voicenote_credits(char_count: int) -> int:
    """Credits for a message of this length — rounds UP to a whole block, so
    a 1-character message still costs a full block's credits (never zero),
    and every block (not just the first) costs voicenote_credits_per_block()."""
    import math
    blocks = max(1, math.ceil(max(0, char_count) / voicenote_chars_per_block()))
    return blocks * voicenote_credits_per_block()


def voicenote_sell_usd(char_count: int) -> float:
    return round(credit_usd() * voicenote_credits(char_count), 4)


def voicenote_charge_amount(char_count: int) -> float:
    usd = voicenote_sell_usd(char_count)
    return float(round(usd * effective_rate())) if currency() == "NGN" else usd


def voicenote_cost_wallet_seconds(char_count: int) -> float:
    """Same live-seconds conversion as image_cost_wallet_seconds() — keeps
    the one shared wallet ledger internally consistent."""
    per_sec = sell_usd_per_min() / 60.0
    return round(voicenote_sell_usd(char_count) / per_sec, 2) if per_sec > 0 else 0.0


# --- Watermark license (one-time, gates Lucy Realtime + local face swap) -----
# Owner decision (2026-09-22): both Lucy Realtime and local face swap output
# get a burned-in "AI-GENERATED" watermark unless the account has this
# license -- a one-time $10 purchase (not per-minute, not recurring), same
# currency() / pay_currency() split as every other price here so it still
# charges through Flutterwave in NGN by default (keeps bank transfer/USSD
# available) while DISPLAYING in whatever currency() is set to.
DEFAULT_LICENSE_USD = float(os.environ.get("APEXCAM_LICENSE_USD", "10"))


def license_usd() -> float:
    return max(0.0, _sf("license_usd", DEFAULT_LICENSE_USD))


def license_charge_amount() -> float:
    """DISPLAY price, in currency()."""
    usd = license_usd()
    return float(round(usd * effective_rate())) if currency() == "NGN" else usd


def license_pay_amount() -> float:
    """What's ACTUALLY sent to Flutterwave, in pay_currency()."""
    usd = license_usd()
    return float(round(usd * effective_rate())) if pay_currency() == "NGN" else usd


def license_mode() -> str:
    """'auto' -> the watermark is removed the instant payment clears.
    'manual' (default, safer) -> payment is recorded but the owner must
    personally grant it from the admin panel's pending-licenses list."""
    m = (db.get_setting("license_mode", "manual") or "manual").lower()
    return m if m in ("auto", "manual") else "manual"


# --- Voice license (one-time, unlocks Voice Note / ElevenLabs voice clone) ---
# Owner decision (2026-10-06): a one-time $5 to unlock Voice Note; per-message
# credits are still charged on top. Shares license_mode() (one auto/manual
# switch for both licenses) and the same display/pay currency split.
DEFAULT_VOICE_LICENSE_USD = float(os.environ.get("APEXCAM_VOICE_LICENSE_USD", "5"))


def voice_license_usd() -> float:
    return max(0.0, _sf("voice_license_usd", DEFAULT_VOICE_LICENSE_USD))


def voice_license_charge_amount() -> float:
    usd = voice_license_usd()
    return float(round(usd * effective_rate())) if currency() == "NGN" else usd


def voice_license_pay_amount() -> float:
    usd = voice_license_usd()
    return float(round(usd * effective_rate())) if pay_currency() == "NGN" else usd


# --- Local-app subscription (flat price, separate from the Pro wallet) -------
# Owner sets the price in the admin panel (setting "sub_ngn"); that wins over the
# Render env APEXCAM_SUB_NGN, which is only the fallback (owner: N10,000, 2026-11-29).
_SUB_NGN_ENV = float(os.environ.get("APEXCAM_SUB_NGN", "10000"))


def sub_monthly_ngn() -> float:
    try:
        v = float(db.get_setting("sub_ngn", "") or 0)
    except ValueError:
        v = 0.0
    return v if v > 0 else _SUB_NGN_ENV

SUB_DAYS = int(os.environ.get("APEXCAM_SUB_DAYS", "30"))
TRIAL_DAYS = float(os.environ.get("APEXCAM_TRIAL_DAYS", "1"))


def sub_charge_amount() -> float:
    """DISPLAY price, in currency()."""
    n = sub_monthly_ngn()
    return n if currency() == "NGN" else round(n / effective_rate(), 2)


def sub_pay_amount() -> float:
    """What's ACTUALLY sent to Flutterwave, in pay_currency()."""
    n = sub_monthly_ngn()
    return n if pay_currency() == "NGN" else round(n / effective_rate(), 2)


def sub_usd() -> float:
    return round(sub_monthly_ngn() / effective_rate(), 2)


# --- cloud maintenance pause (owner kill switch for the fal-backed features) -
# Owner decision (2026-09-22): a fal.ai account-side restriction (still
# blocking realtime video after an otherwise-successful top-up -- confirmed
# not to be a code regression) means every GO LIVE / Image / Voice Note
# attempt was burning real fal cost for nothing. This is an admin-panel
# on/off switch + editable message the owner controls directly, no redeploy,
# so it can be lifted the instant fal's side is actually fixed -- NOT a fixed
# timer, since nobody knows exactly when that will be.
DEFAULT_MAINTENANCE_MESSAGE = (
    "Your device is pending verification. Please wait up to 3 days while our "
    "system verifies your computer before you can use Apex Cam's live cloud "
    "features. You can still browse the app in the meantime."
)


def cloud_paused() -> bool:
    return (db.get_setting("cloud_paused", "0") or "0") == "1"


def cloud_paused_message() -> str:
    return db.get_setting("cloud_paused_message", DEFAULT_MAINTENANCE_MESSAGE) or DEFAULT_MAINTENANCE_MESSAGE


def cloud_paused_bypass_emails() -> set[str]:
    """Accounts let through even while paused -- so the owner can test a fix
    live on their own account without reopening the block to every customer.
    Comma-separated emails, admin-panel editable."""
    raw = db.get_setting("cloud_paused_bypass_emails", "") or ""
    return {e.strip().lower() for e in raw.split(",") if e.strip()}


# --- reporting for the owner panel ------------------------------------------
def pricing_snapshot() -> dict:
    """Everything the pricing card shows: cost, live rate, effective rate, margin,
    and a per-package preview with the profit on each."""
    eff = effective_rate()
    cost_min = COST_LIVE_PER_MIN
    return {
        "currency": currency(),
        "pay_currency": pay_currency(),
        "live_cost_usd_per_min": round(cost_min, 2),   # fal's cost for realtime Lucy
        "live_rate": round(live_rate(), 2),
        "rate_mode": rate_mode(),
        "rate_buffer": round(rate_buffer(), 3),
        "manual_rate": round(manual_rate(), 2),
        "effective_rate": round(eff, 2),
        "margin": round(margin(), 3),
        "profit_pct": round((1.0 - 1.0 / margin()) * 100, 1),
        "image_cost_usd": IMAGE_COST_USD,
        "credit_usd": round(credit_usd(), 4),
        "image_credits": IMAGE_CREDITS,
        "image_sell_usd": image_sell_usd(),
        "image_charge": image_charge_amount(),
        "image_profit_pct": round((1.0 - IMAGE_COST_USD / image_sell_usd()) * 100, 1)
                             if image_sell_usd() > 0 else 0.0,
        "voicenote_chars_per_block": voicenote_chars_per_block(),
        "voicenote_credits_per_block": voicenote_credits_per_block(),
        "voicenote_cost_usd_per_block": round(
            VOICENOTE_COST_USD_PER_1K_CHARS * voicenote_chars_per_block() / 1000.0, 4),
        "voicenote_sell_usd_per_block": voicenote_sell_usd(voicenote_chars_per_block()),
        "voicenote_charge_per_block": voicenote_charge_amount(voicenote_chars_per_block()),
        "voicenote_profit_pct": round((1.0 - (VOICENOTE_COST_USD_PER_1K_CHARS
                                              * voicenote_chars_per_block() / 1000.0)
                                       / voicenote_sell_usd(voicenote_chars_per_block())) * 100, 1)
                                 if voicenote_sell_usd(voicenote_chars_per_block()) > 0 else 0.0,
        "license_usd": round(license_usd(), 2),
        "license_charge": license_charge_amount(),
        "license_mode": license_mode(),
        "voice_license_usd": round(voice_license_usd(), 2),
        "voice_license_charge": voice_license_charge_amount(),
        "modes": {
            m: {
                "cost_usd_per_sec": COST_USD_PER_SEC[m],
                "margin": round(mode_margin(m), 3),
                "sell_usd_per_sec": mode_sell_usd_per_sec(m),
                "profit_pct": round((1.0 - 1.0 / mode_margin(m)) * 100, 1),
            }
            for m in ("video", "restyle", "cloud_voice", "rz_v2", "rz_v3")
        },
        "packages": [
            {"minutes": m,
             "charge": charge_amount(m),   # in currency() -- USD raw or NGN-converted, whichever is active
             "usd": usd_price(m),
             # Cost/profit must follow the SAME currency charge_amount() used,
             # not always multiply by the NGN rate -- that was a real bug:
             # switching to USD left these two showing NGN-scale numbers
             # mislabeled as the active currency.
             "cost": round(m * cost_min * eff, 2) if currency() == "NGN" else round(m * cost_min, 2),
             "profit": round(charge_amount(m) - (m * cost_min * eff if currency() == "NGN" else m * cost_min), 2)}
            for m in package_minutes()
        ],
    }


# --- V1 (Lucy on fal) retirement -----------------------------------------------
# fal removes every Lucy endpoint on 2026-12-27. From that day V1 stops taking new
# sessions (friendly message, nothing charged) and the app greys the card out, so
# no customer pays for an engine that can't connect. Admin-editable (setting
# "v1_end_date", "YYYY-MM-DD", UTC midnight) in case fal moves the date.
V1_END_DEFAULT = "2026-12-27"


def v1_end_date() -> str:
    d = (db.get_setting("v1_end_date", "") or "").strip()
    try:
        time.strptime(d, "%Y-%m-%d")
        return d
    except ValueError:
        return V1_END_DEFAULT


def v1_end_ts() -> float:
    import calendar
    return float(calendar.timegm(time.strptime(v1_end_date(), "%Y-%m-%d")))


def v1_retired(now: float | None = None) -> bool:
    return (time.time() if now is None else now) >= v1_end_ts()
