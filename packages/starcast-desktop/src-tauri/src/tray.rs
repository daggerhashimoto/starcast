//! The menu bar icon and its menu. It stays when the window is closed.

use std::sync::{Mutex, MutexGuard};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, Wry};

use crate::menu::Menus;
use crate::window::{self, Goal};

const TRAY: &str = "starcast";

#[derive(Default)]
struct Shown {
    /// Only its text changes, so that an open menu stays open.
    balance: Option<MenuItem<Wry>>,
    #[cfg(feature = "drive")]
    menu: Option<Menu<Wry>>,
}

#[derive(Default)]
pub struct Tray(Mutex<Shown>);

impl Tray {
    fn shown(&self) -> MutexGuard<'_, Shown> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(feature = "drive")]
pub fn current(app: &AppHandle) -> Menu<Wry> {
    app.state::<Tray>().shown().menu.clone().expect("the icon has a menu")
}

/// What is chosen here goes to `menu::chosen`, like everything else.
pub fn create(app: &AppHandle) -> tauri::Result<()> {
    TrayIconBuilder::with_id(TRAY)
        .icon_templated(tauri::include_image!("icons/tray.png"))
        .tooltip("Starcast")
        .menu(&menu(app)?)
        .build(app)?;
    Ok(())
}

pub fn refresh(app: &AppHandle) -> tauri::Result<()> {
    if let Some(balance) = app.state::<Menus>().balance()
        && let Some(item) = &app.state::<Tray>().shown().balance
    {
        return item.set_text(balance_text(&balance));
    }
    rebuild(app)
}

/// For a change in what the menu has.
pub fn rebuild(app: &AppHandle) -> tauri::Result<()> {
    let Some(tray) = app.tray_by_id(TRAY) else {
        return Ok(());
    };
    tray.set_menu(Some(menu(app)?))
}

fn balance_text(balance: &str) -> String {
    format!("Balance: {balance}")
}

fn menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let item = |id: &str, text: &str, is_enabled| MenuItem::with_id(app, id, text, is_enabled, None::<&str>);
    let line = || PredefinedMenuItem::separator(app);
    let menu = Menu::new(app)?;
    let goal = window::goal(app);
    if goal != Goal::Stay && window::is_busy(app) {
        menu.append(&item("status", "Finishing a reply or payment…", false)?)?;
        menu.append(&line()?)?;
    }
    let balance = match app.state::<Menus>().balance() {
        Some(balance) => Some(item("balance", &balance_text(&balance), false)?),
        None => None,
    };
    if let Some(balance) = &balance {
        menu.append(balance)?;
        menu.append(&line()?)?;
    }
    menu.append(&item("new-chat", "New Chat", true)?)?;
    menu.append(&item("open", "Open Starcast", true)?)?;
    menu.append(&item("settings", "Settings…", true)?)?;
    menu.append(&line()?)?;
    menu.append(&match goal {
        Goal::Quit => item("quit-now", "Quit Now", true)?,
        _ => item("quit", "Quit Starcast", true)?,
    })?;
    *app.state::<Tray>().shown() = Shown {
        balance,
        #[cfg(feature = "drive")]
        menu: Some(menu.clone()),
    };
    Ok(menu)
}
