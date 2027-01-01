// Siow Host store actions.
//
// This module is imported by `store.ts` only in the host build (the import is
// behind the build-time `__SIOW_EDITION__` literal). The Client Edition bundle
// drops this module entirely, together with every host Tauri invoke name.

import { ApiClient, ApiError } from "./api";
import { tauri } from "./tauri";
import { translate } from "../i18n";
import { DEFAULT_BIND_ADDR, DEFAULT_PORT } from "./constants";
import type { HostActions, Store } from "./store";
import type {
  AppSettings,
  ServerPublicInfo,
  StoredHostConfig,
  StoredSession,
  User,
  UserBrief,
} from "./types";

export interface HostActionDeps {
  set: (partial: Partial<Store> | ((s: Store) => Partial<Store>)) => void;
  get: () => Store;
  enterMain: (
    sess: StoredSession,
    user: User,
    server: ServerPublicInfo | null,
    extra?: Partial<Store>
  ) => void;
  teardown: () => void;
  persistSettings: (settings: AppSettings) => void;
  brief: (u: User | UserBrief) => UserBrief;
}

export function createHostActions({
  set,
  get,
  enterMain,
  teardown,
  persistSettings,
  brief,
}: HostActionDeps): HostActions {
  return {
    // --------------------------------------------------------------- host mode

    async hostCreate(config) {
      const lang = get().settings.language;
      set({ hostBusy: "starting" });
      try {
        const res = await tauri.hostStart(config);
        if (!res.token || !res.user) {
          throw new Error("server started, but the owner session could not be created");
        }
        const host: StoredHostConfig = {
          serverName: config.serverName.trim(),
          bindAddr: config.bindAddr,
          port: res.info.port,
          maxUploadMb: config.maxUploadMb,
          maxUsers: res.info.max_users,
          tlsCert: config.tlsCert,
          tlsKey: config.tlsKey,
          publicEndpoint: (res.info.public_endpoint ?? config.publicEndpoint?.trim()) || undefined,
          maxMusicSessions: config.maxMusicSessions ?? 2,
          musicAllowHttpHosts: config.musicAllowHttpHosts ?? [],
          jamendoClientId: config.jamendoClientId?.trim() || undefined,
          gifProvider: config.gifProvider?.trim() || undefined,
          gifApiKey: config.gifApiKey?.trim() || undefined,
          configured: true,
          ownerUsername: config.ownerUsername.trim(),
        };
        const sess: StoredSession = {
          baseUrl: res.info.local_url,
          token: res.token,
          user: brief(res.user),
          serverName: res.info.server_name,
          mode: "host",
        };
        const settings: AppSettings = {
          ...get().settings,
          host,
          session: sess,
          hostOnboarded: true,
          lastClient: undefined,
        };
        set({ hostRunning: true, hostInfo: res.info, hostBusy: null, settings });
        persistSettings(settings);
        const server: ServerPublicInfo = {
          name: res.info.server_name,
          version: get().appInfo?.version ?? "1.0.0",
          max_users: res.info.max_users,
          user_count: Number(res.stats?.user_count ?? 1),
          max_upload_bytes: res.info.max_upload_bytes,
        };
        enterMain(sess, { ...res.user, online: true }, server);
        get().pushToast("success", translate(lang, "toast.serverStarted"));
      } catch (e) {
        set({ hostBusy: null });
        throw new Error(errText(e));
      }
    },

    async hostStartExisting() {
      const st = get();
      const host = st.settings.host;
      if (!host?.configured) throw new Error("host is not configured");
      set({ hostBusy: "starting" });
      try {
        const res = await tauri.hostStart({
          serverName: host.serverName,
          bindAddr: host.bindAddr || DEFAULT_BIND_ADDR,
          port: host.port || DEFAULT_PORT,
          maxUploadMb: host.maxUploadMb,
          maxUsers: host.maxUsers,
          tlsCert: host.tlsCert,
          tlsKey: host.tlsKey,
          publicEndpoint: host.publicEndpoint || undefined,
          maxMusicSessions: host.maxMusicSessions,
          musicAllowHttpHosts: host.musicAllowHttpHosts,
          jamendoClientId: host.jamendoClientId || undefined,
          gifProvider: host.gifProvider || undefined,
          gifApiKey: host.gifApiKey || undefined,
        });
        set({ hostRunning: true, hostInfo: res.info, hostBusy: null });
        if (host.maxUsers !== res.info.max_users) {
          get().hostUpdateConfig({ maxUsers: res.info.max_users });
        }
        if ((host.publicEndpoint || undefined) !== (res.info.public_endpoint || undefined)) {
          get().hostUpdateConfig({ publicEndpoint: res.info.public_endpoint ?? undefined });
        }
        const baseUrl = res.info.local_url;
        const saved = get().settings.session;
        const savedToken = saved?.mode === "host" ? saved.token : null;
        if (savedToken) {
          const api = new ApiClient(baseUrl, savedToken);
          try {
            const me = await api.me();
            const sess: StoredSession = {
              baseUrl,
              token: savedToken,
              user: brief(me.user),
              serverName: me.server.name,
              mode: "host",
            };
            const next: AppSettings = {
              ...get().settings,
              session: sess,
              host: { ...host, ownerUsername: host.ownerUsername ?? me.user.username },
            };
            set({ settings: next });
            persistSettings(next);
            enterMain(sess, me.user, me.server, { hostRunning: true, hostInfo: res.info });
            return { signedIn: true };
          } catch (e) {
            if (!(e instanceof ApiError) || e.status !== 401) throw e;
            // Saved token is no longer valid: the owner has to sign in again.
          }
        }
        return { signedIn: false };
      } catch (e) {
        set({ hostBusy: null });
        throw new Error(errText(e));
      }
    },

    async hostOwnerSignIn(username, password) {
      const info = get().hostInfo;
      if (!info) throw new Error("the server is not running");
      const api = new ApiClient(info.local_url, null);
      const res = await api.login(username.trim(), password);
      const sess: StoredSession = {
        baseUrl: info.local_url,
        token: res.token,
        user: brief(res.user),
        serverName: res.server.name,
        mode: "host",
      };
      const prevHost = get().settings.host;
      const next: AppSettings = {
        ...get().settings,
        session: sess,
        host: prevHost
          ? { ...prevHost, ownerUsername: res.user.username }
          : {
              serverName: info.server_name,
              bindAddr: info.bind_addr,
              port: info.port,
              maxUploadMb: Math.max(1, Math.round(info.max_upload_bytes / (1024 * 1024))),
              maxUsers: info.max_users,
              tlsCert: "",
              tlsKey: "",
              publicEndpoint: info.public_endpoint ?? undefined,
              configured: true,
              ownerUsername: res.user.username,
            },
      };
      set({ settings: next });
      persistSettings(next);
      enterMain(sess, res.user, res.server, { hostRunning: true, hostInfo: info });
    },

    async hostStopAndLeave() {
      set({ hostBusy: "stopping" });
      try {
        await tauri.hostStop();
      } catch (e) {
        console.warn("[siow] host_stop failed:", e);
      }
      const cur = get().settings;
      const next: AppSettings = { ...cur, session: undefined };
      set({ settings: next });
      persistSettings(next);
      teardown();
      set({ phase: "welcome", hostRunning: false, hostInfo: null, hostBusy: null });
    },

    hostUpdateConfig(patch) {
      const cur = get().settings;
      if (!cur.host) return;
      get().updateSettings({ host: { ...cur.host, ...patch } });
    },

    async hostSetMaxUsers(maxUsers) {
      const info = await tauri.hostSetMaxUsers(maxUsers);
      set((s) => ({
        hostInfo: s.hostInfo ? { ...s.hostInfo, max_users: info.max_users } : s.hostInfo,
        server: s.server ? { ...s.server, max_users: info.max_users } : s.server,
      }));
      const host = get().settings.host;
      if (host && host.maxUsers !== info.max_users) {
        get().hostUpdateConfig({ maxUsers: info.max_users });
      }
    },

    async hostRefreshStatus() {
      if (!tauri.isTauri()) return;
      try {
        const st = await tauri.hostStatus();
        if (st.running && st.info) {
          set({ hostRunning: true, hostInfo: st.info });
          const host = get().settings.host;
          if (host && host.maxUsers !== st.info.max_users) {
            get().hostUpdateConfig({ maxUsers: st.info.max_users });
          }
          if (host && (host.publicEndpoint || undefined) !== (st.info.public_endpoint || undefined)) {
            get().hostUpdateConfig({ publicEndpoint: st.info.public_endpoint ?? undefined });
          }
        } else set({ hostRunning: false, hostInfo: null });
      } catch {
        // ignore
      }
    },
  };
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}
