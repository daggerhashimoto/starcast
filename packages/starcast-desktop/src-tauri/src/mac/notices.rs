//! Notifications. The system asks the user for the permission the first time.

use std::sync::OnceLock;

use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, define_class, msg_send};
use objc2_foundation::NSString;
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use tauri::AppHandle;
use tokio::sync::oneshot;

use crate::window;

/// A new one replaces the last one, so that they do not pile up.
const ID: &str = "starcast";

static APP: OnceLock<AppHandle> = OnceLock::new();

define_class!(
    // SAFETY: `NSObject` has no rules for its subclasses, and this one has no state.
    #[unsafe(super(NSObject))]
    #[name = "StarcastNotices"]
    struct Listener;

    unsafe impl NSObjectProtocol for Listener {}

    unsafe impl UNUserNotificationCenterDelegate for Listener {
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn clicked(&self, _center: &UNUserNotificationCenter, _on: &UNNotificationResponse, done: &DynBlock<dyn Fn()>) {
            if let Some(app) = APP.get() {
                let inner = app.clone();
                let _ = app.run_on_main_thread(move || drop(window::open(&inner)));
            }
            done.call(());
        }

        /// Also shown if the app is active while its window is not on screen.
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn shows(
            &self,
            _center: &UNUserNotificationCenter,
            _notice: &UNNotification,
            done: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            done.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List,));
        }
    }
);

/// Opens the window when the user clicks on a notification.
pub fn listen(app: &AppHandle) {
    if APP.set(app.clone()).is_err() {
        return;
    }
    // SAFETY: `init` of `NSObject`.
    let listener: Retained<Listener> = unsafe { msg_send![Listener::alloc(), init] };
    UNUserNotificationCenter::currentNotificationCenter().setDelegate(Some(ProtocolObject::from_ref(&*listener)));
    // The center does not keep it, and it is needed for as long as the app runs.
    std::mem::forget(listener);
}

pub async fn ask() {
    let (tell, told) = oneshot::channel();
    request(move || {
        let _ = tell.send(());
    });
    let _ = told.await;
}

/// Asks the user the first time, and from then on goes on at once with what was answered.
fn request(then: impl FnOnce() + 'static) {
    let then = std::cell::Cell::new(Some(then));
    let done = RcBlock::new(move |_, _| {
        if let Some(then) = then.take() {
            then();
        }
    });
    UNUserNotificationCenter::currentNotificationCenter()
        .requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert, &done);
}

/// False only if the user said no.
pub async fn may_send() -> bool {
    let (tell, told) = oneshot::channel();
    {
        let tell = std::cell::Cell::new(Some(tell));
        let done = RcBlock::new(move |settings: std::ptr::NonNull<_>| {
            // SAFETY: the system hands over an object that lives as long as this call.
            let settings: &objc2_user_notifications::UNNotificationSettings = unsafe { settings.as_ref() };
            if let Some(tell) = tell.take() {
                let _ = tell.send(settings.authorizationStatus() != UNAuthorizationStatus::Denied);
            }
        });
        UNUserNotificationCenter::currentNotificationCenter().getNotificationSettingsWithCompletionHandler(&done);
    }
    told.await.unwrap_or(false)
}

pub fn send(title: String, body: String) {
    // Without a permission the system drops it.
    request(move || {
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&title));
        content.setBody(&NSString::from_str(&body));
        let notice =
            UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(ID), &content, None);
        UNUserNotificationCenter::currentNotificationCenter()
            .addNotificationRequest_withCompletionHandler(&notice, None);
    });
}
