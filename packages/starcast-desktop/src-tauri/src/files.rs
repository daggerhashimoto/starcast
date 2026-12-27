//! Writes a file where the user points in the system's save dialog, and nowhere else.

use tauri::AppHandle;

use crate::{system, text};

/// Far above any chat with all of its receipts.
const MAX_BYTES: usize = 32 * 1024 * 1024;

#[tauri::command]
pub async fn save_file(app: AppHandle, name: String, text: String) -> Result<bool, &'static str> {
    if text.len() > MAX_BYTES {
        return Err("The file is too long");
    }
    let Some(path) = system::choose_file(&app, text::file_name(&name)).await else {
        return Ok(false);
    };
    tauri::async_runtime::spawn_blocking(move || std::fs::write(path, text))
        .await
        .ok()
        .and_then(Result::ok)
        .map(|()| true)
        .ok_or("The file could not be written")
}
