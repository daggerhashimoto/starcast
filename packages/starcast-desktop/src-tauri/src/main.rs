//! Starcast as a desktop app. The window shows the web app in the system's web view, and everything
//! that the page cannot do from there is done here.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(all(feature = "drive", not(debug_assertions)))]
compile_error!("`drive` hands the page to whoever asks, so it must never be in a release build");

#[cfg(feature = "drive")]
mod drive;
#[cfg(target_os = "macos")]
mod mac;
mod network;
mod window;

use tauri::{Manager, RunEvent};

fn main() {
    let app = tauri::Builder::default()
        .manage(network::Network::new())
        .manage(window::Lifecycle::default())
        .invoke_handler(tauri::generate_handler![
            network::net_open,
            network::net_read,
            network::net_cancel,
            window::page_busy,
        ])
        .on_web_content_process_terminate(|webview| window::page_crashed(webview.app_handle()))
        .setup(|app| {
            #[cfg(target_os = "macos")]
            mac::ask_before_terminating(app.handle());
            window::create_tray(app.handle())?;
            window::open(app.handle())?;
            #[cfg(feature = "drive")]
            drive::listen(app.handle());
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
