//! What Tauri does not offer on a Mac.

/// In release builds only, see `stand_in.rs`.
#[cfg(not(debug_assertions))]
pub mod login;
#[cfg(not(debug_assertions))]
pub mod notices;
mod quit;
mod sheets;

use objc2::MainThreadMarker;
use objc2_app_kit::NSApplication;
use tauri::{AppHandle, Manager};

use crate::window;

pub use quit::ask_before_quitting;
pub use sheets::{ask, choose_file, show_secret};

#[cfg(not(debug_assertions))]
pub fn open_in_browser(url: &tauri::Url) {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSString, NSURL};

    if let Some(url) = NSURL::URLWithString(&NSString::from_str(url.as_str())) {
        NSWorkspace::sharedWorkspace().openURL(&url);
    }
}

/// Whether the user is looking at the window. A dialog over it counts, so `is_focused` would not do.
/// Called on the main thread.
pub fn is_in_front(app: &AppHandle) -> bool {
    let is_active = MainThreadMarker::new().is_some_and(|main| NSApplication::sharedApplication(main).isActive());
    is_active
        && app
            .get_webview_window(window::LABEL)
            .is_some_and(|window| window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false))
}
