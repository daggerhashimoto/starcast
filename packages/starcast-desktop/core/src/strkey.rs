//! Stellar's text form of a key or an address: a version byte, 32 bytes and a checksum in base32.

use data_encoding::BASE32_NOPAD;
use zeroize::Zeroizing;

const ACCOUNT: u8 = 6 << 3;
const CONTRACT: u8 = 2 << 3;
const SECRET_SEED: u8 = 18 << 3;

const RAW_LEN: usize = 35;
const TEXT_LEN: usize = 56;

fn encode(version: u8, payload: &[u8; 32]) -> String {
    let mut raw = Vec::with_capacity(RAW_LEN);
    raw.push(version);
    raw.extend_from_slice(payload);
    raw.extend_from_slice(&checksum(&raw).to_le_bytes());
    BASE32_NOPAD.encode(&raw)
}

/// Every buffer that may hold a secret is wiped. 56 characters are exactly 35 bytes, so that no two
/// texts mean the same bytes.
fn decode(version: u8, text: &str) -> Option<Zeroizing<[u8; 32]>> {
    if text.len() != TEXT_LEN {
        return None;
    }
    let mut raw = Zeroizing::new([0; RAW_LEN]);
    BASE32_NOPAD.decode_mut(text.as_bytes(), raw.as_mut_slice()).ok()?;
    let (body, sum) = raw.split_last_chunk::<2>()?;
    let (found, payload) = body.split_first()?;
    if *found != version || checksum(body) != u16::from_le_bytes(*sum) {
        return None;
    }
    let mut out = Zeroizing::new([0; 32]);
    out.copy_from_slice(payload);
    Some(out)
}

/// CRC16-XModem.
fn checksum(bytes: &[u8]) -> u16 {
    bytes.iter().fold(0, |crc, byte| {
        (0..8).fold(crc ^ (u16::from(*byte) << 8), |crc: u16, _| {
            let shifted = crc << 1;
            if crc & 0x8000 == 0 { shifted } else { shifted ^ 0x1021 }
        })
    })
}

pub(crate) fn encode_account(key: &[u8; 32]) -> String {
    encode(ACCOUNT, key)
}

pub(crate) fn decode_account(text: &str) -> Option<[u8; 32]> {
    decode(ACCOUNT, text).map(|key| *key)
}

pub(crate) fn encode_contract(id: &[u8; 32]) -> String {
    encode(CONTRACT, id)
}

pub(crate) fn decode_contract(text: &str) -> Option<[u8; 32]> {
    decode(CONTRACT, text).map(|id| *id)
}

pub(crate) fn decode_secret_seed(text: &str) -> Option<Zeroizing<[u8; 32]>> {
    decode(SECRET_SEED, text)
}
