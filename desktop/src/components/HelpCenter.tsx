import { useCallback, useEffect, useRef, useState } from "react";
import { CLOUD } from "../api/cloud";
import { Brain, normalize } from "./assistantBrain";
// ONE source of truth with the website guide (realztwo.onrender.com/guide/):
// site/guide_kb.json. Edit answers there and both places update.
import kbRaw from "../../../site/guide_kb.json?raw";

// "Realz Two Assistant" — in-app help chat (owner, 2026-12-02): opened from the
// floating ✦ Help button on every screen. It answers from our own Realz Two
// knowledge base (instant, free, works offline; prices come live from the
// server) and explains WHY, with follow-up suggestions — like a chat assistant.

type Cat = { id: string; icon: string; name: string; hint: string };
type QA = { c: string; q: string; k: string; a: string; why?: string };
const KB = JSON.parse(kbRaw) as { cats: Cat[]; qa: QA[] };
const SITE = "https://realztwo.onrender.com";
const EMAIL = "support@apexcam.app";

// Understanding (Pidgin, typos, short forms, follow-ups, tone) lives in
// assistantBrain.ts so it can be tested on its own.
const BRAIN = new Brain(KB.qa);

type Live = { engines?: { name: string; desc: string; price: string }[]; local_price?: string; trial_days?: number };
function fill(html: string, live: Live): string {
  const eng = live.engines?.length
    ? "<ul>" + live.engines.map((e) => `<li><b>${e.name}</b> — ${e.desc}: <b>${e.price}</b> per 10 minutes live</li>`).join("") + "</ul>"
    : "<p>You can see the current prices on the Credits page.</p>";
  return html.replace("{{ENGINE_PRICES}}", eng)
    .replace(/\{\{LOCAL_PRICE\}\}/g, live.local_price || "₦10,000")
    .replace(/\{\{TRIAL\}\}/g, live.trial_days ? `${live.trial_days}-day` : "free")
    .replace(/href='\/(#?[^']*)'/g, `href='${SITE}/$1'`);
}

// A friendly opening line that fits the kind of question.
function opener(x: QA, asked: string): string {
  const a = normalize(asked);                                       // understands "hw much", Pidgin, typos
  if (x.c === "fix") return "Sorry you're running into that — here's how to fix it:";
  if (/price|cost|cheap|expensive/.test(a)) return "Here are the current prices:";
  if (/^why|why /.test(a)) return "Good question. Here's what's happening:";
  if (/^(how do|how can|how to)/.test(a) || /^How (do|can) /.test(x.q)) return "Sure — here's how:";
  return "Here's what you need to know:";
}

// ---------------------------------------------------------------- chat model
type Msg =
  | { id: number; who: "user"; text: string }
  | { id: number; who: "bot"; html: string; why?: string; chips?: string[]; feedbackFor?: string; alts?: QA[] };

const POPULAR = ["How do I use it in WhatsApp?", "How do I turn on lip sync?", "My voice comes before my lips",
  "Which engine is best for me?", "How do I pay?", "My laptop or WhatsApp is lagging", "My internet is weak"];
const WELCOME = `<p>Hi! I'm the <b>Realz Two Assistant</b> ✦</p><p>Ask me anything about Realz Two Cam — using it in
  <b>WhatsApp</b>, <b>lip sync</b>, the <b>V1 / V2 / V3</b> engines, <b>payments</b>, or a problem you're having.
  I'll explain the steps and why they work.</p>`;
const BROWSE = "Browse all topics";

let nextId = 1;

export function HelpCenter({ onClose }: { onClose: () => void }) {
  const [msgs, setMsgs] = useState<Msg[]>([{ id: nextId++, who: "bot", html: WELCOME, chips: [...POPULAR, BROWSE] }]);
  const [text, setText] = useState("");
  const [typing, setTyping] = useState(false);
  const [live, setLive] = useState<Live>({});
  const [copied, setCopied] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const liveRef = useRef<Live>({});

  useEffect(() => {
    inputRef.current?.focus();
    fetch(`${CLOUD}/site/info`).then((r) => r.json()).then((d: Live) => { liveRef.current = d; setLive(d); }).catch(() => undefined);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [msgs, typing]);

  const botSay = useCallback((m: Omit<Extract<Msg, { who: "bot" }>, "id" | "who">, delay = 550) => {
    setTyping(true);
    window.setTimeout(() => {
      setTyping(false);
      setMsgs((ms) => [...ms, { id: nextId++, who: "bot", ...m }]);
    }, delay + Math.random() * 350);
  }, []);

  const answer = useCallback((asked: string) => {
    const t = asked.trim().toLowerCase();
    if (/^(hi|hello|hey|good (morning|afternoon|evening)|how far|wetin dey)\b/.test(t) && t.split(" ").length <= 4) {
      botSay({ html: "<p>Hello! 👋 What would you like help with today?</p>", chips: POPULAR.slice(0, 4) });
      return;
    }
    if (/^(thanks|thank you|thank u|ok thanks|great|nice|cool)\b/.test(t)) {
      botSay({ html: "<p>You're welcome! Anything else I can help you with?</p>", chips: [BROWSE] });
      return;
    }
    if (t === BROWSE.toLowerCase()) {
      botSay({ html: "<p>Here are the topics I know about. Pick one:</p>", chips: KB.cats.map((c) => `${c.icon} ${c.name}`) }, 300);
      return;
    }
    const cat = KB.cats.find((c) => `${c.icon} ${c.name}`.toLowerCase() === t);
    if (cat) {
      botSay({ html: `<p><b>${cat.name}</b> — ${cat.hint}. What would you like to know?</p>`,
        chips: KB.qa.filter((x) => x.c === cat.id).map((x) => x.q) }, 350);
      return;
    }
    const exact = KB.qa.find((x) => x.q.toLowerCase() === t);
    const res = BRAIN.ask(asked);
    const hits = exact ? [exact, ...res.hits.filter((x) => x !== exact)] : res.hits;
    const sorry = res.frustrated ? "<p>I'm really sorry it's been frustrating — let's get it sorted. 🙏</p>" : "";
    if (!hits.length && res.frustrated) {
      botSay({
        html: `${sorry}<p>Tell me a little more so I can help: what are you trying to do, and what do you see on the screen?
          For example “WhatsApp doesn't show the camera”, “video is freezing” or “I paid but no credit”.</p>`,
        chips: ["WhatsApp doesn't show “Realz Two Cam”", "WhatsApp or my laptop is lagging or freezing",
                "The AI video freezes or only shows my photo", "I paid but my credit didn't show"],
      });
      return;
    }
    if (!hits.length) {
      botSay({
        html: `<p>I couldn't find that in my Realz Two knowledge yet. 🤔</p><p>Try asking with other words — for example
          “WhatsApp”, “lip sync”, “payment”, “lag” or “install” — or browse the topics. For anything else, our team can help at
          <a href="mailto:${EMAIL}">${EMAIL}</a>.</p>`,
        chips: [BROWSE, ...POPULAR.slice(0, 3)],
      });
      return;
    }
    const [best, ...rest] = hits;
    const unsure = !exact && res.confidence === "low";
    botSay({
      html: sorry + `<p class="rzc-open">${unsure ? `I think you're asking: <b>“${best.q}”</b> Here's the answer:` : opener(best, asked)}</p>`
        + fill(best.a, liveRef.current)
        + (unsure && rest.length ? "<p class='rzc-alt'>Not quite it? Tap one of the questions below.</p>" : ""),
      why: best.why, feedbackFor: best.q, alts: rest,
      chips: rest.slice(0, 3).map((x) => x.q),
    });
  }, [botSay]);

  const send = (value?: string) => {
    const v = (value ?? text).trim();
    if (!v || typing) return;
    setMsgs((ms) => [...ms, { id: nextId++, who: "user", text: v }]);
    setText("");
    answer(v);
  };

  const feedback = (m: Extract<Msg, { who: "bot" }>, ok: boolean) => {
    setMsgs((ms) => ms.map((x) => (x.id === m.id && x.who === "bot" ? { ...x, feedbackFor: undefined } : x)));
    if (ok) { botSay({ html: "<p>Great, glad that helped! 🙌 Anything else?</p>", chips: [BROWSE] }, 300); return; }
    const alt = m.alts?.[0];
    if (alt) {
      botSay({ html: `<p class="rzc-open">Sorry about that — maybe this is closer:</p><p><b>${alt.q}</b></p>` + fill(alt.a, liveRef.current),
        why: alt.why, feedbackFor: alt.q, alts: m.alts?.slice(1), chips: m.alts?.slice(1, 3).map((x) => x.q) });
    } else {
      botSay({ html: `<p>Sorry I couldn't solve it. Please email <a href="mailto:${EMAIL}">${EMAIL}</a> with your Windows version,
        the engine (V1/V2/V3/Local) and what you see on screen — the team will help you directly.</p>`, chips: [BROWSE] });
    }
  };

  // Links inside answers: web links open in the browser; email links copy the address.
  const onLink = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") || "";
    if (href.startsWith("mailto:")) {
      navigator.clipboard?.writeText(href.slice(7)).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2500); }, () => undefined);
    } else if (/^https?:\/\//.test(href)) {
      window.open(href, "_blank");
    }
  };

  void live; // re-render when live prices arrive
  return (
    <div className="rzc-page" role="dialog" aria-label="Realz Two Assistant">
      <div className="rzc-shell">
        <div className="rzc-head">
          <div className="rzc-avatar">✦</div>
          <div className="rzc-who">
            <b>Realz Two Assistant</b>
            <span><i className="rzc-dot" /> Instant answers about Realz Two Cam</span>
          </div>
          <button type="button" className="rzc-close" onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div className="rzc-body" onClick={onLink}>
          {msgs.map((m) => m.who === "user" ? (
            <div key={m.id} className="rzc-row rzc-me"><div className="rzc-bubble">{m.text}</div></div>
          ) : (
            <div key={m.id} className="rzc-row">
              <div className="rzc-mini">✦</div>
              <div className="rzc-bot">
                <div className="rzc-bubble" dangerouslySetInnerHTML={{ __html: m.html }} />
                {m.why && <div className="rzc-why"><b>💡 Why:</b> {m.why}</div>}
                {m.feedbackFor && (
                  <div className="rzc-fb">Did that solve it?
                    <button type="button" onClick={() => feedback(m, true)}>👍 Yes</button>
                    <button type="button" onClick={() => feedback(m, false)}>👎 No</button>
                  </div>
                )}
                {!!m.chips?.length && (
                  <div className="rzc-chips">
                    {m.chips.map((c) => <button key={c} type="button" onClick={() => send(c)}>{c}</button>)}
                  </div>
                )}
              </div>
            </div>
          ))}
          {typing && (
            <div className="rzc-row"><div className="rzc-mini">✦</div>
              <div className="rzc-bubble rzc-typing"><span /><span /><span /></div></div>
          )}
          <div ref={endRef} />
        </div>

        <form className="rzc-input" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <input ref={inputRef} value={text} onChange={(e) => setText(e.target.value)}
                 placeholder="Ask anything about Realz Two Cam…" aria-label="Your question" />
          <button type="submit" disabled={!text.trim() || typing} aria-label="Send">➤</button>
        </form>
        <div className="rzc-note">
          Answers come from Realz Two's own guide. Need a person? Email {EMAIL}
          {copied && <span className="rzc-copied"> · Email address copied</span>}
        </div>
      </div>
    </div>
  );
}

/** Floating "✦ Help" button shown on every screen. */
export function HelpButton({ onOpen }: { onOpen: () => void }) {
  return (
    <button type="button" className="rzh-fab" onClick={onOpen} title="Ask the Realz Two Assistant">
      ✦ Ask Realz Two
    </button>
  );
}
