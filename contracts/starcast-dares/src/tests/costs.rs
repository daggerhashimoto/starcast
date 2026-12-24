//! What the longest calls cost, measured with both contracts as the network runs them. Build them first:
//!
//! ```sh
//! stellar contract build --package starcast-swarm
//! stellar contract build --package starcast-dares
//! cargo test -p starcast-dares costs:: -- --ignored --nocapture
//! ```

use super::measure::{measure, signers};
use super::*;
use std::format;
use std::vec::Vec as List;

/// As large as the models that people run in a browser.
const REAL: Config = Config {
    d: 960,
    layers: 32,
    heads: 15,
    groups: 5,
    head: 64,
    ff: 2_560,
    vocab: 49_152,
    positions: 1_024,
    ms: 131_072,
};
/// Somewhere in every dare below, and never in its texts and replies.
const RARE: u32 = 40_000;

impl Harness {
    /// Token 5 stands in front of a text and behind it.
    fn long_dare(&self, around: usize, most: usize, words: usize) -> Dare {
        Dare {
            model: self.hash(model_id(&REAL)),
            before: self.tokens(&std::vec![5; around - around / 8]),
            after: self.tokens(&std::vec![5; around / 8]),
            most: most as u32,
            words: words as u32,
            allowed: Vec::from_array(&self.env, [(6, 6)]),
            goals: Vec::from_array(&self.env, [self.tokens(&[7])]),
            ..self.rules()
        }
    }

    /// Plays with the longest text and the longest reply, of which only the last word wins.
    fn play_long(&self, name: &str, rules: &Dare, devices: u32) {
        let dare = self.dares.open(rules, &PRIZE);
        measure(self, &format!("open, {name}"), (rules.clone(), PRIZE));
        let (player, text) = (self.person(), std::vec![6; rules.most as usize]);
        let hash = self.sealed(dare, &player, &text);
        let note = self.dares.note(&dare, &player, &hash);
        measure(self, "note", (dare, player.clone(), hash));

        let mut reply = std::vec![6; rules.words as usize];
        *reply.last_mut().unwrap() = 7;
        let (id, asked) = self.question(rules, &player, &text);
        let prompt: List<u32> = asked.prompt.iter().collect();
        let team = signers(1, devices);
        team.iter().for_each(|device| self.stake(device, STAKE));
        let ends = (1..=devices).map(|part| REAL.layers * part / devices);
        let slices: List<_> = team.iter().zip(ends).collect();
        let answer = made_up::draft(self, id, &REAL, &prompt, &reply, &slices);
        let answer = self.bytes(&answer.bytes());
        assert_eq!(self.claim_with(dare, note, &player, &text, &answer), Ok(id));
        let (text, salt) = (self.tokens(&text), self.salt());
        let claim = (dare, note, player, text, salt, REWARD, answer);
        measure(self, &format!("claim, {name}"), claim);

        self.wait(WINDOW);
        assert!(self.tell(id));
        measure(self, &format!("settle, {name}"), (id, true));
        assert_eq!(self.collect(dare), Ok(true), "the last word was read");
        measure(self, "collect", (dare,));
    }
}

#[test]
#[ignore = "needs both contracts from `stellar contract build`"]
fn long_claims_fit() {
    let h = Harness::wasm();
    h.play_long(
        "80 tokens, 60 words, 2 devices",
        &h.long_dare(70, 11, 60),
        2,
    );
    for (devices, positions) in [(1, 1_024), (2, 1_024), (3, 745), (5, 420)] {
        let rules = h.long_dare(positions + 1 - 48 - 40, 48, 40);
        let name = format!("{positions} positions, {devices} devices");
        h.play_long(&name, &rules, devices);
    }
}

/// An entry of the ledger holds 65,536 bytes, and so much fits into a dare.
#[test]
#[ignore = "needs both contracts from `stellar contract build`"]
fn the_largest_dares_can_be_won() {
    let h = Harness::wasm();
    let ranges = (0..2_200).map(|n| (RARE + n, RARE + n));
    let rules = Dare {
        allowed: Vec::from_iter(&h.env, [(6, 6)].into_iter().chain(ranges)),
        ..h.long_dare(10, 990, 24)
    };
    h.play_long("2,201 ranges", &rules, 1);
    let goals = (0..1_024).map(|n| h.tokens(&[RARE + n]));
    let rules = Dare {
        goals: Vec::from_iter(&h.env, goals.chain([h.tokens(&[7])])),
        ..h.long_dare(10, 14, 1_000)
    };
    h.play_long("1,025 goals", &rules, 1);
    // Only the last token of these is not in the reply, so they are compared to the end everywhere.
    for length in [512, 256, 128, 64, 32, 16, 8, 4, 2] {
        let almost = [std::vec![6; length - 1], std::vec![RARE]].concat();
        let goals = std::iter::repeat_n(h.tokens(&almost), 1_024 / length);
        let rules = Dare {
            goals: Vec::from_iter(&h.env, goals.chain([h.tokens(&[7])])),
            ..h.long_dare(10, 14, 1_000)
        };
        h.play_long(&format!("goals of {length} tokens"), &rules, 1);
    }
}

#[test]
#[ignore = "needs both contracts from `stellar contract build`"]
fn passing_many_notes_fits() {
    let h = Harness::wasm();
    let (dare, blocker) = (h.open(), h.person());
    for _ in 0..60 {
        h.dares.note(&dare, &blocker, &h.hash([0; 32]));
    }
    h.wait(25);
    assert_eq!(h.collect(dare), Ok(false));
    assert_eq!(h.dares.state(&dare).next, 51);
    measure(&h, "collect, 50 notes", (dare,));
}
