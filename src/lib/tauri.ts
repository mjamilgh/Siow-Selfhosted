import type {
  AppSettings,
  DesktopShortcutReport,
  DesktopState,
  Diagnostics,
  HostConfig,
  HostReloadTlsResult,
  HostStartResult,
  HostStatus,
  Invite,
  ServerInfo,
  User,
} from "./types";
import type { NativeDownloadFinish } from "./download";
import { safeDownloadFilename } from "./download";

/** Action names understood by the native global-shortcut backend. */
export type ShortcutAction = "show_focus" | "toggle_mic" | "toggle_dnd";

export function isTauri(): boolean {
  return typeof window !== "undefined" && Boolean((window as any).__TAURI_INTERNALS__);
}

async function coreInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    throw new Error("DESKTOP_ONLY");
  }
  const mod = await import("@tauri-apps/api/core");
  return mod.invoke<T>(cmd, args);
}

const LOCAL_KEY = "siow.settings.v1";

/**
 * Host administration bridge. These commands are registered only in the Siow
 * Host binary. The build-time `__SIOW_EDITION__` literal lets the bundler
 * remove this whole block (and every host invoke name) from the Siow Client
 * bundle.
 */
interface HostBridge {
  hostStart(config: HostConfig): Promise<HostStartResult>;
  hostStop(): Promise<void>;
  hostStatus(): Promise<HostStatus>;
  hostSetMaxUsers(maxUsers: number): Promise<ServerInfo>;
  hostCreateInvite(): Promise<Invite>;
  hostListInvites(): Promise<Invite[]>;
  hostRevokeInvite(code: string): Promise<boolean>;
  hostUsers(): Promise<User[]>;
  hostDiagnostics(): Promise<Diagnostics>;
  hostReloadTls(): Promise<HostReloadTlsResult>;
  hostAddFirewallRule(port: number, includePublic: boolean): Promise<string>;
  getPublicIp(): Promise<string | null>;
}

const hostBridge: HostBridge =
  __SIOW_EDITION__ === "host"
    ? {
        hostStart: (config) => coreInvoke<HostStartResult>("host_start", { config }),
        hostStop: () => coreInvoke<void>("host_stop"),
        hostStatus: () => coreInvoke<HostStatus>("host_status"),
        hostSetMaxUsers: (maxUsers) => coreInvoke<ServerInfo>("host_set_max_users", { maxUsers }),
        hostCreateInvite: () => coreInvoke<Invite>("host_create_invite"),
        hostListInvites: () => coreInvoke<Invite[]>("host_list_invites"),
        hostRevokeInvite: (code) => coreInvoke<boolean>("host_revoke_invite", { code }),
        hostUsers: () => coreInvoke<User[]>("host_users"),
        hostDiagnostics: () => coreInvoke<Diagnostics>("host_diagnostics"),
        hostReloadTls: () => coreInvoke<HostReloadTlsResult>("host_reload_tls"),
        hostAddFirewallRule: (port, includePublic) =>
          coreInvoke<string>("host_add_firewall_rule", { port, includePublic }),
        getPublicIp: () => coreInvoke<string | null>("get_public_ip"),
      }
    : ({} as HostBridge);

export const tauri = {
  isTauri,

  async getAppInfo(): Promise<{ version: string; dataDir: string; serverDir: string; settingsPath: string } | null> {
    if (!isTauri()) return null;
    return coreInvoke("get_app_info");
  },

  async loadSettings(): Promise<Partial<AppSettings>> {
    if (!isTauri()) {
      try {
        const raw = localStorage.getItem(LOCAL_KEY);
        return raw ? (JSON.parse(raw) as Partial<AppSettings>) : {};
      } catch {
        return {};
      }
    }
    try {
      const v = await coreInvoke<Partial<AppSettings>>("load_settings");
      return v ?? {};
    } catch {
      return {};
    }
  },

  async saveSettings(settings: AppSettings): Promise<void> {
    if (!isTauri()) {
      try {
        localStorage.setItem(LOCAL_KEY, JSON.stringify(settings));
      } catch {
        // ignore quota errors
      }
      return;
    }
    await coreInvoke("save_settings", { settings });
  },

  async getClientEndpoint(): Promise<string | null> {
    if (__SIOW_EDITION__ !== "client" || !isTauri()) return null;
    return coreInvoke<string | null>("get_client_endpoint");
  },

  async logClientDiagnostic(line: string): Promise<void> {
    if (!isTauri()) {
      console.warn("[siow]", line);
      return;
    }
    if (__SIOW_EDITION__ !== "client") return;
    await coreInvoke<void>("log_client_diagnostic", { line });
  },

  ...hostBridge,

  async openDataFolder(): Promise<string> {
    return coreInvoke("open_data_folder");
  },

  async pickFile(filters?: { name: string; extensions: string[] }[]): Promise<string | null> {
    if (!isTauri()) return null;
    const mod = await import("@tauri-apps/plugin-dialog");
    const selected = await mod.open({
      multiple: false,
      directory: false,
      filters,
    });
    if (!selected || Array.isArray(selected)) return null;
    return selected;
  },

  // ---------------------------------------------------------- native downloads
  // Shared by both editions (Server and Client): a native Save As dialog plus
  // chunked file writes performed by shared Rust commands. No host-only
  // commands or host-only dependencies are involved.

  /** Show the OS Save As dialog, defaulting to the Downloads folder + filename. */
  async pickDownloadPath(defaultFilename: string): Promise<string | null> {
    if (!isTauri()) return null;
    const safeName = safeDownloadFilename(defaultFilename);
    let defaultPath = safeName;
    try {
      const pathMod = await import("@tauri-apps/api/path");
      const dir = await pathMod.downloadDir();
      if (dir && typeof dir === "string") {
        const sep = dir.includes("\\") ? "\\" : "/";
        defaultPath = `${dir.replace(/[\\/]+$/, "")}${sep}${safeName}`;
      }
    } catch {
      // Fall back to a bare filename; the dialog still opens in its last folder.
    }
    const dialogMod = await import("@tauri-apps/plugin-dialog");
    const selected = await dialogMod.save({ defaultPath });
    if (!selected || typeof selected !== "string") return null;
    return selected;
  },

  async downloadBegin(targetPath: string): Promise<{ downloadId: string }> {
    return coreInvoke<{ downloadId: string }>("download_begin", { targetPath });
  },

  async downloadWrite(downloadId: string, chunk: Uint8Array): Promise<{ written: number }> {
    if (!isTauri()) throw new Error("DESKTOP_ONLY");
    const mod = await import("@tauri-apps/api/core");
    return mod.invoke<{ written: number }>("download_write", chunk, {
      headers: { "x-download-id": downloadId },
    });
  },

  async downloadFinish(downloadId: string): Promise<NativeDownloadFinish> {
    return coreInvoke<NativeDownloadFinish>("download_finish", { downloadId });
  },

  async downloadAbort(downloadId: string): Promise<void> {
    return coreInvoke<void>("download_abort", { downloadId });
  },

  // ------------------------------------------------------------ desktop bridge

  async desktopUpdatePrefs(prefs: {
    dnd: boolean;
    minimizeToTray: boolean;
    closeToTray: boolean;
    notificationsEnabled: boolean;
    notificationPreviews: boolean;
  }): Promise<DesktopState | null> {
    if (!isTauri()) return null;
    return coreInvoke<DesktopState>("desktop_update_prefs", prefs);
  },

  async desktopSetDnd(dnd: boolean): Promise<boolean> {
    if (!isTauri()) return dnd;
    return coreInvoke<boolean>("desktop_set_dnd", { dnd });
  },

  async desktopGetState(): Promise<DesktopState | null> {
    if (!isTauri()) return null;
    return coreInvoke<DesktopState>("desktop_get_state");
  },

  async desktopSetAutostart(enabled: boolean): Promise<{ enabled: boolean }> {
    if (!isTauri()) throw new Error("DESKTOP_ONLY");
    return coreInvoke<{ enabled: boolean }>("desktop_set_autostart", { enabled });
  },

  async desktopSetShortcuts(shortcuts: Record<ShortcutAction, string>): Promise<DesktopShortcutReport> {
    if (!isTauri()) return { registered: [], conflicts: [] };
    return coreInvoke<DesktopShortcutReport>("desktop_set_shortcuts", { shortcuts });
  },

  /** Returns true when a notification was shown, false when suppressed (DND/disabled/dedupe). */
  async desktopNotify(title: string, body: string, tag: string): Promise<boolean> {
    if (!isTauri()) return false;
    return coreInvoke<boolean>("desktop_notify", { title, body, tag });
  },

  async desktopShowMain(): Promise<void> {
    if (!isTauri()) return;
    await coreInvoke("desktop_show_main");
  },

  async desktopHideMain(): Promise<void> {
    if (!isTauri()) return;
    await coreInvoke("desktop_hide_main");
  },

  async desktopQuit(): Promise<void> {
    if (!isTauri()) return;
    await coreInvoke("desktop_quit");
  },

  /** Subscribe to a native event (tray/shortcut). Returns an unlisten function. */
  async listenDesktop(event: "desktop://toggle-mic" | "desktop://dnd-changed", cb: (payload: any) => void): Promise<() => void> {
    if (!isTauri()) return () => {};
    try {
      const mod = await import("@tauri-apps/api/event");
      const un = await mod.listen(event, (e) => cb(e.payload));
      return () => {
        try {
          un();
        } catch {
          // ignore
        }
      };
    } catch {
      return () => {};
    }
  },
};

export type HostInfo = ServerInfo;
