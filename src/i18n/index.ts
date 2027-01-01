import { useMemo } from "react";
import { en, fa } from "./dictionaries";
import { hostEn, hostFa } from "./hostDictionary";

export type Lang = "fa" | "en";

// Host administration strings are only merged in the Siow Host build. The
// literal `__SIOW_EDITION__` is replaced at build time, so the Siow Client
// bundle drops `hostDictionary.ts` entirely.
const dicts: Record<Lang, Record<string, string>> =
  __SIOW_EDITION__ === "host"
    ? { fa: { ...fa, ...hostFa }, en: { ...en, ...hostEn } }
    : { fa, en };

export function translate(lang: Lang, key: string, vars?: Record<string, string | number>): string {
  let text = dicts[lang]?.[key] ?? dicts.en[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.split(`{${k}}`).join(String(v));
    }
  }
  return text;
}

export function makeT(lang: Lang) {
  return (key: string, vars?: Record<string, string | number>) => translate(lang, key, vars);
}

export type TFn = ReturnType<typeof makeT>;

/** React hook bound to the current language from the store. */
export function useT(lang: Lang): TFn {
  return useMemo(() => makeT(lang), [lang]);
}

/** Format a number using the active locale's digits. */
export function formatNumber(n: number, lang: Lang): string {
  try {
    return new Intl.NumberFormat(lang === "fa" ? "fa-IR" : "en-US").format(n);
  } catch {
    return String(n);
  }
}

export function applyDocumentLang(lang: Lang) {
  if (typeof document === "undefined") return;
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === "fa" ? "rtl" : "ltr";
}
