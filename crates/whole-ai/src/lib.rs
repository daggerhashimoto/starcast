#![no_std]
#![forbid(unsafe_code)]

//! A language model that uses whole numbers only.
//!
//! Every computer gets exactly the same result, bit for bit: a phone, a laptop and a Stellar
//! contract. This crate holds the rules for a single number. The engine (`whole-ai-engine`) runs
//! them in bulk, and the contract (`starcast-swarm`) runs them once to settle a dispute, so the two
//! cannot disagree. `docs/SWARM.md` is the specification.

pub mod judge;
pub mod layout;
pub mod math;

pub use judge::{examine, judge, Fault, Reject, Verdict};
pub use layout::{Config, Entry, Matrix};
pub use math::{Norm, Scale, Weigh};
