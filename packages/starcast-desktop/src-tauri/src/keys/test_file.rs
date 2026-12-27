//! Keeps the key of a test build in a plain file of its own data folder. `cfg(debug_assertions)` keeps
//! this out of every release build, and `scripts/check-release.mjs` looks for `FILE` in what was built.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::PathBuf;

use zeroize::Zeroizing;

use super::store::{Store, StoreError};

const FILE: &str = "starcast-test-build-key";

pub struct TestFile(PathBuf);

impl TestFile {
    pub fn new(folder: PathBuf) -> Self {
        Self(folder.join(FILE))
    }
}

impl Store for TestFile {
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        match fs::read(&self.0) {
            Ok(secret) => Ok(Some(Zeroizing::new(secret))),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(_) => Err(StoreError::DoesNotOpen),
        }
    }

    fn add(&self, secret: &[u8]) -> Result<bool, StoreError> {
        let _ = fs::create_dir_all(self.0.parent().ok_or(StoreError::NotWritten)?);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(&self.0) {
            Ok(mut file) => file
                .write_all(secret)
                .map(|()| true)
                .map_err(|_| StoreError::NotWritten),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(false),
            Err(_) => Err(StoreError::NotWritten),
        }
    }

    fn remove(&self) -> Result<(), StoreError> {
        fs::remove_file(&self.0).map_err(|_| StoreError::NotWritten)
    }
}
