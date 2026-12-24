//! Dares: make an AI say something, and this contract pays you.
//!
//! Somebody puts up a prize for whoever gets the AI to say a word. Players look for a text that does it
//! on their own devices, for free. Whoever has found one shows it here, together with the reply and the
//! signatures of the devices that worked it out. The swarm gives everybody time to check the reply.
//! Then this contract reads it and pays. Nobody decides.
//!
//! Other contracts can use the swarm in the same way: call `ask`, and have an `on_answer`. The rules
//! are in `docs/SWARM.md`.
#![no_std]
#![cfg_attr(target_family = "wasm", forbid(unsafe_code))]
#![cfg_attr(not(target_family = "wasm"), deny(unsafe_code))]

extern crate alloc;
#[cfg(test)]
extern crate std;

mod error;
mod events;
mod money;
mod storage;
mod swarm;
#[cfg(test)]
mod tests;
mod types;

pub use error::Error;
pub use types::{Dare, Note, Setup, State};

use events::{Claimed, Closing, Ended, Heard, Noted, Opened, Raised};
use soroban_sdk::{contract, contractimpl, xdr::ToXdr, Address, Bytes, BytesN, Env, IntoVal, Vec};
use storage::{get, set, setup, Key};
use swarm::SwarmClient;

/// Ledgers to show the text behind a note, about two minutes.
const TIME_TO_CLAIM: u32 = 24;
/// Notes to pass in one call, so that it always fits in a transaction.
const STEPS: u32 = 50;

#[contract]
pub struct Dares;

#[contractimpl]
impl Dares {
    pub fn __constructor(env: Env, swarm: Address) {
        let rules = SwarmClient::new(&env, &swarm).setup();
        let setup = Setup {
            swarm,
            token: rules.token,
            window: rules.window,
        };
        storage::set_up(&env, &setup);
    }

    /// Puts up a prize and returns the number of the dare. They are numbered from 1.
    pub fn open(env: Env, dare: Dare, prize: i128) -> Result<u64, Error> {
        dare.owner.require_auth();
        if !dare.can_be_won() {
            return Err(Error::BadDare);
        }
        let mut state = State {
            prize: 0,
            notes: 0,
            next: 1,
            ends: None,
        };
        money::raise(&env, &dare, &mut state, &dare.owner, prize)?;
        let id = storage::next(&env, &Key::Dares);
        set(&env, &Key::Dare(id), &dare);
        set(&env, &Key::State(id), &state);
        Opened {
            dare: id,
            model: dare.model,
            owner: dare.owner,
            prize,
        }
        .publish(&env);
        Ok(id)
    }

    /// Adds to the prize. Like the rest of it, this goes to the owner if nobody wins.
    pub fn add(env: Env, dare: u64, from: Address, amount: i128) -> Result<(), Error> {
        from.require_auth();
        let mut state = expect_open(&env, dare)?;
        money::raise(&env, &load(&env, dare)?, &mut state, &from, amount)?;
        set(&env, &Key::State(dare), &state);
        Raised {
            dare,
            prize: state.prize,
        }
        .publish(&env);
        Ok(())
    }

    /// Takes a place in line for a text that nobody can read yet, and returns its number. `hash` is the
    /// SHA-256 of the XDR of `(dare, player, text, salt)`, exactly as `claim` takes them.
    ///
    /// The fee is destroyed. If the owner got it, they could note a text of their own every two minutes
    /// for free, and always be in front of whoever finds one.
    pub fn note(env: Env, dare: u64, from: Address, hash: BytesN<32>) -> Result<u32, Error> {
        from.require_auth();
        let mut state = expect_prize(&env, dare)?;
        if has_ended(&env, &state) {
            return Err(Error::Over);
        }
        money::burn(&env, &from, load(&env, dare)?.fee);
        state.notes += 1;
        let (note, until) = (state.notes, env.ledger().sequence() + TIME_TO_CLAIM);
        set(&env, &Key::Note(dare, note), &Note::Sealed(hash, until));
        set(&env, &Key::State(dare), &state);
        Noted { dare, note, until }.publish(&env);
        Ok(note)
    }

    /// Shows the text behind a note, asks the swarm what the AI says to it, and brings the `answer`
    /// along. The player pays the `reward`, which goes to the devices behind the answer. Returns the
    /// number of the question.
    #[allow(clippy::too_many_arguments)]
    pub fn claim(
        env: Env,
        dare: u64,
        note: u32,
        player: Address,
        text: Vec<u32>,
        salt: BytesN<32>,
        reward: i128,
        answer: Bytes,
    ) -> Result<u64, Error> {
        // The answer is long, and what the player signs is sent once more. So its hash stands for it.
        let answer_hash = env.crypto().sha256(&answer).to_bytes();
        let agreed = (dare, note, &player, &text, &salt, reward, answer_hash);
        player.require_auth_for_args(agreed.into_val(&env));
        expect_prize(&env, dare)?;
        let Some(Note::Sealed(hash, until)) = get(&env, &Key::Note(dare, note)) else {
            return Err(Error::NotSealed);
        };
        if env.ledger().sequence() > until {
            return Err(Error::TooLate);
        }
        let shown = (dare, player.clone(), text.clone(), salt).to_xdr(&env);
        if env.crypto().sha256(&shown).to_bytes() != hash {
            return Err(Error::OtherText);
        }
        let rules = load(&env, dare)?;
        if !rules.allows(&text) {
            return Err(Error::NotAllowed);
        }

        let swarm = SwarmClient::new(&env, &setup(&env).swarm);
        let question = swarm.ask(
            &player,
            &rules.model,
            &rules.prompt(&text),
            &rules.words,
            &rules.stop,
            &rules.stake,
            &reward,
            &Some(env.current_contract_address()),
        );
        swarm.answer(&question, &answer);
        set(&env, &Key::Question(question), &(dare, note));
        let asked = Note::Asked(player.clone(), question);
        set(&env, &Key::Note(dare, note), &asked);
        Claimed {
            dare,
            question,
            note,
            player,
        }
        .publish(&env);
        Ok(question)
    }

    /// The swarm calls this with what the AI said, once nobody can prove it wrong any more. If the
    /// answer was wrong and nobody brought a better one, there are no `tokens`.
    ///
    /// This only writes down the result. No money moves here, so nobody can make it fail.
    pub fn on_answer(env: Env, question: u64, tokens: Vec<u32>) -> Result<(), Error> {
        setup(&env).swarm.require_auth();
        // Anybody can ask the swarm something and send the answer here.
        let asked_for = get(&env, &Key::Question(question));
        let (dare, note): (u64, u32) = asked_for.ok_or(Error::Unknown)?;
        let Some(Note::Asked(player, _)) = get(&env, &Key::Note(dare, note)) else {
            return Err(Error::Unknown);
        };
        let right = load(&env, dare)?.is_won_by(&tokens);
        let result = if right {
            Note::Right(player)
        } else {
            Note::Wrong
        };
        set(&env, &Key::Note(dare, note), &result);
        Heard {
            dare,
            question,
            note,
            right,
        }
        .publish(&env);
        Ok(())
    }

    /// Pays the prize to the player with the first right note, or back to the owner of a closed dare
    /// once no note can win any more. Anyone can call this, and again if there are many notes to pass.
    /// Returns whether the prize was paid.
    pub fn collect(env: Env, dare: u64) -> Result<bool, Error> {
        let mut state = expect_prize(&env, dare)?;
        let winner = first_in_line(&env, dare, &mut state);
        let nobody_can_win = has_ended(&env, &state) && state.next > state.notes;
        let to = match &winner {
            Some(player) => player.clone(),
            None if nobody_can_win => load(&env, dare)?.owner,
            None => {
                set(&env, &Key::State(dare), &state);
                return Ok(false);
            }
        };
        let prize = core::mem::take(&mut state.prize);
        set(&env, &Key::State(dare), &state);
        money::send(&env, &to, prize);
        Ended {
            dare,
            to,
            prize,
            note: winner.map(|_| state.next),
        }
        .publish(&env);
        Ok(true)
    }

    /// Takes a dare back. It still takes notes for one more `window`, so nobody who has just found a
    /// text comes too late. Returns the first ledger at which it does not.
    pub fn close(env: Env, dare: u64) -> Result<u32, Error> {
        load(&env, dare)?.owner.require_auth();
        let mut state = expect_open(&env, dare)?;
        let ends = env.ledger().sequence() + setup(&env).window;
        state.ends = Some(ends);
        set(&env, &Key::State(dare), &state);
        Closing { dare, ends }.publish(&env);
        Ok(ends)
    }

    pub fn setup(env: Env) -> Setup {
        setup(&env)
    }

    /// Number of dares so far.
    pub fn dares(env: Env) -> u64 {
        storage::count(&env, &Key::Dares)
    }

    pub fn dare(env: Env, id: u64) -> Result<Dare, Error> {
        load(&env, id)
    }

    pub fn state(env: Env, dare: u64) -> Result<State, Error> {
        get(&env, &Key::State(dare)).ok_or(Error::Unknown)
    }

    pub fn noted(env: Env, dare: u64, note: u32) -> Option<Note> {
        get(&env, &Key::Note(dare, note))
    }
}

fn load(env: &Env, dare: u64) -> Result<Dare, Error> {
    get(env, &Key::Dare(dare)).ok_or(Error::Unknown)
}

/// Makes sure that there is still something to win.
fn expect_prize(env: &Env, dare: u64) -> Result<State, Error> {
    let state: State = get(env, &Key::State(dare)).ok_or(Error::Unknown)?;
    if state.prize == 0 {
        return Err(Error::Over);
    }
    Ok(state)
}

/// Makes sure that the owner has not closed the dare.
fn expect_open(env: &Env, dare: u64) -> Result<State, Error> {
    let state = expect_prize(env, dare)?;
    if state.ends.is_some() {
        return Err(Error::Over);
    }
    Ok(state)
}

/// Whether the time to note a text is over.
fn has_ended(env: &Env, state: &State) -> bool {
    state
        .ends
        .is_some_and(|ends| env.ledger().sequence() >= ends)
}

/// Passes the notes that cannot win any more. Returns the player of the next one if it is right, which
/// means that all before it are not.
fn first_in_line(env: &Env, dare: u64, state: &mut State) -> Option<Address> {
    for _ in 0..STEPS {
        match get(env, &Key::Note(dare, state.next))? {
            Note::Right(player) => return Some(player),
            Note::Sealed(_, until) if env.ledger().sequence() > until => state.next += 1,
            Note::Wrong => state.next += 1,
            Note::Sealed(..) | Note::Asked(..) => return None,
        }
    }
    None
}
