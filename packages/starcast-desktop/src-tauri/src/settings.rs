//! What the user set for the app itself, in a small file. Everything about chats belongs to the page.

use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::place::Place;
use crate::system;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Kept {
    keep_running: bool,
    notify_when_ready: bool,
    window: Option<Place>,
}

impl Default for Kept {
    fn default() -> Self {
        Self {
            keep_running: true,
            notify_when_ready: true,
            window: None,
        }
    }
}

/// `SettingValues` in `bridge.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Values {
    /// The system knows it best, since the user can change it there too.
    open_at_login: bool,
    keep_running: bool,
    notify_when_ready: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    open_at_login: Option<bool>,
    keep_running: Option<bool>,
    notify_when_ready: Option<bool>,
}

pub struct Settings {
    file: PathBuf,
    kept: Mutex<Kept>,
}

impl Settings {
    pub fn new(app: &AppHandle) -> Self {
        let folder = app
            .path()
            .app_config_dir()
            .expect("the system knows the user's folders");
        Self::from(folder.join("settings.json"))
    }

    /// A file that is missing or broken counts as empty: nothing in it is worth more than a click.
    fn from(file: PathBuf) -> Self {
        let kept = fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok());
        Self {
            file,
            kept: Mutex::new(kept.unwrap_or_default()),
        }
    }

    pub fn keeps_running(&self) -> bool {
        self.kept().keep_running
    }

    pub fn notifies(&self) -> bool {
        self.kept().notify_when_ready
    }

    pub fn window(&self) -> Option<Place> {
        self.kept().window
    }

    pub fn remember_window(&self, place: Place) {
        self.edit(|kept| kept.window = Some(place));
    }

    /// What cannot be saved does not hold either.
    fn edit(&self, change: impl FnOnce(&mut Kept)) {
        let mut kept = self.kept();
        let mut next = *kept;
        change(&mut next);
        if next != *kept && self.save(&next).is_ok() {
            *kept = next;
        }
    }

    /// Writes beside the file first, so that there is always a whole one.
    fn save(&self, kept: &Kept) -> std::io::Result<()> {
        if let Some(folder) = self.file.parent() {
            fs::create_dir_all(folder)?;
        }
        let beside = self.file.with_extension("new");
        fs::write(&beside, serde_json::to_vec_pretty(kept)?)?;
        fs::rename(beside, &self.file)
    }

    fn kept(&self) -> MutexGuard<'_, Kept> {
        self.kept.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    async fn values(&self) -> Values {
        let (open_at_login, may_notify) = (system::login::is_on().await, system::notices::may_send().await);
        Values {
            open_at_login,
            keep_running: self.keeps_running(),
            notify_when_ready: self.notifies() && may_notify,
        }
    }
}

#[tauri::command]
pub async fn settings_read(settings: State<'_, Settings>) -> Result<Values, ()> {
    Ok(settings.values().await)
}

#[tauri::command]
pub async fn settings_change(settings: State<'_, Settings>, values: Change) -> Result<Values, ()> {
    if let Some(is_on) = values.open_at_login {
        system::login::set(is_on).await;
    }
    if let Some(is_on) = values.notify_when_ready {
        // The system asks the user the first time. If the answer was no, `values` says so.
        if is_on {
            system::notices::ask().await;
        }
        settings.edit(|kept| kept.notify_when_ready = is_on);
    }
    if let Some(is_on) = values.keep_running {
        settings.edit(|kept| kept.keep_running = is_on);
    }
    Ok(settings.values().await)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("starcast-settings-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        folder
    }

    #[test]
    fn keeps_what_was_set_over_a_restart() {
        let folder = folder("kept");
        let file = folder.join("a/settings.json");
        let settings = Settings::from(file.clone());
        assert!(settings.keeps_running() && settings.notifies() && settings.window().is_none());
        let place = Place {
            x: -20.5,
            y: 40.0,
            width: 900.0,
            height: 700.0,
        };
        settings.edit(|kept| kept.keep_running = false);
        settings.remember_window(place);
        let again = Settings::from(file.clone());
        assert!(!again.keeps_running() && again.notifies());
        assert_eq!(again.window(), Some(place));
        // From an older or a newer version of the app.
        fs::write(&file, r#"{"notifyWhenReady":false,"later":1}"#).unwrap();
        let other = Settings::from(file.clone());
        assert!(other.keeps_running() && !other.notifies());
        fs::write(&file, "{").unwrap();
        assert!(Settings::from(file).keeps_running());
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn says_what_holds_if_it_cannot_be_saved() {
        let folder = folder("shut");
        fs::write(&folder, "a file where the folder should be").unwrap();
        let settings = Settings::from(folder.join("settings.json"));
        settings.edit(|kept| kept.keep_running = false);
        assert!(settings.keeps_running());
        fs::remove_file(folder).unwrap();
    }
}
