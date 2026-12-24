//! The funds of the devices, which are also their stake. Section 5 of `docs/SWARM.md`.

use crate::crypto::Here;
use crate::error::Error;
use crate::events::{Caught, Left, Staked, Taken};
use crate::storage::{get, set, setup, Key};
use crate::types::{Device, Finding, Loss};
use crate::{money, sessions};
use soroban_sdk::{xdr::ToXdr, Address, Bytes, BytesN, Env, Vec};

const LEAVE_TAG: &[u8; 16] = b"starcast-swarm-w";

/// A device that nobody has heard of has nothing.
pub fn load(env: &Env, key: &BytesN<32>) -> Device {
    let mut device = get(env, &Key::Device(key.clone())).unwrap_or(Device {
        funds: 0,
        leaving: 0,
        leaving_to: None,
        leaving_from: 0,
        leaves: 0,
        disputes: 0,
        bound_until: 0,
        behind: 0,
        behind_since: 0,
        caught: false,
        caught_at: 0,
        lied: false,
    });
    if env.ledger().sequence() > device.bound_until {
        device.behind = 0;
    }
    device
}

pub fn save(env: &Env, key: &BytesN<32>, device: &Device) {
    set(env, &Key::Device(key.clone()), device);
}

/// Keeps the funds of a device in here up to a ledger.
pub fn bind(env: &Env, key: &BytesN<32>, until: u32) {
    let mut device = load(env, key);
    device.bound_until = device.bound_until.max(until);
    save(env, key, &device);
}

/// Puts a stake of a device behind an answer up to a ledger.
///
/// Every answer needs one of its own. Otherwise a device could risk a single one for wrong answers to
/// many contracts at once, each of which acts on what it hears.
pub fn stand_behind(env: &Env, key: &BytesN<32>, stake: i128, until: u32) -> Result<(), Error> {
    let mut device = load(env, key);
    if device.behind == 0 {
        device.behind_since = env.ledger().sequence();
    }
    device.behind = device.behind.saturating_add(stake);
    if device.funds < device.behind {
        return Err(Error::LowStake);
    }
    device.bound_until = device.bound_until.max(until);
    save(env, key, &device);
    Ok(())
}

/// Frees the stake of a device behind an answer that was brought at the ledger `posted`, unless that
/// has happened by itself.
pub fn step_back(env: &Env, key: &BytesN<32>, stake: i128, posted: u32) {
    let mut device = load(env, key);
    if device.behind > 0 && posted >= device.behind_since {
        device.behind -= stake;
        save(env, key, &device);
    }
}

pub fn stake(env: &Env, from: &Address, stakes: &Vec<(BytesN<32>, i128)>) -> Result<(), Error> {
    let mut sum = 0i128;
    for (_, amount) in stakes {
        if amount <= 0 {
            return Err(Error::BadAmount);
        }
        sum = sum.checked_add(amount).ok_or(Error::BadAmount)?;
    }
    money::receive(env, from, sum)?;
    for (key, amount) in stakes {
        let mut device = load(env, &key);
        if device.caught {
            return Err(Error::Caught);
        }
        device.funds += amount;
        save(env, &key, &device);
        Staked {
            device: key,
            amount,
        }
        .publish(env);
    }
    Ok(())
}

/// The bytes a device signs to get its funds.
fn leave_message(env: &Env, number: u64, to: &Address) -> Bytes {
    let here = Here::new(env);
    let to = env.crypto().sha256(&to.to_xdr(env)).to_array();
    let mut message = Bytes::from_array(env, LEAVE_TAG);
    message.extend_from_array(&here.network);
    message.extend_from_array(&here.contract);
    message.extend_from_array(&number.to_le_bytes());
    message.extend_from_array(&to);
    message
}

pub fn leave(
    env: &Env,
    key: &BytesN<32>,
    to: Address,
    signature: &BytesN<64>,
) -> Result<(), Error> {
    let mut device = load(env, key);
    if device.caught {
        return Err(Error::Caught);
    }
    if device.funds == 0 {
        return Err(Error::Empty);
    }
    let message = leave_message(env, device.leaves, &to);
    env.crypto().ed25519_verify(key, &message, signature);

    // Only what is there now. What the device earns later has to wait for its own `window`.
    device.leaving = device.funds;
    device.leaving_to = Some(to.clone());
    device.leaving_from = env.ledger().sequence() + setup(env).window;
    device.leaves += 1;
    save(env, key, &device);
    Left {
        device: key.clone(),
        to,
        amount: device.leaving,
        from: device.leaving_from,
    }
    .publish(env);
    Ok(())
}

pub fn take(env: &Env, key: &BytesN<32>) -> Result<i128, Error> {
    let mut device = load(env, key);
    let to = device.leaving_to.take().ok_or(Error::NotLeaving)?;
    let now = env.ledger().sequence();
    if now < device.leaving_from {
        return Err(Error::TooEarly);
    }
    if device.disputes > 0 || now <= device.bound_until {
        return Err(Error::Bound);
    }
    let amount = device.leaving;
    device.funds -= amount;
    device.leaving = 0;
    save(env, key, &device);
    money::send(env, &to, amount);
    Taken {
        device: key.clone(),
        to,
        amount,
    }
    .publish(env);
    Ok(amount)
}

/// Takes everything from a device that broke the rules, once and for all. The proof is the device
/// that noticed, and what it found. Without one, the device was silent.
pub fn punish(
    env: &Env,
    session: u64,
    key: BytesN<32>,
    proof: Option<(BytesN<32>, Finding)>,
) -> Result<Loss, Error> {
    let mut device = load(env, &key);
    if device.caught {
        return Err(Error::Caught);
    }
    let (by, finding) = proof.unzip();
    let loss = if by.is_some() {
        Loss::for_lying(device.funds)
    } else {
        Loss::for_silence(device.funds)
    };
    device.funds = 0;
    device.leaving = 0;
    device.leaving_to = None;
    device.caught = true;
    device.caught_at = env.ledger().sequence();
    device.lied = by.is_some();
    save(env, &key, &device);
    if let Some(by) = &by {
        let mut finder = load(env, by);
        finder.funds += loss.finder;
        save(env, by, &finder);
        sessions::compensate(env, session, loss.buyer)?;
    }
    money::burn(env, loss.burned);
    Caught {
        session,
        device: key,
        by,
        loss: loss.clone(),
        finding,
    }
    .publish(env);
    Ok(loss)
}
