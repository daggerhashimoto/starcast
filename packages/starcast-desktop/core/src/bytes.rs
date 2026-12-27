//! Hex, base64 and hashing, shared by every signed format.

use aws_lc_rs::digest::{Context, SHA256};
use data_encoding::{BASE64, BASE64URL_NOPAD, HEXLOWER, HEXLOWER_PERMISSIVE};

/// Amounts are `i128` in the contracts and never negative.
pub const MAX_I128: u128 = i128::MAX as u128;

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    HEXLOWER.encode(bytes)
}

pub(crate) fn is_lower_hex(text: &str) -> bool {
    text.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Upper or lower case, but exactly `N` bytes.
pub fn hex_to_bytes<const N: usize>(hex: &str) -> Option<[u8; N]> {
    let bytes = HEXLOWER_PERMISSIVE.decode(hex.as_bytes()).ok()?;
    bytes.try_into().ok()
}

pub fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut hash = Context::new(&SHA256);
    for part in parts {
        hash.update(part);
    }
    digest_bytes(hash)
}

pub(crate) fn digest_bytes(hash: Context) -> [u8; 32] {
    let mut out = [0; 32];
    out.copy_from_slice(hash.finish().as_ref());
    out
}

pub fn sha256_hex(parts: &[&[u8]]) -> String {
    bytes_to_hex(&sha256(parts))
}

pub(crate) fn to_base64(bytes: &[u8]) -> String {
    BASE64.encode(bytes)
}

/// Only the one way to write these bytes, with its padding.
pub(crate) fn from_base64(text: &str) -> Option<Vec<u8>> {
    // The library would also read several padded pieces in a row.
    if text.trim_end_matches('=').contains('=') {
        return None;
    }
    BASE64.decode(text.as_bytes()).ok()
}

pub(crate) fn to_base64url(bytes: &[u8]) -> String {
    BASE64URL_NOPAD.encode(bytes)
}

/// As Node reads it: bits at the end that belong to no byte are ignored. `text` must hold nothing
/// but the 64 characters.
pub(crate) fn from_base64url_loose(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut bits: u32 = 0;
    let mut count: u32 = 0;
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte.wrapping_sub(b'A'),
            b'a'..=b'z' => byte.wrapping_sub(b'a').wrapping_add(26),
            b'0'..=b'9' => byte.wrapping_sub(b'0').wrapping_add(52),
            b'-' => 62,
            _ => 63,
        };
        bits = (bits << 6) | u32::from(value);
        count = count.saturating_add(6);
        if count >= 8 {
            count = count.saturating_sub(8);
            let [.., whole] = bits.checked_shr(count).unwrap_or(0).to_be_bytes();
            bytes.push(whole);
        }
    }
    bytes
}
