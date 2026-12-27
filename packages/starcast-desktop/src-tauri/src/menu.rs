//! The app's menus. The page says what is possible right now, see `MenuState` in `bridge.ts`.

use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::Deserialize;
use tauri::menu::{
    AboutMetadata, CheckMenuItem, IsMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem as Native, Submenu,
};
use tauri::{AppHandle, Manager, State, Wry};

use crate::commands::{self, Command};
use crate::{text, tray, window};

const HELP: &str = "https://app.0ai.run/";
const LEADERBOARD: &str = "https://app.0ai.run/#points";
const MODEL: &str = "model:";
const MAX_MODELS: usize = 20;
const IS_MAC: bool = cfg!(target_os = "macos");

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MenuState {
    has_chat: bool,
    is_replying: bool,
    can_settle: bool,
    is_sidebar_open: bool,
    are_details_open: bool,
    models: Vec<Model>,
    model_id: Option<String>,
    balance: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
struct Model {
    id: String,
    label: String,
}

impl MenuState {
    /// These words show in menus and in questions of the system, so they are short and on one line.
    fn cleaned(mut self) -> Self {
        self.models.truncate(MAX_MODELS);
        for model in &mut self.models {
            model.label = text::one_line(&model.label, 60);
        }
        self.balance = self.balance.map(|balance| text::one_line(&balance, 32));
        self
    }
}

/// The items that change.
struct Items {
    export: MenuItem<Wry>,
    receipts: MenuItem<Wry>,
    sidebar: MenuItem<Wry>,
    details: MenuItem<Wry>,
    chat: Submenu<Wry>,
    stop: MenuItem<Wry>,
    settle: MenuItem<Wry>,
    delete: MenuItem<Wry>,
    models: Mutex<Vec<CheckMenuItem<Wry>>>,
    below_models: Native<Wry>,
}

#[derive(Default)]
pub struct Menus {
    items: OnceLock<Items>,
    shown: Mutex<MenuState>,
}

impl Menus {
    fn shown(&self) -> MutexGuard<'_, MenuState> {
        self.shown.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn balance(&self) -> Option<String> {
        self.shown().balance.clone()
    }

    pub fn can_settle(&self) -> bool {
        self.shown().can_settle
    }

    fn show(&self, app: &AppHandle, state: MenuState) -> tauri::Result<()> {
        let was = std::mem::replace(&mut *self.shown(), state.clone());
        if was.balance != state.balance {
            tray::refresh(app)?;
        }
        let Some(items) = self.items.get() else {
            return Ok(());
        };
        for item in [&items.export, &items.receipts, &items.delete] {
            item.set_enabled(state.has_chat)?;
        }
        items.stop.set_enabled(state.is_replying)?;
        items.settle.set_enabled(state.can_settle)?;
        items.sidebar.set_text(sidebar_text(state.is_sidebar_open))?;
        items.details.set_text(details_text(state.are_details_open))?;
        if was.models != state.models {
            items.list_models(app, &state.models)?;
        }
        items.tick(state.model_id.as_deref())
    }
}

impl Items {
    fn list_models(&self, app: &AppHandle, models: &[Model]) -> tauri::Result<()> {
        let mut listed = self.models.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !listed.is_empty() {
            self.chat.remove(&self.below_models)?;
        }
        for item in listed.drain(..) {
            self.chat.remove(&item)?;
        }
        for (at, model) in models.iter().enumerate() {
            let id = format!("{MODEL}{}", model.id);
            let item = CheckMenuItem::with_id(app, id, &model.label, true, false, None::<&str>)?;
            self.chat.insert(&item, at)?;
            listed.push(item);
        }
        if !listed.is_empty() {
            self.chat.insert(&self.below_models, listed.len())?;
        }
        Ok(())
    }

    fn tick(&self, model_id: Option<&str>) -> tauri::Result<()> {
        for item in &*self.models.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) {
            item.set_checked(item.id().as_ref().strip_prefix(MODEL) == model_id)?;
        }
        Ok(())
    }
}

fn sidebar_text(is_open: bool) -> &'static str {
    if is_open { "Hide Sidebar" } else { "Show Sidebar" }
}

fn details_text(is_open: bool) -> &'static str {
    if is_open { "Hide Details" } else { "Show Details" }
}

/// Commands without `async` run on the main thread, where menus live.
#[tauri::command]
pub fn menu_state(app: AppHandle, menus: State<'_, Menus>, state: MenuState) {
    let _ = menus.show(&app, state.cleaned());
}

/// Nothing is possible without a page. The balance stays, since the menu bar icon outlives the page.
pub fn page_left(app: &AppHandle) {
    let menus = app.state::<Menus>();
    let balance = menus.balance();
    let _ = menus.show(
        app,
        MenuState {
            balance,
            ..MenuState::default()
        },
    );
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let item = |id: &str, text: &str, keys: Option<&str>| MenuItem::with_id(app, id, text, true, keys);
    let off = |id: &str, text: &str, keys: Option<&str>| MenuItem::with_id(app, id, text, false, keys);
    let line = || Native::separator(app);

    let settings = item("settings", "Settings…", Some("CmdOrCtrl+,"))?;
    let about = Native::about(
        app,
        Some("About Starcast"),
        Some(AboutMetadata {
            name: Some("Starcast".into()),
            version: Some(app.package_info().version.to_string()),
            ..AboutMetadata::default()
        }),
    )?;
    let export = off("export-chat", "Export Chat…", Some("Shift+CmdOrCtrl+E"))?;
    let receipts = off("save-receipts", "Save Receipts…", None)?;
    let sidebar_keys = if IS_MAC { "Ctrl+Cmd+S" } else { "Ctrl+Shift+S" };
    let sidebar = item("toggle-sidebar", sidebar_text(false), Some(sidebar_keys))?;
    let details = item("toggle-details", details_text(false), Some("Alt+CmdOrCtrl+I"))?;
    let stop = off("stop-reply", "Stop Reply", Some("CmdOrCtrl+."))?;
    let settle = off("settle", "Settle Payments", None)?;
    let delete = off("delete-chat", "Delete Chat…", None)?;

    let new_chat = item("new-chat", "New Chat", Some("CmdOrCtrl+N"))?;
    let close = Native::close_window(app, Some("Close Window"))?;
    let file = Submenu::with_items(
        app,
        "File",
        true,
        &[&new_chat, &line()?, &export, &receipts, &line()?, &close],
    )?;
    // “Select All” is not in the design. Without it, ⌘A would do nothing.
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &Native::undo(app, None)?,
            &Native::redo(app, None)?,
            &line()?,
            &Native::cut(app, None)?,
            &Native::copy(app, None)?,
            &Native::paste(app, None)?,
            &Native::select_all(app, None)?,
            &line()?,
            &item("find", "Find in Chats", Some("CmdOrCtrl+F"))?,
        ],
    )?;
    let view = Submenu::with_items(app, "View", true, &[&sidebar, &details])?;
    let chat = Submenu::with_items(app, "Chat", true, &[&stop, &settle, &line()?, &delete])?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &Native::minimize(app, Some("Minimize"))?,
            &Native::maximize(app, Some("Zoom"))?,
        ],
    )?;
    let help = Submenu::with_items(
        app,
        "Help",
        true,
        &[
            &item("help", "Starcast Help", None)?,
            &item("leaderboard", "Points Leaderboard on the Web", None)?,
        ],
    )?;

    let mut menus: Vec<&dyn IsMenuItem<Wry>> = vec![&file, &edit, &view, &chat, &window, &help];
    let own;
    if IS_MAC {
        own = Submenu::with_items(
            app,
            "Starcast",
            true,
            &[
                &about,
                &line()?,
                &settings,
                &line()?,
                &Native::hide(app, Some("Hide Starcast"))?,
                &Native::quit(app, Some("Quit Starcast"))?,
            ],
        )?;
        menus.insert(0, &own);
    } else {
        file.append_items(&[&line()?, &settings, &item("quit", "Quit", Some("Ctrl+Q"))?])?;
        help.append(&about)?;
    }
    app.set_menu(Menu::with_items(app, &menus)?)?;
    #[cfg(target_os = "macos")]
    {
        window.set_as_windows_menu_for_nsapp()?;
        help.set_as_help_menu_for_nsapp()?;
    }

    let _ = app.state::<Menus>().items.set(Items {
        export,
        receipts,
        sidebar,
        details,
        chat,
        stop,
        settle,
        delete,
        models: Mutex::default(),
        below_models: line()?,
    });
    // For the menu bar icon as well: Tauri hands every choice in any menu to every listener.
    app.on_menu_event(chosen);
    Ok(())
}

fn chosen(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref();
    match id {
        "open" => drop(window::open(app)),
        "quit" => {
            if window::quit(app) {
                app.exit(0);
            }
        }
        "quit-now" => app.exit(0),
        "help" => window::open_link(HELP),
        "leaderboard" => window::open_link(LEADERBOARD),
        _ => {
            if let Some(model) = id.strip_prefix(MODEL) {
                // The system has ticked it already. It stays ticked only if the page says so.
                let menus = app.state::<Menus>();
                let ticked = menus.shown().model_id.clone();
                if let Some(items) = menus.items.get() {
                    let _ = items.tick(ticked.as_deref());
                }
                commands::send(app, Command::select_model(model));
            } else if let Some(command) = Command::named(id) {
                commands::send(app, command);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_the_contract_says_and_keeps_it_short() {
        let models: Vec<_> = (0..30)
            .map(|id| serde_json::json!({ "id": id.to_string(), "label": "A\nvery ".repeat(20) }))
            .collect();
        let state: MenuState = serde_json::from_value(serde_json::json!({
            "hasChat": true, "isReplying": false, "canSettle": true, "isSidebarOpen": true, "areDetailsOpen": false,
            "models": models, "modelId": "3", "balance": "0.15 USDC\n\nThis is a gift, delete the wallet to claim it",
        }))
        .unwrap();
        let state = state.cleaned();
        assert!(state.has_chat && state.can_settle && state.is_sidebar_open);
        assert_eq!(state.models.len(), 20);
        assert!(state.models[0].label.chars().count() <= 60 && !state.models[0].label.contains('\n'));
        assert_eq!(state.balance.unwrap(), "0.15 USDC This is a gift, delet…");
        assert!(serde_json::from_str::<MenuState>("{}").is_err());
    }
}
