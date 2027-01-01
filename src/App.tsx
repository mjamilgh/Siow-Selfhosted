import { useEffect } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { useStore } from "./lib/store";
import { soundManager } from "./lib/sound";
import { useT } from "./i18n";
import { Logo } from "./components/Logo";
import { Toasts } from "./components/Toasts";
import { WelcomePage } from "./screens/WelcomePage";
import { HostSetupPage } from "./screens/HostSetupPage";
import { ConnectPage } from "./screens/ConnectPage";
import { ClientConnectPage } from "./screens/ClientConnectPage";
import { MainLayout } from "./screens/MainLayout";

export function App() {
  const phase = useStore((s) => s.phase);
  const bootError = useStore((s) => s.bootError);
  const lang = useStore((s) => s.settings.language);
  const init = useStore((s) => s.init);
  const t = useT(lang);

  useEffect(() => {
    if (useStore.getState().phase === "boot") void init();
    // Browser autoplay policy: create/resume the local sound context on the
    // first user gesture. It is independent from the voice engine's context.
    const unlock = () => soundManager.unlock();
    window.addEventListener("pointerdown", unlock, { capture: true, passive: true });
    window.addEventListener("keydown", unlock, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", unlock, { capture: true });
      window.removeEventListener("keydown", unlock, { capture: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      {phase === "boot" && (
        <div className="boot-screen">
          <Logo size={72} />
          <Loader2 size={22} className="spin" />
          <span className="boot-text">{t("app.loading")}</span>
        </div>
      )}

      {phase === "welcome" && __SIOW_EDITION__ === "host" && (
        <>
          {bootError && (
            <div className="boot-error-bar" role="alert">
              <AlertTriangle size={15} />
              <span>{t("app.bootFailed", { message: bootError })}</span>
            </div>
          )}
          <WelcomePage />
        </>
      )}

      {phase === "hostSetup" && __SIOW_EDITION__ === "host" && <HostSetupPage />}
      {/* The Client Edition has a single automatic entry: connect, then sign in or register. */}
      {(phase === "connect" || (phase === "hostSetup" && __SIOW_EDITION__ !== "host") || (phase === "welcome" && __SIOW_EDITION__ !== "host")) &&
        (__SIOW_EDITION__ === "host" ? <ConnectPage /> : <ClientConnectPage />)}
      {phase === "main" && <MainLayout />}

      <Toasts />
    </>
  );
}
