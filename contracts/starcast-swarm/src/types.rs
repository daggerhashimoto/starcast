//! What the contract remembers and what its read functions return.

use soroban_sdk::{contracttype, Address, BytesN, Env, Vec};
use whole_ai::{Config, Verdict};

/// What is decided when the contract is created and never changes.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Setup {
    /// Everything is paid in this token.
    pub token: Address,
    /// Ledgers before money leaves the contract, and before an answer is final.
    pub window: u32,
    /// Ledgers for a step of a dispute, for each dispute that is open against the device.
    pub turn: u32,
    /// What an accuser puts down.
    pub bond: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Device {
    /// What it earned and what others added. It can lose all of this.
    pub funds: i128,
    /// The part of the funds that it asked for, or 0.
    pub leaving: i128,
    /// Who gets that part.
    pub leaving_to: Option<Address>,
    /// The first ledger at which `take` pays it out.
    pub leaving_from: u32,
    /// How often it asked. Its next `leave` has to sign this number.
    pub leaves: u64,
    /// Open disputes against it.
    pub disputes: u32,
    /// The last ledger at which a dispute against it can go on or an answer can fall because of it.
    /// Its funds stay in here until then.
    pub bound_until: u32,
    /// The part of the funds that stands behind answers. An answer frees its part once it is paid or
    /// replaced, and all of it is free after `bound_until`.
    pub behind: i128,
    /// The ledger of the first answer that `behind` counts.
    pub behind_since: u32,
    /// Whether it got a number wrong or stayed silent. This is never undone.
    pub caught: bool,
    /// The ledger at which that happened.
    pub caught_at: u32,
    /// Whether somebody proved it wrong. Otherwise it was silent.
    pub lied: bool,
}

/// Money for the devices that work on one conversation or question.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Session {
    pub buyer: Address,
    /// Signs what the devices are owed. A question has no such key.
    pub key: Option<BytesN<32>>,
    /// Only a question is about one model. A conversation can go on with another one at any time.
    pub model: Option<BytesN<32>>,
    /// What no device has been paid yet.
    pub left: i128,
    /// Once the session is over: the first ledger at which `refund` returns what is left.
    pub refund_from: Option<u32>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Question {
    pub prompt: Vec<u32>,
    /// The most tokens an answer may have.
    pub words: u32,
    /// The token that ends an answer before that.
    pub stop: u32,
    /// What every device behind an answer must have in the contract.
    pub stake: i128,
    /// What they get together. At most half of `stake`.
    pub reward: i128,
    /// The contract that is told the answer.
    pub reply_to: Option<Address>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answer {
    pub tokens: Vec<u32>,
    pub shares: Vec<Share>,
    /// The ledger at which it was brought.
    pub posted: u32,
    /// Whether the devices have the reward.
    pub paid: bool,
    /// Whether `reply_to` has the answer.
    pub told: bool,
}

impl Answer {
    /// What a contract gets to hear if nobody answered in time.
    pub fn nothing(env: &Env) -> Self {
        Self {
            tokens: Vec::new(env),
            shares: Vec::new(env),
            posted: env.ledger().sequence(),
            paid: true,
            told: false,
        }
    }

    /// The first ledger at which all parts of it are final.
    pub fn final_from(&self) -> u32 {
        self.shares.iter().map(|s| s.final_from).fold(0, u32::max)
    }
}

/// A part of an answer: what one device did for it.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Share {
    pub device: BytesN<32>,
    /// How many layers it ran.
    pub layers: u32,
    /// The first ledger at which this part is final. A dispute about it moves this back. If the
    /// device is caught before, the whole answer falls.
    pub final_from: u32,
}

/// An accusation that makes a device show its work at one position.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Dispute {
    /// Who put down the bond.
    pub accuser: Address,
    pub device: BytesN<32>,
    pub session: u64,
    /// The first bytes of the model: its config.
    pub config: BytesN<{ Config::BYTES }>,
    pub lo: u32,
    pub hi: u32,
    pub position: u32,
    /// The work hash that the device signed for the position.
    pub work: BytesN<32>,
    /// The ledger at which it began.
    pub began: u32,
    pub step: Step,
    /// How many ledgers this step may take.
    pub time: u32,
    /// The last of them.
    pub deadline: u32,
}

impl Dispute {
    pub fn config(&self) -> Config {
        Config::from_bytes(&self.config.to_array())
    }

    /// Whether it is the device's turn. Otherwise it is the accuser's.
    pub fn waits_for_device(&self) -> bool {
        matches!(self.step, Step::Lists | Step::Row(..))
    }
}

/// What a dispute waits for.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// The device shows the lists of the position.
    Lists,
    /// The accuser points at an entry.
    Point,
    /// The device shows what is behind the entry: its layer, its place and its hash.
    Row(u32, u32, BytesN<32>),
    /// The accuser proves the device wrong.
    Proof,
}

/// What the judge found out about one number.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Finding {
    pub session: u64,
    pub device: BytesN<32>,
    pub position: u32,
    /// What it is about: 0 a link, 1 the word's row, 2 a number, 3 a chain, 4 the next token.
    pub kind: u32,
    pub layer: u32,
    pub place: u32,
    /// Which number of the row. For the next token, the one that is said to be better.
    pub index: u32,
    /// What the device said and what the rules give. For the next token, the points of both tokens.
    pub said: i64,
    pub right: i64,
    pub guilty: bool,
}

impl Finding {
    pub fn new(env: &Env, verdict: &Verdict) -> Self {
        let fault = verdict.fault.to_bytes();
        let [kind, layer, place, index] =
            core::array::from_fn(|i| u32::from_le_bytes(fault.as_chunks().0[i]));
        Self {
            session: verdict.session,
            device: BytesN::from_array(env, &verdict.device),
            position: verdict.position,
            kind,
            layer,
            place,
            index,
            said: verdict.said,
            right: verdict.right,
            guilty: verdict.guilty,
        }
    }
}

/// Where the funds of a caught device went.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Loss {
    pub burned: i128,
    /// Went into the funds of the device that noticed.
    pub finder: i128,
    /// Went into the session, for the person who asked.
    pub buyer: i128,
}

impl Loss {
    /// For a wrong number. Half is burned. Otherwise a device could save its stake by convicting
    /// itself.
    pub fn for_lying(funds: i128) -> Self {
        let quarter = funds / 4;
        Self {
            burned: funds - 2 * quarter,
            finder: quarter,
            buyer: quarter,
        }
    }

    /// For staying silent. The device may be an honest one that has gone offline, so nobody may
    /// earn anything by accusing it.
    pub fn for_silence(funds: i128) -> Self {
        Self {
            burned: funds,
            finder: 0,
            buyer: 0,
        }
    }
}
