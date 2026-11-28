// Realz Two logo mark: the same artwork as the Windows icon (owner, 2026-11-28):
// dark navy tile, bold white "R" slashed by a blue thunderbolt, glowing blue "2".
import realzIcon from "../assets/realz-icon.png";

export function RealzLogoMark({ size = 36 }: { size?: number }) {
  return (
    <img src={realzIcon} width={size} height={size} alt="Realz Two"
         style={{ display: "inline-block", verticalAlign: "middle" }} draggable={false} />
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
