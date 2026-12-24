//! What devices and the person asking sign. Sections 4 and 5 of `docs/SWARM.md`.

use crate::slice::Slice;
use ed25519_dalek::{Signer, SigningKey, VerifyingKey};
use whole_ai::judge::Hash;
use whole_ai::layout::{pay_head, pay_item, Work};

/// Where a statement counts: the network, the contract and the session.
#[derive(Clone, Copy, Debug)]
pub struct Session {
    pub network: Hash,
    pub contract: Hash,
    pub id: u64,
}

/// The key of a device.
pub struct Device(SigningKey);

impl Device {
    pub fn new(seed: &[u8; 32]) -> Self {
        Self(SigningKey::from_bytes(seed))
    }

    pub fn key(&self) -> Hash {
        self.0.verifying_key().to_bytes()
    }

    pub fn sign(&self, message: &[u8]) -> [u8; 64] {
        self.0.sign(message).to_bytes()
    }

    /// Signs all positions of a slice up to `position`. The device answers for them until the ledger `until`.
    pub fn sign_work(
        &self,
        slice: &Slice,
        session: &Session,
        position: u32,
        until: u32,
    ) -> Option<[u8; 64]> {
        let work = Work {
            network: &session.network,
            contract: &session.contract,
            session: session.id,
            model: &slice.model.id,
            lo: slice.lo,
            hi: slice.hi,
            t: position,
            until,
            chain: &slice.chain(position + 1, &self.key())?,
        };
        Some(self.sign(&work.message()))
    }
}

pub fn is_signed(key: &Hash, message: &[u8], signature: &[u8; 64]) -> bool {
    VerifyingKey::from_bytes(key)
        .is_ok_and(|key| key.verify_strict(message, &signature.into()).is_ok())
}

/// The list that pays every device with one signature.
pub fn pay_message(session: &Session, number: u64, totals: &[(Hash, i128)]) -> Vec<u8> {
    let mut out = pay_head(
        &session.network,
        &session.contract,
        session.id,
        number,
        totals.len() as u32,
    )
    .to_vec();
    totals
        .iter()
        .for_each(|(device, total)| out.extend(pay_item(device, *total)));
    out
}
