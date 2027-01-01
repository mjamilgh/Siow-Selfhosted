import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Eye,
  EyeOff,
  Globe2,
  KeyRound,
  Loader2,
  LogIn,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  UserPlus,
  WifiOff,
} from "lucide-react";
import { ApiError, NetworkError, errText, normalizeServerUrl, useStore } from "../lib/store";
import { INSECURE_ENDPOINT_ERROR } from "../lib/api";
import { inviteErrorKey } from "../lib/invite";
import { useT, formatNumber } from "../i18n";
import { Logo } from "../components/Logo";
import { LanguageToggle } from "../components/LanguageToggle";

const USERNAME_RE = /^[A-Za-z0-9._-]{3,24}$/;

/**
 * Siow Client Edition entry screen.
 *
 * First run asks for the user's own server address (HTTPS, including LAN
 * addresses with a trusted certificate). The chosen endpoint is saved in
 * settings and used for all later launches until the user changes or clears
 * it. A build/runtime endpoint is only offered as an editable prefill and is
 * never contacted without the user's action.
 */
export function ClientConnectPage() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const appInfo = useStore((s) => s.appInfo);
  const lastClient = useStore((s) => s.settings.lastClient);
  const clientConnect = useStore((s) => s.clientConnect);
  const retryClientConnect = useStore((s) => s.retryClientConnect);
  const clientUseServer = useStore((s) => s.clientUseServer);
  const clientChangeServer = useStore((s) => s.clientChangeServer);
  const clientLogin = useStore((s) => s.clientLogin);
  const clientRegister = useStore((s) => s.clientRegister);

  const endpoint = clientConnect.endpoint;
  const prefill = clientConnect.prefill;
  const status = clientConnect.status;
  const health = clientConnect.health;

  const [address, setAddress] = useState(
    () => clientConnect.endpoint ?? clientConnect.prefill ?? lastClient?.baseUrl ?? ""
  );
  const [tab, setTab] = useState<"login" | "register">("login");
  const [username, setUsername] = useState(lastClient?.userName ?? "");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [invite, setInvite] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Keep the form in sync with the active endpoint (auto-probe, saved server,
  // change-server flow) without overwriting what the user is typing.
  useEffect(() => {
    if (endpoint) setAddress(endpoint);
  }, [endpoint]);
  useEffect(() => {
    if (status === "onboarding") setAddress(prefill ?? "");
  }, [status, prefill]);
  useEffect(() => {
    if (endpoint && lastClient?.baseUrl === endpoint) {
      setUsername(lastClient.userName ?? "");
    }
  }, [endpoint, lastClient?.baseUrl, lastClient?.userName]);

  const formatServerError = (e: unknown): string => {
    if (e instanceof Error && e.message === INSECURE_ENDPOINT_ERROR) return t("connect.clientInsecure");
    if (e instanceof NetworkError) return t("connect.clientConnectionError");
    if (e instanceof ApiError) {
      const m = e.message.toLowerCase();
      if (e.status === 429 || m.includes("too many")) return t("connect.errRate");
      if (e.status === 401) return t("connect.errLogin");
      const inviteKey = inviteErrorKey(e);
      if (inviteKey) return t(inviteKey);
      if (m.includes("full")) return t("connect.errFull");
      if (m.includes("username is already taken")) return t("connect.errTaken");
      if (m.includes("password")) return t("connect.errPasswordShort");
      if (m.includes("username")) return t("connect.errUsername");
      if (m.includes("display name")) return t("connect.errDisplay");
      return m.includes("connection") ? t("connect.clientConnectionError") : t("common.error");
    }
    const inviteKey = inviteErrorKey(e);
    if (inviteKey) return t(inviteKey);
    return errText(e);
  };

  const runCheck = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!address.trim()) return setError(t("connect.clientMissing"));
    try {
      normalizeServerUrl(address);
    } catch (err) {
      if (err instanceof Error && err.message === INSECURE_ENDPOINT_ERROR) {
        setError(t("connect.clientInsecure"));
      } else {
        setError(t("connect.clientCheckInvalid"));
      }
      return;
    }
    setTesting(true);
    try {
      await clientUseServer(address);
    } catch (err) {
      if (err instanceof Error && err.message === INSECURE_ENDPOINT_ERROR) {
        setError(t("connect.clientInsecure"));
      } else if (err instanceof NetworkError) {
        setError(
          err.message === "timeout"
            ? `${t("connect.clientCheckTimeout")} ${t("connect.clientCertHint")}`
            : `${t("connect.clientCheckFail")} ${t("connect.clientCertHint")}`
        );
      } else if (err instanceof ApiError) {
        setError(`${t("connect.clientCheckFail")} ${err.message}`);
      } else {
        setError(t("connect.clientCheckFail"));
      }
    } finally {
      setTesting(false);
    }
  };

  const handleChangeServer = async () => {
    setError(null);
    setPassword("");
    setDisplayName("");
    setInvite("");
    setTab("login");
    await clientChangeServer();
  };

  const submitLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!endpoint) return setError(t("connect.clientMissing"));
    if (!username.trim() || !password) return setError(t("connect.errFields"));
    setBusy(true);
    try {
      await clientLogin(endpoint, username.trim(), password);
    } catch (err) {
      setError(formatServerError(err));
    } finally {
      setBusy(false);
    }
  };

  const submitRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!endpoint) return setError(t("connect.clientMissing"));
    if (!invite.trim() || !username.trim() || !displayName.trim() || !password) {
      return setError(t("connect.errFields"));
    }
    if (!USERNAME_RE.test(username.trim())) return setError(t("connect.errUsername"));
    if (displayName.trim().length > 32) return setError(t("connect.errDisplay"));
    if (password.length < 8) return setError(t("connect.errPasswordShort"));
    setBusy(true);
    try {
      await clientRegister(endpoint, invite.trim(), username.trim(), displayName.trim(), password);
    } catch (err) {
      setError(formatServerError(err));
    } finally {
      setBusy(false);
    }
  };

  const hasSavedSession = useStore((s) => s.settings.session?.mode === "client");
  const serverFull = Boolean(health && health.users >= health.max_users);

  return (
    <div className="auth-screen">
      <div className="auth-topbar">
        <LanguageToggle />
      </div>

      <div className="client-auth-inner">
        <header className="client-auth-head">
          <Logo size={56} />
          <h1 className="welcome-title">{t("connect.clientTitle")}</h1>
          <p className="client-auth-sub">{t("connect.clientSubtitle")}</p>
        </header>

        {status === "connecting" && (
          <section className="card client-conn-card" role="status" aria-live="polite">
            <div className="client-conn-icon is-loading">
              <Loader2 size={24} className="spin" />
            </div>
            <div className="client-conn-title">
              {clientConnect.attempt > 0 || hasSavedSession ? t("connect.reconnectingTitle") : t("connect.connectingTitle")}
            </div>
            <div className="client-conn-text">{t("connect.connectingBody")}</div>
            {endpoint && (
              <div className="client-server-address ltr" dir="ltr" data-testid="client-connecting-endpoint">
                {endpoint}
              </div>
            )}
          </section>
        )}

        {status === "unreachable" && (
          <section className="card client-conn-card is-error" role="alert">
            <div className="client-conn-icon is-error">
              <WifiOff size={24} />
            </div>
            <div className="client-conn-title">{t("connect.unreachableTitle")}</div>
            <div className="client-conn-text">{t("connect.unreachableBody")}</div>
            {endpoint && (
              <div className="client-server-address ltr" dir="ltr" data-testid="client-unreachable-endpoint">
                {endpoint}
              </div>
            )}
            <div className="client-conn-actions">
              <button type="button" className="btn btn-secondary" onClick={retryClientConnect}>
                <RefreshCw size={16} />
                {t("common.retry")}
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => void handleChangeServer()}>
                {t("connect.clientChangeServer")}
              </button>
            </div>
          </section>
        )}

        {status === "onboarding" && (
          <section className="card connect-address-card client-onboarding-card">
            <form className="auth-form" onSubmit={runCheck} noValidate>
              <label className="field">
                <span>{t("connect.clientServerLabel")}</span>
                <div className="input-icon-wrap">
                  <Globe2 size={17} />
                  <input
                    className="input ltr has-icon"
                    dir="ltr"
                    data-testid="client-server-address"
                    value={address}
                    onChange={(e) => {
                      setAddress(e.target.value);
                      setError(null);
                    }}
                    placeholder={t("connect.clientServerPlaceholder")}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    autoComplete="url"
                  />
                </div>
              </label>
              {prefill && address.trim() === prefill && (
                <small className="field-hint">{t("connect.clientPrefillNote")}</small>
              )}
              {error && (
                <div className="form-error" role="alert">
                  <AlertTriangle size={16} />
                  <span>{error}</span>
                </div>
              )}
              <button
                type="submit"
                className="btn btn-primary btn-lg btn-block"
                disabled={testing}
                data-testid="client-check-server"
              >
                {testing ? <Loader2 size={18} className="spin" /> : <PlugZap size={18} />}
                {testing ? t("connect.clientChecking") : t("connect.clientCheck")}
              </button>
              <small className="field-hint client-server-hint">{t("connect.clientServerHint")}</small>
            </form>
          </section>
        )}

        {status === "ready" && (
          <>
            <div className="client-server-chip" role="status">
              <span className="client-server-dot" aria-hidden="true" />
              <span>{health ? t("connect.connectedTo", { name: health.name }) : t("common.connected")}</span>
              {health && (
                <span className="client-server-count">
                  {formatNumber(health.users, lang)}/{formatNumber(health.max_users, lang)}
                </span>
              )}
            </div>

            {endpoint && (
              <div className="client-endpoint-row">
                <span className="client-server-address ltr" dir="ltr" data-testid="client-active-endpoint">
                  {endpoint}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void handleChangeServer()}
                  data-testid="client-change-server"
                >
                  {t("connect.clientChangeServer")}
                </button>
              </div>
            )}

            <section className="card connect-auth-card">
              <div className="tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "login"}
                  className={`tab ${tab === "login" ? "active" : ""}`}
                  onClick={() => {
                    setTab("login");
                    setError(null);
                  }}
                >
                  <LogIn size={16} />
                  {t("connect.tabLogin")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "register"}
                  className={`tab ${tab === "register" ? "active" : ""}`}
                  onClick={() => {
                    setTab("register");
                    setError(null);
                  }}
                >
                  <UserPlus size={16} />
                  {t("connect.tabRegister")}
                </button>
              </div>

              {tab === "login" ? (
                <form className="auth-form" onSubmit={submitLogin} noValidate>
                  <label className="field">
                    <span>{t("connect.username")}</span>
                    <input
                      className="input ltr"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      autoComplete="username"
                      spellCheck={false}
                      autoCapitalize="none"
                    />
                  </label>
                  <label className="field">
                    <span>{t("connect.password")}</span>
                    <div className="input-with-btn">
                      <input
                        className="input ltr"
                        type={showPass ? "text" : "password"}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoComplete="current-password"
                      />
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => setShowPass((v) => !v)}
                        aria-label={showPass ? t("common.hidePassword") : t("common.showPassword")}
                      >
                        {showPass ? <EyeOff size={17} /> : <Eye size={17} />}
                      </button>
                    </div>
                  </label>
                  {error && (
                    <div className="form-error" role="alert">
                      <AlertTriangle size={16} />
                      <span>{error}</span>
                    </div>
                  )}
                  <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={busy}>
                    {busy ? <Loader2 size={18} className="spin" /> : <LogIn size={18} />}
                    {busy ? t("connect.working") : t("connect.login")}
                  </button>
                  <div className="saved-client-meta">
                    <ShieldCheck size={13} />
                    <span>{t("connect.savedHint")}</span>
                  </div>
                </form>
              ) : (
                <form className="auth-form" onSubmit={submitRegister} noValidate>
                  {serverFull && (
                    <div className="notice notice-warn">
                      <AlertTriangle size={16} />
                      <span>{t("connect.errFull")}</span>
                    </div>
                  )}
                  <label className="field">
                    <span>{t("connect.invite")}</span>
                    <div className="input-icon-wrap">
                      <KeyRound size={17} />
                      <input
                        className="input ltr has-icon"
                        dir="ltr"
                        value={invite}
                        onChange={(e) => setInvite(e.target.value)}
                        placeholder={t("connect.invitePlaceholder")}
                        spellCheck={false}
                        autoCapitalize="none"
                        autoComplete="off"
                      />
                    </div>
                  </label>
                  <div className="form-grid two">
                    <label className="field">
                      <span>{t("connect.displayName")}</span>
                      <input
                        className="input"
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        maxLength={32}
                        autoComplete="name"
                      />
                    </label>
                    <label className="field">
                      <span>{t("connect.username")}</span>
                      <input
                        className="input ltr"
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        maxLength={24}
                        autoComplete="username"
                        spellCheck={false}
                        autoCapitalize="none"
                      />
                    </label>
                  </div>
                  <label className="field">
                    <span>{t("connect.password")}</span>
                    <div className="input-with-btn">
                      <input
                        className="input ltr"
                        type={showPass ? "text" : "password"}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoComplete="new-password"
                        maxLength={200}
                      />
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => setShowPass((v) => !v)}
                        aria-label={showPass ? t("common.hidePassword") : t("common.showPassword")}
                      >
                        {showPass ? <EyeOff size={17} /> : <Eye size={17} />}
                      </button>
                    </div>
                    <small className="field-hint">{t("connect.passwordHint")}</small>
                  </label>
                  {error && (
                    <div className="form-error" role="alert">
                      <AlertTriangle size={16} />
                      <span>{error}</span>
                    </div>
                  )}
                  <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={busy}>
                    {busy ? <Loader2 size={18} className="spin" /> : <UserPlus size={18} />}
                    {busy ? t("connect.working") : t("connect.register")}
                  </button>
                </form>
              )}
            </section>
          </>
        )}

        <footer className="auth-footer">
          <span>Siow {appInfo?.version ? `v${appInfo.version}` : ""}</span>
        </footer>
      </div>
    </div>
  );
}
