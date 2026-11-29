// Realz Two — the landing screen (owner redesign, 2026-11-28). Shown after the
// privacy/consent notice, before anything else: two cards, one per product.
// Purely a front door — each card opens a section that is otherwise unchanged
// (Cloud = the existing Apex Pro / Lucy flow; Local = the existing GPU face swap
// tabs), so nothing that already works is touched by this screen.

import { RealzLogo } from "./RealzLogo";

export type RealzMode = "home" | "cloud" | "local";

interface CardDef {
  mode: Exclude<RealzMode, "home">;
  eyebrow: string;
  title: string;
  tagline: string;
  points: string[];
  price: string;
  cta: string;
}

const CARDS: CardDef[] = [
  {
    mode: "cloud",
    eyebrow: "Realz Two Server",
    title: "Cloud Body Swap",
    tagline: "Become anyone — face, hair, body and outfit — live on camera.",
    points: [
      "Works on any PC, even small or older laptops — the heavy AI runs on our servers",
      "Full-body transformation from one reference photo, not just the face",
      "Follows your real head turns, expressions and movement in real time",
      "Use it in WhatsApp, Zoom, Google Meet, TikTok Live, OBS and more",
      "Three AI engines to choose from — Realz Two V1, V2 and V3",
      "Pay only for what you use: credits per second, no monthly fee",
    ],
    price: "Pay as you go · credits per second",
    cta: "Enter Cloud",
  },
  {
    mode: "local",
    eyebrow: "Realz Two Local",
    title: "GPU Face Swap",
    tagline: "Unlimited face swap that runs entirely on your own computer.",
    points: [
      "Built for gaming laptops and PCs with a strong graphics card",
      "Unlimited use — no per-second credits, no time limit",
      "Private: your camera never leaves your computer",
      "Keeps your own hair and body, swaps the face naturally",
      "Voice changer, background blur / green screen and recording included",
      "One-time AI download (about 3 GB) when you first open it — then works offline",
    ],
    price: "₦10,000 / month",
    cta: "Enter Local",
  },
];

export function RealzHome({ onOpen }: { onOpen: (mode: Exclude<RealzMode, "home">) => void }) {
  return (
    <div className="rz-home">
      <header className="rz-top">
        <div className="rz-logo"><RealzLogo size={38} /> <span className="rz-logo-cam">CAM</span></div>
      </header>
      <div className="rz-intro">
        <h1>Choose how you want to transform</h1>
        <p>Two ways to become someone else on camera. Pick the one that fits your computer.</p>
      </div>
      <div className="rz-cards">
        {CARDS.map((c, i) => (
          <button type="button" key={c.mode} className={`rz-card rz-card-${c.mode}`}
                  style={{ animationDelay: `${0.12 + i * 0.14}s` }} onClick={() => onOpen(c.mode)}>
            <div className="rz-card-eyebrow">{c.eyebrow}</div>
            <div className="rz-card-title">{c.title}</div>
            <p className="rz-card-tagline">{c.tagline}</p>
            <ul className="rz-card-points">
              {c.points.map((p) => <li key={p}>{p}</li>)}
            </ul>
            <div className="rz-card-foot">
              <span className="rz-card-price">{c.price}</span>
              <span className="rz-card-cta">{c.cta} →</span>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}
