//! For debug builds: notes down what would reach the user's system, and does nothing. The real ones would
//! add a login item, ask for a permission, or open a browser on somebody's screen in the middle of a test.

use std::sync::Mutex;

use tauri::Url;

static LOG: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn note(line: String) {
    eprintln!("stand-in: {line}");
    LOG.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(line);
}

/// What was noted since the last call.
#[cfg(feature = "drive")]
pub fn take_log() -> Vec<String> {
    std::mem::take(&mut LOG.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
}

pub fn open_in_browser(url: &Url) {
    note(format!("browser {url}"));
}

pub mod login {
    use std::sync::atomic::{AtomicBool, Ordering};

    static IS_ON: AtomicBool = AtomicBool::new(false);

    pub async fn is_on() -> bool {
        IS_ON.load(Ordering::Relaxed)
    }

    pub async fn set(is_on: bool) {
        super::note(format!("login {is_on}"));
        IS_ON.store(is_on, Ordering::Relaxed);
    }
}

pub mod notices {
    pub fn listen(_app: &tauri::AppHandle) {}

    pub async fn ask() {
        super::note("ask to notify".into());
    }

    pub async fn may_send() -> bool {
        true
    }

    pub fn send(title: String, body: String) {
        super::note(format!("notice {title}: {body}"));
    }
}
