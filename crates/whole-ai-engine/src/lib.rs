//! Runs a slice of a whole-number language model, signs the work, and catches others who got it wrong.
//!
//! The rules live in the `whole-ai` crate, one number at a time. This crate runs them in bulk, in a
//! browser or natively. `docs/SWARM.md` is the specification.

mod accuse;
mod cheat;
mod convert;
mod kernels;
mod layer;
mod model;
#[cfg(quick)]
mod quick;
mod rows;
mod sign;
mod slice;
#[cfg(target_arch = "wasm32")]
mod wasm;
#[cfg(target_arch = "wasm32")]
mod wasm_convert;

pub use accuse::{Difference, Statement, Unproven};
pub use cheat::Cheat;
pub use convert::{Conversion, Kind};
pub use model::{BadModel, Checker, Model, Section};
pub use sign::{is_signed, pay_message, Device, Session};
pub use slice::{BadInput, Input, Passed, Slice};

#[cfg(not(quick))]
use kernels::multiply;
#[cfg(quick)]
use quick::multiply;
use sha2::Digest;
use whole_ai::judge::{Hash, Sha256};

/// SHA-256 in software.
#[derive(Clone, Copy, Debug, Default)]
pub struct Hasher;

impl Sha256 for Hasher {
    fn hash(&self, parts: &[&[u8]]) -> Hash {
        let mut h = sha2::Sha256::new();
        parts.iter().for_each(|part| h.update(part));
        h.finalize().into()
    }
}

pub(crate) fn hash(parts: &[&[u8]]) -> Hash {
    Hasher.hash(parts)
}
