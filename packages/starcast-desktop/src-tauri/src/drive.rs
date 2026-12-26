//! For tests only: runs scripts in the page for whoever connects to the socket at `STARCAST_DRIVE`.
//! There is no WebDriver for the web view of a Mac. `main.rs` keeps this out of every release build.
//!
//! One JSON line in, one JSON line out: `{"eval": "document.title"}`, or `{"do": "close"}`.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::mpsc;
use std::time::Duration;

use objc2_foundation::NSString;
use serde::Deserialize;
use tauri::{AppHandle, Manager};

use crate::window;

/// Collects what must not happen on any page.
pub const WATCH: &str = r#"
window.driveComplaints = [];
for (const kind of ["error", "warn"]) {
  const log = console[kind];
  console[kind] = (...args) => { driveComplaints.push(`${kind}: ${args.map(String).join(" ")}`); log(...args); };
}
addEventListener("error", (e) => driveComplaints.push(`uncaught: ${e.message ?? e.target?.src}`), true);
addEventListener("unhandledrejection", (e) => driveComplaints.push(`rejected: ${e.reason}`));
addEventListener("securitypolicyviolation", (e) => driveComplaints.push(`policy: ${e.effectiveDirective} ${e.blockedURI}`));
"#;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Order {
    Eval(String),
    Do(Action),
    Shoot(String),
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    Open,
    Close,
    Quit,
    State,
}

pub fn listen(app: &AppHandle) {
    let Ok(path) = std::env::var("STARCAST_DRIVE") else {
        return;
    };
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(path).expect("the socket of `drive`");
    let app = app.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            std::thread::spawn(move || serve(&app, stream));
        }
    });
}

fn serve(app: &AppHandle, stream: UnixStream) {
    let Ok(mut answers) = stream.try_clone() else { return };
    for line in BufReader::new(stream).lines().map_while(Result::ok) {
        let answer = match serde_json::from_str(&line) {
            Ok(Order::Eval(script)) => eval(app, script),
            Ok(Order::Do(action)) => act(app, action),
            Ok(Order::Shoot(path)) => serde_json::json!({ "written": shoot(app, path) }).to_string(),
            Err(error) => serde_json::json!({ "failed": error.to_string() }).to_string(),
        };
        if writeln!(answers, "{answer}").is_err() {
            return;
        }
    }
}

fn eval(app: &AppHandle, script: String) -> String {
    let (tell, told) = mpsc::channel();
    let Some(page) = app.get_webview_window(window::LABEL) else {
        return r#"{"failed":"no window"}"#.into();
    };
    let answer = page.eval_with_callback(script, move |value| drop(tell.send(value)));
    match answer.map(|()| told.recv_timeout(Duration::from_secs(10))) {
        Ok(Ok(value)) if !value.is_empty() => value,
        _ => "null".into(),
    }
}

fn act(app: &AppHandle, action: Action) -> String {
    let (tell, told) = mpsc::channel();
    let inner = app.clone();
    let _ = app.run_on_main_thread(move || {
        let page = inner.get_webview_window(window::LABEL);
        match action {
            Action::Open => drop(window::open(&inner)),
            Action::Close => drop(page.as_ref().map(|page| page.close())),
            Action::Quit => {
                if window::quit(&inner) {
                    inner.exit(0);
                }
            }
            Action::State => {}
        }
        let _ = tell.send(serde_json::json!({
            "pid": std::process::id(),
            "hasPage": page.is_some(),
            "isVisible": page.as_ref().is_some_and(|page| page.is_visible().unwrap_or(false)),
            "isBusy": window::is_busy(&inner),
        }));
    });
    told.recv_timeout(Duration::from_secs(10))
        .map_or("null".into(), |state| state.to_string())
}

/// An app may take pictures of its own windows, while `screencapture` needs a permission of the user's.
fn shoot(app: &AppHandle, path: String) -> bool {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    use objc2_foundation::NSURL;
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Rect([f64; 4]);
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        static CGRectNull: Rect;
        fn CGWindowListCreateImage(bounds: Rect, list: u32, window: u32, image: u32) -> *const c_void;
    }
    #[link(name = "ImageIO", kind = "framework")]
    unsafe extern "C" {
        fn CGImageDestinationCreateWithURL(
            url: *const c_void,
            kind: *const c_void,
            count: usize,
            options: *const c_void,
        ) -> *mut c_void;
        fn CGImageDestinationAddImage(to: *mut c_void, image: *const c_void, options: *const c_void);
        fn CGImageDestinationFinalize(to: *mut c_void) -> bool;
    }

    let (tell, told) = mpsc::channel();
    let _ = app.run_on_main_thread(move || {
        let windows = NSApplication::sharedApplication(MainThreadMarker::new().unwrap()).windows();
        let Some(window) = windows
            .iter()
            .find(|window| window.isVisible() && window.canBecomeMainWindow())
        else {
            return tell.send(false).unwrap_or(());
        };
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path));
        let kind = NSString::from_str("public.png");
        // SAFETY: strings and URLs of Foundation are those of Core Foundation, and what is made here leaks,
        // which is fine for a few pictures in a test.
        let written = unsafe {
            let image = CGWindowListCreateImage(CGRectNull, 1 << 3, window.windowNumber() as u32, 1);
            let to = CGImageDestinationCreateWithURL(
                std::ptr::from_ref(&*url).cast(),
                std::ptr::from_ref(&*kind).cast(),
                1,
                std::ptr::null(),
            );
            if image.is_null() || to.is_null() {
                false
            } else {
                CGImageDestinationAddImage(to, image, std::ptr::null());
                CGImageDestinationFinalize(to)
            }
        };
        let _ = tell.send(written);
    });
    told.recv_timeout(Duration::from_secs(10)).unwrap_or(false)
}
