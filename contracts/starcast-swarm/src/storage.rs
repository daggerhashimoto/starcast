//! Reads and writes the ledger, and keeps what matters alive.

use crate::types::Setup;
use soroban_sdk::{contracttype, Bytes, BytesN, Env, IntoVal, TryFromVal, Val, Vec};

/// Ledgers that a record is kept for after it was written, about 30 days. A record that is not
/// touched for longer is archived, not lost: whoever needs it can restore it.
const KEEP: u32 = 518_400;
/// Nothing is extended before it has lost a day.
const DAY: u32 = 17_280;

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Setup,
    Device(BytesN<32>),
    Session(u64),
    /// What a session has paid a device.
    Paid(u64, BytesN<32>),
    Question(u64),
    Answer(u64),
    Dispute(u64),
    /// What was shown in a dispute: 0 for the lists, 1 for the row.
    Shown(u64, u32),
    /// What the device behind a part of an answer signed.
    Signed(u64, u32),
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
/// the code is large. So only those who pay something in do it, and never a device that is accused.
pub fn stay_alive(env: &Env) {
    let instance = env.storage().instance();
    instance.extend_ttl_with_limits(KEEP, DAY, DAY);
}

pub fn get<T: TryFromVal<Env, Val>>(env: &Env, key: &Key) -> Option<T> {
    env.storage().persistent().get(key)
}

pub fn set<T: IntoVal<Env, Val>>(env: &Env, key: &Key, value: &T) {
    let persistent = env.storage().persistent();
    persistent.set(key, value);
    persistent.extend_ttl(key, KEEP - DAY, KEEP);
}

pub fn remove(env: &Env, key: &Key) {
    env.storage().persistent().remove(key);
}

/// Stores bytes that are only needed for a while. `keep` says for how long.
pub fn set_for_now(env: &Env, key: &Key, bytes: &Bytes) {
    env.storage().temporary().set(key, bytes);
}

/// Keeps bytes for so many more ledgers, if there are any.
pub fn keep(env: &Env, key: &Key, ledgers: u32) {
    let temporary = env.storage().temporary();
    let ledgers = ledgers.min(env.storage().max_ttl());
    if temporary.has(key) {
        temporary.extend_ttl(key, ledgers, ledgers);
    }
}

pub fn forget(env: &Env, key: &Key) {
    env.storage().temporary().remove(key);
}

pub fn signed(env: &Env, question: u64, part: u32) -> Option<Bytes> {
    let key = Key::Signed(question, part);
    env.storage().temporary().get(&key)
}

/// What was shown so far: the lists, then the row.
pub fn shown(env: &Env, dispute: u64) -> Vec<Bytes> {
    let parts = (0..2).map_while(|part| {
        let key = Key::Shown(dispute, part);
        env.storage().temporary().get(&key)
    });
    let mut all = Vec::new(env);
    all.extend(parts);
    all
}
