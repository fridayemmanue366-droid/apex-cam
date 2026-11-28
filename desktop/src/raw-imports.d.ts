// Vite `?raw` imports (file contents as a string at build time).
// Xmax web SDK (Realz Two V3) — loaded lazily; typed loosely at the call site.
declare module "@xmaxai/web-sdk";

declare module "*?raw" {
  const content: string;
  export default content;
}
