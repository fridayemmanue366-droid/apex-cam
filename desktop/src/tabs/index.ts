import type { ComponentType } from "react";
import { HomeTab } from "./HomeTab";
import { FaceTab } from "./FaceTab";
import { VoiceChangerTab } from "./VoiceChangerTab";
import { CameraTab } from "./CameraTab";
import { AIModelsTab } from "./AIModelsTab";
import { PerformanceTab } from "./PerformanceTab";
import { RecordingTab } from "./RecordingTab";
import { StreamingTab } from "./StreamingTab";
import { SettingsTab } from "./SettingsTab";

export const TABS = [
  "Home",
  "Face",
  "Voice",
  "Camera",
  "Audio",
  "AI Models",
  "Performance",
  "Recording",
  "Streaming",
  "Apex Pro",
  "Settings",
] as const;

export type TabName = (typeof TABS)[number];

// Customer-facing names + one-line explanations (owner redesign, 2026-11-29: the
// old 10 technical tabs felt scattered). The internal TabName keys stay the
// same so nothing that links to a tab breaks; only what customers SEE changes.
export const TAB_LABEL: Record<TabName, string> = {
  Home: "Start",
  Face: "Face Swap",
  Voice: "Voice Changer",
  Camera: "Camera",
  Audio: "Voice Changer",
  "AI Models": "AI Models",
  Performance: "Speed & Quality",
  Recording: "Record",
  Streaming: "Use in Apps",
  "Apex Pro": "Realz Two Server",
  Settings: "Settings",
};

export const TAB_SUMMARY: Record<TabName, string> = {
  Home: "Your live preview, and how to get started in 3 simple steps.",
  Face: "Choose the face you want to become, and turn face swap on or off.",
  Voice: "Change how you sound — pitch, clean-up, and voice cloning — and send it to your calls.",
  Camera: "Pick your webcam, improve the picture, and blur or replace your background.",
  Audio: "Change how you sound — pitch, clean-up, and voice cloning — and send it to your calls.",
  "AI Models": "Download and manage the AI models that power GPU face swap.",
  Performance: "See how fast it's running, and choose speed or quality.",
  Recording: "Record your Realz Two video or take a screenshot.",
  Streaming: "How to pick Realz Two Cam in WhatsApp, Zoom, Google Meet, TikTok Live, OBS and more.",
  "Apex Pro": "Cloud engines V1, V2 and V3.",
  Settings: "Appearance, help, and our responsible-use rules.",
};

// The Local sidebar: three plain groups instead of one long list of tabs.
// ("Audio" is merged into "Voice Changer"; "Apex Pro" is the Cloud section.)
export interface NavItem { tab: TabName; icon: string; hint: string }
export const LOCAL_NAV: { group: string; items: NavItem[] }[] = [
  { group: "Get started", items: [
    { tab: "Home", icon: "▶", hint: "Preview + 3-step guide" },
    { tab: "Face", icon: "☺", hint: "Choose who you become" },
    { tab: "Voice", icon: "♪", hint: "Change how you sound" },
    { tab: "Camera", icon: "◉", hint: "Webcam & background" },
  ] },
  { group: "Share", items: [
    { tab: "Streaming", icon: "↗", hint: "WhatsApp, Zoom, TikTok…" },
    { tab: "Recording", icon: "●", hint: "Save a video or photo" },
  ] },
  { group: "Advanced", items: [
    { tab: "AI Models", icon: "⬇", hint: "Download the AI" },
    { tab: "Performance", icon: "⚡", hint: "Speed vs quality" },
    { tab: "Settings", icon: "⚙", hint: "Look, help, rules" },
  ] },
];

export { goToTab } from "./nav";

// "Apex Pro" is rendered separately in App.tsx (it takes an onExit prop and
// needs the local sidebar hidden), so it maps to a never-rendered placeholder
// here just to satisfy the Record type.
const ProPlaceholder: ComponentType = () => null;

export const TAB_COMPONENTS: Record<TabName, ComponentType> = {
  Home: HomeTab,
  Face: FaceTab,
  Voice: VoiceChangerTab,
  Camera: CameraTab,
  Audio: VoiceChangerTab,
  "AI Models": AIModelsTab,
  Performance: PerformanceTab,
  Recording: RecordingTab,
  Streaming: StreamingTab,
  "Apex Pro": ProPlaceholder,
  Settings: SettingsTab,
};
