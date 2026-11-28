// Realz Two logo mark (owner asked for a "hot" logo, 2026-11-28): a neon
// blue→cyan gradient tile with a bold, slanted "R" cut by a lightning bolt and a
// small "2". Pure SVG — crisp at any size, no image files to ship.

export function RealzLogoMark({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" role="img" aria-label="Realz Two">
      <defs>
        <linearGradient id="rz-bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#1A3DFF" />
          <stop offset="55%" stopColor="#2F6BFF" />
          <stop offset="100%" stopColor="#00D2FF" />
        </linearGradient>
        <linearGradient id="rz-bolt" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#9FE8FF" />
        </linearGradient>
        <filter id="rz-glow" x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation="2.2" result="b" />
          <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
        </filter>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="16" fill="url(#rz-bg)" />
      <rect x="2.5" y="2.5" width="59" height="59" rx="15.5" fill="none" stroke="rgba(255,255,255,0.35)" />
      {/* bold slanted R */}
      <path d="M17 50 L24 14 H38 C46 14 50 19 48.5 26 C47.4 31 43.5 34.5 38.5 35.4 L44 50 H35.5 L30.6 36 H28.4 L25.5 50 Z
               M29.7 29.4 H36.6 C39.6 29.4 41.3 28 41.8 25.6 C42.3 23.2 40.9 21.6 37.9 21.6 H31.2 Z"
            fill="#FFFFFF" fillRule="evenodd" />
      {/* lightning bolt cutting through */}
      <path d="M41 6 L31 30 H38 L27 58 L49 26 H41.5 L50 6 Z" fill="url(#rz-bolt)" filter="url(#rz-glow)"
            opacity="0.95" />
      {/* small 2 */}
      <text x="49" y="56" fontFamily="'Segoe UI', system-ui, sans-serif" fontWeight="900" fontSize="15"
            fill="#FFFFFF" textAnchor="middle">2</text>
    </svg>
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
