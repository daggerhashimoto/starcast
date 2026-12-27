//! For tests only: runs scripts in the page for whoever connects to the socket at `STARCAST_DRIVE`.
//! There is no WebDriver for the web view of a Mac. `main.rs` keeps this out of every release build.
//!
//! One JSON line in, one JSON line out: `{"eval": "document.title"}`, or `{"do": "close"}`. What it says about
//! menus and dialogs comes from AppKit, not from what this app believes about them.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::mpsc;
use std::time::Duration;

use objc2::rc::Retained;
use objc2::{ClassType, MainThreadMarker, Message, msg_send};
use objc2_app_kit::{
    NSApplication, NSButton, NSEvent, NSEventModifierFlags, NSEventType, NSMenu, NSModalResponseOK, NSSavePanel,
    NSTextField, NSView, NSWindow, NSWindowButton,
};
use objc2_foundation::{NSObjectProtocol, NSPoint, NSRect, NSString, NSURL};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::menu::{MenuItemKind, Submenu};
use tauri::{AppHandle, Manager};

use crate::{system, tray, window};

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
    /// Chooses a menu item, as a click does: `["Chat", "Stop Reply"]`, or `["Icon", "New Chat"]`.
    Choose(Vec<String>),
    /// Presses a button of the open dialog.
    Press(String),
    /// Saves in the open save dialog, to this path, or cancels it. Its buttons are in a process of the system.
    Save(Option<String>),
    /// Presses a key with ⌘, as the keyboard does it: the letter, and the number of the key.
    Key(String, u16),
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    Open,
    Close,
    Quit,
    State,
    /// All menus, with the keys, what is enabled and what is ticked.
    Menus,
    /// The texts and buttons of the open dialog.
    Dialog,
    /// What a stand-in has noted since the last time.
    Log,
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
            Ok(Order::Shoot(path)) => json!({ "written": shoot(app, path) }).to_string(),
            Ok(Order::Choose(path)) => on_main(app, move |app, main| choose(app, &path, main)),
            Ok(Order::Press(title)) => on_main(app, move |app, _| {
                let button = sheet(app).and_then(|sheet| find_button(&*sheet.contentView()?, &title));
                button.as_ref().inspect(|button| unsafe { button.performClick(None) });
                json!({ "done": button.is_some() })
            }),
            Ok(Order::Key(letter, code)) => on_main(
                app,
                move |app, main| json!({ "done": press_key(app, &letter, code, main) }),
            ),
            Ok(Order::Save(path)) => on_main(app, move |app, _| json!({ "done": save(app, path.as_deref()) })),
            Err(error) => json!({ "failed": error.to_string() }).to_string(),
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

fn on_main(app: &AppHandle, run: impl FnOnce(&AppHandle, MainThreadMarker) -> Value + Send + 'static) -> String {
    let (tell, told) = mpsc::channel();
    let inner = app.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = tell.send(run(&inner, MainThreadMarker::new().expect("this is the main thread")).to_string());
    });
    told.recv_timeout(Duration::from_secs(10)).unwrap_or("null".into())
}

fn act(app: &AppHandle, action: Action) -> String {
    on_main(app, move |app, main| {
        let page = app.get_webview_window(window::LABEL);
        match action {
            Action::Open => drop(window::open(app)),
            Action::Close => drop(page.as_ref().map(|page| page.close())),
            Action::Quit => {
                if window::quit(app) {
                    app.exit(0);
                }
            }
            Action::Menus => {
                let bar = NSApplication::sharedApplication(main)
                    .mainMenu()
                    .map(|bar| read_menu(&bar));
                return json!({ "bar": bar, "icon": with_icon_menu(app, main, read_menu) });
            }
            Action::Dialog => return sheet(app).map_or(Value::Null, |sheet| read_dialog(&sheet)),
            Action::Log => return json!(system::take_log()),
            Action::State => {}
        }
        json!({
            "pid": std::process::id(),
            "hasPage": page.is_some(),
            "isVisible": page.as_ref().is_some_and(|page| page.is_visible().unwrap_or(false)),
            "isBusy": window::is_busy(app),
            "window": own_window(app).map(|window| read_window(&window)),
        })
    })
}

fn own_window(app: &AppHandle) -> Option<Retained<NSWindow>> {
    let window = app.get_webview_window(window::LABEL)?.ns_window().ok()?;
    // SAFETY: it lives, and this is the main thread.
    unsafe { Retained::retain(window.cast()) }
}

fn numbers(rect: NSRect) -> [f64; 4] {
    [rect.origin.x, rect.origin.y, rect.size.width, rect.size.height]
}

/// The frame, the colour behind the page, and the middle of each light from the top left corner.
fn read_window(window: &NSWindow) -> Value {
    let height = window.frame().size.height;
    let lights: Vec<_> = [
        NSWindowButton::CloseButton,
        NSWindowButton::MiniaturizeButton,
        NSWindowButton::ZoomButton,
    ]
    .into_iter()
    .filter_map(|kind| {
        let button = window.standardWindowButton(kind)?;
        let frame = button.convertRect_toView(button.bounds(), None);
        Some([
            frame.origin.x + frame.size.width / 2.0,
            height - frame.origin.y - frame.size.height / 2.0,
        ])
    })
    .collect();
    let color: Retained<NSString> = unsafe {
        let color: Retained<objc2::runtime::AnyObject> = msg_send![window, backgroundColor];
        msg_send![&color, description]
    };
    json!({ "frame": numbers(window.frame()), "lights": lights, "color": color.to_string() })
}

/// Nobody outside of Tauri gets the menu of the icon. But an item can be in several menus, so this hangs
/// the same ones into the menu bar for a moment.
fn with_icon_menu<T>(app: &AppHandle, main: MainThreadMarker, run: impl FnOnce(&NSMenu) -> T) -> Option<T> {
    let probe = Submenu::new(app, "Icon", true).ok()?;
    for item in tray::current(app).items().ok()? {
        let _ = match &item {
            MenuItemKind::MenuItem(item) => probe.append(item),
            MenuItemKind::Predefined(item) => probe.append(item),
            _ => continue,
        };
    }
    let menus = app.menu()?;
    menus.append(&probe).ok()?;
    let bar = NSApplication::sharedApplication(main).mainMenu()?;
    let result = bar.itemArray().lastObject()?.submenu().map(|menu| run(&menu));
    menus.remove(&probe).ok()?;
    result
}

fn read_menu(menu: &NSMenu) -> Vec<Value> {
    // The system asks its targets first, which is what decides about "Copy" and the like.
    menu.update();
    menu.itemArray()
        .iter()
        .map(|item| {
            if item.isSeparatorItem() {
                return Value::Null;
            }
            json!({
                "title": item.title().to_string(),
                "key": item.keyEquivalent().to_string(),
                "modifiers": item.keyEquivalentModifierMask().0 >> 17,
                "isEnabled": item.isEnabled(),
                "isTicked": item.state() == 1,
                "items": item.submenu().map(|menu| read_menu(&menu)),
            })
        })
        .collect()
}

fn choose(app: &AppHandle, path: &[String], main: MainThreadMarker) -> Value {
    let [menu, item] = path else {
        return json!({ "failed": "a menu and an item" });
    };
    let click = |menu: &NSMenu| {
        menu.update();
        let index = menu.indexOfItemWithTitle(&NSString::from_str(item));
        let is_enabled = index >= 0 && menu.itemAtIndex(index).is_some_and(|item| item.isEnabled());
        if is_enabled {
            menu.performActionForItemAtIndex(index);
        }
        is_enabled
    };
    let is_done = if menu == "Icon" {
        with_icon_menu(app, main, click)
    } else {
        let bar = NSApplication::sharedApplication(main).mainMenu();
        bar.and_then(|bar| {
            let mut menus = bar
                .itemArray()
                .iter()
                .filter_map(|item| item.submenu())
                .collect::<Vec<_>>()
                .into_iter();
            menus.find(|found| found.title().to_string() == *menu)
        })
        .map(|menu| click(&menu))
    };
    json!({ "done": is_done == Some(true) })
}

fn sheet(app: &AppHandle) -> Option<Retained<NSWindow>> {
    own_window(app)?.attachedSheet()
}

fn find_button(view: &NSView, title: &str) -> Option<Retained<NSButton>> {
    if let Some(button) = view.downcast_ref::<NSButton>()
        && button.title().to_string() == title
    {
        return Some(button.retain());
    }
    view.subviews().iter().find_map(|view| find_button(&view, title))
}

fn read_dialog(sheet: &NSWindow) -> Value {
    fn read(view: &NSView, texts: &mut Vec<String>) {
        // Labels and buttons have a `stringValue`, and buttons a `title` that says more.
        let text: Option<Retained<NSString>> = if let Some(button) = view.downcast_ref::<NSButton>() {
            Some(button.title())
        } else if view.isKindOfClass(NSTextField::class()) {
            unsafe { msg_send![view, stringValue] }
        } else {
            None
        };
        texts.extend(text.map(|text| text.to_string()).filter(|text| !text.is_empty()));
        view.subviews().iter().for_each(|view| read(&view, texts));
    }
    let mut texts = Vec::new();
    if let Some(view) = sheet.contentView() {
        read(&view, &mut texts);
    }
    json!({ "isSavePanel": sheet.isKindOfClass(NSSavePanel::class()), "texts": texts })
}

fn press_key(app: &AppHandle, letter: &str, code: u16, main: MainThreadMarker) -> bool {
    let Some(window) = own_window(app) else { return false };
    let letter = NSString::from_str(letter);
    for kind in [NSEventType::KeyDown, NSEventType::KeyUp] {
        let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
            kind, NSPoint::ZERO, NSEventModifierFlags::Command, 0.0, window.windowNumber(), None, &letter, &letter, false, code,
        );
        if let Some(event) = event {
            NSApplication::sharedApplication(main).sendEvent(&event);
        }
    }
    true
}

/// Notes the colours of the window from its first moment on, to see whether anything flashes. One line for
/// each look: milliseconds, whether the window is on screen, and the colours at four places.
pub fn film(app: &AppHandle) {
    let Ok(path) = std::env::var("STARCAST_FILM") else {
        return;
    };
    let app = app.clone();
    std::thread::spawn(move || {
        let start = std::time::Instant::now();
        let mut lines = String::new();
        while start.elapsed() < Duration::from_millis(2500) {
            let seen = on_main(&app, |app, _| {
                let Some(window) = own_window(app) else {
                    return Value::Null;
                };
                json!([window.isVisible(), picture::colors(window.windowNumber() as u32)])
            });
            lines += &format!("[{},{seen}]\n", start.elapsed().as_millis());
            std::thread::sleep(Duration::from_millis(5));
        }
        let _ = std::fs::write(path, lines);
    });
}

fn save(app: &AppHandle, path: Option<&str>) -> bool {
    let Some(sheet) = sheet(app) else { return false };
    let Some(panel) = sheet.downcast_ref::<NSSavePanel>() else {
        return false;
    };
    let Some(path) = path.map(std::path::Path::new) else {
        unsafe { panel.cancel(None) };
        return true;
    };
    let (Some(folder), Some(name)) = (path.parent(), path.file_name()) else {
        return false;
    };
    // The panel takes both a while later, so the first order prepares and says no.
    panel.setDirectoryURL(NSURL::from_directory_path(folder).as_deref());
    panel.setNameFieldStringValue(&NSString::from_str(&name.to_string_lossy()));
    // Never write anywhere else, since this skips the question about a file that is there.
    let goal = panel.URL().and_then(|url| url.to_file_path());
    if goal.as_deref() != Some(path) {
        return false;
    }
    // The panel cannot be told to press its own "Save". This gives the same answer.
    if let Some(window) = own_window(app) {
        window.endSheet_returnCode(panel, NSModalResponseOK);
    }
    true
}

/// The open dialog, or else the window.
fn shoot(app: &AppHandle, path: String) -> bool {
    let shot = on_main(app, move |app, _| {
        let window = sheet(app).or_else(|| own_window(app));
        json!(window.is_some_and(|window| picture::write(window.windowNumber() as u32, &path)))
    });
    shot == "true"
}

/// An app may take pictures of its own windows, while `screencapture` needs a permission of the user's.
mod picture {
    use std::ffi::c_void;

    use objc2_foundation::{NSString, NSURL};

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Rect([f64; 4]);
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        static CGRectNull: Rect;
        fn CGWindowListCreateImage(bounds: Rect, list: u32, window: u32, image: u32) -> *const c_void;
        fn CGImageGetWidth(image: *const c_void) -> usize;
        fn CGImageGetHeight(image: *const c_void) -> usize;
        fn CGImageGetBytesPerRow(image: *const c_void) -> usize;
        fn CGImageGetDataProvider(image: *const c_void) -> *const c_void;
        fn CGDataProviderCopyData(provider: *const c_void) -> *const c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFDataGetBytePtr(data: *const c_void) -> *const u8;
        fn CFRelease(object: *const c_void);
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

    /// Without its shadow.
    fn take(window: u32) -> *const c_void {
        // SAFETY: plain numbers, and a constant of the system.
        unsafe { CGWindowListCreateImage(CGRectNull, 1 << 3, window, 1) }
    }

    pub fn write(window: u32, path: &str) -> bool {
        let url = NSURL::fileURLWithPath(&NSString::from_str(path));
        let kind = NSString::from_str("public.png");
        let image = take(window);
        // SAFETY: strings and URLs of Foundation are those of Core Foundation, and what is made here leaks,
        // which is fine for a few pictures in a test.
        unsafe {
            let to = CGImageDestinationCreateWithURL(
                std::ptr::from_ref(&*url).cast(),
                std::ptr::from_ref(&*kind).cast(),
                1,
                std::ptr::null(),
            );
            if image.is_null() || to.is_null() {
                return false;
            }
            CGImageDestinationAddImage(to, image, std::ptr::null());
            CGImageDestinationFinalize(to)
        }
    }

    /// Blue, green and red in the middle, at the bottom left, at the right and near the top.
    pub fn colors(window: u32) -> Vec<[u8; 3]> {
        let image = take(window);
        if image.is_null() {
            return Vec::new();
        }
        // SAFETY: the image has four bytes for each of its pixels, and each place is inside of it. What was
        // made or copied here is released here.
        unsafe {
            let (width, height, row) = (
                CGImageGetWidth(image),
                CGImageGetHeight(image),
                CGImageGetBytesPerRow(image),
            );
            let data = CGDataProviderCopyData(CGImageGetDataProvider(image));
            CFRelease(image);
            if data.is_null() {
                return Vec::new();
            }
            let bytes = CFDataGetBytePtr(data);
            let places = [(0.5, 0.5), (0.05, 0.95), (0.97, 0.4), (0.5, 0.01)];
            let colors = places.map(|(x, y)| {
                let at = (height as f64 * y) as usize * row + (width as f64 * x) as usize * 4;
                [*bytes.add(at), *bytes.add(at + 1), *bytes.add(at + 2)]
            });
            CFRelease(data);
            colors.to_vec()
        }
    }
}
