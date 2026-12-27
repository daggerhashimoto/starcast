//! What each system does its own way: questions, dialogs, notifications, opening at login, the browser.

#[cfg(target_os = "macos")]
use crate::mac as own;
#[cfg(not(target_os = "macos"))]
#[path = "other.rs"]
mod own;
/// A debug build must not change the user's Mac or ask for its permissions, see there.
#[cfg(debug_assertions)]
#[path = "stand_in.rs"]
mod reach;
#[cfg(not(debug_assertions))]
use own as reach;

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, State};

pub use own::{ask_before_quitting, choose_file, is_in_front, show_secret};
pub use reach::{login, notices, open_in_browser};

#[cfg(feature = "drive")]
pub use reach::take_log;

use crate::settings::Settings;
use crate::text;

pub struct Question {
    pub title: String,
    pub text: String,
    pub yes: &'static str,
    pub no: &'static str,
    /// Something is lost for good. Then the return key does not say yes.
    pub is_dangerous: bool,
}

static IS_ASKING: AtomicBool = AtomicBool::new(false);

struct Turn;

impl Turn {
    fn take() -> Option<Self> {
        (!IS_ASKING.swap(true, Ordering::Acquire)).then_some(Self)
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        IS_ASKING.store(false, Ordering::Release);
    }
}

/// Asks in a dialog of the system, which no page can imitate or answer. `None` if another question is
/// open, so that a page cannot pile them up.
pub async fn ask(app: &AppHandle, question: Question) -> Option<bool> {
    let _turn = Turn::take()?;
    Some(own::ask(app, question).await)
}

/// Not `async`, since only the main thread knows what is in front.
#[tauri::command]
pub fn notify(app: AppHandle, settings: State<'_, Settings>, title: String, body: String) {
    if settings.notifies() && !is_in_front(&app) {
        notices::send(text::one_line(&title, 80), text::one_line(&body, 200));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_question_at_a_time() {
        let first = Turn::take();
        assert!(first.is_some() && Turn::take().is_none());
        drop(first);
        assert!(Turn::take().is_some());
        assert!(Turn::take().is_some());
    }
}
