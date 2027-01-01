import { useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  FileKey2,
  FolderOpen,
  Loader2,
  Lock,
  Server,
} from "lucide-react";
import { errText, useStore } from "../lib/store";
import { isLoopbackHostname, normalizeServerUrl } from "../lib/api";
import { tauri } from "../lib/tauri";
import { DEFAULT_BIND_ADDR, DEFAULT_MAX_USERS, DEFAULT_PORT, MIN_MAX_USERS } from "../lib/constants";
import { useT } from "../i18n";
import { Logo } from "../components/Logo";
import { LanguageToggle } from "../components/LanguageToggle";

const USERNAME_RE = /^[A-Za-z0-9._-]{3,24}$/;

export function HostSetupPage() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const isDesktop = useStore((s) => s.isDesktop);
  const hostBusy = useStore((s) => s.hostBusy);
  const hostCreate = useStore((s) => s.hostCreate);
  const goWelcome = useStore((s) => s.goWelcome);
  const autoStart = useStore((s) => s.settings.autoStart ?? true);
  const updateSettings = useStore((s) => s.updateSettings);

  const [serverName, setServerName] = useState("Siow");
  const [publicEndpoint, setPublicEndpoint] = useState("");
  const [maxUsers, setMaxUsers] = useState(String(DEFAULT_MAX_USERS));
  const [displayName, setDisplayName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [port, setPort] = useState(String(DEFAULT_PORT));
  const [bindAddr, setBindAddr] = useState(DEFAULT_BIND_ADDR);
  const [maxUploadMb, setMaxUploadMb] = useState("100");
  const [tlsCert, setTlsCert] = useState("");
  const [tlsKey, setTlsKey] = useState("");
  const [tlsConfirmed, setTlsConfirmed] = useState(false);
  const [allowInsecure, setAllowInsecure] = useState(false);
  const [autoStartLocal, setAutoStartLocal] = useState(autoStart);
  const [error, setError] = useState<string | null>(null);

  const hasTls = tlsCert.trim().length > 0 || tlsKey.trim().length > 0;
  const isLoopbackBind = isLoopbackHostname(bindAddr);
  const busy = hostBusy === "starting";

  const pickCert = async () => {
    const p = await tauri.pickFile([
      { name: "Certificate", extensions: ["pem", "crt", "cer"] },
      { name: "All files", extensions: ["*"] },
    ]).catch(() => null);
    if (p) setTlsCert(p);
  };
  const pickKey = async () => {
    const p = await tauri.pickFile([
      { name: "Private key", extensions: ["pem", "key"] },
      { name: "All files", extensions: ["*"] },
    ]).catch(() => null);
    if (p) setTlsKey(p);
  };

  const validate = (): string | null => {
    if (serverName.trim().length === 0 || serverName.trim().length > 48) return t("hostSetup.errServerName");
    if (publicEndpoint.trim()) {
      try {
        normalizeServerUrl(publicEndpoint);
      } catch {
        return t("hostSetup.errEndpoint");
      }
    }
    const maxUsersRaw = maxUsers.trim();
    const maxUsersNum = Number(maxUsersRaw);
    if (
      !maxUsersRaw ||
      !/^\d+$/.test(maxUsersRaw) ||
      !Number.isSafeInteger(maxUsersNum) ||
      maxUsersNum < MIN_MAX_USERS
    ) {
      return t("hostDash.errMemberLimit");
    }
    if (displayName.trim().length === 0 || displayName.trim().length > 32) return t("connect.errDisplay");
    if (!USERNAME_RE.test(username.trim())) return t("connect.errUsername");
    if (password.length < 8) return t("connect.errPasswordShort");
    if (password !== confirm) return t("hostSetup.errPasswordMismatch");
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) return t("hostSetup.errPort");
    const mb = Number(maxUploadMb);
    if (!Number.isFinite(mb) || mb < 1 || mb > 4096) return t("hostSetup.errUpload");
    if ((tlsCert.trim().length > 0) !== (tlsKey.trim().length > 0)) return t("hostSetup.errTlsBoth");
    if (hasTls) {
      if (!tlsConfirmed) return t("hostSetup.tlsNoteLabel");
    } else if (!isLoopbackBind) {
      // The server refuses plaintext on non-loopback binds; fail here with a
      // clear explanation instead of letting the start call fail.
      return t("hostSetup.errTlsRequired");
    } else if (!allowInsecure) {
      return t("hostSetup.errInsecure");
    }
    return null;
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const v = validate();
    if (v) {
      setError(v);
      return;
    }
    setError(null);
    updateSettings({ autoStart: autoStartLocal });
    const normalizedEndpoint = publicEndpoint.trim() ? normalizeServerUrl(publicEndpoint) : "";
    try {
      await hostCreate({
        serverName: serverName.trim(),
        bindAddr,
        port: Number(port),
        maxUploadMb: Math.round(Number(maxUploadMb)),
        maxUsers: Number(maxUsers.trim()),
        tlsCert: tlsCert.trim(),
        tlsKey: tlsKey.trim(),
        publicEndpoint: normalizedEndpoint || undefined,
        ownerUsername: username.trim(),
        ownerDisplayName: displayName.trim(),
        ownerPassword: password,
      });
    } catch (err) {
      setError(t("hostDash.startFailed", { message: errText(err) }));
    }
  };

  return (
    <div className="auth-screen">
      <div className="auth-topbar">
        <button type="button" className="btn btn-ghost" onClick={goWelcome}>
          <ArrowLeft size={17} className="flip-rtl" />
          {t("hostSetup.back")}
        </button>
        <LanguageToggle />
      </div>

      <div className="setup-inner">
        <header className="setup-head">
          <Logo size={48} />
          <h1>{t("hostSetup.title")}</h1>
        </header>

        {!isDesktop && <div className="notice notice-warn">{t("welcome.desktopOnly")}</div>}

        <form className="card setup-form" onSubmit={submit} noValidate>
          <section className="form-section">
            <h3 className="section-title">
              <Server size={17} /> {t("hostSetup.serverSection")}
            </h3>
            <div className="form-grid two">
              <label className="field">
                <span>{t("hostSetup.serverName")}</span>
                <input className="input" value={serverName} onChange={(e) => setServerName(e.target.value)} maxLength={48} />
              </label>
              <label className="field">
                <span>{t("hostSetup.publicEndpoint")}</span>
                <input
                  className="input ltr"
                  dir="ltr"
                  value={publicEndpoint}
                  onChange={(e) => setPublicEndpoint(e.target.value)}
                  placeholder="chat.example.com:8787"
                  spellCheck={false}
                  autoComplete="off"
                />
                <small className="field-hint">{t("hostSetup.publicEndpointHint")}</small>
              </label>
              <label className="field">
                <span>{t("hostSetup.maxUsers")}</span>
                <input
                  className="input ltr"
                  type="number"
                  min={MIN_MAX_USERS}
                  step={1}
                  value={maxUsers}
                  onChange={(e) => setMaxUsers(e.target.value)}
                />
                <small className="field-hint">{t("hostDash.memberLimitHint")}</small>
              </label>
              <label className="field">
                <span>{t("hostSetup.maxUpload")}</span>
                <input
                  className="input ltr"
                  type="number"
                  min={1}
                  max={4096}
                  value={maxUploadMb}
                  onChange={(e) => setMaxUploadMb(e.target.value)}
                />
              </label>
              <label className="field">
                <span>{t("hostSetup.port")}</span>
                <input
                  className="input ltr"
                  type="number"
                  min={1024}
                  max={65535}
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                />
                <small className="field-hint">{t("hostSetup.portHint")}</small>
              </label>
              <label className="field">
                <span>{t("hostSetup.bind")}</span>
                <select
                  className="input"
                  value={bindAddr}
                  onChange={(e) => {
                    const next = e.target.value;
                    setBindAddr(next);
                    if (!isLoopbackHostname(next)) setAllowInsecure(false);
                  }}
                >
                  <option value="0.0.0.0">{t("hostSetup.bindAll")}</option>
                  <option value="127.0.0.1">{t("hostSetup.bindLocal")}</option>
                </select>
                <small className="field-hint">{t("hostSetup.bindHint")}</small>
              </label>
            </div>
          </section>

          <section className="form-section">
            <h3 className="section-title">
              <Lock size={17} /> {t("hostSetup.ownerSection")}
            </h3>
            <div className="form-grid two">
              <label className="field">
                <span>{t("hostSetup.displayName")}</span>
                <input
                  className="input"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  maxLength={32}
                  autoComplete="name"
                />
              </label>
              <label className="field">
                <span>{t("hostSetup.username")}</span>
                <input
                  className="input ltr"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  maxLength={24}
                  autoComplete="username"
                  spellCheck={false}
                />
                <small className="field-hint">{t("hostSetup.usernameHint")}</small>
              </label>
              <label className="field">
                <span>{t("hostSetup.password")}</span>
                <input
                  className="input ltr"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  maxLength={200}
                  autoComplete="new-password"
                />
                <small className="field-hint">{t("connect.passwordHint")}</small>
              </label>
              <label className="field">
                <span>{t("hostSetup.confirmPassword")}</span>
                <input
                  className="input ltr"
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  maxLength={200}
                  autoComplete="new-password"
                />
              </label>
            </div>
          </section>

          <section className="form-section">
            <h3 className="section-title">
              <FileKey2 size={17} /> {t("hostSetup.tlsTitle")}
            </h3>
            <p className="section-desc">{t("hostSetup.tlsHint")}</p>
            <div className="form-grid two">
              <label className="field">
                <span>{t("hostSetup.tlsCert")}</span>
                <div className="input-with-btn">
                  <input
                    className="input ltr"
                    value={tlsCert}
                    onChange={(e) => setTlsCert(e.target.value)}
                    placeholder="C:\certs\fullchain.pem"
                    spellCheck={false}
                  />
                  <button type="button" className="btn btn-secondary btn-sm" onClick={pickCert} disabled={!isDesktop}>
                    <FolderOpen size={15} />
                    {t("hostSetup.pickFile")}
                  </button>
                </div>
              </label>
              <label className="field">
                <span>{t("hostSetup.tlsKey")}</span>
                <div className="input-with-btn">
                  <input
                    className="input ltr"
                    value={tlsKey}
                    onChange={(e) => setTlsKey(e.target.value)}
                    placeholder="C:\certs\privkey.pem"
                    spellCheck={false}
                  />
                  <button type="button" className="btn btn-secondary btn-sm" onClick={pickKey} disabled={!isDesktop}>
                    <FolderOpen size={15} />
                    {t("hostSetup.pickFile")}
                  </button>
                </div>
              </label>
            </div>
            {hasTls && (
              <label className="check">
                <input type="checkbox" checked={tlsConfirmed} onChange={(e) => setTlsConfirmed(e.target.checked)} />
                <span>{t("hostSetup.tlsNoteLabel")}</span>
              </label>
            )}
            {!hasTls && isLoopbackBind && (
              <div className="insecure-box">
                <div className="insecure-head">
                  <AlertTriangle size={17} />
                  <strong>{t("hostSetup.insecureTitle")}</strong>
                </div>
                <p>{t("hostSetup.insecureBody")}</p>
                <label className="check">
                  <input type="checkbox" checked={allowInsecure} onChange={(e) => setAllowInsecure(e.target.checked)} />
                  <span>{t("hostSetup.allowInsecure")}</span>
                </label>
              </div>
            )}
            {!hasTls && !isLoopbackBind && (
              <div className="insecure-box" role="alert">
                <div className="insecure-head">
                  <AlertTriangle size={17} />
                  <strong>{t("hostSetup.tlsRequiredTitle")}</strong>
                </div>
                <p>{t("hostSetup.tlsRequiredBody")}</p>
              </div>
            )}
          </section>

          <label className="check">
            <input type="checkbox" checked={autoStartLocal} onChange={(e) => setAutoStartLocal(e.target.checked)} />
            <span>{t("hostSetup.autoStart")}</span>
          </label>

          {error && (
            <div className="form-error" role="alert">
              <AlertTriangle size={16} />
              <span>{error}</span>
            </div>
          )}

          <div className="form-actions">
            <button type="button" className="btn btn-ghost" onClick={goWelcome} disabled={busy}>
              {t("common.cancel")}
            </button>
            <button type="submit" className="btn btn-primary btn-lg" disabled={busy || !isDesktop}>
              {busy ? <Loader2 size={18} className="spin" /> : <CheckCircle2 size={18} />}
              {busy ? t("hostSetup.starting") : t("hostSetup.submit")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
