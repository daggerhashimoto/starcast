//! The one window, the menu bar icon, and how both of them go away.
//!
//! Closing the window ends the page and frees its memory. While a reply or a payment is on its way, the
//! page lives on out of sight until that is done, and the menu bar icon says so.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::utils::config::{BackgroundThrottlingPolicy, Color};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, State, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use crate::network::Network;

pub const LABEL: &str = "main";
const TRAY: &str = "starcast";
const BRIDGE: &str = include_str!("../../src/bridge.js");
/// `--bg` of the dark theme, so that nothing flashes before the page is there.
const BACKGROUND: Color = Color(4, 6, 6, 255);
/// Between two looks at whether the page is done.
const LOOK_EVERY: Duration = Duration::from_millis(200);
/// The page may be between two steps, such as the end of a reply and its payment.
const QUIET_LOOKS: u32 = 3;

#[derive(Clone, Copy, Default, PartialEq)]
enum Goal {
    #[default]
    Stay,
    CloseWindow,
    Quit,
}

#[derive(Default)]
pub struct Lifecycle {
    /// The page's own word: a reply, a settlement or a wallet transaction is not finished.
    is_page_busy: AtomicBool,
    goal: Mutex<Goal>,
}

impl Lifecycle {
    fn goal(&self) -> MutexGuard<'_, Goal> {
        self.goal.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[tauri::command]
pub fn page_busy(lifecycle: State<'_, Lifecycle>, is_busy: bool) {
    lifecycle.is_page_busy.store(is_busy, Ordering::Relaxed);
}

/// Whether something would be cut off if the page went away now.
pub fn is_busy(app: &AppHandle) -> bool {
    app.state::<Lifecycle>().is_page_busy.load(Ordering::Relaxed) || app.state::<Network>().is_writing()
}

/// Shows the window, or makes a new one. Whatever was about to close stays.
pub fn open(app: &AppHandle) -> tauri::Result<()> {
    set_goal(app, Goal::Stay);
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Regular)?;
    if let Some(window) = app.get_webview_window(LABEL) {
        window.show()?;
        window.unminimize()?;
        return window.set_focus();
    }
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .title("Starcast")
        .inner_size(1280.0, 840.0)
        .min_inner_size(380.0, 560.0)
        .center()
        .background_color(BACKGROUND)
        // A page out of sight may still have to pay for a reply.
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .initialization_script(BRIDGE)
        .on_navigation(is_own_page)
        .on_new_window(|url, _| {
            open_link(&url);
            NewWindowResponse::Deny
        })
        .on_download(|_, _| false)
        .on_page_load(|window, load| {
            if load.event() == PageLoadEvent::Started {
                forget_page(window.app_handle());
            }
        });
    #[cfg(feature = "drive")]
    let window = window.initialization_script(crate::drive::WATCH);
    let window = window.build()?;
    let app = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            leave(&app, Goal::CloseWindow);
        }
        WindowEvent::Destroyed => forget_page(&app),
        _ => {}
    });
    Ok(())
}

/// Ends the app, or does so as soon as nothing would be cut off. True if it may end right now.
pub fn quit(app: &AppHandle) -> bool {
    if !is_busy(app) {
        return true;
    }
    leave(app, Goal::Quit);
    false
}

/// A page that crashed will never say that it is done. Its unpaid replies are on record.
pub fn page_crashed(app: &AppHandle) {
    forget_page(app);
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.reload();
    }
}

fn forget_page(app: &AppHandle) {
    app.state::<Lifecycle>().is_page_busy.store(false, Ordering::Relaxed);
    app.state::<Network>().clear();
}

fn leave(app: &AppHandle, goal: Goal) {
    let was = set_goal(app, goal);
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.hide();
    }
    if was != Goal::Stay {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut quiet = 0;
        loop {
            let goal = *app.state::<Lifecycle>().goal();
            if goal == Goal::Stay {
                return;
            }
            quiet = if is_busy(&app) { 0 } else { quiet + 1 };
            if quiet == QUIET_LOOKS {
                let inner = app.clone();
                let _ = app.run_on_main_thread(move || finish(&inner));
                return;
            }
            tokio::time::sleep(LOOK_EVERY).await;
        }
    });
}

/// On the main thread, like `open`, so that the two cannot get in each other's way.
fn finish(app: &AppHandle) {
    match set_goal(app, Goal::Stay) {
        Goal::Stay => {}
        Goal::Quit => app.exit(0),
        Goal::CloseWindow => {
            if let Some(window) = app.get_webview_window(LABEL) {
                let _ = window.destroy();
            }
            #[cfg(target_os = "macos")]
            let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        }
    }
}

/// Returns what the goal was.
fn set_goal(app: &AppHandle, goal: Goal) -> Goal {
    let was = std::mem::replace(&mut *app.state::<Lifecycle>().goal(), goal);
    if was != goal {
        let _ = show_menu(app, goal);
    }
    was
}

// --- Menu bar --------------------------------------------------------------

pub fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    TrayIconBuilder::with_id(TRAY)
        .icon_templated(tauri::include_image!("icons/tray.png"))
        .tooltip("Starcast")
        .menu(&menu(app, Goal::Stay)?)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => drop(open(app)),
            "quit" if quit(app) => app.exit(0),
            "quit_now" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

fn show_menu(app: &AppHandle, goal: Goal) -> tauri::Result<()> {
    let Some(tray) = app.tray_by_id(TRAY) else {
        return Ok(());
    };
    tray.set_menu(Some(menu(app, goal)?))
}

fn menu(app: &AppHandle, goal: Goal) -> tauri::Result<Menu<tauri::Wry>> {
    let item = |id: &str, text: &str, is_enabled| MenuItem::with_id(app, id, text, is_enabled, None::<&str>);
    let menu = Menu::new(app)?;
    if goal != Goal::Stay && is_busy(app) {
        menu.append(&item("status", "Finishing a reply or payment…", false)?)?;
    }
    menu.append(&item("open", "Open Starcast", true)?)?;
    let is_quitting = goal == Goal::Quit;
    menu.append(&item(
        if is_quitting { "quit_now" } else { "quit" },
        if is_quitting { "Quit Now" } else { "Quit Starcast" },
        true,
    )?)?;
    Ok(menu)
}

// --- Links -----------------------------------------------------------------

/// `tauri://localhost` on Mac and Linux, `http://tauri.localhost` on Windows. The page never leaves it.
fn is_own_page(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" => cfg!(windows) && url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// A web page, and nothing that would start another app.
fn is_web_link(url: &Url) -> bool {
    url.scheme() == "https" && url.has_host() && url.username().is_empty() && url.password().is_none()
}

/// Opens it in the user's own browser, as the website would in another tab.
fn open_link(url: &Url) {
    if !is_web_link(url) {
        return;
    }
    #[cfg(target_os = "macos")]
    crate::mac::open_in_browser(url);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    #[test]
    fn the_page_stays_on_its_own_origin() {
        assert!(is_own_page(&url("tauri://localhost/#models")));
        for other in [
            "https://directory.0ai.run/",
            "tauri://elsewhere/",
            "http://tauri.localhost/",
            "file:///etc/hosts",
            "about:blank",
        ] {
            assert!(!is_own_page(&url(other)), "{other}");
        }
    }

    #[test]
    fn only_web_pages_open_outside() {
        assert!(is_web_link(&url("https://faucet.circle.com/?a=b#c")));
        for other in [
            "http://example.com/",
            "file:///Applications/Calculator.app",
            "https://user:pass@example.com/",
            "x-apple.systempreferences:",
            "javascript:alert(1)",
        ] {
            assert!(!is_web_link(&url(other)), "{other}");
        }
    }
}
