import { useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  Globe2,
  HelpCircle,
  KeyRound,
  Loader2,
  LogIn,
  PlugZap,
  ShieldCheck,
  UserPlus,
  Wifi,
  WifiOff,
} from "lucide-react";
import { ApiError, NetworkError, errText, normalizeServerUrl, useStore } from "../lib/store";
import { INSECURE_ENDPOINT_ERROR } from "../lib/api";
import { inviteErrorKey, parseInviteInput } from "../lib/invite";
import type { HealthInfo } from "../lib/types";
import { useT, formatNumber, type TFn } from "../i18n";
import { Logo } from "../components/Logo";
import { LanguageToggle } from "../components/LanguageToggle";

const USERNAME_RE = /^[A-Za-z0-9._-]{3,24}$/;

type TestState =
  | { kind: "ok"; health: HealthInfo; secure: boolean }
  | { kind: "error"; message: string; hint?: string }
  | null;

export function ConnectPage() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const lastClient = useStore((s) => s.settings.lastClient);
  const settings = useStore((s) => s.settings);
  const goWelcome = useStore((s) => s.goWelcome);
  const testServer = useStore((s) => s.testServer);
  const clientLogin = useStore((s) => s.clientLogin);
  const clientRegister = useStore((s) => s.clientRegister);

  const [address, setAddress] = useState(lastClient?.baseUrl ?? "");
  const [tab, setTab] = useState<"login" | "register">("login");
  const [username, setUsername] = useState(lastClient?.userName ?? "");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [invite, setInvite] = useState("");
  const [showPass, setShowPass] = useState(false);

  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<TestState>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isHostSession = settings.session?.mode === "host";

  const formatServerError = (e: unknown): string => {
    if (e instanceof NetworkError) return t("connect.errUnreachable");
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
      return e.message || t("common.error");
    }
    if (e instanceof Error && e.message === INSECURE_ENDPOINT_ERROR) {
      return t("connect.errInsecureEndpoint");
    }
    const inviteKey = inviteErrorKey(e);
    if (inviteKey) return t(inviteKey);
    return errText(e);
  };

  const addressValidationError = (): string => {
    try {
      normalizeServerUrl(address);
      return t("connect.testInvalid");
    } catch (e) {
      return e instanceof Error && e.message === INSECURE_ENDPOINT_ERROR
        ? t("connect.errInsecureEndpoint")
        : t("connect.testInvalid");
    }
  };

  const parseAddress = (): string | null => {
    try {
      return normalizeServerUrl(address);
    } catch {
      return null;
    }
  };

  const runTest = async () => {
    setError(null);
    if (!address.trim()) {
      setTest({ kind: "error", message: t("connect.errMissing") });
      return;
    }
    let baseUrl: string;
    try {
      baseUrl = normalizeServerUrl(address);
    } catch {
      setTest({ kind: "error", message: addressValidationError() });
      return;
    }
    setTesting(true);
    setTest(null);
    try {
      const res = await testServer(baseUrl);
      setTest({ kind: "ok", health: res.health, secure: baseUrl.startsWith("https://") || res.health.secure });
    } catch (e) {
      const https = baseUrl.startsWith("https://");
      if (e instanceof NetworkError) {
        setTest({
          kind: "error",
          message: e.message === "timeout" ? t("connect.testTimeout") : t("connect.testFail"),
          hint: https ? t("connect.testHttpsRequired") : t("connect.errUnreachable"),
        });
      } else if (e instanceof ApiError) {
        setTest({ kind: "error", message: t("connect.testFail"), hint: e.message });
      } else {
        setTest({ kind: "error", message: t("connect.testFail") });
      }
    } finally {
      setTesting(false);
    }
  };

  const submitLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const baseUrl = parseAddress();
    if (!address.trim()) return setError(t("connect.errMissing"));
    if (!baseUrl) return setError(addressValidationError());
    if (!username.trim() || !password) return setError(t("connect.errFields"));
    setBusy(true);
    try {
      await clientLogin(baseUrl, username, password);
    } catch (err) {
      setError(formatServerError(err));
    } finally {
      setBusy(false);
    }
  };

  const submitRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const baseUrl = parseAddress();
    if (!address.trim()) return setError(t("connect.errMissing"));
    if (!baseUrl) return setError(addressValidationError());
    if (!invite.trim() || !username.trim() || !displayName.trim() || !password) return setError(t("connect.errFields"));
    const parsedInvite = parseInviteInput(invite, baseUrl);
    if (!parsedInvite.ok) {
      return setError(
        t(parsedInvite.reason === "wrong_server" ? "connect.errInviteWrongServer" : "connect.errInviteInvalid"),
      );
    }
    if (!USERNAME_RE.test(username.trim())) return setError(t("connect.errUsername"));
    if (displayName.trim().length > 32) return setError(t("connect.errDisplay"));
    if (password.length < 8) return setError(t("connect.errPasswordShort"));
    setBusy(true);
    try {
      await clientRegister(baseUrl, parsedInvite.code, username, displayName, password);
    } catch (err) {
      setError(formatServerError(err));
    } finally {
      setBusy(false);
    }
  };

  const looksHttps = /^https:\/\//i.test(address.trim());
  const looksHttp = /^http:\/\//i.test(address.trim());
  const serverFull = test?.kind === "ok" && test.health.users >= test.health.max_users;

  return (
    <div className="auth-screen">
      <div className="auth-topbar">
        <button type="button" className="btn btn-ghost" onClick={goWelcome}>
          <ArrowLeft size={17} className="flip-rtl" />
          {t("common.back")}
        </button>
        <LanguageToggle />
      </div>

      <div className="connect-inner">
        <header className="setup-head">
          <Logo size={48} />
          <h1>{t("connect.title")}</h1>
        </header>

        {__SIOW_EDITION__ === "host" && isHostSession && (
          <div className="notice notice-muted">
            <HelpCircle size={16} />
            <span>{t("connect.hostingNote")}</span>
          </div>
        )}

        <div className="connect-grid">
          <div className="connect-main">
            <section className="card connect-address-card">
              <label className="field">
                <span>{t("connect.address")}</span>
                <div className="input-with-btn">
                  <div className="input-icon-wrap">
                    <Globe2 size={17} />
                    <input
                      className="input ltr has-icon"
                      dir="ltr"
                      value={address}
                      onChange={(e) => {
                        setAddress(e.target.value);
                        setTest(null);
                        setError(null);
                      }}
                      placeholder={t("connect.addressPlaceholder")}
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                    />
                  </div>
                  <button type="button" className="btn btn-secondary" onClick={runTest} disabled={testing || busy}>
                    {testing ? <Loader2 size={16} className="spin" /> : <PlugZap size={16} />}
                    {testing ? t("connect.testing") : t("connect.test")}
                  </button>
                </div>
              </label>

              {test?.kind === "ok" && (
                <div className={`test-result ${test.health.secure || test.secure ? "test-ok" : "test-warn"}`}>
                  <CheckCircle2 size={17} />
                  <div>
                    <div>
                      {t("connect.testOk", {
                        name: test.health.name,
                        users: formatNumber(test.health.users, lang),
                        max: formatNumber(test.health.max_users, lang),
                      })}
                    </div>
                    <div className="test-sub">
                      {test.secure ? (
                        <>
                          <ShieldCheck size={13} /> {t("connect.secureNote")}
                        </>
                      ) : (
                        <>
                          <AlertTriangle size={13} /> {t("connect.testMixed")}
                        </>
                      )}
                    </div>
                  </div>
                </div>
              )}
              {test?.kind === "error" && (
                <div className="test-result test-error">
                  <WifiOff size={17} />
                  <div>
                    <div>{test.message}</div>
                    {test.hint && <div className="test-sub">{test.hint}</div>}
                  </div>
                </div>
              )}
              {!test && (looksHttps || looksHttp) && (
                <div className="test-sub muted-line">
                  {looksHttps ? (
                    <>
                      <ShieldCheck size={13} /> {t("connect.secureNote")}
                    </>
                  ) : (
                    <>
                      <Wifi size={13} /> {t("connect.insecureNote")}
                    </>
                  )}
                </div>
              )}
            </section>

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
          </div>
        </div>
      </div>
    </div>
  );
}
