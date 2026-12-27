use std::fmt;

use crate::manifest::ManifestRejection;

pub type Result<T> = std::result::Result<T, Error>;

/// Why something was refused. The kinds are the error classes of the TypeScript package, and the
/// messages are the same too, apart from those of its libraries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorKind {
    /// A field of untrusted JSON is missing or wrong.
    Validation,
    /// The text is not JSON at all.
    Syntax,
    /// A value has no canonical JSON form.
    Type,
    /// A signature for another network or contract.
    WrongDomain,
    /// A number, key or address that has no place in a signed message.
    Range,
    /// Something was not encrypted, or not by the other side, or not for this place in the stream.
    E2ee,
    /// The seller's bill does not match what the buyer saw. No voucher is signed for it.
    Receipt,
    Manifest(ManifestRejection),
    /// A stream that is too long or ended too early.
    Stream,
    /// The cryptographic library or the system's source of randomness failed.
    Crypto,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Error {
    kind: ErrorKind,
    message: String,
}

impl Error {
    pub(crate) fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    pub(crate) fn validation(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Validation, message)
    }

    pub(crate) fn crypto(_: aws_lc_rs::error::Unspecified) -> Self {
        Self::new(ErrorKind::Crypto, "The cryptographic library failed")
    }

    pub fn kind(&self) -> ErrorKind {
        self.kind
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}
