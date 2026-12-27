//! What the wallet's key may sign. The page asks, and a page can be wrong, or worse. So a signature is
//! good on Testnet only, and a payment message only for our own contract.

/// Where a signature is good.
pub struct Domain {
    /// SHA-256 of the network's passphrase.
    pub network: [u8; 32],
    /// The hash in the address of `starcast-channels`.
    pub channels: [u8; 32],
}

/// Tests compare both with what the website uses.
pub const TESTNET: Domain = Domain {
    network: [
        0xce, 0xe0, 0x30, 0x2d, 0x59, 0x84, 0x4d, 0x32, 0xbd, 0xca, 0x91, 0x5c, 0x82, 0x03, 0xdd, 0x44, 0xb3, 0x3f,
        0xbb, 0x7e, 0xdc, 0x19, 0x05, 0x1e, 0xa3, 0x7a, 0xbe, 0xdf, 0x28, 0xec, 0xd4, 0x72,
    ],
    channels: [
        0xdd, 0x92, 0x42, 0x6f, 0x69, 0x2a, 0x77, 0xf2, 0x53, 0xae, 0x2e, 0x7a, 0x11, 0xbf, 0x56, 0xad, 0x16, 0xcb,
        0xf4, 0x81, 0x53, 0xe4, 0x69, 0xc8, 0xae, 0x23, 0xc7, 0xfc, 0x62, 0x50, 0xcd, 0x15,
    ],
};

/// The messages that take money out of the balance, and how long each of them is. The network's ID and
/// the contract follow the name.
const PAYMENTS: [(&[u8; 16], usize); 3] = [
    (b"STARCAST_V2_RSV1", 208),
    (b"STARCAST_V2_TOP1", 164),
    (b"STARCAST_V2_SPD1", 200),
];
/// Says who asks for a reply. The name, then the hash of the request.
const REQUEST: (&[u8; 16], usize) = (b"STARCAST_V2_REQ1", 48);

/// `ENVELOPE_TYPE_TX`. Other types are fee bumps, contract IDs and authorizations for others to use.
const TRANSACTION: [u8; 4] = [0, 0, 0, 2];
/// The network takes no transaction that is longer.
const MAX_TRANSACTION_BYTES: usize = 132 * 1024;

pub fn check_message(message: &[u8], domain: &Domain) -> Result<(), &'static str> {
    let is = |(name, len): (&[u8; 16], usize)| message.len() == len && message.starts_with(name);
    if is(REQUEST) {
        return Ok(());
    }
    if !PAYMENTS.into_iter().any(is) {
        return Err("This is not a message that Starcast signs");
    }
    if message[16..48] != domain.network {
        return Err("This payment is not for Testnet");
    }
    if message[48..80] != domain.channels {
        return Err("This payment is for another contract");
    }
    Ok(())
}

/// `base` is what the hash of a transaction is made from.
pub fn check_transaction(base: &[u8], domain: &Domain) -> Result<(), &'static str> {
    let Some(rest) = base.strip_prefix(&domain.network) else {
        return Err("This transaction is not for Testnet");
    };
    match rest.strip_prefix(&TRANSACTION) {
        Some(transaction) if !transaction.is_empty() && transaction.len() <= MAX_TRANSACTION_BYTES => Ok(()),
        _ => Err("This is not a transaction"),
    }
}
