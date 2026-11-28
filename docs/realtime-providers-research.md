# Replacing fal Lucy before 2026-12-27 — research (2026-11-28)

fal removes ALL its Decart Lucy endpoints (2.5 and 2.6) on 2026-12-27. The owner tested Xmax X2.1 and Vidu S2
on their own sites ("they work properly") and created accounts on both. API keys live in
`backend/.realtime_keys.local` (gitignored, never shipped): `APEXCAM_XMAX_KEY`, `APEXCAM_VIDU_KEY` (has a leading
space — strip it). Nothing has been run against either API yet (owner: research only).

## Xmax X2.1
- Price: Xmax announced $0.0016/s, 1080p. Via Reactor: $0.0017/s ($0.102/min).
- **Xmax-direct docs (platform.xmax.ai/docs) are client-rendered — unreadable by our fetch tool.** The owner's key
  (`uk-…`) is an Xmax-direct key. Everything below is from **Reactor**, which hosts X2.1:
  - Auth: server keeps `REACTOR_API_KEY`; `POST https://api.reactor.inc/tokens` with header `Reactor-API-Key`, body
    `authorization_details` → session, models match `["reactor/xmax-x2-1"]`, `constraints.max_sessions`. Returns
    `jwt` + `expires_at` → hand to the client (same pattern as our fal JWT).
  - SDKs: JS `@reactor-models/xmax-x2-1` (XmaxX21Model, connect(jwt), publishSource(videoTrack) on track
    "source", onMainVideo → output track "main_video"); Python `reactor-sdk` (send_command). Template:
    `npx create-reactor-app --model=xmax-x2-1`.
  - Commands: `set_prompt {prompt ≤1000 chars}`, `set_reference_image {reference_image: FileRef via uploadFile}`,
    `set_pointers`, `reset`. Events: state_update, prompt_accepted, generation_started/stopped,
    reference_image_accepted; errors invalid_image, invalid_points.
  - Swap = prompt + reference image (example prompt: "replace the person with the character from the reference
    image"). No dedicated face-swap mode. Generation starts once a prompt is set and frames arrive. Reference can
    change mid-session (short pause). Output size is fixed at the first generation.
  - Not stated: billing start/stop, minimums, concurrency, fps/latency, image limits, retention, watermark.
- Open question: use Xmax-direct (owner's key, docs need a real browser / ask Xmax support) or a Reactor account?

## Vidu S2-Editing (ShengShu)
- Endpoint (Global host must match the key region): `POST https://api.vidu.com/live/s_editing/realtime`, header
  `Authorization: vda_…` (some docs say `Token vda_…` — try both). Body: `image_url` (required: https URL,
  `data:image/*;base64` <4 MB, or `ssupload:` id), `editing_type: "subject_replacement"`, `resolution`
  ("540p" default | "720p" | "1080p" | "2K"), optional rtmp_urls / managed_rtc / rtc_info.
  Response: `live.id`, `client_secret` (short-lived, per live — safe for clients), `rtc{app_id, channel_id, user_id,
  token, token_expire_at, provider}`, `render_uid`.
- Control WebSocket: `wss://api.vidu.com/live/ws/live/connect?live_id=…&conn_id=…&client_secret=…`.
  type 1 conn_init → type 2 conn_init_ack (`success:true` ⇒ **billing starts**). Errors NOT_READY (retry),
  SIP_READY_TIMEOUT, LIVE_ENDED, LIVE_CONN_INIT_FAILED. type 13 switch_prompt (new reference image; no ack on
  success, type 14 on failure). type 5 hangup ⇒ billing stops. Reconnect: same live_id/conn_id + conn_init again.
- Media: **Alibaba Cloud RTC (AliRTC) Web SDK 7.1.9** (browser). Publish the camera, subscribe ONLY to `render_uid`
  (the edited output). Bring-your-own RTC is possible (`rtc_info`: artc/trtc/agora/volcengine).
- **NO text prompt** — the reference image is the only input (fine for Apex Cam's swap use).
- Price: 1 credit/s = CNY 0.03125/s (~$0.0043/s, ~$0.26/min). Bills only from conn_init_ack to hangup. Packs:
  RMB 500 = 16,000 credits … valid 1 year. **Concurrency: 5 live streams per account**; each extra slot costs
  RMB 13,000/month → a real scaling limit. Free trial: 5,000 credits via an invite code on the API-key page
  (limited). After a session: `GET /live/v1/lives/{live_id}` → `billed_seconds`, `credits_cost` (good for
  reconciling our billing with theirs).
- Streams can be closed for `audit_violation` (content moderation). Retention/watermark: not read.
- Samples: github.com/shengshu-ai/vidu-s-api (MIT; Node quickstart, SKILL.md, websocket-protocol reference).

## What this means for Apex Cam (design notes, not built)
- Both are **browser/JS-first** (Reactor JS SDK, AliRTC Web SDK). Today Lucy runs in the Python backend (aiortc) so
  frames reach the virtual camera directly. Options:
  1. Run the session in the Electron renderer (JS SDK) and send output frames to the backend for the virtual
     camera (extra hop, but uses the official SDK).
  2. Python: Reactor's `reactor-sdk` for Xmax; for Vidu the WebSocket is plain JSON (easy in Python) but media needs
     AliRTC, which has no documented Python/Windows SDK → renderer path, or a bring-your-own RTC provider.
- Keep our server as the token broker (it mints per-session credentials with the keys, which never ship), keep
  the billing heartbeat, and keep fal Lucy as-is until the replacement is proven.
- Before building, still to answer: Xmax-direct API docs, the image-size and fps limits, Vidu's concurrency cap
  for growth, and whether either adds a watermark.
