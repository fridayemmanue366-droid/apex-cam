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

// Vite inline worker import (bundled into the page as a blob worker -- works from
// the packaged app's file:// origin).
declare module "*?worker&inline" {
  const WorkerCtor: { new (): Worker };
  export default WorkerCtor;
}
