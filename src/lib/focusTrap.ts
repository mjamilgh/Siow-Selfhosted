/**
 * Minimal keyboard-focus helpers for modal-like overlays (lightbox, expanded
 * stream) so Tab / Shift+Tab cycle inside the active surface instead of
 * reaching controls hidden behind it.
 */

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

export function focusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getAttribute("aria-hidden") !== "true" && el.getClientRects().length > 0
  );
}

/** Handle a Tab keydown for `root`: keep focus inside and wrap at the ends. */
export function trapTabKey(e: KeyboardEvent, root: HTMLElement | null): void {
  if (e.key !== "Tab" || !root) return;
  const items = focusableElements(root);
  if (items.length === 0) {
    e.preventDefault();
    root.focus({ preventScroll: true });
    return;
  }
  const active = document.activeElement;
  const idx = active instanceof HTMLElement ? items.indexOf(active) : -1;
  if (!root.contains(active) || idx === -1) {
    e.preventDefault();
    (e.shiftKey ? items[items.length - 1] : items[0]).focus();
    return;
  }
  if (e.shiftKey && idx === 0) {
    e.preventDefault();
    items[items.length - 1].focus();
  } else if (!e.shiftKey && idx === items.length - 1) {
    e.preventDefault();
    items[0].focus();
  }
}
