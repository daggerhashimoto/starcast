//! What the web page listens to. Every event is named after what happened.

use soroban_sdk::{contractevent, Address, BytesN};

#[contractevent]
pub struct Opened {
    #[topic]
    pub dare: u64,
    #[topic]
    pub model: BytesN<32>,
    pub owner: Address,
    pub prize: i128,
}

/// Somebody added to the prize. This is what it is now.
#[contractevent]
pub struct Raised {
    #[topic]
    pub dare: u64,
    pub prize: i128,
}

#[contractevent]
pub struct Noted {
    #[topic]
    pub dare: u64,
    pub note: u32,
    /// The last ledger at which its text counts.
    pub until: u32,
}

/// A player showed the text behind a note. The swarm has it as the question.
#[contractevent]
pub struct Claimed {
    #[topic]
    pub dare: u64,
    #[topic]
    pub question: u64,
    pub note: u32,
    pub player: Address,
}

/// The swarm told what the AI said.
#[contractevent]
pub struct Heard {
    #[topic]
    pub dare: u64,
    #[topic]
    pub question: u64,
    pub note: u32,
    pub right: bool,
}

#[contractevent]
pub struct Closing {
    #[topic]
    pub dare: u64,
    pub ends: u32,
}

/// The prize is gone. Without a `note` that won, it went back to the owner.
#[contractevent]
pub struct Ended {
    #[topic]
    pub dare: u64,
    #[topic]
    pub to: Address,
    pub prize: i128,
    pub note: Option<u32>,
}
