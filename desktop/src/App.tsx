import { useState } from "react";
import { TABS, TAB_SUMMARY, TAB_COMPONENTS, type TabName } from "./tabs";
import { StatusBar } from "./components/StatusBar";
import { ConsentModal } from "./components/ConsentModal";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { SubscriptionProvider, LocalGate, AccessRibbon } from "./components/AccountGate";
import { SidebarPromo, PromoModal } from "./components/Promo";
import { MediaProvider } from "./context/MediaContext";
import { PipelineProvider } from "./context/PipelineContext";
import { ProTab } from "./tabs/ProTab";
import { ModelsBanner } from "./components/ModelsBanner";
import { RealzHome, type RealzMode } from "./components/RealzHome";
import { RealzLogoMark } from "./components/RealzLogo";

export function App() {
  const [active, setActive] = useState<TabName>("Home");
  // Realz Two front door (2026-11-28): "home" = the two-card landing screen;
  // "cloud" = the existing Apex Pro flow; "local" = the existing local tabs.
  const [mode, setMode] = useState<RealzMode>("home");
  const inPro = mode === "cloud" || active === "Apex Pro";
  const openMode = (m: Exclude<RealzMode, "home">) => {
    setMode(m);
    setActive(m === "cloud" ? "Apex Pro" : "Home");
  };
  const goHome = () => { setMode("home"); setActive("Home"); };
  // Show the welcome / responsible-use notice EVERY time the app opens (not just
  // the first run) — it always starts unacknowledged for this session.
  const [consented, setConsented] = useState(false);
  const [showPromo, setShowPromo] = useState(false);
  const ActiveTab = TAB_COMPONENTS[active];

  const acceptConsent = () => {
    setConsented(true);
    // Sometimes surface the developer advert right after the welcome notice.
    if (Math.random() < 0.5) setShowPromo(true);
  };

  return (
    <MediaProvider>
      <PipelineProvider>
      <SubscriptionProvider>
      <div className={inPro ? "app app-pro" : "app"}>
        {!consented && <ConsentModal onAccept={acceptConsent} />}
        {consented && showPromo && <PromoModal onClose={() => setShowPromo(false)} />}
        <ConfirmDialog />
        {consented && mode === "home" && <RealzHome onOpen={openMode} />}

        {/* Realz Two Server is its own full-width universe — the local sidebar/tabs are
            hidden entirely so it gets the whole window, not squeezed beside them.
            The dev/back button (in its hero bar) is the only way out. */}
        {!inPro && (
          <nav className="sidebar">
            <button type="button" className="rz-back" onClick={goHome} title="Back to the Realz Two home screen">
              ← <RealzLogoMark size={24} /> Realz&nbsp;Two
            </button>
            <div className="nav-scroll">
              {/* The cloud section is reached from the Realz Two home screen, not from here. */}
              {TABS.filter((t) => t !== "Apex Pro").map((t) => (
                <button type="button" key={t} className={t === active ? "nav-item active" : "nav-item"}
                        onClick={() => setActive(t)}>
                  {t}
                </button>
              ))}
            </div>
            <SidebarPromo onMore={() => setShowPromo(true)} />
          </nav>
        )}

        <main className="content">
          {!inPro && (
            <header className="content-header">
              <h1>{active}</h1>
              <p>{TAB_SUMMARY[active]}</p>
            </header>
          )}
          {inPro ? (
            // Apex Pro is separate: its own sign-in + pay-per-call credits, no
            // subscription. onExit returns to the local app (Home).
            <ProTab onExit={goHome} />
          ) : (
            <LocalGate>
              <ModelsBanner />
              <ActiveTab />
            </LocalGate>
          )}
        </main>

        <StatusBar />
        {!inPro && <AccessRibbon />}
      </div>
      </SubscriptionProvider>
      </PipelineProvider>
    </MediaProvider>
  );
}
