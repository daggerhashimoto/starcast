//! Questions with a reward, asked by anyone or by another contract. Section 7 of `docs/SWARM.md`.

use crate::crypto::{number, QUESTION};
use crate::error::Error;
use crate::events::{Answered, Asked, Settled, Told};
use crate::limits::POSITIONS_MAX;
use crate::storage::{get, keep, set, set_for_now, setup, Key};
use crate::types::{Answer, Dispute, Question};
use crate::{answers, devices, money, sessions};
use soroban_sdk::{symbol_short, xdr::ToXdr, Address, Bytes, BytesN, Env, IntoVal, Val, Vec};

pub fn load(env: &Env, id: u64) -> Result<Question, Error> {
    get(env, &Key::Question(id)).ok_or(Error::Unknown)
}

pub fn load_answer(env: &Env, id: u64) -> Option<Answer> {
    get(env, &Key::Answer(id))
}

/// Whether a contract is at this address. The network does not let us recover from calling an
/// account, so `settle` would fail as a whole.
fn is_contract(env: &Env, address: &Address) -> bool {
    // In XDR, the first 8 bytes say what kind of address it is.
    let kind = |address: &Address| address.to_xdr(env).slice(..8);
    address.exists() && kind(address) == kind(&env.current_contract_address())
}

/// The number of a question. Devices can work it out, too, and sign the answer before anybody else has
/// seen the question.
fn number_of(env: &Env, from: &Address, model: &BytesN<32>, question: &Question) -> u64 {
    let Question {
        prompt,
        words,
        stop,
        stake,
        reward,
        reply_to,
    } = question.clone();
    let (from, model) = (from.clone(), model.clone());
    let asked = (from, model, prompt, words, stop, stake, reward, reply_to);
    number(env, asked) | QUESTION
}

pub fn ask(env: &Env, from: Address, model: BytesN<32>, question: &Question) -> Result<u64, Error> {
    let prompt = question.prompt.len();
    if prompt == 0 || question.words == 0 {
        return Err(Error::BadText);
    }
    // The last token of the answer takes no position, because no device has to read it.
    if prompt.saturating_add(question.words) > POSITIONS_MAX + 1 {
        return Err(Error::TooLong);
    }
    // The asker may run one of the devices behind an answer, and get it caught after reading the
    // answer. That costs at least half of a stake, so it must not be cheaper than the reward.
    if question.reward > question.stake / 2 {
        return Err(Error::LowStake);
    }
    if !question.reply_to.iter().all(|to| is_contract(env, to)) {
        return Err(Error::NotAContract);
    }
    let (id, reward) = (number_of(env, &from, &model, question), question.reward);
    sessions::open(env, id, from.clone(), None, Some(model.clone()), reward)?;
    set(env, &Key::Question(id), question);
    Asked {
        question: id,
        model,
        from,
        reward,
    }
    .publish(env);
    // A contract that waits for the answer has to hear at some point that there is none, whether or
    // not the asker wants that.
    if question.reply_to.is_some() {
        sessions::end(env, id)?;
    }
    Ok(id)
}

/// The ledger at which an answer fell, because a device behind it was caught before its part was
/// final. A paid answer stays.
fn fell_at(env: &Env, answer: &Answer) -> Option<u32> {
    if answer.paid {
        return None;
    }
    let faults = answer.shares.iter().filter_map(|share| {
        let device = devices::load(env, &share.device);
        (device.caught && device.caught_at < share.final_from).then_some(device.caught_at)
    });
    faults.min()
}

/// Whether the money of a session is promised to the devices behind an answer.
pub fn must_be_paid(env: &Env, id: u64) -> bool {
    load_answer(env, id).is_some_and(|answer| !answer.paid && fell_at(env, &answer).is_none())
}

/// The first ledger at which the asker can have the reward back, if `stop` allows it from `stopped`
/// on.
///
/// After an answer fell, others have a whole `window` for a better one. Otherwise an asker could
/// accuse a device that has gone offline, and leave with the answer and the reward. So bad answers
/// can hold up the reward, but each of them costs somebody at least as much.
pub fn refund_from(env: &Env, id: u64, stopped: u32) -> u32 {
    let fell = load_answer(env, id).and_then(|answer| fell_at(env, &answer));
    fell.map_or(stopped, |ledger| stopped.max(ledger + setup(env).window))
}

pub fn answer(env: &Env, id: u64, bytes: &Bytes) -> Result<(), Error> {
    let (question, session) = (load(env, id)?, sessions::load(env, id)?);
    let earlier = load_answer(env, id);
    if earlier
        .as_ref()
        .is_some_and(|earlier| fell_at(env, earlier).is_none())
    {
        return Err(Error::Answered);
    }
    if sessions::is_over(env, id, &session) {
        return Err(Error::Stopped);
    }
    let now = env.ledger().sequence();
    let (answer, claims) = answers::read(env, id, &question, &bytes.to_alloc_vec())?;
    if let Some(earlier) = &earlier {
        free_stakes(env, &question, earlier);
    }
    // This also holds a device that asked to leave. If the answer was refused instead, the device
    // could stop it like that, and everybody could still read it in the failed transaction.
    for (part, (share, claim)) in (0..).zip(answer.shares.iter().zip(claims)) {
        devices::stand_behind(env, &share.device, question.stake, share.final_from - 1)?;
        // Whoever brings an answer could hide the bytes in a contract of their own. So what others
        // need to accuse a device is kept in here for as long as that matters.
        let key = Key::Signed(id, part);
        set_for_now(env, &key, &claim);
        keep(env, &key, share.final_from - now);
    }
    set(env, &Key::Answer(id), &answer);
    Answered {
        question: id,
        final_from: answer.final_from(),
    }
    .publish(env);
    Ok(())
}

/// Lets the devices behind an answer that is paid or replaced stand behind others.
fn free_stakes(env: &Env, question: &Question, answer: &Answer) {
    for share in &answer.shares {
        devices::step_back(env, &share.device, question.stake, answer.posted);
    }
}

/// Keeps a part of an answer from being final before the `end` of a dispute about it.
///
/// Only disputes that began within the answer's `window` count. Otherwise a device could hold up
/// the others forever by accusing itself again and again.
pub fn wait_for(env: &Env, dispute: &Dispute, end: u32) {
    let id = dispute.session;
    let Some(mut answer) = load_answer(env, id) else {
        return;
    };
    if dispute.began >= answer.posted + setup(env).window {
        return;
    }
    let moved = (0..).zip(answer.shares.iter()).map(|(part, mut share)| {
        if share.device == dispute.device {
            share.final_from = share.final_from.max(end + 1);
            let ledgers = share.final_from - env.ledger().sequence();
            keep(env, &Key::Signed(id, part), ledgers);
        }
        share
    });
    answer.shares = Vec::from_iter(env, moved);
    set(env, &Key::Answer(id), &answer);
}

/// Makes sure that nobody can take the answer back any more.
fn expect_final(env: &Env, answer: &Answer) -> Result<(), Error> {
    if fell_at(env, answer).is_some() {
        return Err(Error::Caught);
    }
    if env.ledger().sequence() < answer.final_from() {
        return Err(Error::TooEarly);
    }
    Ok(())
}

/// Splits the reward by the number of layers each device ran. What liars have lost is left for the
/// asker.
fn pay_devices(env: &Env, id: u64, reward: i128, answer: &Answer) -> Result<(), Error> {
    let mut session = sessions::load(env, id)?;
    session.left -= reward;
    session.refund_from = Some(env.ledger().sequence());
    sessions::save(env, id, &session);

    // A device gets what all layers up to its last are worth, less what the ones before its first
    // are worth. That way the parts add up to the reward, however they are rounded.
    let layers = answer
        .shares
        .iter()
        .map(|s| i128::from(s.layers))
        .sum::<i128>();
    let worth = |up_to: i128| reward / layers * up_to + reward % layers * up_to / layers;
    let (mut lo, mut burned) = (0, 0);
    for share in &answer.shares {
        let hi = lo + i128::from(share.layers);
        burned += sessions::credit(env, id, share.device, worth(hi) - worth(lo));
        lo = hi;
    }
    money::burn(env, burned);
    Settled {
        question: id,
        reward,
    }
    .publish(env);
    Ok(())
}

/// Calls the contract that asked and returns whether it took the answer.
fn tell_asker(env: &Env, id: u64, to: Address, tokens: &Vec<u32>) -> bool {
    let arguments = (id, tokens.clone()).into_val(env);
    let on_answer = symbol_short!("on_answer");
    let result = env.try_invoke_contract::<Val, soroban_sdk::Error>(&to, &on_answer, arguments);
    let taken = result.is_ok();
    Told {
        question: id,
        to,
        taken,
    }
    .publish(env);
    taken
}

/// The last answer to a question. If a contract waited for one and nobody can bring it any more, this
/// is one without words.
fn last_answer(env: &Env, id: u64, question: &Question) -> Result<Answer, Error> {
    let answer = load_answer(env, id);
    let is_over = sessions::is_over(env, id, &sessions::load(env, id)?);
    let stands = |answer: &Answer| fell_at(env, answer).is_none();
    if is_over && question.reply_to.is_some() && !answer.as_ref().is_some_and(stands) {
        return Ok(Answer::nothing(env));
    }
    answer.ok_or(Error::NotAnswered)
}

pub fn settle(env: &Env, id: u64, tell: bool) -> Result<bool, Error> {
    let question = load(env, id)?;
    let mut answer = last_answer(env, id, &question)?;
    if !answer.paid {
        expect_final(env, &answer)?;
        answer.paid = true;
        set(env, &Key::Answer(id), &answer);
        free_stakes(env, &question, &answer);
        pay_devices(env, id, question.reward, &answer)?;
    }
    if let (true, false, Some(to)) = (tell, answer.told, question.reply_to) {
        answer.told = tell_asker(env, id, to, &answer.tokens);
        set(env, &Key::Answer(id), &answer);
    }
    Ok(answer.told)
}
