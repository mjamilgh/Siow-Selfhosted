import type { TFn } from "../i18n";

/** Translate a voice engine error code / server message into a friendly message. */
export function describeVoiceError(code: string | null | undefined, t: TFn): string | null {
  if (!code) return null;
  switch (code) {
    case "micDenied":
      return t("voice.micDenied");
    case "noMic":
      return t("voice.noMic");
    case "micBusy":
      return t("voice.micBusy");
    case "micFailed":
      return t("voice.errMicFailed");
    case "micUnsupported":
      return t("voice.micUnsupported");
    case "offline":
      return t("voice.errOffline");
    case "voice.joinTimeout":
      return t("voice.errJoinTimeout");
    case "joinFailed":
      return t("voice.errJoinFailed");
    default:
      break;
  }
  const lower = code.toLowerCase();
  if (lower.includes("full")) return t("voice.full");
  if (lower.includes("already active") || lower.includes("another voice room")) return t("voice.otherRoomActive");
  if (lower.includes("not found")) return t("voice.roomNotFound");
  if (lower.includes("not in the voice room")) return t("voice.notInVoice");
  return t("voice.voiceError", { message: code });
}

/** Translate screen-share error codes / server messages. */
export function describeShareError(code: string | null | undefined, t: TFn): string | null {
  if (!code) return null;
  switch (code) {
    case "onlyOneSharer":
      return t("voice.onlyOneSharer");
    case "notInVoice":
      return t("voice.notInVoice");
    case "shareDenied":
      return t("voice.shareDenied");
    case "shareNoSource":
      return t("voice.shareNoSource");
    case "shareUnsupported":
      return t("voice.shareUnsupported");
    default:
      break;
  }
  const lower = code.toLowerCase();
  if (lower.includes("already sharing")) return t("voice.onlyOneSharer");
  if (lower.startsWith("sharefailed:")) {
    return t("voice.shareError", { message: code.slice("shareFailed:".length) });
  }
  return t("voice.shareError", { message: code });
}
