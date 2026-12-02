import { useCallback, useEffect, useState } from "react";
import { TAB_LABEL, TAB_SUMMARY, TAB_COMPONENTS, LOCAL_NAV, type TabName } from "./tabs";
import { StatusBar } from "./components/StatusBar";
import { ConsentModal } from "./components/ConsentModal";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { SubscriptionProvider, LocalGate, AccessRibbon } from "./components/AccountGate";
import { SidebarPromo, PromoModal } from "./components/Promo";
import { MediaProvider } from "./context/MediaContext";
import { PipelineProvider } from "./context/PipelineContext";
import { ProTab } from "./tabs/ProTab";
import { LocalModelsSetup, LocalModelsNotice } from "./components/LocalModelsSetup";
import { RealzHome, type RealzMode } from "./components/RealzHome";
import { RealzLogoMark } from "./components/RealzLogo";
import { UpdateBanner } from "./components/UpdateBanner";
import { HelpCenter, HelpButton } from "./components/HelpCenter";

export function App() {
  const [active, setActive] = useState<TabName>("Home");
  // Realz Two front door (2026-11-28): "home" = the two-card landing screen;
  // "cloud" = the existing Apex Pro flow; "local" = the existing local tabs.
  const [mode, setMode] = useState<RealzMode>("home");
  const inPro = mode === "cloud" || active === "Apex Pro";
  // Realz Two Local's first page is the AI-model setup (it steps aside by itself
  // when the models are already installed). Re-opened from the pinned notice.
  const [localSetup, setLocalSetup] = useState(false);
  const closeLocalSetup = useCallback(() => setLocalSetup(false), []);
  const openMode = (m: Exclude<RealzMode, "home">) => {
    setMode(m);
    setActive(m === "cloud" ? "Apex Pro" : "Home");
    if (m === "local") setLocalSetup(true);
  };
  const goHome = () => { setMode("home"); setActive("Home"); };
  // Show the welcome / responsible-use notice EVERY time the app opens (not just
  // the first run) — it always starts unacknowledged for this session.
  const [consented, setConsented] = useState(false);
  const [showPromo, setShowPromo] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);   // "Ask Realz Two" help page
  const closeHelp = useCallback(() => setHelpOpen(false), []);
  const ActiveTab = TAB_COMPONENTS[active];
  // In-page "go to" links (e.g. the Start page's 3 steps) — see tabs/index.ts goToTab().
  useEffect(() => {
    const onNav = (e: Event) => setActive((e as CustomEvent<TabName>).detail);
    window.addEventListener("rz-nav", onNav);
    return () => window.removeEventListener("rz-nav", onNav);
  }, []);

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
        {consented && <UpdateBanner />}
        {consented && !helpOpen && <HelpButton onOpen={() => setHelpOpen(true)} />}
        {helpOpen && <HelpCenter onClose={closeHelp} />}
        {consented && mode === "home" && <RealzHome onOpen={openMode} />}
        {consented && mode === "local" && localSetup && <LocalModelsSetup onContinue={closeLocalSetup} />}

        {/* Realz Two Server is its own full-width universe — the local sidebar/tabs are
            hidden entirely so it gets the whole window, not squeezed beside them.
            The dev/back button (in its hero bar) is the only way out. */}
        {!inPro && (
          <nav className="sidebar">
            <button type="button" className="rz-back" onClick={goHome} title="Back to the Realz Two home screen">
              ← <RealzLogoMark size={24} /> Realz&nbsp;Two
            </button>
            <div className="nav-scroll">
              {/* Three plain groups (owner redesign 2026-11-29). The cloud section is
                  reached from the Realz Two home screen, not from here. */}
              {LOCAL_NAV.map((g) => (
                <div key={g.group} className="nav-group">
                  <div className="nav-group-label">{g.group}</div>
                  {g.items.map((it) => {
                    const on = it.tab === active || (it.tab === "Voice" && active === "Audio");
                    return (
                      <button type="button" key={it.tab} className={on ? "nav-item rz-nav active" : "nav-item rz-nav"}
                              onClick={() => setActive(it.tab)}>
                        <span className="rz-nav-ic">{it.icon}</span>
                        <span className="rz-nav-text">
                          <span className="rz-nav-label">{TAB_LABEL[it.tab]}</span>
                          <span className="rz-nav-hint">{it.hint}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
            <SidebarPromo onMore={() => setShowPromo(true)} />
          </nav>
        )}

        <main className="content">
          {!inPro && <LocalModelsNotice onOpenSetup={() => setLocalSetup(true)} />}
          {!inPro && (
            <header className="content-header">
              <h1>{TAB_LABEL[active]}</h1>
              <p>{TAB_SUMMARY[active]}</p>
            </header>
          )}
          {inPro ? (
            // Apex Pro is separate: its own sign-in + pay-per-call credits, no
            // subscription. onExit returns to the local app (Home).
            <ProTab onExit={goHome} />
          ) : (
            <LocalGate>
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
