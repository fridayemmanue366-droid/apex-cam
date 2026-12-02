// Realz Two Assistant — understanding layer (2026-12-02). Plain TypeScript (no
// React) so it can be tested on its own. It turns however a customer types —
// Pidgin, typos, short forms, frustration, short follow-ups — into the best
// answers from our knowledge base, with a confidence level.

export type QA = { c: string; q: string; k: string; a: string; why?: string };

// Pidgin / slang / short forms -> plain English words the knowledge base uses.
const PHRASES: [RegExp, string][] = [
  [/\bwhat is (realz two|realz 2|realztwo)( cam)?\b|\bwhat does (it|realz two|this app|the app) do\b|\btell me about (it|realz two|this app)\b|\bexplain (realz two|this app)\b/g, "overview"],
  [/\bno dey (show|appear)\b|\bnot (showing|appearing|listed)\b|\bno (show|appear)\b/g, "not showing"],
  [/\bno dey (work|open|start|load)\b/g, "not working"],
  [/\b(to|put|switch|turn) on\b|\benable\b|\bactivate\b/g, "turn on"],
  [/\bno (strong|good|fast)\b|\bnot (strong|good|fast)\b|\bpoor\b|\bbad\b/g, "weak"],
  [/\bstart(s)? counting\b|\bcounting\b|\bdeduct\w*\b|\bbilled\b|\bcharging me\b/g, "billing charged start"],
  [/\b(e|it) no (work|show|open|start)\b/g, "not working"],
  [/\bdey hang\b|\bdey freeze\b|\bdey slow\b/g, "lagging freezing"],
  [/\bhow (i|we|person) (go|fit|wan)\b/g, "how do i"],
  [/\bwetin\b/g, "what"], [/\bwhy e\b/g, "why it"],
  [/\bno get\b/g, "do not have"], [/\bmake i\b/g, "should i"],
  [/\bcannot see\b|\bcant see\b|\bcan't see\b|\bnot seeing\b|\bno see\b/g, "not showing"],
  [/\bdoesn'?t work\b|\bisn'?t working\b|\bnot work(ing)?\b|\bnot functioning\b|\bbroken\b/g, "not working problem"],
  [/\buse (it|this|realz two|realz|the app|the cam) for\b|\bwhat (is it|is this|is realz two) for\b|\bwhat can i (do|use it for)\b/g, "purpose allowed"],
  [/\bsound\b/g, "voice"], [/\bmouth\b/g, "lips"],
  [/\bdata\b/g, "internet"], [/\bnetwork\b|\bnetwork signal\b|\bsignal\b|\bwifi\b|\bwi fi\b/g, "internet"],
  [/\bkudi\b|\bmoney\b/g, "pay"], [/\bhow much\b/g, "price cost"],
];
const WORDS: Record<string, string> = {
  u: "you", ur: "your", d: "the", da: "the", hw: "how", wat: "what", wht: "what", pls: "", plz: "", abeg: "", biko: "",
  am: "it", una: "you", dey: "is", wan: "want", fit: "can", don: "has", sef: "", o: "", oo: "", ooo: "", na: "is",
  cam: "camera", vid: "video", vids: "video", pic: "photo", pix: "photo", pics: "photo", picture: "photo",
  watsap: "whatsapp", watsapp: "whatsapp", whatsap: "whatsapp", whatapp: "whatsapp", wassap: "whatsapp", wassup: "whatsapp",
  whtsapp: "whatsapp", whatsaap: "whatsapp", wa: "whatsapp", whatsapps: "whatsapp",
  lipsync: "lip sync", lipsinc: "lip sync", sinc: "sync", synch: "sync",
  instal: "install", installl: "install", dowload: "download", donwload: "download", downlod: "download",
  hanging: "lagging", hang: "lagging", laging: "lagging", lagg: "lag", freezes: "freezing", frozen: "freezing",
  blury: "blurry", blur: "blurry", glitching: "glitchy", glitch: "glitchy",
  payment: "pay", paying: "pay", buy: "pay", recharge: "pay", topup: "pay", fund: "pay",
  cheap: "price", expensive: "price", charges: "price", charge: "price",
  v1: "v1", v2: "v2", v3: "v3", "1": "v1", "2": "v2", "3": "v3",
};
// Pure spelling short forms (safe to expand before the phrase rules run again).
const SHORT: Record<string, string> = { hw: "how", wat: "what", wht: "what", u: "you", ur: "your", d: "the", da: "the" };
const SYN: Record<string, string[]> = {
  whatsapp: ["whatsapp", "call", "video call"], camera: ["camera", "webcam", "video"],
  sync: ["sync", "lip", "delay", "voice", "late", "behind", "before", "audio", "microphone", "mic"],
  pay: ["pay", "naira", "card", "transfer", "ussd", "credit", "price", "cost", "flutterwave", "balance"],
  lag: ["lag", "lagging", "slow", "freezing", "stuck", "choppy", "weak", "internet"],
  install: ["install", "download", "setup", "installer", "update", "upgrade", "version"],
  black: ["black", "blank", "nothing", "empty", "connecting", "not showing"],
  problem: ["problem", "error", "fix", "not working", "issue", "wrong", "help"],
};
const STOP = new Set(["the", "a", "an", "is", "to", "i", "my", "it", "do", "how", "can", "what", "of", "in", "on", "and",
  "for", "with", "does", "why", "me", "you", "your", "are", "be", "this", "that", "please", "want", "has", "should",
  "will", "would", "could", "there", "about", "just", "so", "am", "was", "have", "get", "use", "using", "thing",
  "realz", "two", "app"]);   // the brand name appears in almost every question, so it is no clue
const FRUSTRATED = /(!{2,}|\b(nonsense|useless|annoying|rubbish|wahala|frustrat\w*|angry|tired|fed up|stupid|fuck\w*|wtf|scam(med)?|waste)\b)/i;

export function normalize(raw: string): string {
  let s = " " + (raw || "").toLowerCase().replace(/[’']/g, "'") + " ";
  s = s.replace(/[^a-z0-9₦$' ]+/g, " ");
  for (const [re, to] of PHRASES) s = s.replace(re, " " + to + " ");
  // second pass: short forms first ("hw much" -> "how much"), then the phrases again
  s = " " + s.split(/\s+/).filter(Boolean).map((w) => (w in SHORT ? SHORT[w] : w)).join(" ") + " ";
  for (const [re, to] of PHRASES) s = s.replace(re, " " + to + " ");
  return s.split(/\s+/).filter(Boolean).map((w) => (w in WORDS ? WORDS[w] : w)).filter(Boolean).join(" ");
}

function lev(a: string, b: string): number {          // edit distance (small words only)
  if (Math.abs(a.length - b.length) > 2) return 9;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

type Row = { x: QA; q: string; k: string; a: string; words: Set<string> };

// Whole-word match; a word of 5+ letters may also match the start of a longer word.
function has(text: string, term: string): boolean {
  const t = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(term.length >= 5 ? `\\b${t}` : `\\b${t}\\b`).test(text);
}
export class Brain {
  private rows: Row[];
  private vocab: string[];
  private last = "";                                   // previous question (for short follow-ups)
  constructor(qa: QA[]) {
    const plain = (s: string) => s.toLowerCase().replace(/<[^>]+>/g, " ").replace(/[^a-z0-9₦$ ]+/g, " ");
    this.rows = qa.map((x) => {
      const q = plain(x.q), k = plain(x.k), a = plain(x.a);
      return { x, q, k, a, words: new Set(`${q} ${k} ${a}`.split(/\s+/)) };
    });
    const v = new Set<string>();
    this.rows.forEach((r) => r.words.forEach((w) => { if (w.length >= 4) v.add(w); }));
    this.vocab = [...v];
  }

  private fix(word: string): string {                 // typo -> nearest known word
    if (word.length < 4 || this.vocab.includes(word)) return word;
    let best = word, bd = word.length >= 7 ? 2 : 1;
    for (const v of this.vocab) { const d = lev(word, v); if (d <= bd && (d < bd || v.length > best.length)) { best = v; bd = d; } }
    return best;
  }

  private score(text: string): { x: QA; s: number }[] {
    const norm = normalize(text);
    const words = norm.split(" ").map((w) => this.fix(w));
    const phrase = words.join(" ");
    const terms: Record<string, number> = {};
    for (const w of words) {
      if (w.length < 2 || STOP.has(w)) continue;
      terms[w] = Math.max(terms[w] || 0, 1);
      for (const list of Object.values(SYN)) if (list.includes(w)) for (const x of list) if (!terms[x]) terms[x] = 0.3;
    }
    const problemy = /not working|problem|error|lagging|freezing|not showing|fix|issue/.test(phrase);
    return this.rows.map((r) => {
      let s = phrase.length > 3 && r.q.includes(phrase) ? 8 : 0;
      for (const [t, w] of Object.entries(terms)) {
        // one score per term: the strongest place it appears (question > keywords > answer).
        // Whole words only ("free" must not match "freezing"); long words may match a
        // word start ("install" ~ "installer").
        s += w * (has(r.q, t) ? 6 : has(r.k, t) ? 4 : has(r.a, t) ? 1 : 0);
      }
      if (problemy && r.x.c === "fix") s *= 1.25;
      return { x: r.x, s };
    }).filter((r) => r.s > 2).sort((a, b) => b.s - a.s);
  }

  /** Understand a message. confidence: "high" answer directly, "low" ask "did you mean". */
  ask(text: string): { hits: QA[]; confidence: "high" | "low" | "none"; frustrated: boolean } {
    const frustrated = FRUSTRATED.test(text);
    let r = this.score(text);
    // Real follow-ups ("what about v3?", "and on windows 10?", "also…") borrow the
    // last topic — only when worded as a follow-up, or nothing matched at all.
    const n = normalize(text);
    const followUp = /^(what|how) about\b|^and\b|^also\b|^same\b|^what of\b|^for (v1|v2|v3|windows)\b/.test(n);
    if (this.last && (!r.length || (followUp && r[0].s < 6))) {
      const r2 = this.score(this.last + " " + text);
      if (r2.length && (!r.length || r2[0].s > r[0].s)) r = r2;
    }
    if (r.length) this.last = text;
    const hits = r.slice(0, 4).map((o) => o.x);
    if (!r.length) return { hits, confidence: "none", frustrated };
    const top = r[0].s, second = r[1]?.s ?? 0;
    const confidence = top >= 9 || (top >= 6 && top >= second * 1.3) || (top >= 4 && second === 0) ? "high" : "low";
    return { hits, confidence, frustrated };
  }
}
