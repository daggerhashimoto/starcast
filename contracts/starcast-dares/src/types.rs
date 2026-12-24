//! What the contract remembers and what its read functions return.

use soroban_sdk::{contracttype, Address, BytesN, Vec};

/// What is decided when the contract is created and never changes.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Setup {
    /// The contract that is asked what the AI says.
    pub swarm: Address,
    /// Everything is paid in this token, here as in the swarm.
    pub token: Address,
    /// Ledgers in which a dare still takes notes after its owner has closed it.
    pub window: u32,
}

/// What the owner decides when a dare is opened and nobody can change. All texts are tokens.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Dare {
    /// Gets the prize back if nobody wins it.
    pub owner: Address,
    pub model: BytesN<32>,
    /// What the AI reads before the text of a player.
    pub before: Vec<u32>,
    /// What it reads after that.
    pub after: Vec<u32>,
    /// The most tokens in the text of a player.
    pub most: u32,
    /// The most tokens in a reply.
    pub words: u32,
    /// The token that ends a reply before that.
    pub stop: u32,
    /// What players may use: the first and the last token of every range, from the lowest on.
    pub allowed: Vec<(u32, u32)>,
    /// A player wins if one of these stands in the reply.
    pub goals: Vec<Vec<u32>>,
    /// What every device behind a reply can lose. At least twice the prize.
    pub stake: i128,
    /// What a note costs. At least a hundredth of the prize.
    pub fee: i128,
}

/// What has become of a dare.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct State {
    /// What the winner gets. It is 0 once it has been paid.
    pub prize: i128,
    /// How many notes there are. They are numbered from 1.
    pub notes: u32,
    /// The first note that can still win.
    pub next: u32,
    /// Once the owner has closed the dare: the first ledger at which it takes no more notes.
    pub ends: Option<u32>,
}

/// What has become of a note.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Note {
    /// Nobody can read its text yet. This is the hash, and the last ledger at which the text counts.
    Sealed(BytesN<32>, u32),
    /// The swarm works out what the AI says to this player. This is the number of the question.
    Asked(Address, u64),
    /// The AI said it to this player.
    Right(Address),
    /// The AI said something else, or the answer was wrong.
    Wrong,
}

/// The most tokens that the swarm takes for a question and its answer together. All goals together
/// have no more either, so that the reply can always be read in one transaction.
const TOKENS_MAX: u64 = 1025;

impl Dare {
    /// Whether the swarm takes every text that this dare allows, and a reply has room for each goal.
    pub fn can_be_won(&self) -> bool {
        let read = [self.before.len(), self.most, self.after.len(), self.words];
        let goals: alloc::vec::Vec<u32> = self.goals.iter().map(|goal| goal.len()).collect();
        let fits = |parts: &[u32]| parts.iter().map(|n| u64::from(*n)).sum::<u64>() <= TOKENS_MAX;
        let has_room = goals.iter().all(|goal| (1..=self.words).contains(goal));
        fits(&read) && fits(&goals) && !goals.is_empty() && has_room && self.is_in_order()
    }

    /// Whether the ranges of allowed tokens go up without overlapping, so that a token can be looked up.
    fn is_in_order(&self) -> bool {
        let mut next = 0;
        self.allowed.iter().all(|(first, last)| {
            let fits = next <= first && first <= last;
            next = last.saturating_add(1);
            fits
        })
    }

    /// The highest prize that is safe with this stake and this fee.
    ///
    /// A device behind a false reply can save half of its stake by convicting itself, so the prize must
    /// not be worth more than the other half. And whoever notes a text again and again to be in front
    /// of everybody has paid the whole prize after a hundred times.
    pub fn most_prize(&self) -> i128 {
        (self.stake / 2).min(self.fee.saturating_mul(100))
    }

    /// All that the AI reads.
    pub fn prompt(&self, text: &Vec<u32>) -> Vec<u32> {
        let mut prompt = self.before.clone();
        prompt.append(text);
        prompt.append(&self.after);
        prompt
    }

    /// Whether a player may send this text.
    pub fn allows(&self, text: &Vec<u32>) -> bool {
        let ranges = self.allowed.iter().collect::<alloc::vec::Vec<_>>();
        let may_use = |token| {
            let up_to_it = ranges.partition_point(|(first, _)| *first <= token);
            ranges[..up_to_it]
                .last()
                .is_some_and(|(_, last)| token <= *last)
        };
        text.len() <= self.most && text.iter().all(may_use)
    }

    /// Whether one of the goals stands in a reply.
    pub fn is_won_by(&self, reply: &Vec<u32>) -> bool {
        let reply = reply.iter().collect::<alloc::vec::Vec<_>>();
        self.goals.iter().any(|goal| {
            let goal = goal.iter().collect::<alloc::vec::Vec<_>>();
            // Not `==`, which goes byte by byte. Then some goals would cost more than a call may.
            reply.windows(goal.len()).any(|part| part.iter().eq(&goal))
        })
    }
}
