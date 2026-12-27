//! The Credential Manager of Windows and the Secret Service of Linux, through the crate `keyring`, which
//! tells "there is none" apart from every other failure.
//!
//! Neither of the two can add without replacing. So `add` looks first, and `Keys` lets one call in at a
//! time. That holds for one app, and these systems must not start a second one.

use keyring::v1::{Entry, Error};
use zeroize::Zeroizing;

use super::store::{Store, StoreError};

pub struct Keychain {
    service: String,
    account: String,
}

impl Keychain {
    pub fn new(service: &str, account: &str) -> Self {
        Self {
            service: service.into(),
            account: account.into(),
        }
    }

    fn entry(&self) -> Result<Entry, StoreError> {
        Entry::new(&self.service, &self.account).map_err(|_| StoreError::DoesNotOpen)
    }
}

impl Store for Keychain {
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        match self.entry()?.get_secret() {
            Ok(secret) => Ok(Some(Zeroizing::new(secret))),
            Err(Error::NoEntry) => Ok(None),
            Err(_) => Err(StoreError::DoesNotOpen),
        }
    }

    fn add(&self, secret: &[u8]) -> Result<bool, StoreError> {
        if self.read()?.is_some() {
            return Ok(false);
        }
        let set = self.entry()?.set_secret(secret);
        set.map(|()| true).map_err(|_| StoreError::NotWritten)
    }

    fn remove(&self) -> Result<(), StoreError> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(_) => Err(StoreError::NotWritten),
        }
    }
}
