import type { TabName } from "./index";

/** Jump to a Local page from inside another page (e.g. the Start page's steps).
 *  App.tsx listens for "rz-nav". Own module so tab components can import it
 *  without a circular import through tabs/index.ts. */
export function goToTab(tab: TabName) {
  window.dispatchEvent(new CustomEvent<TabName>("rz-nav", { detail: tab }));
}
