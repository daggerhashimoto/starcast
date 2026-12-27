//! Names the commands of the app, so that Tauri refuses each of them to a page without a permission.

const COMMANDS: &[&str] = &[
    "net_open",
    "net_read",
    "net_cancel",
    "page_busy",
    "page_theme",
    "commands_ready",
    "menu_state",
    "wallet_public_key",
    "wallet_create",
    "wallet_sign_transaction",
    "wallet_sign_message",
    "wallet_show_secret",
    "wallet_remove",
    "settings_read",
    "settings_change",
    "notify",
    "save_file",
];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("the build script of Tauri failed");
}
