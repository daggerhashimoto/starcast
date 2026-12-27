//! Windows and Linux, where nobody has built or run this yet. What is missing says no or does nothing, and
//! never yes: no key is shown or removed, and no file is written.

use std::path::PathBuf;

use tauri::{AppHandle, Manager, Url};

use super::Question;
use crate::keys::Secret;
use crate::window;

pub fn ask_before_quitting(_app: &AppHandle) {}

pub async fn ask(_app: &AppHandle, _question: Question) -> bool {
    false
}

pub async fn show_secret(_app: &AppHandle, _secret: Secret) {}

pub async fn choose_file(_app: &AppHandle, _name: String) -> Option<PathBuf> {
    None
}

pub fn is_in_front(app: &AppHandle) -> bool {
    app.get_webview_window(window::LABEL)
        .is_some_and(|window| window.is_focused().unwrap_or(false))
}

#[cfg_attr(debug_assertions, expect(dead_code))]
pub fn open_in_browser(_url: &Url) {}

#[cfg_attr(debug_assertions, expect(dead_code))]
pub mod login {
    pub async fn is_on() -> bool {
        false
    }

    pub async fn set(_is_on: bool) {}
}

#[cfg_attr(debug_assertions, expect(dead_code))]
pub mod notices {
    pub fn listen(_app: &tauri::AppHandle) {}

    pub async fn ask() {}

    pub async fn may_send() -> bool {
        false
    }

    pub fn send(_title: String, _body: String) {}
}
