//! Whatever a device signs for an answer can also be proved wrong, because the case about it fits.

use super::big::BIG;
use super::court::Forger;
use super::tiny::{model, random, Worker};
use super::Harness;
use crate::limits::{can_prove, can_show, proof_sizes, CASE_MAX, CLAIM, LISTS};
use whole_ai::judge::entry_hash;
use whole_ai::layout::next_token;
use whole_ai::{Config, Entry, Fault};
use whole_ai_engine::Hasher;

/// Bytes of a case in front of its proof.
fn head(c: &Config, layers: u32, later: u32) -> usize {
    let model = Config::BYTES as u32 + 32 * c.sections();
    let lists = LISTS + 32 * layers * c.entries();
    (CLAIM + 32 * later + model + lists) as usize + Fault::BYTES
}

#[test]
fn every_kind_of_proof_has_the_size_that_is_expected() {
    let h = Harness::new();
    let c = model().config;
    let (layers, position) = (3, 8);
    let mut honest = Worker::new(&h, 1, 1, (2, 5), 12, None);
    let mut longest = |entries: &[Entry]| {
        let sizes = entries.iter().map(|&entry| {
            let case = honest.ask_about(position, (3, c.place(entry), 0));
            case.len() - head(&c, layers, 11 - position)
        });
        sizes.max().unwrap() as u32
    };
    let turned = longest(&[Entry::Queries, Entry::Keys(1)]);
    let scores = longest(&[Entry::Scores(2)]);
    let mixed = longest(&[Entry::Mixed]);
    let middle = longest(&[Entry::Middle]);
    let gate = longest(&[Entry::Gate, Entry::Up]);
    let out = longest(&[Entry::Out]);
    let values = longest(&[Entry::Values(1, 0)]);

    // Only a device that cheats gives a case of the last two kinds.
    let forged = |at: usize, hash, shown: Option<&[u8]>| {
        let (case, verdict) = Forger::new(2, 5).forge(&h, 1, (at, hash), shown);
        (verdict.fault, (case.len() - head(&c, layers, 0)) as u32)
    };
    let better = Forger::new(2, 5).slice.next(position).unwrap();
    let (fault, next) = forged(1, next_token(Some(better ^ 1)), None);
    assert_eq!(fault, Fault::Next { better });
    let chains = [Entry::Keys(1), Entry::Values(1, 0)].map(|entry| {
        let place = c.place(entry);
        let mut row = Forger::new(2, 5).slice.shown(position, 2, place).unwrap();
        row[0] ^= 1;
        let hash = entry_hash(&Hasher, entry, &row).unwrap();
        let (fault, size) = forged(3 + place as usize, hash, Some(&row));
        assert_eq!(fault, Fault::Chain { layer: 2, place });
        size
    });
    let chain = chains.into_iter().max().unwrap();

    let expected = [turned, scores, mixed, middle, gate, out, chain, next];
    assert_eq!(proof_sizes(&c, layers, position), expected);
    assert!(values < turned);
    let mut word = Forger::new(0, 2);
    let mut row = word.slice.shown_word(position).unwrap();
    row[0] ^= 1;
    let hash = whole_ai::judge::Sha256::hash(&Hasher, &[&row]);
    let (case, verdict) = word.forge(&h, 1, (2, hash), Some(&row));
    assert_eq!(verdict.fault, Fault::Word { index: 0 });
    assert!(((case.len() - head(&c, 2, 0)) as u32) < next);
}

#[test]
fn a_proof_that_does_not_fit_is_noticed() {
    let big = Config {
        positions: 4096,
        ..BIG
    };
    assert!(can_prove(&big, 24, 1023), "one device with the whole model");
    let positions = |layers| {
        (0..4096)
            .take_while(|t| can_prove(&big, layers, *t))
            .count()
    };
    assert_eq!([1, 5, 12, 24].map(positions), [1818, 1758, 1652, 1471]);

    // Too long for these are the lists of two positions, three states, and two states with gates.
    let deep = Config { layers: 128, ..big };
    let wide = Config { d: 16_000, ..big };
    let gated = Config { ff: 24_575, ..big };
    for (c, layers) in [(deep, 63), (wide, 1), (gated, 24)] {
        assert!(
            !can_prove(&c, layers, 0) && can_show(&c, layers, 0),
            "{c:?}"
        );
    }
}

/// Whether the longest cases about these positions fit, each of them counted on its own.
fn each_fits(c: &Config, layers: u32, t: u32) -> bool {
    let mut positions = (0..=t).step_by(97).chain([t]);
    positions.all(|position| {
        let longest = proof_sizes(c, layers, position).into_iter().max().unwrap();
        head(c, layers, t - position) + longest as usize <= CASE_MAX as usize
    })
}

#[test]
fn whatever_fits_into_a_proof_can_be_shown() {
    let mut dice = random(8);
    let (mut fits, mut tried) = (0, 0);
    while fits < 1_000 {
        let heads = 1 << dice(6);
        let c = Config {
            d: 1 + dice(16_384),
            layers: 1 + dice(128),
            heads,
            groups: heads >> dice(3).min(heads.trailing_zeros()),
            head: 2 * (1 + dice(128)),
            ff: 1 + dice(24_575),
            vocab: 1 + dice(1 << 20),
            positions: 4096,
            ms: 1,
        };
        assert!(c.is_valid() || c.heads * c.head > 16_384, "{c:?}");
        let (layers, t) = (1 + dice(c.layers), dice(4096));
        assert_eq!(can_prove(&c, layers, t), each_fits(&c, layers, t), "{c:?}");
        tried += 1;
        if can_prove(&c, layers, t) {
            fits += 1;
            assert!(
                (0..=t).step_by(97).all(|p| can_show(&c, layers, p)),
                "{c:?}"
            );
        }
    }
    assert!(tried > 2 * fits, "most of these shapes are too large");
}
