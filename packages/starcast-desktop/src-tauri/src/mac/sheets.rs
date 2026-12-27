//! Dialogs of the system that hang on the window. None of them stops the app: the page behind goes on, and
//! so does a payment.

use std::cell::Cell;
use std::path::PathBuf;

use block2::RcBlock;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSAlertStyle, NSFont, NSModalResponse, NSModalResponseOK, NSSavePanel,
    NSTextField, NSWindow,
};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString, ns_string};
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

use crate::keys::Secret;
use crate::system::Question;
use crate::window;

/// Shows the window and then a sheet on it. `show` sends the answer when there is one.
async fn sheet<T: Send + 'static>(
    app: &AppHandle,
    show: impl FnOnce(&NSWindow, MainThreadMarker, oneshot::Sender<T>) + Send + 'static,
) -> Option<T> {
    let (tell, told) = oneshot::channel();
    let inner = app.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = window::open(&inner);
        let (Some(main), Some(window)) = (MainThreadMarker::new(), inner.get_webview_window(window::LABEL)) else {
            return;
        };
        if let Ok(window) = window.ns_window() {
            // SAFETY: Tauri's window is an `NSWindow`, it lives, and this is the main thread.
            show(unsafe { &*window.cast::<NSWindow>() }, main, tell);
        }
    });
    told.await.ok()
}

fn alert(title: &str, text: &str, main: MainThreadMarker) -> objc2::rc::Retained<NSAlert> {
    let alert = NSAlert::new(main);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(text));
    alert
}

pub async fn ask(app: &AppHandle, question: Question) -> bool {
    let answer = sheet(app, move |window, main, tell| {
        let alert = alert(&question.title, &question.text, main);
        let yes = alert.addButtonWithTitle(&NSString::from_str(question.yes));
        alert.addButtonWithTitle(&NSString::from_str(question.no));
        if question.is_dangerous {
            alert.setAlertStyle(NSAlertStyle::Critical);
            yes.setHasDestructiveAction(true);
            yes.setKeyEquivalent(ns_string!(""));
        }
        let tell = Cell::new(Some(tell));
        let done = RcBlock::new(move |answer: NSModalResponse| {
            if let Some(tell) = tell.take() {
                let _ = tell.send(answer == NSAlertFirstButtonReturn);
            }
        });
        alert.beginSheetModalForWindow_completionHandler(window, Some(&done));
    });
    answer.await.unwrap_or(false)
}

/// The key can be selected and copied by hand. AppKit makes copies of the text that nobody can wipe. They
/// are gone with the dialog, and the page never has one.
pub async fn show_secret(app: &AppHandle, secret: Secret) {
    let shown = sheet(app, move |window, main, tell| {
        let alert = alert(
            "Your secret key",
            "Keep it offline, in a place that only you can reach. Starcast never asks you for it.",
            main,
        );
        let text = NSString::from_str(std::str::from_utf8(&secret[..]).unwrap_or_default());
        drop(secret);
        let field = NSTextField::wrappingLabelWithString(&text, main);
        field.setFont(Some(&NSFont::monospacedSystemFontOfSize_weight(13.0, 0.0)));
        field.setSelectable(true);
        field.setFrame(NSRect::new(NSPoint::ZERO, NSSize::new(240.0, 36.0)));
        alert.setAccessoryView(Some(&field));
        alert.addButtonWithTitle(ns_string!("Done"));
        let tell = Cell::new(Some(tell));
        let done = RcBlock::new(move |_| {
            if let Some(tell) = tell.take() {
                let _ = tell.send(());
            }
        });
        alert.beginSheetModalForWindow_completionHandler(window, Some(&done));
    });
    shown.await;
}

/// `None` if the user changed their mind. The dialog asks before it replaces a file.
pub async fn choose_file(app: &AppHandle, name: String) -> Option<PathBuf> {
    let chosen = sheet(app, move |window, main, tell| {
        let panel = NSSavePanel::savePanel(main);
        panel.setNameFieldStringValue(&NSString::from_str(&name));
        panel.setCanCreateDirectories(true);
        #[cfg(feature = "drive")]
        if let Some(folder) = std::env::var_os("STARCAST_SAVE_IN") {
            panel.setDirectoryURL(objc2_foundation::NSURL::from_directory_path(folder).as_deref());
        }
        let (tell, inner) = (Cell::new(Some(tell)), panel.clone());
        let done = RcBlock::new(move |answer: NSModalResponse| {
            let path = (answer == NSModalResponseOK)
                .then(|| inner.URL().and_then(|url| url.to_file_path()))
                .flatten();
            if let Some(tell) = tell.take() {
                let _ = tell.send(path);
            }
        });
        panel.beginSheetModalForWindow_completionHandler(window, &done);
    });
    chosen.await.flatten()
}
