//! What the web page and the devices listen to. Every event is named after what happened.

use crate::types::{Finding, Loss};
use soroban_sdk::{contractevent, Address, Bytes, BytesN};

#[contractevent]
pub struct Said {
    #[topic]
    pub room: BytesN<32>,
    #[topic]
    pub to: BytesN<32>,
    pub data: Bytes,
}

#[contractevent]
pub struct Staked {
    #[topic]
    pub device: BytesN<32>,
    pub amount: i128,
}

/// A device asked for its funds.
#[contractevent]
pub struct Left {
    #[topic]
    pub device: BytesN<32>,
    pub to: Address,
    pub amount: i128,
    pub from: u32,
}

/// A device got what it asked for.
#[contractevent]
pub struct Taken {
    #[topic]
    pub device: BytesN<32>,
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Started {
    #[topic]
    pub session: u64,
    #[topic]
    pub buyer: Address,
    pub deposit: i128,
}

#[contractevent]
pub struct Added {
    #[topic]
    pub session: u64,
    pub amount: i128,
}

/// A session or question paid a device.
#[contractevent]
pub struct Paid {
    #[topic]
    pub session: u64,
    #[topic]
    pub device: BytesN<32>,
    pub amount: i128,
}

/// A session or question owed this to a device that had been caught.
#[contractevent]
pub struct Burned {
    #[topic]
    pub session: u64,
    #[topic]
    pub device: BytesN<32>,
    pub amount: i128,
}

#[contractevent]
pub struct Stopped {
    #[topic]
    pub session: u64,
    pub refund_from: u32,
}

#[contractevent]
pub struct Refunded {
    #[topic]
    pub session: u64,
    pub amount: i128,
}

/// Somebody had a number worked out. Nothing else happened.
#[contractevent(data_format = "single-value")]
pub struct Checked {
    #[topic]
    pub session: u64,
    #[topic]
    pub device: BytesN<32>,
    pub finding: Finding,
}

/// A device lost everything, because the device `by` noticed a wrong number. Without `by` and
/// `finding`, it stayed silent in a dispute.
#[contractevent]
pub struct Caught {
    #[topic]
    pub session: u64,
    #[topic]
    pub device: BytesN<32>,
    pub by: Option<BytesN<32>>,
    pub loss: Loss,
    pub finding: Option<Finding>,
}

#[contractevent]
pub struct Accused {
    #[topic]
    pub dispute: u64,
    #[topic]
    pub device: BytesN<32>,
    pub session: u64,
    pub position: u32,
    pub deadline: u32,
}

/// The lists or the row were shown, and it is the accuser's turn.
#[contractevent]
pub struct Shown {
    #[topic]
    pub dispute: u64,
    #[topic]
    pub device: BytesN<32>,
    pub deadline: u32,
}

/// The accuser wants to see the row behind an entry.
#[contractevent]
pub struct Pointed {
    #[topic]
    pub dispute: u64,
    #[topic]
    pub device: BytesN<32>,
    pub layer: u32,
    pub place: u32,
    pub deadline: u32,
}

/// A dispute is over. The bond went back, unless the accuser gave up.
#[contractevent]
pub struct Closed {
    #[topic]
    pub dispute: u64,
    #[topic]
    pub device: BytesN<32>,
    pub gave_up: bool,
}

#[contractevent]
pub struct Asked {
    #[topic]
    pub question: u64,
    #[topic]
    pub model: BytesN<32>,
    pub from: Address,
    pub reward: i128,
}

#[contractevent]
pub struct Answered {
    #[topic]
    pub question: u64,
    pub final_from: u32,
}

/// The devices behind an answer were paid.
#[contractevent]
pub struct Settled {
    #[topic]
    pub question: u64,
    pub reward: i128,
}

/// The contract that asked was called with the answer, and either took it or failed.
#[contractevent]
pub struct Told {
    #[topic]
    pub question: u64,
    pub to: Address,
    pub taken: bool,
}
