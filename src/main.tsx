import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/vazirmatn";
import "./styles.css";
import { App } from "./App";
import { applyDefaultMotionPreference } from "./lib/motion";

// Apply the default effective motion level before first paint; store init
// replaces it with the persisted preference as soon as settings load.
applyDefaultMotionPreference();

// Pause decorative CSS loops while the window is hidden/inactive so idle
// animations do not burn CPU in the background (spinners resume on return).
const syncMotionPaused = () => {
  document.documentElement.dataset.motionPaused = document.hidden ? "true" : "false";
};
syncMotionPaused();
document.addEventListener("visibilitychange", syncMotionPaused);

// Disable the browser context menu in production except on inputs / selectable text,
// so the desktop app feels native. Devtools remain available through WebView2.
if (import.meta.env.PROD) {
  window.addEventListener("contextmenu", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest("input, textarea, [contenteditable='true'], .selectable")) return;
    e.preventDefault();
  });
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
