//! The part of the swarm's contract that a contract needs to ask something. Section 7 of
//! `docs/SWARM.md`.
#![allow(clippy::too_many_arguments, dead_code)]

use soroban_sdk::{contractclient, contracttype, Address, Bytes, BytesN, Env, Vec};

#[contractclient(name = "SwarmClient")]
pub trait Swarm {
    fn setup(env: Env) -> Rules;
    fn ask(
        env: Env,
        from: Address,
        model: BytesN<32>,
        prompt: Vec<u32>,
        words: u32,
        stop: u32,
        stake: i128,
        reward: i128,
        reply_to: Option<Address>,
    ) -> u64;
    fn answer(env: Env, question: u64, answer: Bytes);
}

/// What the swarm's `setup` returns.
#[contracttype]
pub struct Rules {
    pub token: Address,
    pub window: u32,
    pub turn: u32,
    pub bond: i128,
}
