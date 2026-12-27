#![allow(dead_code)]

use starcast_core::keys::Ed25519Signer;
use starcast_core::metering::{Pricing, TokenRates, Usage};
use starcast_core::wire::WireDomain;
use starcast_core::{Error, ErrorKind, Json, Result};
use zeroize::Zeroizing;

pub const PASSPHRASE: &str = "Test SDF Network ; September 2015";
pub const CONTRACT: &str = "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA";
pub const NOW: u64 = 1_798_140_000;

pub const PRICING: Pricing = Pricing {
    rates: TokenRates { input: 80, cache_read: 5, cache_write: 100, output: 320 },
    long_context_threshold: 0,
    long_context: None,
};

pub fn domain() -> WireDomain {
    WireDomain::new(PASSPHRASE, CONTRACT).unwrap()
}

pub fn signer(byte: u8) -> Ed25519Signer {
    Ed25519Signer::from_seed(&Zeroizing::new([byte; 32])).unwrap()
}

pub fn usage(input_tokens: u32, output_tokens: u32) -> Usage {
    Usage { input_tokens, output_tokens, ..Usage::default() }
}

pub fn json(text: &str) -> Json {
    Json::parse(text).unwrap()
}

pub fn bytes(hex: &str) -> Vec<u8> {
    (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
}

pub fn b32(hex: &str) -> [u8; 32] {
    bytes(hex).try_into().unwrap()
}

/// The error, which must be of this kind and say this.
#[track_caller]
pub fn refused<T: std::fmt::Debug>(result: Result<T>, kind: ErrorKind, part: &str) -> Error {
    let err = result.expect_err(part);
    assert_eq!(err.kind(), kind, "{err}");
    assert!(err.message().contains(part), "{err} does not say {part}");
    err
}
