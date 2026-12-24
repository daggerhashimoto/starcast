//! Reads and writes the ledger, and keeps what matters alive.

use crate::types::Setup;
use soroban_sdk::{contracttype, Env, IntoVal, TryFromVal, Val};

/// Ledgers that a record is kept for after it was written, about 30 days. A record that is not
/// touched for longer is archived, not lost: whoever needs it can restore it.
const KEEP: u32 = 518_400;
/// Nothing is extended before it has lost a day.
const DAY: u32 = 17_280;

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Setup,
    /// Number of dares so far.
    Dares,
    Dare(u64),
    State(u64),
    Note(u64, u32),
    /// The dare and the note that a question was asked for.
    Question(u64),
}

/// Whoever creates the contract also pays for its first days.
pub fn set_up(env: &Env, setup: &Setup) {
    let instance = env.storage().instance();
    instance.set(&Key::Setup, setup);
    instance.extend_ttl(KEEP, KEEP);
}

pub fn setup(env: &Env) -> Setup {
    let setup = env.storage().instance().get(&Key::Setup);
    setup.expect("the constructor stored the setup")
}

/// Keeps the contract and its code for one more day, if a day has passed. That is expensive, because
/// the code is large. So only those who pay something in do it, once in each call.
pub fn stay_alive(env: &Env) {
    let instance = env.storage().instance();
    instance.extend_ttl_with_limits(KEEP, DAY, DAY);
}

pub fn count(env: &Env, counter: &Key) -> u64 {
    env.storage().instance().get(counter).unwrap_or(0)
}

/// Counts one more and returns its number, starting at 1.
pub fn next(env: &Env, counter: &Key) -> u64 {
    let number = count(env, counter) + 1;
    env.storage().instance().set(counter, &number);
    number
}

pub fn get<T: TryFromVal<Env, Val>>(env: &Env, key: &Key) -> Option<T> {
    env.storage().persistent().get(key)
}

pub fn set<T: IntoVal<Env, Val>>(env: &Env, key: &Key, value: &T) {
    let persistent = env.storage().persistent();
    persistent.set(key, value);
    persistent.extend_ttl(key, KEEP - DAY, KEEP);
}
