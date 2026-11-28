// Vite `?raw` imports (file contents as a string at build time).
declare module "*?raw" {
  const content: string;
  export default content;
}

// Vite image imports (URL of the bundled file).
declare module "*.png" {
  const url: string;
  export default url;
}
