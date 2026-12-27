//! Starcast as a desktop app. The window shows a page in the system's web view, and everything that the
//! page cannot do from there is done here.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(all(feature = "drive", not(debug_assertions)))]
compile_error!("`drive` hands the page to whoever asks, so it must never be in a release build");

mod commands;
#[cfg(feature = "drive")]
mod drive;
mod files;
mod keys;
#[cfg(target_os = "macos")]
mod mac;
mod menu;
mod network;
mod place;
mod settings;
mod system;
mod text;
mod tray;
mod window;

use tauri::{Manager, RunEvent};

fn main() {
    let app = tauri::Builder::default()
        .manage(network::Network::new())
        .manage(window::Lifecycle::default())
        .manage(commands::Commands::default())
        .manage(menu::Menus::default())
        .manage(tray::Tray::default())
        .invoke_handler(tauri::generate_handler![
            network::net_open,
            network::net_read,
            network::net_cancel,
            window::page_busy,
            window::page_theme,
            commands::commands_ready,
            menu::menu_state,
            keys::wallet_public_key,
            keys::wallet_create,
            keys::wallet_sign_transaction,
            keys::wallet_sign_message,
            keys::wallet_show_secret,
            keys::wallet_remove,
            settings::settings_read,
            settings::settings_change,
            system::notify,
            files::save_file,
        ])
        .on_web_content_process_terminate(|webview| window::page_crashed(webview.app_handle()))
        .setup(|app| {
            let app = app.handle();
            app.manage(settings::Settings::new(app));
            app.manage(keys::Keys::new(app));
            system::ask_before_quitting(app);
            system::notices::listen(app);
            menu::create(app)?;
            tray::create(app)?;
            #[cfg(feature = "drive")]
            drive::film(app);
            window::open(app)?;
            #[cfg(feature = "drive")]
            drive::listen(app);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the app could not start");

    app.run(|app, event| match event {
        // The last window is gone, and the app stays in the menu bar.
        RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => drop(window::open(app)),
        _ => {}
    });
}
