import { useStore } from "../lib/store";
import { useT } from "../i18n";

export function LanguageToggle() {
  const lang = useStore((s) => s.settings.language);
  const setLanguage = useStore((s) => s.setLanguage);
  const t = useT(lang);
  return (
    <div className="lang-toggle" role="group" aria-label={t("common.language")}>
      <button
        type="button"
        className={lang === "fa" ? "active" : ""}
        onClick={() => setLanguage("fa")}
        aria-pressed={lang === "fa"}
      >
        فارسی
      </button>
      <button
        type="button"
        className={lang === "en" ? "active" : ""}
        onClick={() => setLanguage("en")}
        aria-pressed={lang === "en"}
      >
        English
      </button>
    </div>
  );
}
