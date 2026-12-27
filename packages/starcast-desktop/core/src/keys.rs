//! Ed25519 keys. Signatures cover the exact bytes they are given, as `ed25519_verify` on Soroban does.

use std::fmt;

use aws_lc_rs::rand;
use aws_lc_rs::signature::{ED25519, Ed25519KeyPair, KeyPair, UnparsedPublicKey};
use zeroize::Zeroizing;

use crate::bytes::bytes_to_hex;
use crate::error::{Error, ErrorKind, Result};
use crate::json::Json;
use crate::strkey;
use crate::text::trim_js;

/// Where new keys, salts and nonces come from. Tests bring their own.
pub trait Random: Send {
    fn fill(&mut self, out: &mut [u8]) -> Result<()>;
}

/// The operating system's.
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemRandom;

impl Random for SystemRandom {
    fn fill(&mut self, out: &mut [u8]) -> Result<()> {
        rand::fill(out).map_err(Error::crypto)
    }
}

/// Every encoding of a point of order 8 or less, without its sign bit. A signature under such a key can
/// hold for many messages. Soroban refuses these keys, so a voucher signed with one would look fine
/// here and never settle.
const SMALL_ORDER_POINTS: [&str; 7] = [
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0100000000000000000000000000000000000000000000000000000000000000",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];

fn is_small_order(point: &[u8; 32]) -> bool {
    let mut unsigned = *point;
    let [.., last] = &mut unsigned;
    *last &= 0x7f;
    SMALL_ORDER_POINTS.contains(&bytes_to_hex(&unsigned).as_str())
}

/// An Ed25519 public key, in JSON as lowercase hex.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct PublicKey(pub [u8; 32]);

impl PublicKey {
    /// The same key as a Stellar account (`G...`).
    pub fn stellar_address(&self) -> String {
        strkey::encode_account(&self.0)
    }

    pub fn verify(&self, message: &[u8], signature: &Signature) -> bool {
        let Some(point) = signature.0.first_chunk::<32>() else { return false };
        if is_small_order(&self.0) || is_small_order(point) {
            return false;
        }
        UnparsedPublicKey::new(&ED25519, self.0).verify(message, &signature.0).is_ok()
    }
}

impl fmt::Display for PublicKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&bytes_to_hex(&self.0))
    }
}

impl fmt::Debug for PublicKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

impl From<PublicKey> for Json {
    fn from(key: PublicKey) -> Self {
        Self::from(key.to_string())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Signature(pub [u8; 64]);

impl fmt::Display for Signature {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&bytes_to_hex(&self.0))
    }
}

impl fmt::Debug for Signature {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

impl From<Signature> for Json {
    fn from(signature: Signature) -> Self {
        Self::from(signature.to_string())
    }
}

/// The seed stays in the library's memory, which wipes it. `Debug` shows the public key.
#[derive(Debug)]
pub struct Ed25519Signer {
    key: Ed25519KeyPair,
    public_key: PublicKey,
}

impl Ed25519Signer {
    pub fn from_seed(seed: &Zeroizing<[u8; 32]>) -> Result<Self> {
        let failed = || Error::new(ErrorKind::Crypto, "The Ed25519 seed cannot be used");
        let key = Ed25519KeyPair::from_seed_unchecked(seed.as_slice()).map_err(|_| failed())?;
        let public_key = PublicKey(key.public_key().as_ref().try_into().map_err(|_| failed())?);
        Ok(Self { key, public_key })
    }

    pub fn random(random: &mut dyn Random) -> Result<Self> {
        let mut seed = Zeroizing::new([0; 32]);
        random.fill(seed.as_mut_slice())?;
        Self::from_seed(&seed)
    }

    /// From a secret key as Stellar wallets show it (`S...`).
    pub fn from_stellar_secret(secret: &str) -> Result<Self> {
        let seed = strkey::decode_secret_seed(trim_js(secret))
            .ok_or_else(|| Error::validation("Expected a Stellar secret key (S...)"))?;
        Self::from_seed(&seed)
    }

    pub fn public_key(&self) -> PublicKey {
        self.public_key
    }

    pub fn sign(&self, message: &[u8]) -> Result<Signature> {
        let signature = self.key.try_sign(message).map_err(Error::crypto)?;
        let bytes = signature.as_ref().try_into();
        bytes.map(Signature).map_err(|_| Error::new(ErrorKind::Crypto, "The signature has the wrong length"))
    }
}
