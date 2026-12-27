//! The `S...` form of a Stellar secret key. Its checksum tells a damaged key from a good one.

use zeroize::Zeroizing;

pub const LEN: usize = 56;
const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const VERSION: u8 = 18 << 3;
/// The version, the seed and the checksum.
const RAW_LEN: usize = 35;

pub type Seed = Zeroizing<[u8; 32]>;
/// ASCII.
pub type Secret = Zeroizing<[u8; LEN]>;

pub fn encode(seed: &Seed) -> Secret {
    let mut raw = Zeroizing::new([0; RAW_LEN]);
    raw[0] = VERSION;
    raw[1..33].copy_from_slice(&**seed);
    let checksum = crc16(&raw[..33]).to_le_bytes();
    raw[33..].copy_from_slice(&checksum);
    let mut text = Zeroizing::new([0; LEN]);
    for (bytes, letters) in raw.as_chunks::<5>().0.iter().zip(text.as_chunks_mut::<8>().0) {
        let mut bits = bytes.iter().fold(0u64, |bits, byte| bits << 8 | u64::from(*byte));
        for letter in letters.iter_mut().rev() {
            *letter = ALPHABET[(bits & 31) as usize];
            bits >>= 5;
        }
    }
    text
}

pub fn decode(text: &[u8]) -> Option<Seed> {
    if text.len() != LEN {
        return None;
    }
    let mut raw = Zeroizing::new([0; RAW_LEN]);
    for (letters, bytes) in text.as_chunks::<8>().0.iter().zip(raw.as_chunks_mut::<5>().0) {
        let mut bits = 0u64;
        for letter in letters {
            bits = bits << 5 | ALPHABET.iter().position(|known| known == letter)? as u64;
        }
        bytes.copy_from_slice(&bits.to_be_bytes()[3..]);
    }
    if raw[0] != VERSION || crc16(&raw[..33]).to_le_bytes() != raw[33..] {
        return None;
    }
    let mut seed = Zeroizing::new([0; 32]);
    seed.copy_from_slice(&raw[1..33]);
    Some(seed)
}

/// CRC-16/XMODEM.
fn crc16(bytes: &[u8]) -> u16 {
    bytes.iter().fold(0, |crc, byte| {
        (0..8).fold(crc ^ u16::from(*byte) << 8, |crc, _| {
            if crc & 0x8000 == 0 { crc << 1 } else { crc << 1 ^ 0x1021 }
        })
    })
}

#[cfg(test)]
mod tests {
    use aws_lc_rs::digest::{SHA256, digest};

    use super::*;

    /// The public seed of `v2_wire_vectors.json`.
    fn seed() -> Seed {
        Zeroizing::new([0x22; 32])
    }

    #[test]
    fn writes_and_reads_what_the_stellar_sdk_does() {
        let secret = encode(&seed());
        // What the SDK writes, as a hash, since no secret key belongs into the repository, not even this one.
        let hash = digest(&SHA256, &secret[..]);
        let expected = "a4f95fe248f4c46c19ee4e6ad58e47c41269f46c344d101df15cda2c30431acf";
        assert_eq!(crate::keys::hex(hash), expected);
        assert_eq!(decode(&secret[..]), Some(seed()));
        let mixed: Seed = Zeroizing::new(std::array::from_fn(|i| (i * 37 + 200) as u8));
        assert_eq!(decode(&encode(&mixed)[..]), Some(mixed));
    }

    #[test]
    fn refuses_a_damaged_key() {
        let secret = &encode(&seed())[..];
        for at in 0..LEN {
            let mut damaged = secret.to_vec();
            damaged[at] = if damaged[at] == b'A' { b'B' } else { b'A' };
            assert_eq!(decode(&damaged), None, "at {at}");
        }
        let public = b"GCQJVJPUPJTVTABP7FK7RXBNFIKKLSM5EO7JP6DECJ77SOBUKWSPB64N";
        for other in [
            &secret[1..],
            b"",
            &[secret, b"A"].concat(),
            &secret.to_ascii_lowercase(),
            public,
        ] {
            assert_eq!(decode(other), None);
        }
    }
}
