import { useStore } from "../lib/store";
import { formatNumber, useT } from "../i18n";

/**
 * Ephemeral "typing..." indicator shown just above the composer. The outer
 * container always reserves a fixed height so the composer never jumps when
 * people start or stop typing. Uses a polite live region for screen readers.
 */
export function TypingIndicator({ channelId }: { channelId: string }) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const users = useStore((s) => s.typing[channelId]);
  const list = users ?? [];
  let text = "";
  if (list.length === 1) {
    text = t("typing.one", { name: list[0].display_name || list[0].username });
  } else if (list.length === 2) {
    text = t("typing.two", {
      first: list[0].display_name || list[0].username,
      second: list[1].display_name || list[1].username,
    });
  } else if (list.length > 2) {
    text = t("typing.many", { count: formatNumber(list.length, lang) });
  }
  return (
    <div
      className={`typing-indicator ${list.length > 0 ? "is-visible" : ""}`}
      role="status"
      aria-live="polite"
      aria-label={t("typing.ariaLabel")}
      data-testid="typing-indicator"
    >
      {list.length > 0 && (
        <>
          <span className="typing-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span className="typing-text" dir="auto" data-testid="typing-text">
            {text}
          </span>
        </>
      )}
    </div>
  );
}
