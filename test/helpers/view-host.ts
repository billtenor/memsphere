import type { Page } from "playwright";

/** Observe the current document on animation frames, using the page's existing timeout. */
export async function waitForViewHostReady(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const root = document.documentElement;
    if (root.dataset.viewHostState === "failed") {
      throw new Error("ViewHost failed: " + document.getElementById("view-host-error")?.textContent);
    }
    if (root.dataset.viewHostState !== "ready") return false;
    const bounds = root.getBoundingClientRect();
    return getComputedStyle(root).visibility === "visible" && bounds.width > 0 && bounds.height > 0;
  });
}
