import { downloadAttachment, type Toast } from "./store";
import {
  describeDownloadError,
  type DownloadOptions,
  type DownloadResult,
} from "./download";
import type { Attachment } from "./types";
import type { TFn } from "../i18n";

export interface DownloadFeedbackOptions extends DownloadOptions {
  t: TFn;
  pushToast: (kind: Toast["kind"], text: string) => void;
}

/**
 * Download an attachment and surface the outcome as a toast:
 * - saved (desktop): success toast with saved filename + full path
 * - browser: info toast that the browser download started (filename preserved)
 * - cancelled Save As dialog: no toast / no error
 * - failure: localized, actionable error toast (never a silent no-op)
 */
export async function downloadAttachmentWithFeedback(
  att: Attachment,
  opts: DownloadFeedbackOptions
): Promise<DownloadResult | null> {
  try {
    const result = await downloadAttachment(att, { onProgress: opts.onProgress });
    if (result.status === "saved") {
      opts.pushToast("success", opts.t("chat.downloadSaved", { name: result.filename, path: result.path }));
    } else if (result.status === "browser") {
      opts.pushToast("info", opts.t("chat.downloadStarted", { name: result.filename }));
    }
    return result;
  } catch (e) {
    opts.pushToast("error", describeDownloadError(e, att.filename, opts.t));
    return null;
  }
}
