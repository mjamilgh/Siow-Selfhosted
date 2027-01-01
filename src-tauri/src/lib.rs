pub mod commands;
mod desktop;
#[cfg(feature = "host-edition")]
mod host_commands;
#[cfg(feature = "host-edition")]
pub mod server;

pub fn run() {
    #[cfg(feature = "host-edition")]
    {
        let filter = tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
        let _ = tracing_subscriber::fmt().with_env_filter(filter).try_init();
    }

    // Desktop integration shared by both editions: single-instance, tray, native
    // notifications, start with Windows, global shortcuts and DND.
    let builder = desktop::attach(tauri::Builder::default())
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::DownloadState::default())
        .setup(|app| {
            desktop::init_app(app)?;
            // Host Edition: pin the window's own loopback API/WSS connection to
            // the in-process server's configured certificate (see host_commands).
            #[cfg(all(feature = "host-edition", windows))]
            host_commands::install_local_tls_pin(app.handle());
            #[cfg(not(all(feature = "host-edition", windows)))]
            let _ = app;
            Ok(())
        });

    // Siow Host: full host administration + client features.
    #[cfg(feature = "host-edition")]
    let builder = builder
        .manage(host_commands::HostState::default())
        .invoke_handler(tauri::generate_handler![
            commands::get_app_info,
            commands::load_settings,
            commands::save_settings,
            commands::open_data_folder,
            commands::download_begin,
            commands::download_write,
            commands::download_finish,
            commands::download_abort,
            desktop::desktop_update_prefs,
            desktop::desktop_set_dnd,
            desktop::desktop_get_state,
            desktop::desktop_set_autostart,
            desktop::desktop_set_shortcuts,
            desktop::desktop_notify,
            desktop::desktop_show_main,
            desktop::desktop_hide_main,
            desktop::desktop_quit,
            host_commands::host_start,
            host_commands::host_stop,
            host_commands::host_status,
            host_commands::host_set_max_users,
            host_commands::host_create_invite,
            host_commands::host_list_invites,
            host_commands::host_revoke_invite,
            host_commands::host_users,
            host_commands::host_diagnostics,
            host_commands::host_reload_tls,
            host_commands::host_add_firewall_rule,
            host_commands::get_public_ip,
        ]);

    // Siow Client: only client-safe commands are registered; no host command,
    // server module or embedded server code exists in this binary.
    #[cfg(not(feature = "host-edition"))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        commands::get_app_info,
        commands::load_settings,
        commands::save_settings,
        commands::get_client_endpoint,
        commands::log_client_diagnostic,
        commands::open_data_folder,
        commands::download_begin,
        commands::download_write,
        commands::download_finish,
        commands::download_abort,
        desktop::desktop_update_prefs,
        desktop::desktop_set_dnd,
        desktop::desktop_get_state,
        desktop::desktop_set_autostart,
        desktop::desktop_set_shortcuts,
        desktop::desktop_notify,
        desktop::desktop_show_main,
        desktop::desktop_hide_main,
        desktop::desktop_quit,
    ]);

    builder
        .run(tauri::generate_context!())
        .expect("error while running Siow");
}
