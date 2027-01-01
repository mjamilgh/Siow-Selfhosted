import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Copy,
  FolderOpen,
  Globe2,
  Info,
  KeyRound,
  Loader2,
  MonitorUp,
  Network,
  Play,
  Plus,
  RefreshCw,
  Router,
  Save,
  Server,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
  Users,
  Volume2,
  WifiOff,
  XCircle,
} from "lucide-react";
import { Modal } from "./Modal";
import { Avatar } from "./Avatar";
import { errText, useStore } from "../lib/store";
import { tauri } from "../lib/tauri";
import { copyToClipboard, formatDateTime, formatUptime } from "../lib/format";
import type { Diagnostics, Invite, User } from "../lib/types";
import { DEFAULT_BIND_ADDR, DEFAULT_PORT, MIN_MAX_USERS } from "../lib/constants";
import { isLoopbackHostname, normalizeServerUrl } from "../lib/api";
import { useT, formatNumber, type TFn } from "../i18n";

function categoryInfo(v: unknown, t: TFn): { key: "public" | "private" | "domain" | "other"; label: string } {
  const s = String(v ?? "").toLowerCase();
  if (s === "0" || s === "public") return { key: "public", label: t("hostDash.catPublic") };
  if (s === "1" || s === "private") return { key: "private", label: t("hostDash.catPrivate") };
  if (s === "2" || s === "domainauthenticated" || s === "domain") {
    return { key: "domain", label: t("hostDash.catDomain") };
  }
  return { key: "other", label: String(v ?? "?") };
}

function AddrRow({
  label,
  url,
  note,
  onCopy,
  copyLabel,
}: {
  label: string;
  url: string;
  note?: string;
  onCopy: () => void;
  copyLabel: string;
}) {
  return (
    <div className="addr-row">
      <div className="addr-info">
        <span className="addr-label">
          {label}
          {note ? <span className="addr-note"> · {note}</span> : null}
        </span>
        <code className="addr-url ltr" dir="ltr">
          {url}
        </code>
      </div>
      <button type="button" className="btn btn-secondary btn-sm" onClick={onCopy} title={copyLabel}>
        <Copy size={14} />
        {copyLabel}
      </button>
    </div>
  );
}

export function HostDashboard({ open }: { open: boolean }) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const hostInfo = useStore((s) => s.hostInfo);
  const hostRunning = useStore((s) => s.hostRunning);
  const hostBusy = useStore((s) => s.hostBusy);
  const settings = useStore((s) => s.settings);
  const appInfo = useStore((s) => s.appInfo);
  const closeHostModal = useStore((s) => s.openHostModal);
  const pushToast = useStore((s) => s.pushToast);
  const hostStopAndLeave = useStore((s) => s.hostStopAndLeave);
  const hostStartExisting = useStore((s) => s.hostStartExisting);
  const hostUpdateConfig = useStore((s) => s.hostUpdateConfig);
  const hostSetMaxUsers = useStore((s) => s.hostSetMaxUsers);
  const server = useStore((s) => s.server);

  const hostCfg = settings.host;
  const running = Boolean(hostInfo) && hostRunning;
  const port = hostInfo?.port ?? hostCfg?.port ?? DEFAULT_PORT;

  const [invites, setInvites] = useState<Invite[]>([]);
  const [members, setMembers] = useState<User[]>([]);
  const [diag, setDiag] = useState<Diagnostics | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [diagLoading, setDiagLoading] = useState(false);
  const [fwBusy, setFwBusy] = useState(false);
  const [includePublic, setIncludePublic] = useState(false);
  const [publicIp, setPublicIp] = useState<string | null>(null);
  const [ipBusy, setIpBusy] = useState(false);
  const [ipFailed, setIpFailed] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [starting, setStarting] = useState(false);
  const [tlsBusy, setTlsBusy] = useState(false);

  const [cfg, setCfg] = useState({
    serverName: "",
    bindAddr: DEFAULT_BIND_ADDR,
    port: "",
    maxUploadMb: "",
    maxUsers: "",
    publicEndpoint: "",
    tlsCert: "",
    tlsKey: "",
    maxMusicSessions: "2",
    musicAllowHttpHosts: "",
    jamendoClientId: "",
    gifProvider: "",
    gifApiKey: "",
  });
  const [configError, setConfigError] = useState<string | null>(null);

  const copy = useCallback(
    async (text: string, okMessage: string) => {
      const ok = await copyToClipboard(text);
      if (ok) pushToast("success", okMessage);
      else pushToast("error", t("toast.copyFailed"));
    },
    [pushToast, t]
  );

  const refresh = useCallback(async () => {
    if (!tauri.isTauri()) return;
    setLoading(true);
    try {
      const [inv, mem, dg] = await Promise.allSettled([
        tauri.hostListInvites(),
        tauri.hostUsers(),
        tauri.hostDiagnostics(),
      ]);
      if (inv.status === "fulfilled") setInvites(inv.value);
      if (mem.status === "fulfilled") setMembers(mem.value);
      if (dg.status === "fulfilled") setDiag(dg.value);
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshDiag = useCallback(async () => {
    if (!tauri.isTauri()) return;
    setDiagLoading(true);
    try {
      const dg = await tauri.hostDiagnostics();
      setDiag(dg);
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setDiagLoading(false);
    }
  }, [pushToast]);

  // Load fresh data every time the dashboard opens.
  useEffect(() => {
    if (!open) return;
    setConfirmStop(false);
    setConfigError(null);
    void refresh();
  }, [open, refresh]);

  // Sync the editable configuration with the stored host settings.
  useEffect(() => {
    if (!open || !hostCfg) return;
    setCfg({
      serverName: hostCfg.serverName,
      bindAddr: hostCfg.bindAddr || DEFAULT_BIND_ADDR,
      port: String(hostCfg.port),
      maxUploadMb: String(hostCfg.maxUploadMb),
      maxUsers: String(hostCfg.maxUsers ?? hostInfo?.max_users ?? server?.max_users ?? 5),
      publicEndpoint: hostCfg.publicEndpoint ?? hostInfo?.public_endpoint ?? "",
      tlsCert: hostCfg.tlsCert ?? "",
      tlsKey: hostCfg.tlsKey ?? "",
      maxMusicSessions: String(hostCfg.maxMusicSessions ?? 2),
      musicAllowHttpHosts: (hostCfg.musicAllowHttpHosts ?? []).join("\n"),
      jamendoClientId: hostCfg.jamendoClientId ?? "",
      gifProvider: hostCfg.gifProvider ?? "",
      gifApiKey: hostCfg.gifApiKey ?? "",
    });
  }, [open, hostCfg, hostInfo?.max_users, hostInfo?.public_endpoint, server?.max_users]);

  const createInvite = async () => {
    setCreating(true);
    try {
      const inv = await tauri.hostCreateInvite();
      setInvites((prev) => [inv, ...prev.filter((i) => i.code !== inv.code)]);
      await copy(inv.code, t("hostDash.inviteCopied"));
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setCreating(false);
    }
  };

  const revokeInvite = async (code: string) => {
    try {
      await tauri.hostRevokeInvite(code);
      setInvites((prev) => prev.filter((i) => i.code !== code));
      await refreshDiag();
    } catch (e) {
      pushToast("error", errText(e));
    }
  };

  const addFirewall = async () => {
    setFwBusy(true);
    try {
      await tauri.hostAddFirewallRule(port, includePublic);
      pushToast("success", t("hostDash.firewallAdded"));
      await refreshDiag();
    } catch (e) {
      pushToast("error", t("hostDash.firewallFailed", { message: errText(e) }));
    } finally {
      setFwBusy(false);
    }
  };

  const reloadTls = async () => {
    setTlsBusy(true);
    try {
      const res = await tauri.hostReloadTls();
      if (res.ok) {
        pushToast("success", t("hostDash.tlsReloadOk"));
      } else {
        pushToast("error", t("hostDash.tlsReloadFailed", { message: res.error ?? "" }));
      }
      setDiag((d) => (d ? { ...d, tlsDiagnostics: res.diagnostics } : d));
      await refreshDiag();
    } catch (e) {
      pushToast("error", t("hostDash.tlsReloadFailed", { message: errText(e) }));
    } finally {
      setTlsBusy(false);
    }
  };

  const checkPublicIp = async () => {
    setIpBusy(true);
    setIpFailed(false);
    try {
      const ip = await tauri.getPublicIp();
      if (ip) {
        setPublicIp(ip);
      } else {
        setIpFailed(true);
        pushToast("error", t("hostDash.publicIpFailed"));
      }
    } catch {
      setIpFailed(true);
      pushToast("error", t("hostDash.publicIpFailed"));
    } finally {
      setIpBusy(false);
    }
  };

  const openFolder = async () => {
    try {
      await tauri.openDataFolder();
    } catch (e) {
      pushToast("error", errText(e));
    }
  };

  const startServer = async () => {
    setStarting(true);
    try {
      const res = await hostStartExisting();
      if (res.signedIn) {
        pushToast("success", t("toast.serverStarted"));
        await refresh();
      }
    } catch (e) {
      pushToast("error", t("hostDash.startFailed", { message: errText(e) }));
    } finally {
      setStarting(false);
    }
  };

  const saveConfig = async () => {
    const name = cfg.serverName.trim();
    const portNum = Number(cfg.port);
    const mb = Number(cfg.maxUploadMb);
    if (!name || name.length > 48) {
      setConfigError(t("hostSetup.errServerName"));
      return;
    }
    if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
      setConfigError(t("hostSetup.errPort"));
      return;
    }
    if (!Number.isFinite(mb) || mb < 1 || mb > 4096) {
      setConfigError(t("hostSetup.errUpload"));
      return;
    }
    const maxUsersRaw = cfg.maxUsers.trim();
    const maxUsers = Number(maxUsersRaw);
    if (
      !maxUsersRaw ||
      !/^\d+$/.test(maxUsersRaw) ||
      !Number.isSafeInteger(maxUsers) ||
      maxUsers < MIN_MAX_USERS
    ) {
      setConfigError(t("hostDash.errMemberLimit"));
      return;
    }
    const maxMusicRaw = cfg.maxMusicSessions.trim();
    const maxMusicSessions = Number(maxMusicRaw);
    if (!maxMusicRaw || !Number.isInteger(maxMusicSessions) || maxMusicSessions < 1 || maxMusicSessions > 8) {
      setConfigError(t("hostDash.errMaxMusicSessions"));
      return;
    }
    const allowHttpHosts = Array.from(
      new Set(
        cfg.musicAllowHttpHosts
          .split(/[\s,;]+/)
          .map((h) => h.trim().toLowerCase().replace(/\.+$/, ""))
          .filter(Boolean)
      )
    );
    if (
      allowHttpHosts.some(
        (h) =>
          h.length > 253 ||
          h.includes("/") ||
          h.includes(":") ||
          h.includes("@") ||
          /[\s\u0000-\u001f\u007f]/.test(h)
      )
    ) {
      setConfigError(t("hostDash.errMusicAllowHttpHosts"));
      return;
    }
    const jamendoClientId = cfg.jamendoClientId.trim();
    if (jamendoClientId && !/^[A-Za-z0-9._-]{1,128}$/.test(jamendoClientId)) {
      setConfigError(t("hostDash.errJamendoClientId"));
      return;
    }
    const gifProvider = cfg.gifProvider.trim().toLowerCase();
    if (gifProvider && gifProvider !== "giphy" && gifProvider !== "tenor") {
      setConfigError(t("hostDash.errGifProvider"));
      return;
    }
    const gifApiKey = cfg.gifApiKey.trim();
    if (gifApiKey && !/^[A-Za-z0-9._-]{1,200}$/.test(gifApiKey)) {
      setConfigError(t("hostDash.errGifApiKey"));
      return;
    }
    if ((gifProvider.length > 0) !== (gifApiKey.length > 0)) {
      setConfigError(t("hostDash.errGifPair"));
      return;
    }
    let publicEndpoint = "";
    if (cfg.publicEndpoint.trim()) {
      try {
        publicEndpoint = normalizeServerUrl(cfg.publicEndpoint);
      } catch {
        setConfigError(t("hostSetup.errEndpoint"));
        return;
      }
    }
    const tlsCert = cfg.tlsCert.trim();
    const tlsKey = cfg.tlsKey.trim();
    if ((tlsCert.length > 0) !== (tlsKey.length > 0)) {
      setConfigError(t("hostSetup.errTlsBoth"));
      return;
    }
    // The embedded server refuses plaintext on non-loopback binds; mirror that
    // rule here so the host sees the problem when saving instead of on restart.
    if (!tlsCert && !isLoopbackHostname(cfg.bindAddr)) {
      setConfigError(t("hostSetup.errTlsRequired"));
      return;
    }
    setConfigError(null);
    hostUpdateConfig({
      serverName: name,
      port: portNum,
      bindAddr: cfg.bindAddr,
      maxUploadMb: Math.round(mb),
      maxUsers,
      publicEndpoint: publicEndpoint || undefined,
      tlsCert,
      tlsKey,
      maxMusicSessions,
      musicAllowHttpHosts: allowHttpHosts,
      jamendoClientId: jamendoClientId || undefined,
      gifProvider: gifProvider || undefined,
      gifApiKey: gifApiKey || undefined,
    });
    if (running) {
      // The member limit is persisted in the server database and applies live;
      // lowering it never removes existing members.
      try {
        await hostSetMaxUsers(maxUsers);
      } catch (e) {
        setConfigError(errText(e));
        return;
      }
      pushToast("success", t("hostDash.memberLimitSaved"));
    } else {
      pushToast("success", t("hostDash.configSaved"));
    }
  };

  const stats = diag?.stats;
  const uptimeSecs = typeof stats?.uptime_secs === "number" ? stats.uptime_secs : 0;
  const onlineUsers = typeof stats?.online_users === "number" ? stats.online_users : 0;
  const totalUsers =
    running && typeof server?.user_count === "number"
      ? server.user_count
      : typeof stats?.user_count === "number"
        ? stats.user_count
        : hostInfo?.owner
          ? members.length || 1
          : members.length;
  const memberLimit = hostInfo?.max_users ?? server?.max_users ?? hostCfg?.maxUsers ?? 5;
  const voiceMembers = typeof stats?.voice_members === "number" ? stats.voice_members : 0;

  const lanAddrs = (hostInfo?.lan_urls ?? []).filter((a) => a.kind === "lan");
  const tsAddrs = (hostInfo?.lan_urls ?? []).filter((a) => a.kind === "tailscale");
  const otherAddrs = (hostInfo?.lan_urls ?? []).filter((a) => a.kind !== "lan" && a.kind !== "tailscale");
  const dataDir = hostInfo?.data_dir ?? appInfo?.dataDir ?? "";
  const publicAddress = (hostInfo?.public_endpoint ?? hostCfg?.publicEndpoint ?? "").trim();

  const copyAddrLabel = t("hostDash.copyAddress");

  return (
    <Modal
      open={open}
      onClose={() => closeHostModal(false)}
      title={t("hostDash.title")}
      icon={<Server size={20} />}
      size="xl"
    >
      <div className="dash">
        {/* ------------------------------------------------------------ status */}
        <div className={`card dash-status ${running ? "is-running" : "is-stopped"}`}>
          <div className="dash-status-main">
            <span className={`status-pill ${running ? "ok" : "off"}`}>
              {running ? <CheckCircle2 size={14} /> : <WifiOff size={14} />}
              {running ? t("hostDash.running") : t("hostDash.stopped")}
            </span>
            <div className="dash-status-text">
              <div className="dash-server-name-line">
                <div className="dash-server-name">{hostInfo?.server_name ?? hostCfg?.serverName ?? "Siow"}</div>
                <span className="dash-port-pill" title={t("hostDash.portServices")}>
                  <Network size={13} />
                  {t("hostDash.portPill", { port })}
                </span>
              </div>
              <div className="dash-server-sub">
                {running ? (
                  hostInfo?.tls ? (
                    <>
                      <ShieldCheck size={13} />
                      <span>{t("hostDash.tlsOn")}</span>
                    </>
                  ) : (
                    <>
                      <AlertTriangle size={13} />
                      <span>{t("hostDash.tlsOff")}</span>
                    </>
                  )
                ) : (
                  <span>{t("hostDash.stoppedInfo")}</span>
                )}
              </div>
            </div>
          </div>

          <div className="dash-status-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void refresh()} disabled={loading}>
              {loading ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
              {t("hostDash.refresh")}
            </button>
            {running && !confirmStop && (
              <button type="button" className="btn btn-danger btn-sm" onClick={() => setConfirmStop(true)}>
                <Square size={14} />
                {t("hostDash.stop")}
              </button>
            )}
            {running && confirmStop && (
              <div className="dash-confirm" role="alertdialog">
                <span>{t("hostDash.stopConfirm")}</span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmStop(false)}>
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => void hostStopAndLeave()}
                  disabled={hostBusy === "stopping"}
                >
                  {hostBusy === "stopping" ? <Loader2 size={14} className="spin" /> : <Square size={13} />}
                  {hostBusy === "stopping" ? t("hostDash.stopping") : t("hostDash.confirmStop")}
                </button>
              </div>
            )}
            {!running && hostCfg?.configured && !confirmStop && (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void startServer()} disabled={starting}>
                {starting ? <Loader2 size={15} className="spin" /> : <Play size={15} />}
                {starting ? t("hostDash.starting") : t("hostDash.start")}
              </button>
            )}
          </div>
        </div>

        {running && (
          <div className="dash-stats">
            <div className="stat-tile">
              <Clock3 size={17} />
              <div>
                <div className="stat-value">{formatUptime(uptimeSecs, lang)}</div>
                <div className="stat-label">{t("hostDash.uptime")}</div>
              </div>
            </div>
            <div className="stat-tile">
              <Users size={17} />
              <div>
                <div className="stat-value">{formatNumber(onlineUsers, lang)}</div>
                <div className="stat-label">{t("hostDash.online")}</div>
              </div>
            </div>
            <div className="stat-tile">
              <Server size={17} />
              <div>
                <div className="stat-value">
                  <span dir="ltr">
                    {formatNumber(totalUsers, lang)} / {formatNumber(memberLimit, lang)}
                  </span>
                </div>
                <div className="stat-label">{t("hostDash.members")}</div>
              </div>
            </div>
            <div className="stat-tile">
              <Volume2 size={17} />
              <div>
                <div className="stat-value">{formatNumber(voiceMembers, lang)}</div>
                <div className="stat-label">{t("hostDash.voiceMembers")}</div>
              </div>
            </div>
          </div>
        )}

        <div className="dash-grid">
          {/* ------------------------------------------------------ left column */}
          <div className="dash-col">
            <section className="card dash-card">
              <h3 className="section-title">
                <Globe2 size={17} />
                {t("hostDash.address")}
              </h3>

              {running && hostInfo ? (
                <div className="addr-list">
                  {publicAddress && (
                    <AddrRow
                      label={t("hostDash.publicAddress")}
                      url={publicAddress}
                      onCopy={() => void copy(publicAddress, t("common.copied"))}
                      copyLabel={copyAddrLabel}
                    />
                  )}
                  <AddrRow
                    label={t("hostDash.localAddress")}
                    url={hostInfo.local_url}
                    onCopy={() => void copy(hostInfo.local_url, t("common.copied"))}
                    copyLabel={copyAddrLabel}
                  />
                  {lanAddrs.map((a) => (
                    <AddrRow
                      key={`lan-${a.ip}`}
                      label={t("hostDash.lanAddress")}
                      note={a.interface}
                      url={a.url}
                      onCopy={() => void copy(a.url, t("common.copied"))}
                      copyLabel={copyAddrLabel}
                    />
                  ))}
                  {tsAddrs.map((a) => (
                    <AddrRow
                      key={`ts-${a.ip}`}
                      label={t("hostDash.tailscaleAddress")}
                      note={a.interface}
                      url={a.url}
                      onCopy={() => void copy(a.url, t("common.copied"))}
                      copyLabel={copyAddrLabel}
                    />
                  ))}
                  {otherAddrs.map((a) => (
                    <AddrRow
                      key={`other-${a.ip}`}
                      label={t("hostDash.otherAddress")}
                      note={a.interface}
                      url={a.url}
                      onCopy={() => void copy(a.url, t("common.copied"))}
                      copyLabel={copyAddrLabel}
                    />
                  ))}
                  {lanAddrs.length === 0 && tsAddrs.length === 0 && (
                    <div className="empty-note">{t("hostDash.noLan")}</div>
                  )}
                </div>
              ) : (
                <div className="empty-note">{t("hostDash.offlineHint")}</div>
              )}
            </section>

            {/* ----------------------------------------------------- diagnostics */}
            <section className="card dash-card">
              <div className="dash-card-head">
                <h3 className="section-title">
                  <ShieldCheck size={17} />
                  {t("hostDash.diagnostics")}
                </h3>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void refreshDiag()}
                  disabled={diagLoading || !running}
                >
                  {diagLoading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                  {diagLoading ? t("hostDash.diagRunning") : t("hostDash.diagRefresh")}
                </button>
              </div>

              {!running && <div className="empty-note">{t("hostDash.noDiagnostics")}</div>}

              {running && diag?.running && (
                <>
                  <ul className="diag-list">
                    <li className="diag-row">
                      {diag.localTcpListening ? (
                        <CheckCircle2 size={17} className="ok" />
                      ) : (
                        <XCircle size={17} className="bad" />
                      )}
                      <span>{diag.localTcpListening ? t("hostDash.tcpOk", { port }) : t("hostDash.tcpFail", { port })}</span>
                    </li>
                    {!diag.tls && (
                      <li className="diag-row">
                        {diag.localHttpHealthy ? (
                          <CheckCircle2 size={17} className="ok" />
                        ) : (
                          <XCircle size={17} className="bad" />
                        )}
                        <span>{diag.localHttpHealthy ? t("hostDash.healthOk", { port }) : t("hostDash.healthFail", { port })}</span>
                      </li>
                    )}
                    {(diag.lanChecks ?? []).map((c) => (
                      <li key={`${c.ip}-${c.interface}`} className="diag-row">
                        {c.tcpReachable ? (
                          <CheckCircle2 size={17} className="ok" />
                        ) : (
                          <XCircle size={17} className="bad" />
                        )}
                        <span>
                          {t("hostDash.lanCheck", { url: c.url })}
                          {c.interface ? <span className="diag-note"> · {c.interface}</span> : null}
                        </span>
                      </li>
                    ))}
                  </ul>

                  {/* TLS / HTTPS transport diagnostics */}
                  {diag.tlsDiagnostics?.enabled && (
                    <div className="dash-sub tls-diag">
                      <div className="dash-card-head">
                        <div className="dash-sub-title">
                          <ShieldCheck size={15} />
                          {t("hostDash.tlsTitle")}
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void reloadTls()}
                          disabled={tlsBusy}
                        >
                          {tlsBusy ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
                          {t("hostDash.tlsReload")}
                        </button>
                      </div>
                      {diag.tlsProbe && (
                        <div className="diag-row">
                          {diag.tlsProbe.tls_handshake_ok && diag.tlsProbe.http_health_ok ? (
                            <CheckCircle2 size={17} className="ok" />
                          ) : (
                            <XCircle size={17} className="bad" />
                          )}
                          <span>
                            {diag.tlsProbe.tls_handshake_ok && diag.tlsProbe.http_health_ok
                              ? t("hostDash.tlsProbeOk", { port })
                              : t("hostDash.tlsProbeFail", { message: diag.tlsProbe.error ?? "" })}
                            {diag.tlsProbe.tls_handshake_ok && diag.tlsProbe.http_health_ok && diag.tlsProbe.server_name && (
                              <span className="diag-note">
                                {" "}
                                ·{" "}
                                {diag.tlsProbe.publicly_trusted
                                  ? t("hostDash.tlsProbeTrusted", { sni: diag.tlsProbe.server_name })
                                  : t("hostDash.tlsProbePinned")}
                              </span>
                            )}
                          </span>
                        </div>
                      )}
                      {diag.tlsDiagnostics.cert ? (
                        <div className="tls-details">
                          <div className="tls-row">
                            <span className="tls-key">{t("hostDash.tlsCertSubject")}</span>
                            <span className="tls-val ltr" dir="ltr">{diag.tlsDiagnostics.cert.subject}</span>
                          </div>
                          <div className="tls-row">
                            <span className="tls-key">{t("hostDash.tlsIssuer")}</span>
                            <span className="tls-val ltr" dir="ltr">{diag.tlsDiagnostics.cert.issuer}</span>
                          </div>
                          <div className="tls-row">
                            <span className="tls-key">{t("hostDash.tlsValidUntil")}</span>
                            <span className="tls-val ltr" dir="ltr">
                              {formatDateTime(diag.tlsDiagnostics.cert.not_after, lang) || diag.tlsDiagnostics.cert.not_after}
                            </span>
                          </div>
                          <div className="tls-row">
                            <span className="tls-key">{t("hostDash.tlsSan")}</span>
                            <span className="tls-val ltr" dir="ltr">
                              {[...diag.tlsDiagnostics.cert.dns_names, ...diag.tlsDiagnostics.cert.ip_addresses].join(", ") || "—"}
                            </span>
                          </div>
                          <div className="tls-row">
                            <span className="tls-key">{t("hostDash.tlsStatusLabel")}</span>
                            <span className="tls-val">
                              {diag.tlsDiagnostics.cert.expired ? (
                                <span className="tls-badge bad">
                                  <XCircle size={13} /> {t("hostDash.tlsExpired")}
                                </span>
                              ) : diag.tlsDiagnostics.cert.renewal_due ? (
                                <span className="tls-badge warn">
                                  <AlertTriangle size={13} />{" "}
                                  {t("hostDash.tlsDaysLeft", { days: formatNumber(Math.max(0, diag.tlsDiagnostics.cert.days_remaining), lang) })} ·{" "}
                                  {t("hostDash.tlsRenewalDue")}
                                </span>
                              ) : (
                                <span className="tls-badge ok">
                                  <CheckCircle2 size={13} />{" "}
                                  {diag.tlsDiagnostics.cert.days_remaining >= 1
                                    ? t("hostDash.tlsDaysLeft", { days: formatNumber(diag.tlsDiagnostics.cert.days_remaining, lang) })
                                    : t("hostDash.tlsDaysLeftHours")}
                                </span>
                              )}
                            </span>
                          </div>
                          <div className="tls-row">
                            <span className="tls-key">{t("hostDash.tlsTrustLabel")}</span>
                            <span className="tls-val">
                              {diag.tlsDiagnostics.cert.publicly_trusted ? (
                                <span className="tls-badge ok">
                                  <ShieldCheck size={13} /> {t("hostDash.tlsTrusted")}
                                </span>
                              ) : (
                                <span className="tls-badge warn">
                                  <AlertTriangle size={13} /> {t("hostDash.tlsNotTrusted")}
                                </span>
                              )}
                            </span>
                          </div>
                          <div className="tls-row">
                            <span className="tls-key">{t("hostDash.tlsProtocolLabel")}</span>
                            <span className="tls-val">
                              {diag.tlsDiagnostics.min_version} – {diag.tlsDiagnostics.max_version}
                            </span>
                          </div>
                          <div className="tls-row">
                            <span className="tls-key">{t("hostDash.tlsKeyPermLabel")}</span>
                            <span className="tls-val">
                              {diag.tlsDiagnostics.key_permissions_restricted ? (
                                <span className="tls-badge ok">
                                  <ShieldCheck size={13} /> {t("hostDash.tlsKeyPermOk")}
                                </span>
                              ) : (
                                <span className="tls-badge warn">
                                  <AlertTriangle size={13} />{" "}
                                  {t("hostDash.tlsKeyPermWarn", {
                                    warning: diag.tlsDiagnostics.key_permission_warning ?? "",
                                  })}
                                </span>
                              )}
                            </span>
                          </div>
                          {diag.tlsDiagnostics.last_reload_error && (
                            <div className="diag-row warn">
                              <AlertTriangle size={16} className="warn" />
                              <span>{t("hostDash.tlsLastReloadError", { message: diag.tlsDiagnostics.last_reload_error })}</span>
                            </div>
                          )}
                          <div className="field-hint">
                            {t("hostDash.tlsReloadCount", { count: formatNumber(diag.tlsDiagnostics.reload_count, lang) })} ·{" "}
                            {t("hostDash.tlsRenewalNote")}
                          </div>
                        </div>
                      ) : (
                        <div className="empty-note">{t("hostDash.tlsNoCert")}</div>
                      )}
                    </div>
                  )}
                  {running && diag?.running && !diag.tls && (
                    <div className="dash-sub tls-diag">
                      <div className="dash-sub-title">
                        <AlertTriangle size={15} />
                        {t("hostDash.tlsTitle")}
                      </div>
                      <div className="diag-row warn">
                        <AlertTriangle size={16} className="warn" />
                        <span>{t("hostDash.tlsOff")}</span>
                      </div>
                      <div className="field-hint">{t("hostDash.tlsDisabledHint")}</div>
                    </div>
                  )}

                  {/* firewall */}
                  <div className="dash-sub">
                    <div className="dash-sub-title">
                      <ShieldAlert size={15} />
                      {t("hostDash.firewallRule", { port })}
                    </div>
                    <div className={`diag-row ${diag.firewallRulePresent === true ? "good" : diag.firewallRulePresent === false ? "warn" : ""}`}>
                      {diag.firewallRulePresent === true ? (
                        <CheckCircle2 size={17} className="ok" />
                      ) : diag.firewallRulePresent === false ? (
                        <AlertTriangle size={17} className="warn" />
                      ) : (
                        <Info size={17} className="muted" />
                      )}
                      <span>
                        {diag.firewallRulePresent === true
                          ? t("hostDash.firewallFound", { name: diag.firewallRuleName ?? "" })
                          : diag.firewallRulePresent === false
                            ? t("hostDash.firewallMissing", {
                                port,
                                name: diag.firewallRuleName ?? `Siow Host (TCP ${port})`,
                              })
                            : t("hostDash.firewallUnknown")}
                      </span>
                    </div>
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={includePublic}
                        onChange={(e) => setIncludePublic(e.target.checked)}
                      />
                      <span>{t("hostDash.includePublic")}</span>
                    </label>
                    <div className="fw-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void addFirewall()}
                        disabled={fwBusy}
                      >
                        {fwBusy ? <Loader2 size={14} className="spin" /> : <ShieldCheck size={15} />}
                        {t("hostDash.addFirewall")}
                      </button>
                      <span className="field-hint">{t("hostDash.firewallUacNote", { port })}</span>
                    </div>
                    <div className="field-hint firewall-scope">{t("hostDash.firewallScope", { port })}</div>
                  </div>

                  {/* network profiles */}
                  <div className="dash-sub">
                    <div className="dash-sub-title">
                      <Router size={15} />
                      {t("hostDash.networkProfiles")}
                    </div>
                    {(diag.networkProfiles ?? []).length === 0 ? (
                      <div className="empty-note">{t("hostDash.noProfiles")}</div>
                    ) : (
                      <ul className="profile-list">
                        {(diag.networkProfiles ?? []).map((p, i) => {
                          const cat = categoryInfo(p.NetworkCategory, t);
                          return (
                            <li key={i} className="profile-row">
                              <span className="profile-name">{p.Name ?? "?"}</span>
                              {p.InterfaceAlias && <span className="profile-iface"> · {p.InterfaceAlias}</span>}
                              <span className={`profile-cat cat-${cat.key}`}>{cat.label}</span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    {diag.hasPublicProfile && (
                      <div className="notice notice-warn">
                        <AlertTriangle size={15} />
                        <span>{t("hostDash.profilePublicWarn")}</span>
                      </div>
                    )}
                  </div>

                  {/* public ip */}
                  <div className="dash-sub">
                    <div className="dash-sub-title">
                      <Globe2 size={15} />
                      {t("hostDash.publicIp")}
                    </div>
                    <div className="public-ip-row">
                      {publicIp ? (
                        <code className="addr-url ltr" dir="ltr">
                          {publicIp}
                        </code>
                      ) : (
                        <span className="field-hint">
                          {ipFailed ? t("hostDash.publicIpFailed") : t("hostDash.publicIpLabel")}
                        </span>
                      )}
                      <div className="public-ip-actions">
                        {publicIp && (
                          <button
                            type="button"
                            className="icon-btn"
                            onClick={() => void copy(publicIp, t("common.copied"))}
                            title={t("common.copy")}
                            aria-label={t("common.copy")}
                          >
                            <Copy size={16} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void checkPublicIp()}
                          disabled={ipBusy}
                        >
                          {ipBusy ? <Loader2 size={14} className="spin" /> : <Globe2 size={14} />}
                          {t("hostDash.checkPublicIp")}
                        </button>
                      </div>
                    </div>
                    {publicIp && (
                      <div className="notice notice-warn">
                        <AlertTriangle size={15} />
                        <span>{t("hostDash.cgnatWarn")}</span>
                      </div>
                    )}
                  </div>
                </>
              )}

              {running && !diag && !diagLoading && <div className="empty-note">{t("hostDash.diagRefresh")}</div>}
            </section>

            {/* ------------------------------------------------------- port forward */}
            <section className="card dash-card">
              <h3 className="section-title">
                <Router size={17} />
                {t("hostDash.portForwardTitle", { port })}
              </h3>
              <div className="dash-sub">
                <div className="dash-sub-title">{t("hostDash.coturnTitle")}</div>
              </div>
              <div className="dash-sub">
                <div className="dash-sub-title">{t("hostDash.cgnatTitle")}</div>
              </div>
            </section>
          </div>

          {/* ----------------------------------------------------- right column */}
          <div className="dash-col">
            {/* invites */}
            <section className="card dash-card">
              <div className="dash-card-head">
                <h3 className="section-title">
                  <KeyRound size={17} />
                  {t("hostDash.invites")}
                </h3>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void createInvite()}
                  disabled={creating || !running}
                >
                  {creating ? <Loader2 size={15} className="spin" /> : <Plus size={15} />}
                  {t("hostDash.createInvite")}
                </button>
              </div>
              {invites.length === 0 ? (
                <div className="empty-note">{running ? t("hostDash.noInvites") : t("hostDash.offlineHint")}</div>
              ) : (
                <ul className="invite-list">
                  {invites.map((inv) => (
                    <li key={inv.code} className="invite-row">
                      <code className="invite-code ltr" dir="ltr">
                        {inv.code}
                      </code>
                      <span className="invite-date">{formatDateTime(inv.created_at, lang)}</span>
                      <div className="invite-actions">
                        <button
                          type="button"
                          className="icon-btn"
                          title={t("hostDash.copyInvite")}
                          aria-label={t("hostDash.copyInvite")}
                          onClick={() => void copy(inv.code, t("hostDash.inviteCopied"))}
                        >
                          <Copy size={16} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn danger"
                          title={t("hostDash.revoke")}
                          aria-label={t("hostDash.revoke")}
                          onClick={() => void revokeInvite(inv.code)}
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* members */}
            <section className="card dash-card">
              <h3 className="section-title">
                <Users size={17} />
                {t("hostDash.membersList", {
                  count: formatNumber(totalUsers, lang),
                  max: formatNumber(memberLimit, lang),
                })}
              </h3>
              {members.length === 0 ? (
                <div className="empty-note">{running ? t("main.noMembers") : t("hostDash.offlineHint")}</div>
              ) : (
                <ul className="member-list">
                  {members.map((u) => (
                    <li key={u.id} className={`member-row ${u.online ? "" : "offline"}`}>
                      <Avatar user={u} size={32} online={u.online} />
                      <div className="member-info">
                        <div className="member-name-line">
                          <span className="member-name">{u.display_name}</span>
                          {u.is_owner && (
                            <span className="member-badge owner" title={t("common.owner")}>
                              <ShieldCheck size={12} />
                            </span>
                          )}
                        </div>
                        <div className="member-tag ltr" dir="ltr">
                          @{u.username}
                        </div>
                      </div>
                      <span className={`member-state ${u.online ? "online" : ""}`}>
                        {u.online ? t("common.online") : t("common.offline")}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* configuration + data folder */}
            <section className="card dash-card">
              <h3 className="section-title">
                <Server size={17} />
                {t("hostDash.editConfig")}
              </h3>
              <div className="form-grid two">
                <label className="field">
                  <span>{t("hostDash.serverName")}</span>
                  <input
                    className="input"
                    value={cfg.serverName}
                    onChange={(e) => setCfg((c) => ({ ...c, serverName: e.target.value }))}
                    maxLength={48}
                  />
                </label>
                <label className="field">
                  <span>{t("hostDash.publicEndpoint")}</span>
                  <input
                    className="input ltr"
                    dir="ltr"
                    value={cfg.publicEndpoint}
                    onChange={(e) => setCfg((c) => ({ ...c, publicEndpoint: e.target.value }))}
                    placeholder="chat.example.com:8787"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <small className="field-hint">{t("hostDash.publicEndpointHint")}</small>
                </label>
                <label className="field">
                  <span>{t("hostDash.port")}</span>
                  <input
                    className="input ltr"
                    type="number"
                    min={1024}
                    max={65535}
                    value={cfg.port}
                    onChange={(e) => setCfg((c) => ({ ...c, port: e.target.value }))}
                  />
                </label>
                <label className="field">
                  <span>{t("hostDash.maxUpload")}</span>
                  <input
                    className="input ltr"
                    type="number"
                    min={1}
                    max={4096}
                    value={cfg.maxUploadMb}
                    onChange={(e) => setCfg((c) => ({ ...c, maxUploadMb: e.target.value }))}
                  />
                </label>
                <label className="field">
                  <span>{t("hostSetup.bind")}</span>
                  <select
                    className="input"
                    value={cfg.bindAddr}
                    onChange={(e) => setCfg((c) => ({ ...c, bindAddr: e.target.value }))}
                  >
                    <option value="0.0.0.0">{t("hostSetup.bindAll")}</option>
                    <option value="127.0.0.1">{t("hostSetup.bindLocal")}</option>
                  </select>
                </label>
                <label className="field">
                  <span>{t("hostSetup.tlsCert")}</span>
                  <input
                    className="input ltr"
                    dir="ltr"
                    value={cfg.tlsCert}
                    onChange={(e) => setCfg((c) => ({ ...c, tlsCert: e.target.value }))}
                    placeholder="C:\certs\fullchain.pem"
                    spellCheck={false}
                    autoComplete="off"
                  />
                </label>
                <label className="field">
                  <span>{t("hostSetup.tlsKey")}</span>
                  <input
                    className="input ltr"
                    dir="ltr"
                    value={cfg.tlsKey}
                    onChange={(e) => setCfg((c) => ({ ...c, tlsKey: e.target.value }))}
                    placeholder="C:\certs\privkey.pem"
                    spellCheck={false}
                    autoComplete="off"
                  />
                </label>
                <label className="field">
                  <span>{t("hostDash.maxUsers")}</span>
                  <input
                    className="input ltr"
                    type="number"
                    min={MIN_MAX_USERS}
                    step={1}
                    value={cfg.maxUsers}
                    onChange={(e) => setCfg((c) => ({ ...c, maxUsers: e.target.value }))}
                  />
                </label>
                <label className="field">
                  <span>{t("hostDash.maxMusicSessions")}</span>
                  <input
                    className="input ltr"
                    type="number"
                    min={1}
                    max={8}
                    step={1}
                    value={cfg.maxMusicSessions}
                    onChange={(e) => setCfg((c) => ({ ...c, maxMusicSessions: e.target.value }))}
                  />
                </label>
              </div>
              <p className="field-hint">{t("hostDash.memberLimitHint")}</p>
              <label className="field">
                <span>{t("hostDash.musicAllowHttpHosts")}</span>
                <textarea
                  className="input ltr"
                  dir="ltr"
                  rows={2}
                  value={cfg.musicAllowHttpHosts}
                  onChange={(e) => setCfg((c) => ({ ...c, musicAllowHttpHosts: e.target.value }))}
                  placeholder={t("hostDash.musicAllowHttpHostsPlaceholder")}
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
              <label className="field">
                <span>{t("hostDash.jamendoClientId")}</span>
                <input
                  className="input ltr"
                  dir="ltr"
                  type="text"
                  value={cfg.jamendoClientId}
                  onChange={(e) => setCfg((c) => ({ ...c, jamendoClientId: e.target.value }))}
                  placeholder={t("hostDash.jamendoClientIdPlaceholder")}
                  spellCheck={false}
                  autoComplete="off"
                  maxLength={128}
                />
              </label>
              <p className="field-hint">{t("hostDash.musicConfigHint")}</p>
              <label className="field">
                <span>{t("hostDash.gifProvider")}</span>
                <select
                  className="input"
                  value={cfg.gifProvider}
                  onChange={(e) => setCfg((c) => ({ ...c, gifProvider: e.target.value }))}
                >
                  <option value="">{t("hostDash.gifProviderOff")}</option>
                  <option value="giphy">Giphy</option>
                  <option value="tenor">Tenor</option>
                </select>
              </label>
              <label className="field">
                <span>{t("hostDash.gifApiKey")}</span>
                <input
                  className="input ltr"
                  dir="ltr"
                  type="password"
                  value={cfg.gifApiKey}
                  onChange={(e) => setCfg((c) => ({ ...c, gifApiKey: e.target.value }))}
                  placeholder={t("hostDash.gifApiKeyPlaceholder")}
                  spellCheck={false}
                  autoComplete="off"
                  maxLength={200}
                />
              </label>
              <p className="field-hint">{t("hostDash.gifConfigHint")}</p>
              <p className="field-hint">{t("hostDash.tlsConfigHint")}</p>
              {configError && (
                <div className="form-error" role="alert">
                  <AlertTriangle size={15} />
                  <span>{configError}</span>
                </div>
              )}
              <div className="config-actions">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void saveConfig()}>
                  <Save size={15} />
                  {t("hostDash.saveConfig")}
                </button>
              </div>

              <div className="data-dir-row">
                <div className="data-dir-info">
                  <span className="addr-label">
                    <FolderOpen size={13} /> {t("hostDash.dataFolder")}
                  </span>
                  <code className="data-dir ltr" dir="ltr">
                    {dataDir}
                  </code>
                </div>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openFolder()}>
                  <FolderOpen size={15} />
                  {t("hostDash.openFolder")}
                </button>
              </div>
            </section>
          </div>
        </div>
      </div>
    </Modal>
  );
}
