#![allow(dead_code)]

use starcast_core::bytes::sha256;
use starcast_core::keys::Ed25519Signer;
use starcast_core::manifest::tunnel_id_for;
use starcast_core::metering::{Pricing, TokenRates, Usage};
use starcast_core::wire::WireDomain;
use starcast_core::{Error, ErrorKind, Json, JsonObject, Result};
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

pub fn manifest() -> JsonObject {
    let seller = signer(0x33).public_key();
    let offering = json(
        r#"{"service_id":"deepseek/deepseek-v4.1-flash","aliases":["deepseek-v4.1-flash"],
        "protocols":["openai-chat","anthropic-messages"],"modality":"text","verification_tier":"community",
        "context_length":262144,"max_output_tokens":16384,
        "pricing_nusd":{"input":80,"cache_read":5,"cache_write":100,"output":320,"long_context_threshold":0},
        "hardware_hint":{"gpu":"RTX PRO 6000","vram_gb":96,"quantization":"fp8"},"tee_attestation_url":null}"#,
    );
    JsonObject::new()
        .with("manifest_version", 2_u32)
        .with("seller_address", seller.stellar_address())
        .with("seller_ed25519_pk", seller)
        .with("settlement_chains", Json::Array(vec!["stellar-testnet".into()]))
        .with("endpoint_mode", "tunnel")
        .with("tunnel_id", tunnel_id_for(&seller))
        .with("endpoint_url", Json::Null)
        .with("offerings", Json::Array(vec![offering]))
        .with("issued_at_unix", NOW)
        .with("ttl_sec", 300_u32)
}

/// Signs whatever is in there, as a seller with its own software could.
pub fn sign_raw(raw: &JsonObject, key: &Ed25519Signer) -> Json {
    let canonical = Json::from(raw.clone()).canonical().unwrap();
    let digest = sha256(&[canonical.as_bytes()]);
    let signature = key.sign(&[b"STARCAST_V2_MAN1".as_slice(), &digest].concat()).unwrap();
    raw.clone().with("sig", signature).into()
}
