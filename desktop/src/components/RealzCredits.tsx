import type { Account, Pkg } from "../api/cloud";

// Realz Two credits page (owner design, 2026-11-28): money-value packages —
// dollar price on top, naira underneath — and, for the balance and every
// package, how long it lasts on each engine. ONE wallet; each engine burns it at
// its own speed (V1 = 1 wallet-second per second; V2/V3 from /studio/pricing).

interface Rates {
  live_usd_per_sec: number;
  rz_v2_rate?: number;
  rz_v3_rate?: number;
  v1_retired?: boolean;
}

const fmtMin = (m: number) => (m >= 10 ? Math.round(m).toString() : m.toFixed(1));
const naira = (n: number) => `₦${Math.round(n).toLocaleString()}`;

export function RealzCredits({ pkgs, account, rates, buy, buyErr }: {
  pkgs: Pkg[];
  account: Account;
  rates: Rates | null;
  buy: (minutes: number) => void;
  buyErr: string | null;
}) {
  const v2 = rates?.rz_v2_rate || 0;
  const v3 = rates?.rz_v3_rate || 0;
  const usdPerWalletSec = rates?.live_usd_per_sec || 0;
  // naira per dollar, from what Flutterwave will actually charge for a package
  const ngnPerUsd = (() => {
    const p = pkgs.find((x) => x.pay_currency === "NGN" && x.pay_charge && x.usd);
    return p ? (p.pay_charge as number) / p.usd : 0;
  })();

  const engineMins = (walletSecs: number) => [
    { name: "V3", mins: v3 > 0 ? walletSecs / v3 / 60 : 0 },
    { name: "V2", mins: v2 > 0 ? walletSecs / v2 / 60 : 0 },
    // V1 leaves the list once retired (the wallet itself is unchanged).
    ...(rates?.v1_retired ? [] : [{ name: "V1", mins: walletSecs / 60 }]),
  ];

  const balSecs = account.credit_seconds ?? 0;
  const balUsd = balSecs * usdPerWalletSec;

  return (
    <div className="rz-credits">
      <div className="rz-credits-balance">
        <div>
          <div className="rz-credits-label">Your balance</div>
          <div className="rz-credits-amount">${balUsd.toFixed(2)}</div>
          {ngnPerUsd > 0 && <div className="rz-credits-naira">≈ {naira(balUsd * ngnPerUsd)}</div>}
        </div>
        <div className="rz-credits-engines">
          {engineMins(balSecs).map((e) => (
            <span key={e.name}>≈ <b>{fmtMin(e.mins)} min</b> on {e.name}</span>
          ))}
        </div>
      </div>

      <p className="rz-credits-note">
        One balance for every engine. Each engine uses it at its own speed — V3 lasts the longest. Billing runs
        only while you're live; whatever is left stays for next time.
      </p>
      {buyErr && <p className="error">{buyErr}</p>}
      {pkgs.length === 0 && <p className="muted">Loading packages…</p>}

      <div className="rz-credits-packs">
        {pkgs.map((p) => {
          const walletSecs = p.minutes * 60;
          return (
            <div key={p.minutes} className={`rz-pack${p.bonus ? " rz-pack-bonus" : ""}`}>
              {p.bonus ? <div className="rz-pack-ribbon">+{Math.round(p.bonus * 100)}%</div> : null}
              <div className="rz-pack-usd">${p.usd >= 1 ? p.usd.toFixed(0) : p.usd.toFixed(2)}</div>
              {p.pay_currency === "NGN" && p.pay_charge
                ? <div className="rz-pack-naira">≈ {naira(p.pay_charge)}</div>
                : <div className="rz-pack-naira">&nbsp;</div>}
              <ul className="rz-pack-engines">
                {engineMins(walletSecs).map((e) => (
                  <li key={e.name}><span>{e.name}</span><b>{fmtMin(e.mins)} min</b></li>
                ))}
              </ul>
              <button type="button" className="rz-pack-buy" onClick={() => buy(p.minutes)}>Buy</button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
