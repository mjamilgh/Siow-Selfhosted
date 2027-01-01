import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { motionDurationMs } from "../lib/motion";
import { useStore } from "../lib/store";
import { useT } from "../i18n";

// Modals that are currently playing their exit transition. Opening another
// modal dismisses them immediately so two dialogs/backdrops never overlap and
// a stale dialog cannot swallow focus or block queries for the live one.
const closingModals = new Set<() => void>();

// Open dialogs in stacking order. Only the topmost dialog handles Escape and
// traps Tab, so a closing (or lower) dialog can never steal keyboard input.
const modalStack: symbol[] = [];

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getAttribute("aria-hidden") !== "true" && el.getClientRects().length > 0
  );
}

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  icon?: ReactNode;
  size?: "sm" | "md" | "lg" | "xl";
  children: ReactNode;
  headerExtra?: ReactNode;
  className?: string;
  closeOnBackdrop?: boolean;
}

export function Modal({ open, onClose, title, icon, size = "md", children, headerExtra, className, closeOnBackdrop = true }: ModalProps) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const tokenRef = useRef<symbol>(Symbol("modal"));
  // Keep the portal mounted briefly after `open` turns false so the exit
  // transition can play. Reopening cancels the pending unmount, so rapid
  // open/close toggles always settle in the open state with no stale timers.
  const [phase, setPhase] = useState<"open" | "closing" | "closed">(open ? "open" : "closed");
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (open) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setPhase("open");
      return;
    }
    if (phase !== "open") return;
    const ms = motionDurationMs("exit");
    if (ms <= 0) {
      setPhase("closed");
      return;
    }
    setPhase("closing");
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setPhase("closed");
    }, ms + 20);
  }, [open, phase]);

  // Clear a pending exit timer if the modal is torn down mid-close.
  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    []
  );

  // Register while closing so a newly opened modal can finish this exit.
  useEffect(() => {
    if (phase !== "closing") return;
    const finish = () => setPhase("closed");
    closingModals.add(finish);
    return () => {
      closingModals.delete(finish);
    };
  }, [phase]);

  // Opening any modal immediately dismisses dialogs that are still fading out.
  useEffect(() => {
    if (!open) return;
    for (const finish of [...closingModals]) finish();
  }, [open]);

  // Dialog focus lifecycle: move focus into the dialog on open and restore it
  // to the opener on close so keyboard users never tab into the page behind.
  useEffect(() => {
    if (!open) return;
    const token = tokenRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    modalStack.push(token);
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      const idx = modalStack.indexOf(token);
      if (idx >= 0) modalStack.splice(idx, 1);
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  // Escape closes only the topmost dialog; Tab / Shift+Tab cycle inside it.
  useEffect(() => {
    if (!open) return;
    const token = tokenRef.current;
    const onKey = (e: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== token) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const items = focusableIn(dialog);
      if (items.length === 0) {
        e.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }
      const active = document.activeElement;
      const idx = active instanceof HTMLElement ? items.indexOf(active) : -1;
      if (!dialog.contains(active) || idx === -1) {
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
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open && phase === "closed") return null;
  // Only the explicit exit phase applies the closing styles. When motion is off
  // the effect unmounts immediately, so no closing frame is ever rendered.
  const closing = phase === "closing" && !open;

  return createPortal(
    <div
      className={`modal-backdrop ${closing ? "is-closing" : ""}`}
      onMouseDown={(e) => {
        if (closeOnBackdrop && !closing && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={`modal modal-${size} ${className ?? ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-hidden={closing || undefined}
        tabIndex={-1}
      >
        <div className="modal-head">
          <div className="modal-title" id={titleId}>
            {icon}
            <div>{title}</div>
          </div>
          <div className="modal-head-extra">
            {headerExtra}
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label={t("common.close")}
              title={t("common.close")}
              disabled={closing}
            >
              <X size={20} />
            </button>
          </div>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>,
    document.body
  );
}
