//! The money and the judge of the Starcast swarm: pays the devices that run an AI together, and
//! takes the stake of any that gets a number wrong.
//!
//! `docs/SWARM.md` is the rulebook. This contract follows its sections 4 to 8.
#![no_std]
#![cfg_attr(target_family = "wasm", forbid(unsafe_code))]
#![cfg_attr(not(target_family = "wasm"), deny(unsafe_code))]

extern crate alloc;
#[cfg(test)]
extern crate std;

mod answers;
mod court;
mod crypto;
mod devices;
mod disputes;
mod error;
mod events;
mod limits;
mod money;
mod questions;
mod sessions;
mod storage;
#[cfg(test)]
mod tests;
mod types;

pub use error::Error;
pub use types::{Answer, Device, Dispute, Finding, Loss, Question, Session, Setup, Share, Step};

use events::Said;
use limits::{POSTS_MAX, SAY_MAX};
use soroban_sdk::{contract, contractimpl, token::TokenClient, Address, Bytes, BytesN, Env, Vec};

/// The longest window, about 30 days.
const WINDOW_MAX: u32 = 518_400;

#[contract]
pub struct Swarm;

#[contractimpl]
impl Swarm {
    /// `window` is how many ledgers pass before money leaves or an answer is final. `turn` is how
    /// many a step of a dispute may take, for each dispute that is open against the device. `bond`
    /// is what an accuser puts down.
    pub fn __constructor(
        env: Env,
        token: Address,
        window: u32,
        turn: u32,
        bond: i128,
    ) -> Result<(), Error> {
        if turn == 0 || window < turn || window > WINDOW_MAX || bond <= 0 {
            return Err(Error::BadSetup);
        }
        // At least half of a lost stake is burned. A token that cannot be burned, like XLM, fails
        // here instead of when the first device is caught.
        TokenClient::new(&env, &token).burn(&env.current_contract_address(), &0);
        storage::set_up(
            &env,
            &Setup {
                token,
                window,
                turn,
                bond,
            },
        );
        Ok(())
    }

    pub fn setup(env: Env) -> Setup {
        storage::setup(&env)
    }

    /// Passes posts on to whoever listens in a room, each with the key it is meant for. Nothing is
    /// stored.
    pub fn say(env: Env, room: BytesN<32>, posts: Vec<(BytesN<32>, Bytes)>) -> Result<(), Error> {
        let size = || posts.iter().map(|(_, data)| data.len()).sum::<u32>();
        if posts.is_empty() {
            return Err(Error::Empty);
        }
        if posts.len() > POSTS_MAX || size() > SAY_MAX {
            return Err(Error::TooLong);
        }
        for (to, data) in posts {
            let room = room.clone();
            Said { room, to, data }.publish(&env);
        }
        Ok(())
    }

    /// Adds to the funds of several devices at once.
    pub fn stake(env: Env, from: Address, stakes: Vec<(BytesN<32>, i128)>) -> Result<(), Error> {
        from.require_auth();
        devices::stake(&env, &from, &stakes)
    }

    /// Asks for everything a device has right now. The device signs this, so anyone can send it.
    pub fn leave(
        env: Env,
        device: BytesN<32>,
        to: Address,
        signature: BytesN<64>,
    ) -> Result<(), Error> {
        devices::leave(&env, &device, to, &signature)
    }

    /// Pays out what a device asked for, once `window` has passed, all disputes against it are over
    /// and no answer can fall because of it any more.
    pub fn take(env: Env, device: BytesN<32>) -> Result<i128, Error> {
        devices::take(&env, &device)
    }

    pub fn device(env: Env, key: BytesN<32>) -> Device {
        devices::load(&env, &key)
    }

    /// Opens a session with a deposit. `key` signs the lists that pay the devices.
    ///
    /// Returns the number of the session: the first 8 bytes of the SHA-256 of the XDR of all arguments
    /// as one vector, without the highest bit. So nobody can start exactly the same twice.
    pub fn start(env: Env, buyer: Address, key: BytesN<32>, deposit: i128) -> Result<u64, Error> {
        sessions::start(&env, buyer, key, deposit)
    }

    /// Adds to the deposit of a session.
    pub fn add(env: Env, session: u64, from: Address, amount: i128) -> Result<(), Error> {
        sessions::add(&env, session, &from, amount)
    }

    /// Pays every device in a signed list what it is still owed, in the order of the list and as
    /// far as the deposit goes. A device that lied gets nothing, and what a silent one is owed is
    /// burned. Returns how much left the deposit.
    pub fn pay(
        env: Env,
        session: u64,
        number: u64,
        totals: Vec<(BytesN<32>, i128)>,
        signature: BytesN<64>,
    ) -> Result<i128, Error> {
        sessions::pay(&env, session, number, &totals, &signature)
    }

    /// Ends a session, or takes a question back if nobody answers it within `window`.
    pub fn stop(env: Env, session: u64) -> Result<(), Error> {
        sessions::stop(&env, session)
    }

    /// Returns what is left to the buyer, once `window` has passed since `stop`. If the answer to a
    /// question fell, others first have a whole `window` for a better one.
    pub fn refund(env: Env, session: u64) -> Result<i128, Error> {
        sessions::refund(&env, session)
    }

    pub fn session(env: Env, id: u64) -> Result<Session, Error> {
        sessions::load(&env, id)
    }

    /// What a session or question has paid a device so far, or burned because it was caught.
    pub fn paid(env: Env, session: u64, device: BytesN<32>) -> i128 {
        sessions::paid(&env, session, &device)
    }

    /// Takes everything from a device that got a number wrong. Half is burned, a quarter goes into
    /// the funds of the device `finder`, and a quarter into the session. Anyone can send this.
    pub fn prove(env: Env, finder: BytesN<32>, case: Bytes) -> Result<Loss, Error> {
        court::prove(&env, finder, &case)
    }

    /// Works out a number of a device again, right or wrong. No money moves.
    pub fn check(env: Env, case: Bytes) -> Result<Finding, Error> {
        court::check(&env, &case)
    }

    /// Makes a device explain one position that it signed. `claim` is the first part of a case: the
    /// statement and the model. `by` puts down the bond.
    ///
    /// Returns the number of the dispute: the first 8 bytes of the SHA-256 of the XDR of both arguments
    /// as one vector. So the same dispute can only come again once it is over.
    pub fn accuse(env: Env, by: Address, claim: Bytes) -> Result<u64, Error> {
        disputes::accuse(&env, by, &claim)
    }

    /// Shows the lists of the position, and later the row that the accuser pointed at. Anyone who
    /// has them can do this for the device.
    pub fn show(env: Env, dispute: u64, shown: Bytes) -> Result<(), Error> {
        disputes::show(&env, dispute, &shown)
    }

    /// Names the entry whose row the device has to show. The word's row is at layer 0, in the place
    /// after the last entry.
    pub fn point(env: Env, dispute: u64, layer: u32, place: u32) -> Result<(), Error> {
        disputes::point(&env, dispute, layer, place)
    }

    /// Ends a dispute after a missed deadline, or once its device was caught. If a device was
    /// silent, everything it has is burned. An accuser who gave up loses the bond: half of it goes
    /// to the device, and half is burned.
    pub fn late(env: Env, dispute: u64) -> Result<Option<Loss>, Error> {
        disputes::late(&env, dispute)
    }

    pub fn dispute(env: Env, id: u64) -> Result<Dispute, Error> {
        disputes::load(&env, id)
    }

    /// What was shown in a dispute: the lists, then the row.
    pub fn shown(env: Env, dispute: u64) -> Vec<Bytes> {
        storage::shown(&env, dispute)
    }

    /// Asks a question and puts down the reward for its answer. An answer has at most `words`
    /// tokens and ends early only at the token `stop`. Every device behind it must have `stake`,
    /// which has to be at least twice the reward.
    ///
    /// The contract `reply_to` gets the answer with `on_answer(question, tokens)`. If nobody answers
    /// within `window`, it gets no tokens. Anyone can name it here, so it has to check that this
    /// contract is calling and that it knows the question.
    ///
    /// Returns the number of the question: the first 8 bytes of the SHA-256 of the XDR of all
    /// arguments as one vector, with the highest bit set. So it can be answered in the same moment,
    /// and nobody can ask exactly the same twice.
    #[allow(clippy::too_many_arguments)]
    pub fn ask(
        env: Env,
        from: Address,
        model: BytesN<32>,
        prompt: Vec<u32>,
        words: u32,
        stop: u32,
        stake: i128,
        reward: i128,
        reply_to: Option<Address>,
    ) -> Result<u64, Error> {
        let question = Question {
            prompt,
            words,
            stop,
            stake,
            reward,
            reply_to,
        };
        questions::ask(&env, from, model, &question)
    }

    /// Brings the answer to a question, with the signatures of all devices that worked it out.
    pub fn answer(env: Env, question: u64, answer: Bytes) -> Result<(), Error> {
        questions::answer(&env, question, &answer)
    }

    /// Pays the devices behind a final answer. With `tell`, also calls `on_answer` on the contract
    /// that waits for it, which can be tried again until it works. Returns whether that contract
    /// knows how the question ended.
    pub fn settle(env: Env, question: u64, tell: bool) -> Result<bool, Error> {
        questions::settle(&env, question, tell)
    }

    pub fn question(env: Env, id: u64) -> Result<Question, Error> {
        questions::load(&env, id)
    }

    /// The last answer to a question. It does not count any more if a device was caught before its
    /// part of it was final.
    pub fn answer_to(env: Env, question: u64) -> Option<Answer> {
        questions::load_answer(&env, question)
    }

    /// What the device behind a part of the last answer signed, until that part is final. With the
    /// model behind it, these bytes are a claim about position 0 for `accuse`.
    pub fn signed(env: Env, question: u64, part: u32) -> Option<Bytes> {
        storage::signed(&env, question, part)
    }
}
