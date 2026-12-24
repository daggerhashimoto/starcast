//! Makes a silent device show its work. Section 6 of `docs/SWARM.md`.

use crate::crypto::{number, verify, Hasher, Here};
use crate::error::Error;
use crate::events::{Accused, Closed, Pointed, Shown};
use crate::limits::{can_show, CLAIM, LISTS};
use crate::storage::{forget, get, keep, remove, set, set_for_now, setup, shown, Key};
use crate::types::{Dispute, Loss, Step};
use crate::{devices, money, questions, sessions};
use soroban_sdk::{Address, Bytes, BytesN, Env};
use whole_ai::judge::{entry_hash, is_opening, read_claim, read_model, Claim, Reader, Sha256};
use whole_ai::Config;

pub fn load(env: &Env, id: u64) -> Result<Dispute, Error> {
    get(env, &Key::Dispute(id)).ok_or(Error::Unknown)
}

/// Reads a statement and makes sure that its device signed it and still has to explain it.
fn read_statement<'a>(env: &Env, bytes: &'a [u8]) -> Result<(Claim<'a>, Config), Error> {
    let (h, mut r) = (Hasher(env), Reader::new(bytes));
    let claim = read_claim(&h, &mut r)?;
    let (c, _, model) = read_model(&h, &mut r)?;
    let hashes = claim.t - claim.position + c.sections();
    let length = CLAIM + Config::BYTES as u32 + 32 * hashes;
    if bytes.len() != length as usize || claim.hi > c.layers || claim.t >= c.positions {
        return Err(Error::Malformed);
    }
    if !can_show(&c, claim.hi - claim.lo, claim.position) {
        return Err(Error::TooLong);
    }
    if env.ledger().sequence() > claim.until {
        return Err(Error::TooLate);
    }
    sessions::expect_model(env, claim.session, &model)?;
    let Here { network, contract } = Here::new(env);
    let message = claim.message(&network, &contract, &model);
    verify(env, claim.device, &message, claim.signature);
    Ok((claim, c))
}

/// Goes on to the next step and returns its deadline.
///
/// Everybody has one `turn` for each dispute that is open against the device. So a device that can
/// explain one thing per `turn`, always the most urgent, is never late, however many people accuse
/// it at once.
///
/// No step is shorter than the one before. Otherwise a device could accuse itself many times to get
/// hours for the dispute that matters, close its own ones, and then leave the accuser one `turn`.
fn go_on(env: &Env, id: u64, dispute: &mut Dispute, step: Step) -> u32 {
    let open = devices::load(env, &dispute.device).disputes;
    dispute.step = step;
    dispute.time = dispute.time.max(setup(env).turn * open);
    dispute.deadline = env.ledger().sequence() + dispute.time;
    set(env, &Key::Dispute(id), dispute);
    // After a missed deadline there is as much time again for somebody to call `late`.
    let end = dispute.deadline + dispute.time;
    devices::bind(env, &dispute.device, end);
    for part in [0, 1] {
        keep(env, &Key::Shown(id, part), 2 * dispute.time);
    }
    questions::wait_for(env, dispute, end);
    dispute.deadline
}

pub fn accuse(env: &Env, by: Address, claim: &Bytes) -> Result<u64, Error> {
    by.require_auth();
    let id = number(env, (by.clone(), claim.clone()));
    if load(env, id).is_ok() {
        return Err(Error::Again);
    }
    let bytes = claim.to_alloc_vec();
    let (claim, c) = read_statement(env, &bytes)?;
    let key = BytesN::from_array(env, claim.device);
    let mut device = devices::load(env, &key);
    if device.caught {
        return Err(Error::Caught);
    }
    money::receive(env, &by, setup(env).bond)?;
    device.disputes += 1;
    devices::save(env, &key, &device);

    // The same dispute may have been open before, and what was shown in it may still be there.
    for part in [0, 1] {
        forget(env, &Key::Shown(id, part));
    }
    let mut dispute = Dispute {
        accuser: by,
        device: key,
        session: claim.session,
        config: BytesN::from_array(env, &c.to_bytes()),
        lo: claim.lo,
        hi: claim.hi,
        position: claim.position,
        work: BytesN::from_array(env, claim.work),
        began: env.ledger().sequence(),
        step: Step::Lists,
        time: 0,
        deadline: 0,
    };
    let deadline = go_on(env, id, &mut dispute, Step::Lists);
    Accused {
        dispute: id,
        device: dispute.device,
        session: dispute.session,
        position: dispute.position,
        deadline,
    }
    .publish(env);
    Ok(id)
}

fn in_time(env: &Env, dispute: &Dispute) -> Result<(), Error> {
    if env.ledger().sequence() > dispute.deadline {
        return Err(Error::TooLate);
    }
    Ok(())
}

/// Whether these are the bytes behind an entry. A row of the wrong length cannot be shown, which
/// only hurts a device that signed one, and keeps the proof about it short enough to send.
fn is_row(h: &Hasher, dispute: &Dispute, place: u32, hash: &BytesN<32>, shown: &[u8]) -> bool {
    let c = dispute.config();
    // The word's row has no entry of its own. It is as long as the row that leaves the layer.
    let Some(entry) = c.entry(place) else {
        return shown.len() == 4 * c.d as usize && h.hash(&[shown]) == hash.to_array();
    };
    let before = if entry.is_chain() { 32 } else { 0 };
    let length = before + c.row_bytes(entry, dispute.position);
    shown.len() == length as usize && entry_hash(h, entry, shown) == Some(hash.to_array())
}

pub fn show(env: &Env, id: u64, bytes: &Bytes) -> Result<(), Error> {
    let mut dispute = load(env, id)?;
    in_time(env, &dispute)?;
    let (h, c, shown) = (Hasher(env), dispute.config(), bytes.to_alloc_vec());
    let (part, fits, step) = match &dispute.step {
        Step::Lists => {
            let (device, work) = (dispute.device.to_array(), dispute.work.to_array());
            let layers = dispute.hi - dispute.lo;
            let fits = is_opening(&h, &c, layers, &device, &shown, &work);
            (0, fits, Step::Point)
        }
        Step::Row(_, place, hash) => {
            let fits = is_row(&h, &dispute, *place, hash, &shown);
            (1, fits, Step::Proof)
        }
        Step::Point | Step::Proof => return Err(Error::OtherStep),
    };
    if !fits {
        return Err(Error::NotSigned);
    }
    set_for_now(env, &Key::Shown(id, part), bytes);
    let deadline = go_on(env, id, &mut dispute, step);
    Shown {
        dispute: id,
        device: dispute.device,
        deadline,
    }
    .publish(env);
    Ok(())
}

/// Where the hash of an entry starts in the lists. The word's row comes after the last entry of
/// layer 0, and its hash is `base`.
fn place_in_lists(dispute: &Dispute, layer: u32, place: u32) -> Option<u32> {
    let entries = dispute.config().entries();
    if (dispute.lo, layer, place) == (0, 0, entries) {
        return Some(LISTS - 32);
    }
    let exists = (dispute.lo..dispute.hi).contains(&layer) && place < entries;
    exists.then(|| LISTS + 32 * ((layer - dispute.lo) * entries + place))
}

pub fn point(env: &Env, id: u64, layer: u32, place: u32) -> Result<(), Error> {
    let mut dispute = load(env, id)?;
    dispute.accuser.require_auth();
    in_time(env, &dispute)?;
    if dispute.step != Step::Point {
        return Err(Error::OtherStep);
    }
    let at = place_in_lists(&dispute, layer, place).ok_or(Error::Malformed)?;
    let lists = shown(env, id).first().ok_or(Error::Unknown)?;
    let mut hash = [0; 32];
    lists.slice(at..at + 32).copy_into_slice(&mut hash);
    let step = Step::Row(layer, place, BytesN::from_array(env, &hash));
    let deadline = go_on(env, id, &mut dispute, step);
    Pointed {
        dispute: id,
        device: dispute.device,
        layer,
        place,
        deadline,
    }
    .publish(env);
    Ok(())
}

/// Takes a dispute off the books. If the accuser gave up, the device gets half of the bond and the
/// other half is burned. Otherwise a device could accuse itself to play for time, and pay nothing.
fn close(env: &Env, id: u64, dispute: &Dispute, gave_up: bool) {
    remove(env, &Key::Dispute(id));
    let mut device = devices::load(env, &dispute.device);
    let bond = setup(env).bond;
    let half = bond / 2;
    device.disputes -= 1;
    if gave_up {
        device.funds += bond - half;
    }
    devices::save(env, &dispute.device, &device);
    if gave_up {
        money::burn(env, half);
    } else {
        money::send(env, &dispute.accuser, bond);
    }
    Closed {
        dispute: id,
        device: dispute.device.clone(),
        gave_up,
    }
    .publish(env);
}

/// Ends a dispute in which somebody missed a deadline, or whose device was caught in the meantime.
/// Returns what the device lost, if it lost because of this.
pub fn late(env: &Env, id: u64) -> Result<Option<Loss>, Error> {
    let dispute = load(env, id)?;
    if devices::load(env, &dispute.device).caught {
        close(env, id, &dispute, false);
        return Ok(None);
    }
    if in_time(env, &dispute).is_ok() {
        return Err(Error::TooEarly);
    }
    let is_silent = dispute.waits_for_device();
    close(env, id, &dispute, !is_silent);
    if !is_silent {
        return Ok(None);
    }
    devices::punish(env, dispute.session, dispute.device, None).map(Some)
}
