import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { useStore, type Toast } from "../lib/store";
import { motionDurationMs } from "../lib/motion";
import { useT } from "../i18n";

interface ToastEntry {
  toast: Toast;
  leaving: boolean;
}

function sameToast(a: Toast, b: Toast): boolean {
  return a.id === b.id && a.kind === b.kind && a.text === b.text;
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  const dismiss = useStore((s) => s.dismissToast);
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const [entries, setEntries] = useState<ToastEntry[]>(() => toasts.map((toast) => ({ toast, leaving: false })));
  const timersRef = useRef<Map<number, number>>(new Map());

  // Reconcile store toasts with what is on screen: removed toasts stay around
  // for the short exit animation (dropped immediately when motion is off).
  // Rapid additions/dismissals always converge to the store's current list.
  useEffect(() => {
    setEntries((prev) => {
      const live = new Map(toasts.map((t) => [t.id, t] as const));
      const next: ToastEntry[] = [];
      for (const entry of prev) {
        const updated = live.get(entry.toast.id);
        if (updated) {
          live.delete(entry.toast.id);
          next.push(sameToast(entry.toast, updated) && !entry.leaving ? entry : { toast: updated, leaving: false });
        } else if (!entry.leaving) {
          if (motionDurationMs("exit") > 0) next.push({ toast: entry.toast, leaving: true });
        } else {
          next.push(entry);
        }
      }
      for (const toast of toasts) {
        const added = live.get(toast.id);
        if (added) {
          live.delete(toast.id);
          next.push({ toast: added, leaving: false });
        }
      }
      return next;
    });
  }, [toasts]);

  // Arm exit timers for leaving entries and clear timers that no longer match
  // a leaving entry. Everything is cleared on unmount.
  useEffect(() => {
    const timers = timersRef.current;
    const exitMs = motionDurationMs("exit");
    const leavingIds = new Set<number>();
    for (const entry of entries) {
      if (!entry.leaving) continue;
      leavingIds.add(entry.toast.id);
      if (timers.has(entry.toast.id)) continue;
      const id = window.setTimeout(() => {
        timers.delete(entry.toast.id);
        setEntries((cur) => cur.filter((e) => !(e.leaving && e.toast.id === entry.toast.id)));
      }, exitMs + 20);
      timers.set(entry.toast.id, id);
    }
    for (const [id, handle] of timers) {
      if (!leavingIds.has(id)) {
        window.clearTimeout(handle);
        timers.delete(id);
      }
    }
  }, [entries]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const handle of timers.values()) window.clearTimeout(handle);
      timers.clear();
    };
  }, []);

  if (entries.length === 0) return null;

  return (
    <div className="toasts" role="status" aria-live="polite">
      {entries.map(({ toast, leaving }) => (
        <div
          key={toast.id}
          className={`toast toast-${toast.kind} ${leaving ? "is-leaving" : ""}`}
          aria-hidden={leaving || undefined}
        >
          <span className="toast-icon">
            {toast.kind === "success" ? <CheckCircle2 size={18} /> : toast.kind === "error" ? <AlertTriangle size={18} /> : <Info size={18} />}
          </span>
          <span className="toast-text">{toast.text}</span>
          <button type="button" className="toast-close" onClick={() => dismiss(toast.id)} aria-label={t("common.close")} disabled={leaving}>
            <X size={15} />
          </button>
        </div>
      ))}
    </div>
  );
}
