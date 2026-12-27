//! The one window, and how it comes and goes.
//!
//! Closing the window ends the page and frees its memory. While a reply or a payment is on its way, the
//! page lives on out of sight until that is done, and the menu bar icon says so.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tauri::utils::config::{BackgroundThrottlingPolicy, Color};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, State, Theme, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use crate::commands::Commands;
use crate::keys::Keys;
use crate::network::Network;
use crate::place::{self, Place};
use crate::settings::Settings;
use crate::system::{self, Question};
use crate::{menu, tray};

pub const LABEL: &str = "main";
const BRIDGE: &str = include_str!("../../src/bridge.js");
/// `platform` in `bridge.ts`.
const PLATFORM: &str = if cfg!(target_os = "macos") {
    "mac"
} else if cfg!(windows) {
    "windows"
} else {
    "linux"
};
/// `--win` of the design, behind the page, so that nothing flashes before the page is there.
const DARK: Color = Color(0x0c, 0x12, 0x11, 255);
const LIGHT: Color = Color(255, 255, 255, 255);
/// The window waits this long for the page to name its theme.
const SHOW_WITHIN: Duration = Duration::from_millis(600);
/// Between two looks at whether the page is done.
const LOOK_EVERY: Duration = Duration::from_millis(200);
/// The page may be between two steps, such as the end of a reply and its payment.
const QUIET_LOOKS: u32 = 3;
/// A page that crashes more often than this in this time is not started again without asking.
const MAX_CRASHES: usize = 3;
const CRASHES_WITHIN: Duration = Duration::from_secs(120);

#[derive(Clone, Copy, Default, PartialEq)]
pub enum Goal {
    #[default]
    Stay,
    CloseWindow,
    Quit,
}

#[derive(Default)]
pub struct Lifecycle {
    /// The page's own word: a reply, a settlement or a wallet transaction is not finished.
    is_page_busy: AtomicBool,
    /// The window is there but not shown, because the page has not named its theme.
    is_waiting: AtomicBool,
    goal: Mutex<Goal>,
    crashes: Mutex<Crashes>,
}

impl Lifecycle {
    fn goal(&self) -> MutexGuard<'_, Goal> {
        self.goal.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn crashes(&self) -> MutexGuard<'_, Crashes> {
        self.crashes.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// When the page crashed lately.
#[derive(Default)]
struct Crashes(Vec<Instant>);

impl Crashes {
    /// True if the page may start again.
    fn note(&mut self, now: Instant) -> bool {
        self.0.retain(|then| now.duration_since(*then) < CRASHES_WITHIN);
        self.0.push(now);
        self.0.len() <= MAX_CRASHES
    }
}

#[tauri::command]
pub fn page_busy(lifecycle: State<'_, Lifecycle>, is_busy: bool) {
    lifecycle.is_page_busy.store(is_busy, Ordering::Relaxed);
}

/// The theme that the page draws in, which the user can choose there. Then the window can show.
#[tauri::command]
pub fn page_theme(app: AppHandle, is_light: bool) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let _ = window.set_background_color(Some(if is_light { LIGHT } else { DARK }));
    if app.state::<Lifecycle>().is_waiting.swap(false, Ordering::Relaxed) {
        let _ = show(&window);
    }
}

/// Whether something would be cut off if the page went away now.
pub fn is_busy(app: &AppHandle) -> bool {
    app.state::<Lifecycle>().is_page_busy.load(Ordering::Relaxed) || app.state::<Network>().is_writing()
}

pub fn goal(app: &AppHandle) -> Goal {
    *app.state::<Lifecycle>().goal()
}

/// Shows the window, or makes a new one. Whatever was about to close stays. Only on the main thread.
pub fn open(app: &AppHandle) -> tauri::Result<()> {
    set_goal(app, Goal::Stay);
    #[cfg(target_os = "macos")]
    app.set_activation_policy(tauri::ActivationPolicy::Regular)?;
    if let Some(window) = app.get_webview_window(LABEL) {
        if app.state::<Lifecycle>().is_waiting.load(Ordering::Relaxed) {
            return Ok(());
        }
        return show(&window);
    }
    app.state::<Lifecycle>().is_waiting.store(true, Ordering::Relaxed);
    let window = build(app).inspect_err(|_| app.state::<Lifecycle>().is_waiting.store(false, Ordering::Relaxed))?;
    if window.theme()? == Theme::Light {
        window.set_background_color(Some(LIGHT))?;
    }
    let inner = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            leave(&inner, if_closed(&inner));
        }
        WindowEvent::Destroyed => {
            forget_page(&inner);
            let app = inner.clone();
            tauri::async_runtime::spawn(async move { app.state::<Keys>().close().await });
        }
        _ => {}
    });
    // A page that hangs shows as an empty window rather than as none.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SHOW_WITHIN).await;
        if app.state::<Lifecycle>().is_waiting.swap(false, Ordering::Relaxed) {
            let _ = show(&window);
        }
    });
    Ok(())
}

fn build(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let place = place::fit(app.state::<Settings>().window(), &screens(app)?);
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .title("Starcast")
        .inner_size(place.width, place.height)
        .min_inner_size(place::MIN_SIZE.0, place::MIN_SIZE.1)
        .position(place.x, place.y)
        .visible(false)
        .background_color(DARK)
        // A page out of sight may still have to pay for a reply.
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .initialization_script(BRIDGE.replace("__PLATFORM__", PLATFORM))
        .on_navigation(is_own_page)
        .on_new_window(|url, _| {
            open_link(url.as_str());
            NewWindowResponse::Deny
        })
        .on_download(|_, _| false)
        .on_page_load(|window, load| {
            if load.event() == PageLoadEvent::Started {
                forget_page(window.app_handle());
            }
        });
    // The page draws up to the top edge, and the lights lie in the middle of its first 50 points.
    #[cfg(target_os = "macos")]
    let window = window
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(LIGHTS);
    #[cfg(feature = "drive")]
    let window = window.initialization_script(crate::drive::WATCH);
    window.build()
}

/// From the left edge to the first one, and what Tauri adds to their height to get that of the title bar.
#[cfg(target_os = "macos")]
const LIGHTS: tauri::LogicalPosition<f64> = tauri::LogicalPosition::new(18.0, 27.0);

fn show(window: &WebviewWindow) -> tauri::Result<()> {
    window.show()?;
    window.unminimize()?;
    window.set_focus()
}

/// Where a window can be, the main screen first.
fn screens(app: &AppHandle) -> tauri::Result<Vec<Place>> {
    let main = app.primary_monitor()?;
    Ok(main
        .into_iter()
        .chain(app.available_monitors()?)
        .map(|screen| {
            let area = screen.work_area();
            let (corner, size) = (
                area.position.to_logical::<f64>(screen.scale_factor()),
                area.size.to_logical::<f64>(screen.scale_factor()),
            );
            Place {
                x: corner.x,
                y: corner.y,
                width: size.width,
                height: size.height,
            }
        })
        .collect())
}

fn remember_place(app: &AppHandle, window: &WebviewWindow) -> tauri::Result<()> {
    // As large as the screen is not a size that the user has chosen.
    if window.is_fullscreen()? {
        return Ok(());
    }
    let scale = window.scale_factor()?;
    let corner = window.outer_position()?.to_logical::<f64>(scale);
    let size = window.inner_size()?.to_logical::<f64>(scale);
    app.state::<Settings>().remember_window(Place {
        x: corner.x,
        y: corner.y,
        width: size.width,
        height: size.height,
    });
    Ok(())
}

/// Ends the app, or does so as soon as nothing would be cut off. True if it may end right now.
pub fn quit(app: &AppHandle) -> bool {
    if !is_busy(app) {
        if let Some(window) = app.get_webview_window(LABEL)
            && window.is_visible().unwrap_or(false)
        {
            let _ = remember_place(app, &window);
        }
        return true;
    }
    leave(app, Goal::Quit);
    false
}

/// A page that crashed will never say that it is done. Its unpaid replies are on record.
pub fn page_crashed(app: &AppHandle) {
    forget_page(app);
    // `leave` ends what is out of sight already.
    if goal(app) != Goal::Stay {
        return;
    }
    if app.state::<Lifecycle>().crashes().note(Instant::now()) {
        return reload(app);
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let is_retry = loop {
            let question = Question {
                title: "Starcast has stopped".into(),
                text: "It crashed several times in a row, so it was not started again. If this goes on, restart your \
                       computer."
                    .into(),
                yes: "Try Again",
                no: "Close Window",
                is_dangerous: false,
            };
            match system::ask(&app, question).await {
                Some(answer) => break answer,
                // The page may have died while the user was asked something else.
                None => tokio::time::sleep(Duration::from_secs(1)).await,
            }
        };
        let inner = app.clone();
        let _ = app.run_on_main_thread(move || {
            if is_retry {
                inner.state::<Lifecycle>().crashes().0.clear();
                reload(&inner);
            } else {
                leave(&inner, if_closed(&inner));
            }
        });
    });
}

fn reload(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.reload();
    }
}

fn forget_page(app: &AppHandle) {
    app.state::<Lifecycle>().is_page_busy.store(false, Ordering::Relaxed);
    app.state::<Network>().clear();
    app.state::<Commands>().page_left();
    menu::page_left(app);
}

fn if_closed(app: &AppHandle) -> Goal {
    if app.state::<Settings>().keeps_running() {
        Goal::CloseWindow
    } else {
        Goal::Quit
    }
}

fn leave(app: &AppHandle, goal: Goal) {
    let was = set_goal(app, goal);
    if let Some(window) = app.get_webview_window(LABEL)
        && window.is_visible().unwrap_or(false)
    {
        let _ = remember_place(app, &window);
        // A Mac shows a black screen in place of a hidden window that was full screen. So it leaves that
        // first, and the loop below hides it.
        if window.is_fullscreen().unwrap_or(false) {
            let _ = window.set_fullscreen(false);
        } else {
            let _ = window.hide();
        }
    }
    if was != Goal::Stay {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (mut quiet, mut looks) = (0, 0);
        loop {
            tokio::time::sleep(LOOK_EVERY).await;
            if self::goal(&app) == Goal::Stay {
                return;
            }
            looks += 1;
            // The system takes most of a second to bring a window back from full screen.
            if looks == 6
                && let Some(window) = app.get_webview_window(LABEL)
            {
                let _ = window.hide();
            }
            quiet = if is_busy(&app) { 0 } else { quiet + 1 };
            if quiet == QUIET_LOOKS {
                let inner = app.clone();
                let _ = app.run_on_main_thread(move || finish(&inner));
                return;
            }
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
        let _ = tray::rebuild(app);
    }
    was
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
pub fn open_link(url: &str) {
    if let Ok(url) = Url::parse(url)
        && is_web_link(&url)
    {
        system::open_in_browser(&url);
    }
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

    #[test]
    fn a_page_that_keeps_crashing_is_not_started_again() {
        let mut crashes = Crashes::default();
        let start = Instant::now();
        let after = |seconds| start + Duration::from_secs(seconds);
        assert!(crashes.note(after(0)) && crashes.note(after(1)) && crashes.note(after(2)));
        assert!(!crashes.note(after(3)));
        // One now and then does no harm.
        let mut crashes = Crashes::default();
        assert!((0..100).all(|time| crashes.note(after(time * 60))));
        assert!(crashes.0.len() <= MAX_CRASHES);
    }
}
