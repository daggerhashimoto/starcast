//! Opens the app at login, through the system's own list, where the user sees it and can switch it off.

use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{class, msg_send};
use objc2_foundation::NSError;

#[link(name = "ServiceManagement", kind = "framework")]
unsafe extern "C" {}

/// `SMAppServiceStatusEnabled`. Another one means that the user still has to allow it, or did not.
const ENABLED: isize = 1;

/// The calls go to another process and wait for it.
async fn beside<T: Send + 'static>(call: impl FnOnce(&AnyObject) -> T + Send + 'static) -> Option<T> {
    let run = move || {
        // SAFETY: the class is there since macOS 13, and the method returns the object of this app.
        let service: Retained<AnyObject> = unsafe { msg_send![class!(SMAppService), mainAppService] };
        call(&service)
    };
    tauri::async_runtime::spawn_blocking(run).await.ok()
}

pub async fn is_on() -> bool {
    // SAFETY: `status` takes nothing and returns an `NSInteger`.
    let status = beside(|service| -> isize { unsafe { msg_send![service, status] } });
    status.await == Some(ENABLED)
}

/// Whether it worked is what `is_on` says next.
pub async fn set(is_on: bool) {
    beside(move |service| {
        // SAFETY: both take a place for an error and return whether it worked.
        let _: Result<(), Retained<NSError>> = unsafe {
            if is_on {
                msg_send![service, registerAndReturnError: _]
            } else {
                msg_send![service, unregisterAndReturnError: _]
            }
        };
    })
    .await;
}
