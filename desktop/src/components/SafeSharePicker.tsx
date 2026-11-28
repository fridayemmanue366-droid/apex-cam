import { forwardRef, useImperativeHandle, useRef } from "react";

// File picker used by every photo / video / voice-clip upload in the app.
//
// Owner decision (2026-11-28): the SafeShare-only picker is removed — customers
// pick from their normal file explorer again. The component keeps its name and
// its `.click()` handle so none of the callers had to change. (The SafeShare
// listing endpoints in the backend are simply no longer used.)

export interface PickerHandle { click: () => void }

type Kind = "image" | "video" | "audio";
const ACCEPT: Record<Kind, string> = { image: "image/*", video: "video/*", audio: "audio/*" };

export const SafeSharePicker = forwardRef<PickerHandle, {
  kind: Kind;
  onPick: (f: File | undefined) => void;
}>(function SafeSharePicker({ kind, onPick }, ref) {
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => ({ click: () => input.current?.click() }));
  return (
    <input ref={input} type="file" accept={ACCEPT[kind]} hidden
           onChange={(e) => {
             const f = e.target.files?.[0];
             e.target.value = "";          // picking the same file again still fires
             onPick(f);
           }} />
  );
});
