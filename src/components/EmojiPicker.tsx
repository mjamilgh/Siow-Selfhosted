import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronLeft,
  Clock,
  Film,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Send,
  Smile,
  Sparkles,
  UploadCloud,
  X,
} from "lucide-react";
import { emojiUrlFor, fileUrlFor, useStore } from "../lib/store";
import {
  EMOJI_CATEGORIES,
  SKIN_TONES,
  UNICODE_EMOJIS,
  applySkinTone,
  findUnicodeEmoji,
  searchUnicodeEmojis,
  type EmojiCategoryId,
  type UnicodeEmoji,
} from "../lib/emojiData";
import {
  frequentUnicode,
  loadEmojiPrefs,
  recordCustomUse,
  recordGifUse,
  recordUnicodeUse,
  type EmojiPrefs,
  type RecentGif,
} from "../lib/emojiPrefs";
import { formatBytes } from "../lib/format";
import { formatGifDimensions, gifErrorKey, isLargeGifResult } from "../lib/gif";
import { desktopPrefersReducedMotion, useEffectiveReduceMotion } from "../lib/motion";
import { useT } from "../i18n";
import type { Attachment, CustomEmoji, GifResult } from "../lib/types";

export type EmojiPickerTab = "emoji" | "server" | "gif";

export type GifSendSource =
  | { kind: "online"; result: GifResult }
  | { kind: "upload"; file: File };

type GifPreviewState =
  | { kind: "online"; result: GifResult }
  | { kind: "upload"; file: File; url: string }
  | { kind: "sentUpload"; attachment: Attachment };

interface EmojiPickerProps {
  tab: EmojiPickerTab;
  onTabChange: (tab: EmojiPickerTab) => void;
  onClose: () => void;
  onPickUnicode: (emoji: string) => void;
  onPickCustom: (emoji: CustomEmoji) => void;
  /** Post a confirmed GIF (already uploaded/ingested as a real attachment). */
  onSendGif: (attachment: Attachment, source: GifSendSource) => void;
  /** Whether the current draft/channel allows posting a message. */
  canSend: boolean;
}

function isSafeHttpUrl(raw: string): boolean {
  return typeof raw === "string" && /^https?:\/\//i.test(raw);
}

/** Decode a stored/typed Unicode sequence into its dataset entry (base or toned). */
function decodeUnicodeSequence(seq: string): UnicodeEmoji | null {
  const direct = findUnicodeEmoji(seq);
  if (direct) return direct;
  for (const tone of SKIN_TONES) {
    if (tone.modifier && seq.endsWith(tone.modifier)) {
      const base = seq.slice(0, -tone.modifier.length);
      const item = findUnicodeEmoji(base);
      if (item?.tone) return item;
    }
  }
  return null;
}

function providerLabel(provider: string | null): string {
  if (!provider) return "";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

export function EmojiPicker({
  tab,
  onTabChange,
  onClose,
  onPickUnicode,
  onPickCustom,
  onSendGif,
  canSend,
}: EmojiPickerProps) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const settings = useStore((s) => s.settings);
  const emojis = useStore((s) => s.emojis);
  const gifConfigured = useStore((s) => s.gifConfigured);
  const gifProvider = useStore((s) => s.gifProvider);
  const searchGifs = useStore((s) => s.searchGifs);
  const ingestGifAttachment = useStore((s) => s.ingestGifAttachment);
  const uploadGifAttachment = useStore((s) => s.uploadGifAttachment);

  const reduceMotion = useEffectiveReduceMotion(desktopPrefersReducedMotion(settings));

  const [prefs, setPrefs] = useState<EmojiPrefs>(() => loadEmojiPrefs());
  const [emojiQuery, setEmojiQuery] = useState("");
  const [category, setCategory] = useState<EmojiCategoryId>("recent");
  const [skinTone, setSkinTone] = useState(0);

  const [gifQuery, setGifQuery] = useState("");
  const [gifStatus, setGifStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [gifResults, setGifResults] = useState<GifResult[]>([]);
  const [gifError, setGifError] = useState<string | null>(null);
  const [forceAnimate, setForceAnimate] = useState(false);
  const [uploadPickError, setUploadPickError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const [preview, setPreview] = useState<GifPreviewState | null>(null);
  const [previewBusy, setPreviewBusy] = useState<"ingest" | "upload" | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [confirmLarge, setConfirmLarge] = useState(false);
  const [previewAnimate, setPreviewAnimate] = useState(false);
  const [mediaDims, setMediaDims] = useState<{ w: number; h: number } | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);

  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const gifFileRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const didInitialGifSearch = useRef(false);
  const gifQueryRef = useRef(gifQuery);
  gifQueryRef.current = gifQuery;

  const tone = SKIN_TONES[Math.min(skinTone, SKIN_TONES.length - 1)]?.modifier ?? "";

  // Focus the search field when the picker opens or the active tab changes.
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      searchRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [tab]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
    },
    []
  );

  const openPreview = useCallback((next: GifPreviewState | null) => {
    if (previewUrlRef.current && (!next || next.kind !== "upload" || next.url !== previewUrlRef.current)) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    if (next?.kind === "upload") previewUrlRef.current = next.url;
    setPreview(next);
    setPreviewError(null);
    setConfirmLarge(false);
    setPreviewAnimate(false);
    setMediaDims(null);
    setUploadProgress(0);
    setUploadPickError(null);
  }, []);

  const runGifSearch = useCallback(
    async (query: string) => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setGifStatus("loading");
      setGifError(null);
      try {
        const res = await searchGifs(query.trim(), ctrl.signal);
        if (ctrl.signal.aborted) return;
        const list = Array.isArray(res.results)
          ? res.results.filter((r) => r && typeof r.id === "string" && isSafeHttpUrl(r.preview_url))
          : [];
        setGifResults(list);
        setGifStatus("ready");
      } catch (e) {
        if (ctrl.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) return;
        setGifError(gifErrorKey(e));
        setGifStatus("error");
      }
    },
    [searchGifs]
  );

  // Initial trending load + debounced search while typing.
  useEffect(() => {
    if (tab !== "gif") {
      abortRef.current?.abort();
      return;
    }
    if (!gifConfigured) {
      setGifStatus("ready");
      return;
    }
    if (!didInitialGifSearch.current) {
      didInitialGifSearch.current = true;
      void runGifSearch("");
      return;
    }
    const handle = window.setTimeout(() => {
      void runGifSearch(gifQueryRef.current);
    }, 350);
    return () => window.clearTimeout(handle);
  }, [tab, gifConfigured, gifQuery, runGifSearch]);

  const enabledEmojis = useMemo(() => emojis.filter((e) => e.enabled), [emojis]);

  const recentUnicode = useMemo(
    () =>
      prefs.unicodeRecent
        .map((seq) => ({ seq, item: decodeUnicodeSequence(seq) }))
        .filter((x): x is { seq: string; item: UnicodeEmoji } => Boolean(x.item)),
    [prefs.unicodeRecent]
  );
  const frequent = useMemo(
    () =>
      frequentUnicode(prefs, 16)
        .map((seq) => ({ seq, item: decodeUnicodeSequence(seq) }))
        .filter((x): x is { seq: string; item: UnicodeEmoji } => Boolean(x.item)),
    [prefs]
  );

  const emojiSearchResults = useMemo(
    () => (emojiQuery.trim() ? searchUnicodeEmojis(emojiQuery, 120) : []),
    [emojiQuery]
  );

  const serverQuery = emojiQuery.trim().toLowerCase();
  const serverFiltered = useMemo(() => {
    if (!serverQuery) return enabledEmojis;
    return enabledEmojis.filter(
      (e) =>
        e.name.toLowerCase().includes(serverQuery) ||
        e.shortcode.toLowerCase().includes(serverQuery) ||
        `:${e.shortcode}:`.includes(serverQuery)
    );
  }, [enabledEmojis, serverQuery]);
  const recentCustom = useMemo(
    () =>
      prefs.customRecent
        .map((id) => enabledEmojis.find((e) => e.id === id))
        .filter((e): e is CustomEmoji => Boolean(e)),
    [prefs.customRecent, enabledEmojis]
  );

  const recentGifs = useMemo(
    () =>
      prefs.gifRecent.filter((g) => {
        if (g.kind === "online") return isSafeHttpUrl(g.result?.preview_url);
        return typeof g.attachment?.url === "string" && g.attachment.url.startsWith("/api/");
      }),
    [prefs.gifRecent]
  );

  const pickUnicode = (item: UnicodeEmoji, value: string) => {
    onPickUnicode(value);
    setPrefs(recordUnicodeUse(value));
  };

  const pickCustom = (emoji: CustomEmoji) => {
    onPickCustom(emoji);
    setPrefs(recordCustomUse(emoji.id));
  };

  const focusFirstCell = () => {
    const el = gridRef.current?.querySelector<HTMLButtonElement>("button[data-emoji-cell]:not([disabled])");
    el?.focus();
  };

  const onGridKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
    const container = gridRef.current;
    if (!container) return;
    const items = Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-emoji-cell]:not([disabled])"));
    if (items.length === 0) return;
    const activeEl = document.activeElement;
    const idx = activeEl instanceof HTMLButtonElement ? items.indexOf(activeEl) : -1;
    let next = -1;
    if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (idx < 0) next = 0;
    else if (e.key === "ArrowRight") next = Math.min(items.length - 1, idx + 1);
    else if (e.key === "ArrowLeft") next = Math.max(0, idx - 1);
    else {
      const dir = e.key === "ArrowDown" ? 1 : -1;
      const cur = items[idx].getBoundingClientRect();
      let best = -1;
      let bestScore = Number.POSITIVE_INFINITY;
      for (let i = 0; i < items.length; i++) {
        if (i === idx) continue;
        const r = items[i].getBoundingClientRect();
        const dy = r.top - cur.top;
        if (dir > 0 ? dy <= cur.height / 2 : dy >= -cur.height / 2) continue;
        const score =
          Math.abs(dy) * 4 + Math.abs(r.left + r.width / 2 - (cur.left + cur.width / 2));
        if (score < bestScore) {
          bestScore = score;
          best = i;
        }
      }
      next = best;
    }
    if (next >= 0) {
      e.preventDefault();
      items[next].focus();
    }
  };

  const renderUnicodeCell = (item: UnicodeEmoji, value: string, key: string) => {
    const name = lang === "fa" ? item.fa : item.en;
    return (
      <button
        key={key}
        type="button"
        className="emoji-cell"
        data-emoji-cell
        data-emoji={value}
        title={name}
        aria-label={t("emoji.insertLabel", { name })}
        onClick={() => pickUnicode(item, value)}
      >
        <span aria-hidden="true">{value}</span>
      </button>
    );
  };

  const renderCustomCell = (emoji: CustomEmoji) => (
    <button
      key={emoji.id}
      type="button"
      className="custom-emoji-cell"
      data-emoji-cell
      data-emoji-id={emoji.id}
      data-emoji-shortcode={emoji.shortcode}
      title={`${emoji.name} — :${emoji.shortcode}:`}
      aria-label={t("emoji.serverInsertLabel", { shortcode: emoji.shortcode })}
      onClick={() => pickCustom(emoji)}
    >
      <img
        src={emojiUrlFor(emoji)}
        alt={t("emoji.customAlt", { name: emoji.name })}
        draggable={false}
        loading="lazy"
      />
      <span className="custom-emoji-code ltr" dir="ltr">
        :{emoji.shortcode}:
      </span>
    </button>
  );

  const selectCategory = (id: EmojiCategoryId) => {
    setEmojiQuery("");
    if (id === "server") {
      onTabChange("server");
      return;
    }
    if (tab !== "emoji") onTabChange("emoji");
    setCategory(id);
  };

  const activeCategory: EmojiCategoryId = tab === "server" ? "server" : category;

  // ------------------------------------------------------------------- GIF tab

  const onPickGifFile = (file: File | null | undefined) => {
    if (!file) return;
    const gifLike = file.type === "image/gif" || /\.gif$/i.test(file.name) || file.type === "";
    if (!gifLike) {
      setUploadPickError(t("gif.uploadInvalidType"));
      return;
    }
    const url = URL.createObjectURL(file);
    openPreview({ kind: "upload", file, url });
  };

  const openOnlinePreview = (result: GifResult) => {
    openPreview({ kind: "online", result });
  };

  const openRecent = (entry: RecentGif) => {
    if (entry.kind === "online") openPreview({ kind: "online", result: entry.result });
    else openPreview({ kind: "sentUpload", attachment: entry.attachment });
  };

  const handleSendPreview = async () => {
    if (!preview || preview.kind === "sentUpload" || previewBusy || !canSend) return;
    setPreviewError(null);
    if (preview.kind === "online") {
      const large = isLargeGifResult(preview.result);
      if (large && !confirmLarge) {
        setConfirmLarge(true);
        return;
      }
      setPreviewBusy("ingest");
      try {
        const att = await ingestGifAttachment(preview.result.id);
        setPrefs(recordGifUse({ kind: "online", result: preview.result, usedAt: Date.now() }));
        onSendGif(att, { kind: "online", result: preview.result });
        openPreview(null);
      } catch (e) {
        setPreviewError(gifErrorKey(e));
      } finally {
        setPreviewBusy(null);
      }
      return;
    }
    const large = preview.file.size > 1_500_000;
    if (large && !confirmLarge) {
      setConfirmLarge(true);
      return;
    }
    setPreviewBusy("upload");
    setUploadProgress(0);
    try {
      const att = await uploadGifAttachment(preview.file, (loaded, total) => {
        if (total > 0) setUploadProgress(Math.min(100, Math.round((loaded / total) * 100)));
      });
      setPrefs(recordGifUse({ kind: "upload", attachment: att, usedAt: Date.now() }));
      onSendGif(att, { kind: "upload", file: preview.file });
      openPreview(null);
    } catch (e) {
      setPreviewError(gifErrorKey(e));
    } finally {
      setPreviewBusy(null);
    }
  };

  const previewShowAnimation = !reduceMotion || previewAnimate || forceAnimate;
  const thumbsAnimated = !reduceMotion || forceAnimate;

  const renderGifTile = (
    key: string,
    previewUrl: string,
    label: string,
    dims: string,
    onClick: () => void,
    extraClass = ""
  ) => (
    <button
      key={key}
      type="button"
      className={`gif-tile ${extraClass}`}
      title={dims ? `${label} (${dims})` : label}
      aria-label={t("gif.previewAria", { title: label })}
      onClick={onClick}
    >
      {thumbsAnimated ? (
        <img src={previewUrl} alt="" loading="lazy" draggable={false} />
      ) : (
        <span className="gif-tile-static">
          <Film size={22} aria-hidden="true" />
          <span className="gif-tile-title">{label}</span>
        </span>
      )}
    </button>
  );

  const renderPreview = () => {
    if (!preview) return null;
    if (preview.kind === "online") {
      const r = preview.result;
      const dims = formatGifDimensions(r.width, r.height);
      const large = isLargeGifResult(r);
      return (
        <div className="gif-preview" role="group" aria-label={t("gif.previewTitle")} data-gif-preview="online">
          <div
            className="gif-preview-media"
            style={r.width > 0 && r.height > 0 ? { aspectRatio: `${r.width} / ${r.height}` } : undefined}
          >
            {previewShowAnimation ? (
              <img
                src={r.preview_url}
                alt={t("gif.previewAlt", { title: r.title || t("gif.untitled") })}
                draggable={false}
                onLoad={(e) =>
                  setMediaDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
                }
              />
            ) : (
              <div className="gif-static">
                <Film size={28} aria-hidden="true" />
                <span>{t("gif.reducedMotionShort")}</span>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPreviewAnimate(true)}>
                  <Play size={13} aria-hidden="true" /> {t("gif.showAnimation")}
                </button>
              </div>
            )}
          </div>
          <div className="gif-preview-body">
            <div className="gif-preview-title" dir="auto">
              {r.title || t("gif.untitled")}
            </div>
            <div className="gif-preview-meta">
              <span>{providerLabel(r.provider || gifProvider)}</span>
              {dims && <span>{dims}</span>}
            </div>
            {large && confirmLarge ? (
              <p className="gif-preview-warning" role="alert">
                {t("gif.largeOnlineWarning", { dimensions: dims || `${r.width}×${r.height}` })}
              </p>
            ) : (
              <p className="gif-preview-hint">{t("gif.previewHint")}</p>
            )}
            {previewError && (
              <div className="gif-preview-error" role="alert">
                <AlertTriangle size={14} aria-hidden="true" /> {t(previewError)}
              </div>
            )}
            <div className="gif-preview-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm gif-send-btn"
                disabled={!canSend || previewBusy !== null}
                onClick={() => void handleSendPreview()}
              >
                {previewBusy === "ingest" ? (
                  <Loader2 size={14} className="spin" aria-hidden="true" />
                ) : (
                  <Send size={14} className="flip-rtl" aria-hidden="true" />
                )}
                {previewBusy === "ingest"
                  ? t("gif.ingesting")
                  : large && confirmLarge
                    ? t("gif.confirmSend")
                    : t("gif.send")}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm gif-back-btn"
                disabled={previewBusy !== null}
                onClick={() => openPreview(null)}
              >
                <ChevronLeft size={14} className="flip-rtl" aria-hidden="true" /> {t("gif.back")}
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (preview.kind === "upload") {
      const file = preview.file;
      const large = file.size > 1_500_000;
      const dims = mediaDims ? `${mediaDims.w} × ${mediaDims.h}` : "";
      return (
        <div className="gif-preview" role="group" aria-label={t("gif.previewTitle")} data-gif-preview="upload">
          <div
            className="gif-preview-media"
            style={mediaDims ? { aspectRatio: `${mediaDims.w} / ${mediaDims.h}` } : undefined}
          >
            {previewShowAnimation || previewBusy ? (
              <img
                src={preview.url}
                alt={t("gif.previewAlt", { title: file.name })}
                draggable={false}
                onLoad={(e) =>
                  setMediaDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
                }
              />
            ) : (
              <div className="gif-static">
                <Film size={28} aria-hidden="true" />
                <span>{t("gif.reducedMotionShort")}</span>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPreviewAnimate(true)}>
                  <Play size={13} aria-hidden="true" /> {t("gif.showAnimation")}
                </button>
              </div>
            )}
          </div>
          <div className="gif-preview-body">
            <div className="gif-preview-title ltr" dir="ltr">
              {file.name}
            </div>
            <div className="gif-preview-meta">
              <span>{t("gif.uploadedLabel")}</span>
              <span>{formatBytes(file.size, lang)}</span>
              {dims && <span>{dims}</span>}
            </div>
            {large && confirmLarge ? (
              <p className="gif-preview-warning" role="alert">
                {t("gif.largeWarning", { size: formatBytes(file.size, lang) })}
              </p>
            ) : (
              <p className="gif-preview-hint">{t("gif.previewHint")}</p>
            )}
            {previewError && (
              <div className="gif-preview-error" role="alert">
                <AlertTriangle size={14} aria-hidden="true" /> {t(previewError)}
              </div>
            )}
            <div className="gif-preview-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm gif-send-btn"
                disabled={!canSend || previewBusy !== null}
                onClick={() => void handleSendPreview()}
              >
                {previewBusy === "upload" ? (
                  <Loader2 size={14} className="spin" aria-hidden="true" />
                ) : (
                  <Send size={14} className="flip-rtl" aria-hidden="true" />
                )}
                {previewBusy === "upload"
                  ? `${t("gif.uploading")} ${uploadProgress}%`
                  : large && confirmLarge
                    ? t("gif.confirmSend")
                    : t("gif.send")}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm gif-back-btn"
                disabled={previewBusy !== null}
                onClick={() => openPreview(null)}
              >
                <ChevronLeft size={14} className="flip-rtl" aria-hidden="true" /> {t("gif.back")}
              </button>
            </div>
          </div>
        </div>
      );
    }

    // Recently sent uploaded GIF: shown for reference; the attachment already
    // belongs to the earlier message, so only preview/download is offered here.
    const att = preview.attachment;
    const dims = mediaDims ? `${mediaDims.w} × ${mediaDims.h}` : "";
    return (
      <div className="gif-preview" role="group" aria-label={t("gif.previewTitle")} data-gif-preview="recent-upload">
        <div
          className="gif-preview-media"
          style={mediaDims ? { aspectRatio: `${mediaDims.w} / ${mediaDims.h}` } : undefined}
        >
          {previewShowAnimation ? (
            <img
              src={fileUrlFor(att)}
              alt={t("gif.previewAlt", { title: att.filename })}
              draggable={false}
              onLoad={(e) => setMediaDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
            />
          ) : (
            <div className="gif-static">
              <Film size={28} aria-hidden="true" />
              <span>{t("gif.reducedMotionShort")}</span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPreviewAnimate(true)}>
                <Play size={13} aria-hidden="true" /> {t("gif.showAnimation")}
              </button>
            </div>
          )}
        </div>
        <div className="gif-preview-body">
          <div className="gif-preview-title ltr" dir="ltr">
            {att.filename}
          </div>
          <div className="gif-preview-meta">
            <span>{t("gif.uploadedLabel")}</span>
            <span>{formatBytes(att.size, lang)}</span>
            {dims && <span>{dims}</span>}
          </div>
          <p className="gif-preview-hint">{t("gif.alreadySent")}</p>
          <div className="gif-preview-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm gif-back-btn"
              onClick={() => openPreview(null)}
            >
              <ChevronLeft size={14} className="flip-rtl" aria-hidden="true" /> {t("gif.back")}
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderRecents = () =>
    recentGifs.length > 0 ? (
      <section className="gif-section gif-recents">
        <h4>{t("gif.recent")}</h4>
        <div className="gif-grid">
          {recentGifs.map((entry, i) => {
            if (entry.kind === "online") {
              const r = entry.result;
              return renderGifTile(
                `recent-online-${r.provider}-${r.id}-${i}`,
                r.preview_url,
                r.title || t("gif.untitled"),
                formatGifDimensions(r.width, r.height),
                () => openRecent(entry),
                "is-recent"
              );
            }
            const att = entry.attachment;
            return renderGifTile(
              `recent-upload-${att.id}`,
              fileUrlFor(att),
              att.filename,
              formatBytes(att.size, lang),
              () => openRecent(entry),
              "is-recent is-uploaded"
            );
          })}
        </div>
      </section>
    ) : null;

  const gifInitialLoading = gifStatus === "idle" || gifStatus === "loading";

  return (
    <div
      ref={rootRef}
      className="emoji-center-pop"
      role="dialog"
      aria-label={t("emoji.pickerTitle")}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="emoji-center-head">
        <div className="emoji-center-tabs" role="tablist" aria-label={t("emoji.pickerTitle")}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "emoji"}
            className={`emoji-tab ${tab === "emoji" ? "active" : ""}`}
            data-emoji-tab="emoji"
            onClick={() => onTabChange("emoji")}
          >
            <Smile size={15} aria-hidden="true" />
            <span>{t("emoji.tabEmoji")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "server"}
            className={`emoji-tab ${tab === "server" ? "active" : ""}`}
            data-emoji-tab="server"
            onClick={() => onTabChange("server")}
          >
            <Sparkles size={15} aria-hidden="true" />
            <span>{t("emoji.tabServer")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "gif"}
            className={`emoji-tab ${tab === "gif" ? "active" : ""}`}
            data-emoji-tab="gif"
            onClick={() => onTabChange("gif")}
          >
            <Film size={15} aria-hidden="true" />
            <span>{t("emoji.tabGif")}</span>
          </button>
        </div>
        <button
          type="button"
          className="icon-btn emoji-center-close"
          onClick={onClose}
          title={t("emoji.close")}
          aria-label={t("emoji.close")}
        >
          <X size={16} />
        </button>
      </div>

      {tab !== "gif" && (
        <div className="emoji-center-search">
          <Search size={15} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            className="emoji-search-input"
            value={emojiQuery}
            onChange={(e) => setEmojiQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                focusFirstCell();
              } else if (e.key === "Enter") {
                e.preventDefault();
                focusFirstCell();
              }
            }}
            placeholder={tab === "server" ? t("emoji.searchServerPlaceholder") : t("emoji.searchPlaceholder")}
            aria-label={tab === "server" ? t("emoji.searchServerLabel") : t("emoji.searchLabel")}
            maxLength={80}
            autoComplete="off"
            spellCheck={false}
          />
          {emojiQuery && (
            <button
              type="button"
              className="emoji-search-clear"
              onClick={() => {
                setEmojiQuery("");
                searchRef.current?.focus();
              }}
              title={t("emoji.clearSearch")}
              aria-label={t("emoji.clearSearch")}
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}

      {tab === "emoji" && (
        <div className="emoji-center-body" role="tabpanel" aria-label={t("emoji.tabEmoji")}>
          <div className="emoji-cat-rail" role="group" aria-label={t("emoji.categoriesLabel")}>
            {EMOJI_CATEGORIES.map((cat) => {
              const active = !emojiQuery.trim() && activeCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  className={`emoji-cat-btn ${active ? "active" : ""}`}
                  data-category={cat.id}
                  aria-pressed={active}
                  title={t(`emoji.category.${cat.id}`)}
                  aria-label={t(`emoji.category.${cat.id}`)}
                  onClick={() => selectCategory(cat.id)}
                >
                  <span aria-hidden="true">{cat.icon}</span>
                </button>
              );
            })}
          </div>
          <div className="emoji-panel">
            <div className="emoji-tone-row" role="group" aria-label={t("emoji.skinTone")}>
              <span className="emoji-tone-label">{t("emoji.skinTone")}</span>
              {SKIN_TONES.map((toneDef, idx) => (
                <button
                  key={toneDef.modifier || "default"}
                  type="button"
                  className={`emoji-tone ${skinTone === idx ? "active" : ""}`}
                  data-skin-tone={idx}
                  style={{ background: toneDef.color }}
                  aria-pressed={skinTone === idx}
                  aria-label={t(`emoji.skinTone.${idx}`)}
                  title={t(`emoji.skinTone.${idx}`)}
                  onClick={() => setSkinTone(idx)}
                />
              ))}
            </div>

            {emojiQuery.trim() ? (
              emojiSearchResults.length === 0 ? (
                <div className="emoji-empty" role="status">
                  {t("emoji.noResults", { query: emojiQuery.trim() })}
                </div>
              ) : (
                <div className="emoji-section">
                  <h4>{t("emoji.searchResults")}</h4>
                  <div className="emoji-grid" ref={gridRef} onKeyDown={onGridKeyDown}>
                    {emojiSearchResults.map((item, i) =>
                      renderUnicodeCell(item, applySkinTone(item, tone), `${item.e}-${i}`)
                    )}
                  </div>
                </div>
              )
            ) : category === "recent" ? (
              <>
                {recentUnicode.length > 0 && (
                  <div className="emoji-section" data-emoji-section="recent">
                    <h4>
                      <Clock size={13} aria-hidden="true" /> {t("emoji.recent")}
                    </h4>
                    <div className="emoji-grid" ref={gridRef} onKeyDown={onGridKeyDown}>
                      {recentUnicode.map(({ seq, item }) => renderUnicodeCell(item, seq, `recent-${seq}`))}
                    </div>
                  </div>
                )}
                {frequent.length > 0 && (
                  <div className="emoji-section" data-emoji-section="frequent">
                    <h4>{t("emoji.frequent")}</h4>
                    <div className="emoji-grid" ref={gridRef} onKeyDown={onGridKeyDown}>
                      {frequent.map(({ seq, item }) => renderUnicodeCell(item, seq, `freq-${seq}`))}
                    </div>
                  </div>
                )}
                {recentUnicode.length === 0 && frequent.length === 0 && (
                  <div className="emoji-empty" role="status">
                    {t("emoji.recentsEmpty")}
                  </div>
                )}
              </>
            ) : (
              <div className="emoji-section" data-emoji-section={category}>
                <h4>{t(`emoji.category.${category}`)}</h4>
                <div className="emoji-grid" ref={gridRef} onKeyDown={onGridKeyDown}>
                  {(UNICODE_EMOJIS[category as Exclude<EmojiCategoryId, "recent" | "server">] ?? []).map(
                    (item, i) => renderUnicodeCell(item, applySkinTone(item, tone), `${item.e}-${i}`)
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "server" && (
        <div className="emoji-center-body server-tab" role="tabpanel" aria-label={t("emoji.tabServer")}>
          <div className="emoji-cat-rail" role="group" aria-label={t("emoji.categoriesLabel")}>
            {EMOJI_CATEGORIES.filter((c) => c.id === "server" || c.id === "recent").map((cat) => (
              <button
                key={cat.id}
                type="button"
                className={`emoji-cat-btn ${cat.id === "server" ? "active" : ""}`}
                data-category={cat.id}
                title={t(`emoji.category.${cat.id}`)}
                aria-label={t(`emoji.category.${cat.id}`)}
                onClick={() => selectCategory(cat.id)}
              >
                <span aria-hidden="true">{cat.icon}</span>
              </button>
            ))}
          </div>
          <div className="emoji-panel">
            {enabledEmojis.length === 0 && !serverQuery ? (
              <div className="emoji-empty server-empty" role="status">
                <strong>{t("emoji.noServerEmojis")}</strong>
                <span>{t("emoji.serverEmptyHint")}</span>
              </div>
            ) : serverFiltered.length === 0 ? (
              <div className="emoji-empty" role="status">
                {t("emoji.noServerResults", { query: emojiQuery.trim() })}
              </div>
            ) : (
              <>
                {!serverQuery && recentCustom.length > 0 && (
                  <div className="emoji-section" data-emoji-section="server-recent">
                    <h4>
                      <Clock size={13} aria-hidden="true" /> {t("emoji.recent")}
                    </h4>
                    <div className="custom-emoji-grid" ref={gridRef} onKeyDown={onGridKeyDown}>
                      {recentCustom.map(renderCustomCell)}
                    </div>
                  </div>
                )}
                <div className="emoji-section" data-emoji-section="server-all">
                  <h4>{serverQuery ? t("emoji.searchResults") : t("emoji.allServerEmojis")}</h4>
                  <div className="custom-emoji-grid" ref={gridRef} onKeyDown={onGridKeyDown}>
                    {serverFiltered.map(renderCustomCell)}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {tab === "gif" && (
        <div
          className={`gif-panel ${dragOver ? "is-dragover" : ""}`}
          role="tabpanel"
          aria-label={t("emoji.tabGif")}
          onDragEnter={(e) => {
            if (!e.dataTransfer?.types?.includes("Files")) return;
            e.preventDefault();
            e.stopPropagation();
            setDragOver(true);
          }}
          onDragOver={(e) => {
            if (!e.dataTransfer?.types?.includes("Files")) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = "copy";
          }}
          onDragLeave={(e) => {
            e.stopPropagation();
            setDragOver(false);
          }}
          onDrop={(e) => {
            if (!e.dataTransfer?.files || e.dataTransfer.files.length === 0) return;
            e.preventDefault();
            e.stopPropagation();
            setDragOver(false);
            onPickGifFile(e.dataTransfer.files[0]);
          }}
        >
          <div className="gif-toolbar">
            <div className="gif-search">
              <Search size={15} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                className="gif-search-input"
                value={gifQuery}
                onChange={(e) => setGifQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (gifConfigured) void runGifSearch(gifQuery);
                  }
                }}
                placeholder={t("gif.searchPlaceholder")}
                aria-label={t("gif.searchLabel")}
                maxLength={100}
                autoComplete="off"
                spellCheck={false}
              />
              {gifQuery && (
                <button
                  type="button"
                  className="emoji-search-clear"
                  onClick={() => {
                    setGifQuery("");
                    searchRef.current?.focus();
                  }}
                  title={t("gif.clearSearch")}
                  aria-label={t("gif.clearSearch")}
                >
                  <X size={13} />
                </button>
              )}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm gif-upload-btn"
              onClick={() => gifFileRef.current?.click()}
              disabled={!canSend}
              title={t("gif.uploadLabel")}
            >
              <UploadCloud size={15} aria-hidden="true" /> {t("gif.upload")}
            </button>
            <input
              ref={gifFileRef}
              type="file"
              accept="image/gif,.gif"
              className="visually-hidden gif-upload-input"
              data-gif-upload-input
              onChange={(e) => {
                onPickGifFile(e.target.files?.[0]);
                e.target.value = "";
              }}
              tabIndex={-1}
            />
          </div>
          <div className="gif-subbar">
            {gifConfigured ? (
              <span className="gif-provider-note">
                {providerLabel(gifProvider) ? t("gif.poweredBy", { provider: providerLabel(gifProvider) }) : ""}
              </span>
            ) : (
              <span className="gif-provider-note">{t("gif.uploadOnlyNote")}</span>
            )}
            {reduceMotion && (
              <button
                type="button"
                className="btn btn-ghost btn-sm gif-motion-toggle"
                onClick={() => setForceAnimate((v) => !v)}
              >
                {forceAnimate ? t("gif.hideAnimations") : t("gif.showAnimations")}
              </button>
            )}
          </div>
          {uploadPickError && (
            <div className="gif-pick-error" role="alert">
              <AlertTriangle size={14} aria-hidden="true" /> {uploadPickError}
            </div>
          )}
          {dragOver && (
            <div className="gif-drop-hint" aria-hidden="true">
              <UploadCloud size={22} /> {t("gif.dropHint")}
            </div>
          )}

          {preview ? (
            renderPreview()
          ) : (
            <div className="gif-content">
              {gifConfigured ? (
                <>
                  {gifInitialLoading && (
                    <div className="gif-state gif-loading" role="status">
                      <Loader2 size={18} className="spin" aria-hidden="true" />
                      <span>{gifQuery.trim() ? t("gif.searching") : t("gif.loading")}</span>
                    </div>
                  )}
                  {gifStatus === "error" && (
                    <div className="gif-state gif-error" role="alert">
                      <AlertTriangle size={18} aria-hidden="true" />
                      <span>{t(gifError ?? "gif.errorGeneric")}</span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void runGifSearch(gifQuery)}
                      >
                        <RefreshCw size={14} aria-hidden="true" /> {t("gif.retry")}
                      </button>
                    </div>
                  )}
                  {gifStatus === "ready" && (
                    <>
                      {!gifQuery.trim() && renderRecents()}
                      <section className="gif-section">
                        <h4>{gifQuery.trim() ? t("gif.results") : t("gif.trending")}</h4>
                        {gifResults.length === 0 ? (
                          <div className="gif-state gif-empty" role="status">
                            {t("gif.empty")}
                          </div>
                        ) : (
                          <div className="gif-grid">
                            {gifResults.map((r) =>
                              renderGifTile(
                                `${r.provider}-${r.id}`,
                                r.preview_url,
                                r.title || t("gif.untitled"),
                                formatGifDimensions(r.width, r.height),
                                () => openOnlinePreview(r)
                              )
                            )}
                          </div>
                        )}
                      </section>
                    </>
                  )}
                </>
              ) : (
                <>
                  <div className="gif-state gif-unavailable" role="note">
                    <Film size={24} aria-hidden="true" />
                    <div>
                      <strong>{t("gif.unavailableTitle")}</strong>
                      <span>{t("gif.unavailableBody")}</span>
                    </div>
                  </div>
                  {renderRecents()}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
