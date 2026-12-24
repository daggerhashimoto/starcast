//! Hashes and signatures. The network computes them, which costs far less than doing it in here.

use soroban_sdk::{xdr::ToXdr, Bytes, BytesN, Env};
use whole_ai::judge::{Hash, Sha256};

pub struct Hasher<'a>(pub &'a Env);

impl Sha256 for Hasher<'_> {
    fn hash(&self, parts: &[&[u8]]) -> Hash {
        let mut all = Bytes::new(self.0);
        parts.iter().for_each(|part| all.extend_from_slice(part));
        self.0.crypto().sha256(&all).to_array()
    }
}

/// Only the numbers of questions have this bit, so they never meet those of other sessions.
pub const QUESTION: u64 = 1 << 63;

/// The number of a question, a session or a dispute. It follows from the arguments of the call that
/// makes it.
///
/// If they were counted, everybody would need the same next number. But a transaction may only change
/// what it has named before, so all but the first would fail. Then a liar could keep others from
/// accusing it, by accusing somebody right before each of them.
pub fn number(env: &Env, arguments: impl ToXdr) -> u64 {
    let hash = env.crypto().sha256(&arguments.to_xdr(env)).to_array();
    let [a, b, c, d, e, f, g, h, ..] = hash;
    u64::from_be_bytes([a, b, c, d, e, f, g, h])
}

/// Where a signature counts: on this network and for this contract.
pub struct Here {
    pub network: Hash,
    pub contract: Hash,
}

impl Here {
    pub fn new(env: &Env) -> Self {
        // In XDR, 8 bytes in front of the contract's id say what kind of address it is.
        let address = env.current_contract_address().to_xdr(env);
        let mut contract = [0; 32];
        address.slice(8..).copy_into_slice(&mut contract);
        Self {
            network: env.ledger().network_id().to_array(),
            contract,
        }
    }
}

/// Stops the call if the key did not sign the message.
pub fn verify(env: &Env, key: &Hash, message: &[u8], signature: &[u8; 64]) {
    env.crypto().ed25519_verify(
        &BytesN::from_array(env, key),
        &Bytes::from_slice(env, message),
        &BytesN::from_array(env, signature),
    );
}
