//! Names the commands of the app, so that Tauri refuses each of them to a page without a permission.

const COMMANDS: &[&str] = &["net_open", "net_read", "net_cancel", "page_busy"];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("the build script of Tauri failed");
}
