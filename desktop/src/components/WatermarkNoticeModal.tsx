// Shown once each time the user enters Apex Pro while their account is
// unlicensed — a clear, upfront heads-up (not a silent surprise discovered
// only by looking at the output) that Lucy Realtime and local face swap
// output carries an "AI-GENERATED" watermark until the one-time $10 license
// is bought or granted. Re-shows every time this component mounts (i.e.
// every time the user navigates back into Apex Pro), which is intentional —
// it should keep reminding them, not just once ever.
export function WatermarkNoticeModal({
  priceLabel, onBuy, buying, onDismiss,
}: {
  priceLabel: string;
  onBuy: () => void;
  buying: boolean;
  onDismiss: () => void;
}) {
  return (
    <div className="modal-backdrop">
      <div className="modal" style={{ maxWidth: 460 }}>
        <h2>A quick note about the watermark</h2>
        <p>
          To keep things honest for the people you share with, your video shows a small{" "}
          <strong>"Made with AI | Realz Two"</strong> label at the bottom.
        </p>
        <p className="pro-muted">
          If you'd prefer a clean picture, you can remove it permanently with a one-time payment
          of <strong>{priceLabel}</strong> — and as a thank-you, we'll add{" "}
          <strong>3 free minutes</strong> to your balance.
        </p>
        <button type="button" className="pro-goldbtn" disabled={buying} onClick={onBuy}
                style={{ width: "100%", marginTop: 4 }}>
          {buying ? "Opening…" : `✦ Remove watermark — ${priceLabel} once + 3 free minutes`}
        </button>
        <button type="button" className="pro-linkbtn" onClick={onDismiss}
                style={{ display: "block", margin: "14px auto 0" }}>
          Maybe later — continue with the label
        </button>
      </div>
    </div>
  );
}
