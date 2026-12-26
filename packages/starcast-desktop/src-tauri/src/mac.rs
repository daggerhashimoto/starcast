//! What Tauri does not offer on a Mac.

use std::sync::OnceLock;

use objc2::runtime::{AnyObject, Imp, Sel};
use objc2::{MainThreadMarker, sel};
use objc2_app_kit::{NSApplication, NSApplicationTerminateReply, NSWorkspace};
use objc2_foundation::{NSString, NSURL};
use tauri::{AppHandle, Url};

use crate::window;

static APP: OnceLock<AppHandle> = OnceLock::new();

/// ⌘Q, the Dock's "Quit" and logging out all end the app without asking Tauri, which would cut off a
/// payment. This adds the method that the system asks first to Tauri's app delegate, which lacks it.
pub fn ask_before_terminating(app: &AppHandle) {
    let _ = APP.set(app.clone());
    let main_thread = MainThreadMarker::new().expect("Tauri sets the app up on the main thread");
    let application = NSApplication::sharedApplication(main_thread);
    let delegate = application
        .delegate()
        .expect("Tauri sets a delegate before it calls us");
    let class = AsRef::<AnyObject>::as_ref(&*delegate).class();
    let should_terminate: extern "C-unwind" fn(&AnyObject, Sel, &AnyObject) -> NSApplicationTerminateReply =
        should_terminate;
    // SAFETY: the signature is the one of `applicationShouldTerminate:`, an unsigned integer that takes
    // one object, and the class lives as long as the app.
    let was_added = unsafe {
        objc2::ffi::class_addMethod(
            std::ptr::from_ref(class).cast_mut(),
            sel!(applicationShouldTerminate:),
            std::mem::transmute::<extern "C-unwind" fn(&AnyObject, Sel, &AnyObject) -> NSApplicationTerminateReply, Imp>(
                should_terminate,
            ),
            c"Q@:@".as_ptr(),
        )
    };
    assert!(was_added.as_bool(), "Tauri asks before it quits by now, so this can go");
    // The system looks up what a delegate can do when it is set.
    application.setDelegate(None);
    application.setDelegate(Some(&delegate));
}

extern "C-unwind" fn should_terminate(
    _delegate: &AnyObject,
    _method: Sel,
    _sender: &AnyObject,
) -> NSApplicationTerminateReply {
    match APP.get() {
        Some(app) if !window::quit(app) => NSApplicationTerminateReply::TerminateCancel,
        _ => NSApplicationTerminateReply::TerminateNow,
    }
}

pub fn open_in_browser(url: &Url) {
    if let Some(url) = NSURL::URLWithString(&NSString::from_str(url.as_str())) {
        NSWorkspace::sharedWorkspace().openURL(&url);
    }
}
