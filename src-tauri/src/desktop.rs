//! Native desktop integration shared by both editions (Server and Client).
//!
//! Provides:
//! - system tray icon with Show / Hide / Do Not Disturb / Quit menu
//! - close-to-tray and minimize-to-tray behavior honoring persisted preferences
//! - native Windows notifications with DND / enable switches and tag deduplication
//! - start-with-Windows via the autostart plugin
//! - global shortcuts (show/focus, toggle mic, toggle DND) with conflict reporting
//! - single-instance handling (focus the existing window instead of opening another)
//!
//! Preferences are persisted to `<app data dir>/desktop.json`. Secrets are never
//! stored or logged here; notifications carry only the title/body supplied by the
//! frontend, which already strips previews when the user disabled them.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent, Wry};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

const TRAY_ID: &str = "siow-tray";
const MENU_SHOW: &str = "tray_show";
const MENU_HIDE: &str = "tray_hide";
const MENU_DND: &str = "tray_dnd";
const MENU_QUIT: &str = "tray_quit";

const EVENT_TOGGLE_MIC: &str = "desktop://toggle-mic";
const EVENT_DND_CHANGED: &str = "desktop://dnd-changed";

const MAX_ACCELERATOR_LEN: usize = 80;
const MAX_TITLE_LEN: usize = 160;
const MAX_BODY_LEN: usize = 500;
const NOTIFY_DEDUPE_WINDOW: Duration = Duration::from_secs(4);
const NOTIFY_CACHE_TTL: Duration = Duration::from_secs(30);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ----------------------------------------------------------------- preferences

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct ShortcutConfig {
    pub show_focus: String,
    pub toggle_mic: String,
    pub toggle_dnd: String,
}

impl Default for ShortcutConfig {
    fn default() -> Self {
        Self {
            show_focus: "CommandOrControl+Shift+S".into(),
            toggle_mic: "CommandOrControl+Shift+M".into(),
            toggle_dnd: "CommandOrControl+Shift+D".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
struct PersistedPrefs {
    dnd: bool,
    minimize_to_tray: bool,
    close_to_tray: bool,
    notifications_enabled: bool,
    notification_previews: bool,
    shortcuts: ShortcutConfig,
}

impl Default for PersistedPrefs {
    fn default() -> Self {
        Self {
            dnd: false,
            minimize_to_tray: true,
            close_to_tray: true,
            notifications_enabled: true,
            // Privacy-conscious default: notifications omit message content
            // unless the user opts in to previews.
            notification_previews: false,
            shortcuts: ShortcutConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ShortcutConflict {
    pub action: String,
    pub accelerator: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ShortcutReport {
    pub registered: Vec<String>,
    pub conflicts: Vec<ShortcutConflict>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DesktopStateDto {
    pub dnd: bool,
    pub minimize_to_tray: bool,
    pub close_to_tray: bool,
    pub notifications_enabled: bool,
    pub notification_previews: bool,
    pub autostart: bool,
    pub shortcuts: ShortcutReport,
}

#[derive(Debug, Clone, Serialize)]
pub struct AutostartResult {
    pub enabled: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ShortcutInput {
    #[serde(default)]
    pub show_focus: String,
    #[serde(default)]
    pub toggle_mic: String,
    #[serde(default)]
    pub toggle_dnd: String,
}

struct DesktopManager {
    prefs: Mutex<PersistedPrefs>,
    prefs_path: PathBuf,
    dnd_item: Mutex<Option<CheckMenuItem<Wry>>>,
    active_shortcuts: Mutex<Vec<(String, Shortcut)>>,
    shortcut_report: Mutex<ShortcutReport>,
    recent_notifications: Mutex<HashMap<String, Instant>>,
    quitting: AtomicBool,
}

impl DesktopManager {
    fn new(prefs: PersistedPrefs, prefs_path: PathBuf) -> Self {
        Self {
            prefs: Mutex::new(prefs),
            prefs_path,
            dnd_item: Mutex::new(None),
            active_shortcuts: Mutex::new(Vec::new()),
            shortcut_report: Mutex::new(ShortcutReport::default()),
            recent_notifications: Mutex::new(HashMap::new()),
            quitting: AtomicBool::new(false),
        }
    }

    fn snapshot_prefs(&self) -> PersistedPrefs {
        lock(&self.prefs).clone()
    }
}

fn prefs_file(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("com.siow.host"));
    let _ = std::fs::create_dir_all(&dir);
    dir.join("desktop.json")
}

fn load_prefs(path: &PathBuf) -> PersistedPrefs {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
        Err(_) => PersistedPrefs::default(),
    }
}

fn write_prefs(path: &PathBuf, prefs: &PersistedPrefs) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("could not create data directory: {e}"))?;
    }
    let text = serde_json::to_string_pretty(prefs).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("could not write desktop preferences: {e}"))?;
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    std::fs::rename(&tmp, path).map_err(|e| format!("could not save desktop preferences: {e}"))?;
    Ok(())
}

fn persist(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<DesktopManager>();
    let snapshot = state.snapshot_prefs();
    write_prefs(&state.prefs_path, &snapshot)
}

// --------------------------------------------------------------- window helpers

pub fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

pub fn hide_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

fn sync_tray_dnd(app: &AppHandle, dnd: bool) {
    if let Some(state) = app.try_state::<DesktopManager>() {
        if let Some(item) = lock(&state.dnd_item).as_ref() {
            let _ = item.set_checked(dnd);
        }
    }
}

/// Update DND in native state, persist, mirror to the tray menu and notify the UI.
pub fn set_dnd(app: &AppHandle, dnd: bool) -> Result<bool, String> {
    {
        let state = app.state::<DesktopManager>();
        let mut prefs = lock(&state.prefs);
        prefs.dnd = dnd;
    }
    persist(app)?;
    sync_tray_dnd(app, dnd);
    let _ = app.emit(EVENT_DND_CHANGED, serde_json::json!({ "dnd": dnd }));
    Ok(dnd)
}

fn toggle_dnd(app: &AppHandle) {
    let current = app
        .try_state::<DesktopManager>()
        .map(|s| lock(&s.prefs).dnd)
        .unwrap_or(false);
    let _ = set_dnd(app, !current);
}

// ------------------------------------------------------------- global shortcuts

fn sanitize_accelerator(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if s.chars().count() > MAX_ACCELERATOR_LEN {
        return Err("shortcut is too long".into());
    }
    if s.chars().any(|c| c.is_control()) {
        return Err("shortcut contains invalid characters".into());
    }
    Ok(s.to_string())
}

fn handle_shortcut(app: &AppHandle, shortcut: &Shortcut) {
    let actions: Vec<String> = match app.try_state::<DesktopManager>() {
        Some(state) => lock(&state.active_shortcuts)
            .iter()
            .filter(|(_, s)| s.id() == shortcut.id())
            .map(|(action, _)| action.clone())
            .collect(),
        None => return,
    };
    for action in actions {
        match action.as_str() {
            "show_focus" => show_main_window(app),
            "toggle_mic" => {
                let _ = app.emit(EVENT_TOGGLE_MIC, ());
            }
            "toggle_dnd" => toggle_dnd(app),
            _ => {}
        }
    }
}

fn apply_shortcuts(app: &AppHandle, cfg: &ShortcutConfig) -> ShortcutReport {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let mut report = ShortcutReport::default();
    let mut active: Vec<(String, Shortcut)> = Vec::new();

    let entries: [(&str, &str); 3] = [
        ("show_focus", cfg.show_focus.as_str()),
        ("toggle_mic", cfg.toggle_mic.as_str()),
        ("toggle_dnd", cfg.toggle_dnd.as_str()),
    ];

    for (action, raw) in entries {
        let accelerator = match sanitize_accelerator(raw) {
            Ok(v) => v,
            Err(err) => {
                report.conflicts.push(ShortcutConflict {
                    action: action.to_string(),
                    accelerator: raw.trim().to_string(),
                    error: err,
                });
                continue;
            }
        };
        if accelerator.is_empty() {
            continue;
        }
        match accelerator.parse::<Shortcut>() {
            Ok(shortcut) => match gs.register(shortcut) {
                Ok(()) => {
                    report.registered.push(action.to_string());
                    active.push((action.to_string(), shortcut));
                }
                Err(err) => report.conflicts.push(ShortcutConflict {
                    action: action.to_string(),
                    accelerator,
                    error: err.to_string(),
                }),
            },
            Err(err) => report.conflicts.push(ShortcutConflict {
                action: action.to_string(),
                accelerator,
                error: format!("invalid shortcut: {err}"),
            }),
        }
    }

    if let Some(state) = app.try_state::<DesktopManager>() {
        *lock(&state.active_shortcuts) = active;
        *lock(&state.shortcut_report) = report.clone();
    }
    report
}

// ----------------------------------------------------------------- tray & setup

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let dnd = app
        .try_state::<DesktopManager>()
        .map(|s| lock(&s.prefs).dnd)
        .unwrap_or(false);

    let show_item = MenuItem::with_id(app, MENU_SHOW, "Show Siow", true, None::<&str>)?;
    let hide_item = MenuItem::with_id(app, MENU_HIDE, "Hide to Tray", true, None::<&str>)?;
    let dnd_item = CheckMenuItem::with_id(app, MENU_DND, "Do Not Disturb", true, dnd, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "Quit Siow", true, None::<&str>)?;
    let sep_a = PredefinedMenuItem::separator(app)?;
    let sep_b = PredefinedMenuItem::separator(app)?;

    let menu = Menu::with_items(
        app,
        &[&show_item, &hide_item, &sep_a, &dnd_item, &sep_b, &quit_item],
    )?;

    if let Some(state) = app.try_state::<DesktopManager>() {
        *lock(&state.dnd_item) = Some(dnd_item);
    }

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Siow")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            MENU_SHOW => show_main_window(app),
            MENU_HIDE => hide_main_window(app),
            MENU_DND => toggle_dnd(app),
            MENU_QUIT => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

fn quit_app(app: &AppHandle) {
    if let Some(state) = app.try_state::<DesktopManager>() {
        state.quitting.store(true, Ordering::SeqCst);
    }
    app.exit(0);
}

/// Register plugins and desktop state, then create the tray and initial shortcuts.
/// Must be called on the `tauri::Builder` before `run`.
pub fn attach(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    // Single-instance must be the first plugin registered so a second launch
    // hands off to the existing window instead of starting a duplicate app.
    builder
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        handle_shortcut(app, shortcut);
                    }
                })
                .build(),
        )
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            let Some(state) = window.app_handle().try_state::<DesktopManager>() else {
                return;
            };
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if state.quitting.load(Ordering::SeqCst) {
                        return;
                    }
                    let close_to_tray = lock(&state.prefs).close_to_tray;
                    if close_to_tray {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
                WindowEvent::Resized(_) => {
                    let minimize_to_tray = lock(&state.prefs).minimize_to_tray;
                    if minimize_to_tray && window.is_minimized().unwrap_or(false) {
                        let _ = window.hide();
                    }
                }
                _ => {}
            }
        })
}

/// Setup hook helper: load persisted preferences, manage state, build tray and
/// register the last saved shortcuts. Called from `setup`.
pub fn init_app(app: &tauri::App) -> tauri::Result<()> {
    let path = prefs_file(app.handle());
    let prefs = load_prefs(&path);
    let shortcuts = prefs.shortcuts.clone();

    app.manage(DesktopManager::new(prefs, path));

    // Tray failures (e.g. a stripped environment without a shell) must not stop
    // the app from launching; the rest of the desktop features keep working.
    if let Err(err) = build_tray(app) {
        eprintln!("[siow] tray icon unavailable: {err}");
    }

    // The global-shortcut plugin marshals registration onto the main thread and
    // blocks waiting for it. `setup` already runs on the main thread before the
    // event loop is pumping, so registering here would deadlock; defer it to a
    // short-lived worker thread that waits for the event loop to process the task.
    let handle = app.handle().clone();
    let spawned = std::thread::Builder::new()
        .name("siow-shortcuts-init".into())
        .spawn(move || {
            let report = apply_shortcuts(&handle, &shortcuts);
            for conflict in &report.conflicts {
                eprintln!(
                    "[siow] shortcut {} ({}) could not be registered: {}",
                    conflict.action, conflict.accelerator, conflict.error
                );
            }
        });
    if let Err(err) = spawned {
        eprintln!("[siow] could not start shortcut registration: {err}");
    }
    Ok(())
}

// ------------------------------------------------------------------- commands

fn build_state(app: &AppHandle) -> DesktopStateDto {
    let state = app.state::<DesktopManager>();
    let prefs = state.snapshot_prefs();
    let report = lock(&state.shortcut_report).clone();
    let autostart = app.autolaunch().is_enabled().unwrap_or(false);
    DesktopStateDto {
        dnd: prefs.dnd,
        minimize_to_tray: prefs.minimize_to_tray,
        close_to_tray: prefs.close_to_tray,
        notifications_enabled: prefs.notifications_enabled,
        notification_previews: prefs.notification_previews,
        autostart,
        shortcuts: report,
    }
}

#[tauri::command]
pub fn desktop_update_prefs(
    app: AppHandle,
    dnd: bool,
    minimize_to_tray: bool,
    close_to_tray: bool,
    notifications_enabled: bool,
    notification_previews: bool,
) -> Result<DesktopStateDto, String> {
    {
        let state = app.state::<DesktopManager>();
        let mut prefs = lock(&state.prefs);
        prefs.dnd = dnd;
        prefs.minimize_to_tray = minimize_to_tray;
        prefs.close_to_tray = close_to_tray;
        prefs.notifications_enabled = notifications_enabled;
        prefs.notification_previews = notification_previews;
    }
    persist(&app)?;
    sync_tray_dnd(&app, dnd);
    Ok(build_state(&app))
}

#[tauri::command]
pub fn desktop_set_dnd(app: AppHandle, dnd: bool) -> Result<bool, String> {
    set_dnd(&app, dnd)
}

#[tauri::command]
pub fn desktop_get_state(app: AppHandle) -> Result<DesktopStateDto, String> {
    Ok(build_state(&app))
}

#[tauri::command]
pub fn desktop_set_autostart(app: AppHandle, enabled: bool) -> Result<AutostartResult, String> {
    let launcher = app.autolaunch();
    let result = if enabled { launcher.enable() } else { launcher.disable() };
    result.map_err(|e| format!("could not update start with Windows: {e}"))?;
    let actual = launcher.is_enabled().unwrap_or(enabled);
    Ok(AutostartResult { enabled: actual })
}

#[tauri::command]
pub fn desktop_set_shortcuts(app: AppHandle, shortcuts: ShortcutInput) -> Result<ShortcutReport, String> {
    let previous = app.state::<DesktopManager>().snapshot_prefs().shortcuts;
    let candidate = ShortcutConfig {
        show_focus: shortcuts.show_focus.trim().to_string(),
        toggle_mic: shortcuts.toggle_mic.trim().to_string(),
        toggle_dnd: shortcuts.toggle_dnd.trim().to_string(),
    };

    let report = apply_shortcuts(&app, &candidate);
    if report.conflicts.is_empty() {
        {
            let state = app.state::<DesktopManager>();
            lock(&state.prefs).shortcuts = candidate;
        }
        persist(&app)?;
    } else {
        // Keep the last working shortcut set active so a rejected edit does not
        // silently disable previously registered global shortcuts.
        let _ = apply_shortcuts(&app, &previous);
    }
    Ok(report)
}

fn sanitize_text(input: &str, max_chars: usize) -> String {
    let cleaned: String = input
        .chars()
        .filter(|c| *c == '\n' || *c == '\t' || !c.is_control())
        .take(max_chars)
        .collect();
    cleaned.trim().to_string()
}

#[tauri::command]
pub fn desktop_notify(app: AppHandle, title: String, body: String, tag: String) -> Result<bool, String> {
    let state = app.state::<DesktopManager>();
    let (enabled, dnd) = {
        let prefs = lock(&state.prefs);
        (prefs.notifications_enabled, prefs.dnd)
    };
    if !enabled || dnd {
        return Ok(false);
    }

    // Suppress bursts for the same logical event (e.g. duplicate WS frames).
    let tag = tag.trim();
    if !tag.is_empty() {
        let mut cache = lock(&state.recent_notifications);
        cache.retain(|_, seen| seen.elapsed() < NOTIFY_CACHE_TTL);
        if let Some(last) = cache.get(tag) {
            if last.elapsed() < NOTIFY_DEDUPE_WINDOW {
                return Ok(false);
            }
        }
        cache.insert(tag.to_string(), Instant::now());
    }

    let title = sanitize_text(&title, MAX_TITLE_LEN);
    let body = sanitize_text(&body, MAX_BODY_LEN);
    if title.is_empty() {
        return Err("notification title is empty".into());
    }

    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| format!("could not show notification: {e}"))?;
    Ok(true)
}

#[tauri::command]
pub fn desktop_show_main(app: AppHandle) -> Result<(), String> {
    show_main_window(&app);
    Ok(())
}

#[tauri::command]
pub fn desktop_hide_main(app: AppHandle) -> Result<(), String> {
    hide_main_window(&app);
    Ok(())
}

#[tauri::command]
pub fn desktop_quit(app: AppHandle) -> Result<(), String> {
    quit_app(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefs_defaults_are_stable() {
        let p = PersistedPrefs::default();
        assert!(!p.dnd);
        assert!(p.minimize_to_tray);
        assert!(p.close_to_tray);
        assert!(p.notifications_enabled);
        assert!(!p.notification_previews);
        assert_eq!(p.shortcuts.show_focus, "CommandOrControl+Shift+S");
        assert_eq!(p.shortcuts.toggle_mic, "CommandOrControl+Shift+M");
        assert_eq!(p.shortcuts.toggle_dnd, "CommandOrControl+Shift+D");
    }

    #[test]
    fn prefs_round_trip_and_merge_missing_fields() {
        let json = r#"{"dnd":true,"close_to_tray":false}"#;
        let p: PersistedPrefs = serde_json::from_str(json).unwrap();
        assert!(p.dnd);
        assert!(!p.close_to_tray);
        // Unspecified fields keep their defaults.
        assert!(p.minimize_to_tray);
        assert!(p.notifications_enabled);
        assert_eq!(p.shortcuts.toggle_dnd, "CommandOrControl+Shift+D");

        let encoded = serde_json::to_string(&p).unwrap();
        let again: PersistedPrefs = serde_json::from_str(&encoded).unwrap();
        assert_eq!(p, again);
    }

    #[test]
    fn sanitize_text_strips_control_chars_and_bounds_length() {
        assert_eq!(sanitize_text("  hello\u{0007} world  ", 100), "hello world");
        assert_eq!(sanitize_text("line1\nline2", 100), "line1\nline2");
        assert_eq!(sanitize_text("abcdef", 4), "abcd");
        assert_eq!(sanitize_text("   ", 10), "");
    }

    #[test]
    fn sanitize_accelerator_rejects_controls_and_overlong_values() {
        let long = "A".repeat(MAX_ACCELERATOR_LEN + 1);
        assert!(sanitize_accelerator(&long).is_err());
        assert!(sanitize_accelerator("Ctrl+\u{0007}A").is_err());
        assert_eq!(
            sanitize_accelerator("  CommandOrControl+Shift+S  ").unwrap(),
            "CommandOrControl+Shift+S"
        );
        assert_eq!(sanitize_accelerator("").unwrap(), "");
    }
}
