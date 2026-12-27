//! Where the secret key lies. The page never gets here, and an error never says more than what failed.

use zeroize::Zeroizing;

#[derive(Debug, PartialEq)]
pub enum StoreError {
    /// There is one, or there may be one, but it cannot be read: the user said no, the keychain is
    /// locked, or the system failed. Never take this for "there is none".
    DoesNotOpen,
    /// It was not saved, or not removed.
    NotWritten,
}

pub trait Store: Send + Sync + 'static {
    /// `None` only if the system says that there is no such item. This may wait for the user.
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError>;
    /// False if there is one already, which then stays as it is.
    fn add(&self, secret: &[u8]) -> Result<bool, StoreError>;
    fn remove(&self) -> Result<(), StoreError>;
}

/// What the system calls the item when it asks the user whether the app may read it.
#[cfg(not(debug_assertions))]
const NAME: &str = "Starcast Wallet";

/// The system's keychain in a release build, and never in another one: a test build counts as a new app
/// each time it is built, and the system would ask the user for the login password.
#[cfg(not(debug_assertions))]
pub fn open(app: &tauri::AppHandle) -> impl Store {
    super::keychain::Keychain::new(NAME, &app.config().identifier)
}

#[cfg(debug_assertions)]
pub fn open(app: &tauri::AppHandle) -> impl Store {
    use tauri::Manager;

    let folder = app.path().app_data_dir().expect("the system knows the user's folders");
    super::test_file::TestFile::new(folder)
}
