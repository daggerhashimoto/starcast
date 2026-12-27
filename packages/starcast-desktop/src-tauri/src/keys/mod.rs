//! The wallet's one Ed25519 key. It is made, kept and used here. The page can ask for its public half and
//! for signatures, and never gets the secret.
//!
//! The system may ask the user before it hands over the secret, and the user may be away. So all of this
//! runs beside the main thread, one call at a time.

#[cfg(all(target_os = "macos", any(not(debug_assertions), test)))]
mod keychain;
#[cfg(all(not(target_os = "macos"), not(debug_assertions)))]
#[path = "keyring.rs"]
mod keychain;
mod rules;
mod store;
mod strkey;
#[cfg(debug_assertions)]
mod test_file;

use std::sync::Arc;

use aws_lc_rs::digest::{SHA256, digest};
use aws_lc_rs::rand;
use aws_lc_rs::signature::{Ed25519KeyPair, KeyPair};
use serde::Serialize;
use tauri::{AppHandle, State};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

use crate::menu::Menus;
use crate::system::{self, Question};
use crate::window;
use store::{Store, StoreError};
pub use strkey::Secret;

/// What the page is told. None of these can hold a part of a key.
#[derive(Debug, PartialEq, Serialize)]
pub struct KeyError(&'static str);

const DOES_NOT_OPEN: KeyError = KeyError("The wallet's key did not open. Nothing was changed");
const IS_DAMAGED: KeyError = KeyError("The wallet's key in the keychain is damaged");
const NO_WALLET: KeyError = KeyError("There is no wallet yet");
const NOT_WRITTEN: KeyError = KeyError("The keychain did not take the change");
const BROKEN: KeyError = KeyError("The key could not be used");
const BUSY: KeyError = KeyError("A reply or a payment is still on its way");
const OTHER_QUESTION: KeyError = KeyError("Another question is still open");

impl From<StoreError> for KeyError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::DoesNotOpen => DOES_NOT_OPEN,
            StoreError::NotWritten => NOT_WRITTEN,
        }
    }
}

pub struct Keys {
    store: Arc<dyn Store>,
    /// The key once it was read, so that the system asks the user at most once. `aws-lc` wipes it when it
    /// is dropped. The lock is held for as long as a call takes.
    open: Arc<Mutex<Option<Ed25519KeyPair>>>,
}

impl Keys {
    pub fn new(app: &AppHandle) -> Self {
        Self::with(store::open(app))
    }

    fn with(store: impl Store) -> Self {
        Self {
            store: Arc::new(store),
            open: Arc::default(),
        }
    }

    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce(&dyn Store, &mut Option<Ed25519KeyPair>) -> Result<T, KeyError> + Send + 'static,
    ) -> Result<T, KeyError> {
        let mut open = self.open.clone().lock_owned().await;
        let store = self.store.clone();
        tauri::async_runtime::spawn_blocking(move || work(&*store, &mut open))
            .await
            .unwrap_or(Err(BROKEN))
    }

    async fn public_key(&self) -> Result<Option<String>, KeyError> {
        self.run(|store, open| Ok(unlock(store, open)?.map(public_hex))).await
    }

    async fn create(&self) -> Result<String, KeyError> {
        self.run(|store, open| {
            if let Some(key) = unlock(store, open)? {
                return Ok(public_hex(key));
            }
            let mut seed = Zeroizing::new([0; 32]);
            rand::fill(&mut *seed).map_err(|_| BROKEN)?;
            // Whether it was added or one was there after all, the one that is kept is the one that counts.
            // Reading it back also proves that it is there before any money is.
            store.add(&strkey::encode(&seed)[..])?;
            unlock(store, open)?.map(public_hex).ok_or(NOT_WRITTEN)
        })
        .await
    }

    async fn sign_message(&self, message: Vec<u8>) -> Result<String, KeyError> {
        rules::check_message(&message, &rules::TESTNET).map_err(KeyError)?;
        self.sign(message).await
    }

    async fn sign_transaction(&self, base: Vec<u8>) -> Result<String, KeyError> {
        rules::check_transaction(&base, &rules::TESTNET).map_err(KeyError)?;
        self.sign(digest(&SHA256, &base).as_ref().to_vec()).await
    }

    /// Only for what `rules` has passed.
    async fn sign(&self, checked: Vec<u8>) -> Result<String, KeyError> {
        self.run(move |store, open| {
            let key = unlock(store, open)?.ok_or(NO_WALLET)?;
            key.try_sign(&checked).map(hex).map_err(|_| BROKEN)
        })
        .await
    }

    /// Reads it again instead of taking it from memory, so that the system can ask who wants it.
    async fn secret(&self) -> Result<Secret, KeyError> {
        self.run(|store, _| Ok(strkey::encode(&read(store)?.ok_or(NO_WALLET)?)))
            .await
    }

    /// Only a key that opens is removed: the other one may still hold money and open tomorrow.
    async fn remove(&self) -> Result<(), KeyError> {
        self.run(|store, open| {
            unlock(store, open)?.ok_or(NO_WALLET)?;
            store.remove()?;
            *open = None;
            match store.read() {
                Ok(None) => Ok(()),
                _ => Err(NOT_WRITTEN),
            }
        })
        .await
    }

    /// Wipes the key from memory. Whoever needs it next reads it again.
    pub async fn close(&self) {
        *self.open.lock().await = None;
    }
}

fn read(store: &dyn Store) -> Result<Option<strkey::Seed>, KeyError> {
    match store.read()? {
        Some(secret) => strkey::decode(&secret).map(Some).ok_or(IS_DAMAGED),
        None => Ok(None),
    }
}

fn unlock<'a>(store: &dyn Store, open: &'a mut Option<Ed25519KeyPair>) -> Result<Option<&'a Ed25519KeyPair>, KeyError> {
    if open.is_none()
        && let Some(seed) = read(store)?
    {
        *open = Some(Ed25519KeyPair::from_seed_unchecked(&*seed).map_err(|_| BROKEN)?);
    }
    Ok(open.as_ref())
}

fn public_hex(key: &Ed25519KeyPair) -> String {
    hex(key.public_key())
}

fn hex(bytes: impl AsRef<[u8]>) -> String {
    bytes.as_ref().iter().map(|byte| format!("{byte:02x}")).collect()
}

#[tauri::command]
pub async fn wallet_public_key(keys: State<'_, Keys>) -> Result<Option<String>, KeyError> {
    keys.public_key().await
}

#[tauri::command]
pub async fn wallet_create(keys: State<'_, Keys>) -> Result<String, KeyError> {
    keys.create().await
}

#[tauri::command]
pub async fn wallet_sign_message(keys: State<'_, Keys>, message: Vec<u8>) -> Result<String, KeyError> {
    keys.sign_message(message).await
}

#[tauri::command]
pub async fn wallet_sign_transaction(keys: State<'_, Keys>, signature_base: Vec<u8>) -> Result<String, KeyError> {
    keys.sign_transaction(signature_base).await
}

#[tauri::command]
pub async fn wallet_show_secret(app: AppHandle, keys: State<'_, Keys>) -> Result<(), KeyError> {
    keys.public_key().await?.ok_or(NO_WALLET)?;
    let question = Question {
        title: "Show your secret key?".into(),
        text: "Anyone who sees it can spend everything in this wallet. Make sure that nobody else can see your screen."
            .into(),
        yes: "Show Secret Key",
        no: "Cancel",
        is_dangerous: false,
    };
    if system::ask(&app, question).await.ok_or(OTHER_QUESTION)? {
        system::show_secret(&app, keys.secret().await?).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn wallet_remove(app: AppHandle, keys: State<'_, Keys>, menus: State<'_, Menus>) -> Result<bool, KeyError> {
    keys.public_key().await?.ok_or(NO_WALLET)?;
    let question = Question {
        title: "Delete this wallet?".into(),
        text: at_stake(menus.balance().as_deref(), menus.can_settle()),
        yes: "Delete Wallet",
        no: "Cancel",
        is_dangerous: true,
    };
    if !system::ask(&app, question).await.ok_or(OTHER_QUESTION)? {
        return Ok(false);
    }
    // Nothing may take the key away from a payment that is under way.
    if window::is_busy(&app) {
        return Err(BUSY);
    }
    keys.remove().await.map(|()| true)
}

fn at_stake(balance: Option<&str>, is_held: bool) -> String {
    let balance = match balance {
        Some(balance) => format!("Its balance is {balance}. "),
        None => String::new(),
    };
    let held = if is_held {
        "Sellers still hold a part of its money for open chats. "
    } else {
        ""
    };
    format!(
        "{balance}{held}Without its secret key, everything in this wallet is lost for good, and nobody can bring it \
         back. If you have not saved the secret key, cancel and choose “Show…” first."
    )
}

#[cfg(test)]
mod tests;
