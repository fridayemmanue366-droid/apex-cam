// "Voice Changer" (owner redesign, 2026-11-29): the old Voice and Audio tabs on
// ONE page, so everything about how you sound is in one place. Both components
// are unchanged; this only stacks them.
import { VoiceTab } from "./VoiceTab";
import { AudioTab } from "./AudioTab";

export function VoiceChangerTab() {
  return (
    <>
      <VoiceTab />
      <AudioTab />
    </>
  );
}
