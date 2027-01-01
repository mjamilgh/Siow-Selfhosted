import { ApiError, NetworkError, errorFromResponse } from "./api";
import type { Attachment } from "./types";
import type { TFn } from "../i18n";

export interface DownloadProgress {
  loaded: number;
  /** Total bytes when known (Content-Length / attachment metadata), else null. */
  total: number | null;
  /** 0-100 when total is known, else null (indeterminate spinner). */
  percent: number | null;
}

export interface DownloadOptions {
  onProgress?: (progress: DownloadProgress) => void;
}

export type DownloadResult =
  | { status: "saved"; path: string; filename: string; bytes: number }
  | { status: "browser"; filename: string }
  | { status: "cancelled" };

export interface NativeDownloadFinish {
  path: string;
  filename: string;
  bytes: number;
}

/** Desktop bridge implemented by shared Tauri commands (both editions). */
export interface NativeDownloadBridge {
  pickDownloadPath(defaultFilename: string): Promise<string | null>;
  downloadBegin(targetPath: string): Promise<{ downloadId: string }>;
  downloadWrite(downloadId: string, chunk: Uint8Array): Promise<{ written: number }>;
  downloadFinish(downloadId: string): Promise<NativeDownloadFinish>;
  downloadAbort(downloadId: string): Promise<void>;
}

export interface DownloaderDeps {
  fileUrlFor(att: Attachment): string;
  /** Native Save As + streaming file writer, or null in a plain browser. */
  native: NativeDownloadBridge | null;
  fetchImpl?: typeof fetch;
  /** Browser-only fallback: hand a completed blob to the browser download manager. */
  browserSave(blob: Blob, filename: string): void;
}

const IPC_CHUNK_BYTES = 512 * 1024;

/**
 * Make an attachment filename safe for use as a default Save As file name while
 * preserving Unicode (including Persian), spaces, parentheses and other
 * ordinary filename characters. Only path separators, control characters and
 * Windows-reserved characters are replaced, mirroring server sanitization.
 */
export function safeDownloadFilename(raw: string): string {
  let name = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .trim();
  name = name.replace(/[. ]+$/g, "");
  if (!name || name === "." || name === "..") name = "file";
  if (name.length > 180) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 24 ? name.slice(dot) : "";
    name = name.slice(0, Math.max(1, 180 - ext.length)) + ext;
  }
  return name || "file";
}

function toError(value: unknown, fallback: string): Error {
  if (value instanceof Error) return value;
  if (typeof value === "string" && value.trim()) return new Error(value);
  if (value && typeof value === "object" && "message" in value) {
    const msg = String((value as { message?: unknown }).message ?? "").trim();
    if (msg) return new Error(msg);
  }
  return new Error(fallback);
}

function parseContentLength(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

/**
 * Create a downloader with an in-flight map keyed by attachment id so repeated
 * clicks / concurrent triggers share one transfer instead of duplicating it.
 *
 * Native (Tauri, Server and Client editions): the WebView streams the
 * authenticated attachment response in chunks over raw IPC; the shared Rust
 * commands write to a temp file beside the user-selected destination and
 * atomically replace it on finish. Browser: Blob + anchor download.
 */
export function createDownloader(deps: DownloaderDeps) {
  const active = new Map<string, Promise<DownloadResult>>();

  async function perform(att: Attachment, opts: DownloadOptions): Promise<DownloadResult> {
    const fallbackName = att.filename || "file";
    const native = deps.native;
    let targetPath: string | null = null;
    if (native) {
      try {
        targetPath = await native.pickDownloadPath(fallbackName);
      } catch (e) {
        throw toError(e, "could not open the save dialog");
      }
      if (!targetPath) return { status: "cancelled" };
    }

    const fetchImpl = deps.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl(deps.fileUrlFor(att), {
        method: "GET",
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
    } catch {
      throw new NetworkError("download network error");
    }
    if (!res.ok) throw await errorFromResponse(res);

    const headerTotal = parseContentLength(res.headers?.get?.("content-length") ?? null);

    if (!native || !targetPath) {
      opts.onProgress?.({ loaded: 0, total: headerTotal, percent: headerTotal ? 0 : null });
      let blob: Blob;
      try {
        blob = await res.blob();
      } catch {
        throw new NetworkError("download interrupted");
      }
      const filename = fallbackName;
      try {
        deps.browserSave(blob, filename);
      } catch (e) {
        throw toError(e, "could not start the browser download");
      }
      opts.onProgress?.({ loaded: blob.size, total: headerTotal ?? blob.size, percent: 100 });
      return { status: "browser", filename };
    }

    let downloadId: string;
    try {
      downloadId = (await native.downloadBegin(targetPath)).downloadId;
    } catch (e) {
      throw toError(e, "could not start saving the file");
    }

    let finished = false;
    try {
      const total = headerTotal ?? (Number.isFinite(att.size) && att.size > 0 ? att.size : null);
      let loaded = 0;
      const report = () => {
        opts.onProgress?.({
          loaded,
          total,
          percent: total && total > 0 ? Math.min(100, (loaded / total) * 100) : null,
        });
      };
      report();

      const reader = res.body?.getReader?.();
      if (reader) {
        try {
          while (true) {
            let chunk: { done: boolean; value?: Uint8Array };
            try {
              chunk = await reader.read();
            } catch {
              throw new NetworkError("download interrupted");
            }
            if (chunk.done) break;
            const value = chunk.value;
            if (!value || value.byteLength === 0) continue;
            for (let off = 0; off < value.byteLength; off += IPC_CHUNK_BYTES) {
              const slice = value.subarray(off, Math.min(value.byteLength, off + IPC_CHUNK_BYTES));
              try {
                await native.downloadWrite(downloadId, slice);
              } catch (e) {
                throw toError(e, "could not write the downloaded file");
              }
              loaded += slice.byteLength;
              report();
            }
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
        }
      } else {
        let buffer: ArrayBuffer;
        try {
          buffer = await res.arrayBuffer();
        } catch {
          throw new NetworkError("download interrupted");
        }
        const bytes = new Uint8Array(buffer);
        for (let off = 0; off < bytes.byteLength; off += IPC_CHUNK_BYTES) {
          const slice = bytes.subarray(off, Math.min(bytes.byteLength, off + IPC_CHUNK_BYTES));
          try {
            await native.downloadWrite(downloadId, slice);
          } catch (e) {
            throw toError(e, "could not write the downloaded file");
          }
          loaded += slice.byteLength;
          report();
        }
      }

      let done: NativeDownloadFinish;
      try {
        done = await native.downloadFinish(downloadId);
      } catch (e) {
        throw toError(e, "could not finish saving the file");
      }
      finished = true;
      return {
        status: "saved",
        path: done.path || targetPath,
        filename: done.filename || fallbackName,
        bytes: Number.isFinite(done.bytes) ? done.bytes : loaded,
      };
    } catch (e) {
      if (!finished) {
        try {
          await native.downloadAbort(downloadId);
        } catch {
          // The Rust side also cleans up on finish errors and removes missing ids safely.
        }
      }
      throw e;
    }
  }

  function downloadAttachment(att: Attachment, opts: DownloadOptions = {}): Promise<DownloadResult> {
    const key = att.id || att.url;
    const existing = active.get(key);
    if (existing) return existing;
    let tracked: Promise<DownloadResult>;
    tracked = perform(att, opts).finally(() => {
      if (active.get(key) === tracked) active.delete(key);
    });
    active.set(key, tracked);
    return tracked;
  }

  return {
    downloadAttachment,
    hasActive: (attachmentId: string) => active.has(attachmentId),
  };
}

/**
 * Friendly, localized download failure text. Maps auth/authorization, missing,
 * network and storage failures to actionable messages and keeps server or
 * filesystem detail when it is meaningful.
 */
export function describeDownloadError(e: unknown, filename: string, t: TFn): string {
  const name = filename || "file";
  if (e instanceof ApiError) {
    if (e.status === 401) return t("chat.downloadErrAuth", { name });
    if (e.status === 403) return t("chat.downloadErrForbidden", { name });
    if (e.status === 404 || e.status === 410) return t("chat.downloadErrMissing", { name });
    const fallback = `request failed with status ${e.status}`;
    const detail = e.message && e.message !== fallback ? e.message : "";
    if (detail) return t("chat.downloadErrServerDetail", { name, detail });
    return t("chat.downloadErrServer", { name, status: e.status });
  }
  if (e instanceof NetworkError) return t("chat.downloadErrNetwork", { name });
  const raw = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  if (/network|fetch|connection|interrupted|timed? ?out|abort/i.test(raw)) {
    return t("chat.downloadErrNetwork", { name });
  }
  if (raw.trim()) return t("chat.downloadErrSave", { name, detail: raw.trim() });
  return t("chat.downloadFailed", { name });
}
