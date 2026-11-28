// Realz Two in-app mark (owner, 2026-11-28): the white ✦ star inside the app.
// The thunder "R2" artwork is ONLY the Windows taskbar/window icon (realz.ico).

export function RealzLogoMark({ size = 36 }: { size?: number }) {
  return (
    <span aria-label="Realz Two" role="img"
          style={{ display: "inline-block", verticalAlign: "middle", color: "#FFFFFF",
                   fontSize: size, lineHeight: 1, textShadow: "0 0 10px rgba(80,150,255,0.55)" }}>
      ✦
    </span>
  );
}

/** Mark + wordmark, for headers. */
export function RealzLogo({ size = 34 }: { size?: number }) {
  return (
    <span className="rz-brand">
      <RealzLogoMark size={size} />
      <span className="rz-brand-word">REALZ<span className="rz-brand-two">TWO</span></span>
    </span>
  );
}
