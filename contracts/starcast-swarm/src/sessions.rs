//! The money of the person asking, and how it reaches the devices. Section 5 of `docs/SWARM.md`.

use crate::crypto::{number, Here, QUESTION};
use crate::error::Error;
use crate::events::{Added, Burned, Paid, Refunded, Started, Stopped};
use crate::limits::DEVICES_MAX;
use crate::storage::{get, set, setup, Key};
use crate::types::Session;
use crate::{devices, money, questions};
use soroban_sdk::{Address, Bytes, BytesN, Env, Vec};
use whole_ai::judge::Hash;
use whole_ai::layout::{pay_head, pay_item};

pub fn load(env: &Env, id: u64) -> Result<Session, Error> {
    get(env, &Key::Session(id)).ok_or(Error::Unknown)
}

pub fn save(env: &Env, id: u64, session: &Session) {
    set(env, &Key::Session(id), session);
}

/// Makes sure that a session exists and that nobody asked for another model.
pub fn expect_model(env: &Env, id: u64, model: &Hash) -> Result<(), Error> {
    match load(env, id)?.model {
        Some(asked) if asked.to_array() != *model => Err(Error::OtherModel),
        _ => Ok(()),
    }
}

/// Whether what is left can go back to the buyer, so that nobody can earn it any more.
pub fn is_over(env: &Env, id: u64, session: &Session) -> bool {
    let is_past = |stopped| env.ledger().sequence() >= questions::refund_from(env, id, stopped);
    session.refund_from.is_some_and(is_past)
}

/// Takes the deposit and opens a session with a key, or a question with a model.
pub fn open(
    env: &Env,
    id: u64,
    buyer: Address,
    key: Option<BytesN<32>>,
    model: Option<BytesN<32>>,
    deposit: i128,
) -> Result<(), Error> {
    buyer.require_auth();
    if load(env, id).is_ok() {
        return Err(Error::Again);
    }
    money::receive(env, &buyer, deposit)?;
    let session = Session {
        buyer,
        key,
        model,
        left: deposit,
        refund_from: None,
    };
    save(env, id, &session);
    Ok(())
}

pub fn start(env: &Env, buyer: Address, key: BytesN<32>, deposit: i128) -> Result<u64, Error> {
    let session = number(env, (buyer.clone(), key.clone(), deposit)) & !QUESTION;
    open(env, session, buyer.clone(), Some(key), None, deposit)?;
    Started {
        session,
        buyer,
        deposit,
    }
    .publish(env);
    Ok(session)
}

pub fn add(env: &Env, id: u64, from: &Address, amount: i128) -> Result<(), Error> {
    from.require_auth();
    let mut session = load(env, id)?;
    if session.key.is_none() {
        return Err(Error::IsQuestion);
    }
    if session.refund_from.is_some() {
        return Err(Error::Stopped);
    }
    money::receive(env, from, amount)?;
    session.left += amount;
    save(env, id, &session);
    Added {
        session: id,
        amount,
    }
    .publish(env);
    Ok(())
}

/// What a session or question has paid a device so far, or burned because it was caught.
pub fn paid(env: &Env, id: u64, device: &BytesN<32>) -> i128 {
    get(env, &Key::Paid(id, device.clone())).unwrap_or(0)
}

/// Moves money of a session into the funds of a device. A caught one gets nothing, and this returns
/// what the caller has to burn.
///
/// That has to happen once for all devices. Many burns do not fit into a transaction, so a buyer
/// could fill its lists with silent devices until nobody can send them in.
pub fn credit(env: &Env, id: u64, key: BytesN<32>, amount: i128) -> i128 {
    let before = paid(env, id, &key);
    set(env, &Key::Paid(id, key.clone()), &(before + amount));
    let mut device = devices::load(env, &key);
    if device.caught {
        Burned {
            session: id,
            device: key,
            amount,
        }
        .publish(env);
        return amount;
    }
    device.funds += amount;
    devices::save(env, &key, &device);
    Paid {
        session: id,
        device: key,
        amount,
    }
    .publish(env);
    0
}

/// The bytes that the session's key signs to pay everyone in the list.
fn pay_message(env: &Env, id: u64, number: u64, totals: &Vec<(BytesN<32>, i128)>) -> Bytes {
    let Here { network, contract } = Here::new(env);
    let head = pay_head(&network, &contract, id, number, totals.len());
    let mut message = Bytes::from_array(env, &head);
    for (device, total) in totals {
        message.extend_from_array(&pay_item(&device.to_array(), total));
    }
    message
}

/// Brings every device in a signed list up to its total.
///
/// Any list the buyer ever signed counts, also an older one, and no list takes anything back. So a
/// device that is missing from a newer list is still paid with the last list that names it.
///
/// Nobody pays for wrong numbers, so a device that lied is skipped. But what a silent one is owed
/// is burned. Otherwise a buyer could save it by accusing a device that has gone offline.
pub fn pay(
    env: &Env,
    id: u64,
    number: u64,
    totals: &Vec<(BytesN<32>, i128)>,
    signature: &BytesN<64>,
) -> Result<i128, Error> {
    let mut session = load(env, id)?;
    let key = session.key.as_ref().ok_or(Error::IsQuestion)?;
    if totals.len() > DEVICES_MAX {
        return Err(Error::TooLong);
    }
    let message = pay_message(env, id, number, totals);
    env.crypto().ed25519_verify(key, &message, signature);

    let (before, mut burned) = (session.left, 0);
    for (device, total) in totals {
        let paid = paid(env, id, &device);
        if total <= paid || devices::load(env, &device).lied {
            continue;
        }
        let amount = (total - paid).min(session.left);
        if amount > 0 {
            session.left -= amount;
            burned += credit(env, id, device, amount);
        }
    }
    save(env, id, &session);
    money::burn(env, burned);
    Ok(before - session.left)
}

pub fn stop(env: &Env, id: u64) -> Result<(), Error> {
    load(env, id)?.buyer.require_auth();
    end(env, id)
}

/// Leaves the devices one `window` to get what they have earned.
pub fn end(env: &Env, id: u64) -> Result<(), Error> {
    let mut session = load(env, id)?;
    if session.refund_from.is_some() {
        return Err(Error::Stopped);
    }
    let refund_from = env.ledger().sequence() + setup(env).window;
    session.refund_from = Some(refund_from);
    save(env, id, &session);
    Stopped {
        session: id,
        refund_from,
    }
    .publish(env);
    Ok(())
}

pub fn refund(env: &Env, id: u64) -> Result<i128, Error> {
    let mut session = load(env, id)?;
    if session.refund_from.is_none() {
        return Err(Error::NotStopped);
    }
    if !is_over(env, id, &session) {
        return Err(Error::TooEarly);
    }
    if questions::must_be_paid(env, id) {
        return Err(Error::Answered);
    }
    let amount = session.left;
    if amount == 0 {
        return Err(Error::Empty);
    }
    session.left = 0;
    save(env, id, &session);
    money::send(env, &session.buyer, amount);
    Refunded {
        session: id,
        amount,
    }
    .publish(env);
    Ok(amount)
}

/// Puts a part of a lost stake into the session. A later `refund` returns it, also if there was one
/// before.
pub fn compensate(env: &Env, id: u64, amount: i128) -> Result<(), Error> {
    let mut session = load(env, id)?;
    session.left += amount;
    save(env, id, &session);
    Ok(())
}
