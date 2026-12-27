//! What the user chose in a menu, on its way to the page. Each choice arrives once: it waits here until
//! the page listens, and is gone from here once it was handed over.

use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::window;

/// `AppCommand` in `starcast-web/src/desktop/bridge.ts`. A test compares them.
pub const NAMES: [&str; 10] = [
    "new-chat",
    "settings",
    "find",
    "toggle-sidebar",
    "toggle-details",
    "stop-reply",
    "settle",
    "export-chat",
    "save-receipts",
    "delete-chat",
];
/// Nobody chooses more than this while a page loads. A page that never listens must not pile them up.
const MAX_WAITING: usize = 8;

#[derive(Debug, PartialEq, Serialize)]
pub struct Command {
    r#type: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
}

impl Command {
    pub fn named(name: &str) -> Option<Self> {
        let r#type = NAMES.into_iter().find(|known| *known == name)?;
        Some(Self { r#type, id: None })
    }

    pub fn select_model(id: &str) -> Self {
        Self {
            r#type: "select-model",
            id: Some(id.into()),
        }
    }
}

#[derive(Default)]
struct Outbox {
    is_heard: bool,
    waiting: VecDeque<Command>,
}

impl Outbox {
    fn push(&mut self, command: Command) {
        self.waiting.push_back(command);
        if self.waiting.len() > MAX_WAITING {
            self.waiting.pop_front();
        }
    }

    fn take(&mut self) -> VecDeque<Command> {
        if self.is_heard {
            std::mem::take(&mut self.waiting)
        } else {
            VecDeque::new()
        }
    }
}

#[derive(Default)]
pub struct Commands(Mutex<Outbox>);

impl Commands {
    fn outbox(&self) -> MutexGuard<'_, Outbox> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The page is gone or a new one begins, which has not said yet that it listens.
    pub fn page_left(&self) {
        self.outbox().is_heard = false;
    }
}

/// Shows the window first, since every command does something in it.
pub fn send(app: &AppHandle, command: Command) {
    app.state::<Commands>().outbox().push(command);
    let _ = window::open(app);
    deliver(app);
}

/// `bridge.js` calls this when the page has set its listener.
#[tauri::command]
pub fn commands_ready(app: AppHandle) {
    app.state::<Commands>().outbox().is_heard = true;
    deliver(&app);
}

/// On the main thread, so that they stay in order.
fn deliver(app: &AppHandle) {
    let Some(page) = app.get_webview_window(window::LABEL) else {
        return;
    };
    for command in app.state::<Commands>().outbox().take() {
        let detail = serde_json::to_string(&command).expect("two strings always serialize");
        let _ = page.eval(format!(
            "dispatchEvent(new CustomEvent('starcast-command',{{detail:{detail}}}))"
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_names_are_those_of_the_contract() {
        let bridge = include_str!("../../../starcast-web/src/desktop/bridge.ts");
        let (_, rest) = bridge.split_once("export type AppCommand =").unwrap();
        let (plain, model) = rest.split_once("    }\n").unwrap();
        let names: Vec<_> = plain.split('"').skip(1).step_by(2).collect();
        assert_eq!(names, NAMES);
        assert!(model.contains(r#"{ type: "select-model"; id: string }"#));
        let json = |command| serde_json::to_string(&command).unwrap();
        assert_eq!(json(Command::named("new-chat").unwrap()), r#"{"type":"new-chat"}"#);
        assert_eq!(
            json(Command::select_model("a\"b")),
            r#"{"type":"select-model","id":"a\"b"}"#
        );
        assert_eq!(Command::named("quit"), None);
    }

    #[test]
    fn each_command_waits_for_a_listener_and_comes_once() {
        let named = |name| Command::named(name).unwrap();
        let commands = Commands::default();
        commands.outbox().push(named("new-chat"));
        commands.outbox().push(named("settings"));
        assert!(commands.outbox().take().is_empty());
        commands.outbox().is_heard = true;
        assert_eq!(commands.outbox().take(), [named("new-chat"), named("settings")]);
        assert!(commands.outbox().take().is_empty());
        // The page was loaded again.
        commands.page_left();
        commands.outbox().push(named("find"));
        assert!(commands.outbox().take().is_empty());
        commands.outbox().is_heard = true;
        assert_eq!(commands.outbox().take(), [named("find")]);
    }

    #[test]
    fn a_page_that_never_listens_piles_nothing_up() {
        let commands = Commands::default();
        (0..100).for_each(|id| commands.outbox().push(Command::select_model(&id.to_string())));
        commands.outbox().is_heard = true;
        let last: Vec<_> = (92..100).map(|id| Command::select_model(&id.to_string())).collect();
        assert_eq!(commands.outbox().take(), last);
    }
}
