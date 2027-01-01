import { useState } from "react";
import {
  ArrowRight,
  Eye,
  EyeOff,
  Globe2,
  KeyRound,
  Loader2,
  Play,
  Server,
  UserPlus,
  Users,
} from "lucide-react";
import { ApiError, NetworkError, errText, useStore } from "../lib/store";
import { useT } from "../i18n";
import { Logo } from "../components/Logo";
import { LanguageToggle } from "../components/LanguageToggle";

export function WelcomePage() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const isDesktop = useStore((s) => s.isDesktop);
  const settings = useStore((s) => s.settings);
  const appInfo = useStore((s) => s.appInfo);
  const hostBusy = useStore((s) => s.hostBusy);
  const hostRunning = useStore((s) => s.hostRunning);
  const goHostSetup = useStore((s) => s.goHostSetup);
  const goConnect = useStore((s) => s.goConnect);
  const hostStartExisting = useStore((s) => s.hostStartExisting);
  const hostOwnerSignIn = useStore((s) => s.hostOwnerSignIn);

  const host = settings.host;
  const lastClient = settings.lastClient;

  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [needSignIn, setNeedSignIn] = useState(false);
  const [ownerUser, setOwnerUser] = useState(host?.ownerUsername ?? "");
  const [ownerPass, setOwnerPass] = useState("");
  const [signInError, setSignInError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [showPass, setShowPass] = useState(false);

  const startExisting = async () => {
    setStartError(null);
    setSignInError(null);
    setStarting(true);
    try {
      const res = await hostStartExisting();
      if (!res.signedIn) {
        setOwnerUser((u) => u || host?.ownerUsername || "");
        setNeedSignIn(true);
      }
    } catch (e) {
      setStartError(errText(e));
    } finally {
      setStarting(false);
    }
  };

  const submitOwner = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ownerUser.trim() || !ownerPass) {
      setSignInError(t("connect.errFields"));
      return;
    }
    setSignInError(null);
    setSigningIn(true);
    try {
      await hostOwnerSignIn(ownerUser, ownerPass);
    } catch (err) {
      if (err instanceof ApiError) {
        setSignInError(err.status === 401 ? t("connect.errLogin") : err.status === 429 ? t("connect.errRate") : err.message);
      } else if (err instanceof NetworkError) {
        setSignInError(t("connect.errUnreachable"));
      } else {
        setSignInError(errText(err));
      }
    } finally {
      setSigningIn(false);
    }
  };

  const busy = starting || hostBusy === "starting";

  // The backend may already be running (for example it auto-started) while the
  // saved host token is missing or no longer valid. In that state the owner must
  // be able to sign in instead of facing a disabled "Start hosting" button.
  const showSignIn = needSignIn || (hostRunning && Boolean(host?.configured));

  return (
    <div className="auth-screen">
      <div className="auth-topbar">
        <LanguageToggle />
      </div>

      <div className="welcome-inner">
        <header className="welcome-head">
          <Logo size={56} />
          <h1 className="welcome-title">{t("welcome.title")}</h1>
        </header>

        <div className={`welcome-cards${__SIOW_EDITION__ === "host" ? "" : " single"}`}>
          {/* ------------------------------------------------------------- host */}
          {/* Hosting is compiled out of the Client Edition bundle entirely. */}
          {__SIOW_EDITION__ === "host" && (
            <section className="mode-card">
              <div className="mode-card-head">
                <div className="mode-card-icon host">
                  <Server size={22} />
                </div>
                <h2>{t("welcome.hostTitle")}</h2>
              </div>

              {!isDesktop ? (
                <div className="notice notice-muted">{t("welcome.desktopOnly")}</div>
              ) : host?.configured ? (
                <div className="host-continue">
                  <div className="host-continue-info">
                    <div className="host-continue-name">{host.serverName}</div>
                    <div className="host-continue-meta">
                      {t("welcome.continueHostDesc", { name: host.serverName, port: host.port })}
                    </div>
                  </div>

                  {startError && <div className="form-error">{t("hostDash.startFailed", { message: startError })}</div>}

                  {!showSignIn ? (
                    <button type="button" className="btn btn-primary btn-block btn-lg" onClick={startExisting} disabled={busy || hostRunning}>
                      {busy ? <Loader2 size={18} className="spin" /> : <Play size={18} />}
                      {busy ? t("hostDash.starting") : hostRunning ? t("welcome.openHost") : t("welcome.continueHost")}
                    </button>
                  ) : (
                    <form className="inline-signin" onSubmit={submitOwner}>
                      <div className="field-hint">{t("hostSetup.ownerPasswordNote")}</div>
                      <label className="field">
                        <span>{t("connect.username")}</span>
                        <input
                          className="input ltr"
                          value={ownerUser}
                          onChange={(e) => setOwnerUser(e.target.value)}
                          autoComplete="username"
                          spellCheck={false}
                        />
                      </label>
                      <label className="field">
                        <span>{t("connect.password")}</span>
                        <div className="input-with-btn">
                          <input
                            className="input ltr"
                            type={showPass ? "text" : "password"}
                            value={ownerPass}
                            onChange={(e) => setOwnerPass(e.target.value)}
                            autoComplete="current-password"
                            autoFocus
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
                      {signInError && <div className="form-error">{signInError}</div>}
                      <button type="submit" className="btn btn-primary btn-block btn-lg" disabled={signingIn}>
                        {signingIn ? <Loader2 size={18} className="spin" /> : <ArrowRight size={18} className="flip-rtl" />}
                        {signingIn ? t("connect.working") : t("hostSetup.startExisting")}
                      </button>
                    </form>
                  )}
                </div>
              ) : (
                <button type="button" className="btn btn-primary btn-block btn-lg" onClick={goHostSetup}>
                  <Server size={18} />
                  {t("welcome.hostCta")}
                </button>
              )}
            </section>
          )}

          {/* ----------------------------------------------------------- client */}
          <section className="mode-card">
            <div className="mode-card-head">
              <div className="mode-card-icon client">
                <Users size={22} />
              </div>
              <h2>{t("welcome.clientTitle")}</h2>
            </div>

            {lastClient ? (
              <>
                <button type="button" className="btn btn-primary btn-block btn-lg" onClick={goConnect}>
                  <ArrowRight size={18} className="flip-rtl" />
                  {t("welcome.savedClient", { name: lastClient.displayName })}
                </button>
                <div className="saved-client-meta" dir="ltr">
                  <Globe2 size={13} />
                  <span>{lastClient.baseUrl}</span>
                </div>
                <button type="button" className="btn btn-ghost btn-block" onClick={goConnect}>
                  {t("welcome.clientOther")}
                </button>
              </>
            ) : (
              <button type="button" className="btn btn-secondary btn-block btn-lg" onClick={goConnect}>
                <KeyRound size={18} />
                {t("welcome.clientCta")}
              </button>
            )}

            <div className="mode-card-foot">
              <UserPlus size={14} />
              <span>{t("welcome.clientFoot")}</span>
            </div>
          </section>
        </div>

        <footer className="auth-footer">
          <span>Siow {appInfo?.version ? `v${appInfo.version}` : ""}</span>
        </footer>
      </div>
    </div>
  );
}
