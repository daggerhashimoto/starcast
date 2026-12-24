//! What somebody else has worked out can be taken over, and then one layer is enough to explain any of it.

mod common;

use common::{random, section, story, Signed};
use whole_ai::layout::{LAST_NORM, LAYERS, TURNS, WORDS_IN, WORDS_OUT};
use whole_ai::{Entry, Verdict};
use whole_ai_engine::{BadInput, Cheat, Difference, Input, Slice, Unproven};

const WORDS: u32 = 24;
const CUTS: [(u32, u32); 5] = [(0, 2), (1, 4), (2, 4), (3, 5), (0, 5)];

/// A slice with all its sections that has read the first words of the story.
struct Told {
    slice: Slice,
    lo: u32,
    hi: u32,
    words: Vec<u32>,
    /// What enters the slice, if it does not start at layer 0.
    rows: Vec<i32>,
}

impl Told {
    fn new(lo: u32, hi: u32, cheat: Option<Cheat>) -> Self {
        let words = story()[..WORDS as usize].to_vec();
        let rows = match lo {
            0 => Vec::new(),
            lo => common::slice(0, lo)
                .run(0, Input::Tokens(&words), 0)
                .unwrap(),
        };
        let mut slice = common::slice(lo, hi);
        cheat.into_iter().for_each(|cheat| slice.cheat(cheat));
        let mut told = Self {
            slice: Slice::new(common::model(), lo, hi).unwrap(),
            lo,
            hi,
            words,
            rows,
        };
        slice.run(0, told.input(0, WORDS), 0).unwrap();
        told.slice = slice;
        told
    }

    fn input(&self, from: u32, to: u32) -> Input<'_> {
        let (from, to) = (from as usize, to as usize);
        if self.lo == 0 {
            return Input::Tokens(&self.words[from..to]);
        }
        let d = common::model().config.d as usize;
        Input::Rows(&self.rows[from * d..to * d])
    }

    /// The bytes behind the work hashes, and the keys and values. A graphics card keeps the same.
    fn kept(&self, from: u32, to: u32) -> (Vec<u8>, Vec<i16>) {
        let openings: Vec<_> = (from..to).map(|t| self.slice.opening(t).unwrap()).collect();
        let memory = (from..to).flat_map(|t| self.slice.memory(t).unwrap());
        (openings.concat(), memory.collect())
    }

    /// A slice that takes everything over. It has no part of the model.
    fn recalled(&self) -> Slice {
        let mut slice = Slice::new(common::model(), self.lo, self.hi).unwrap();
        let (openings, memory) = self.kept(0, WORDS);
        slice
            .recall(0, self.input(0, WORDS), &openings, &memory)
            .unwrap();
        slice
    }

    /// The row that enters a layer at a position, or the one that leaves the slice.
    fn row_into(&mut self, position: u32, layer: u32) -> Vec<i32> {
        let bytes = if layer == self.lo {
            self.slice.shown_word(position)
        } else {
            let place = common::model().config.place(Entry::Out);
            self.slice.shown(position, layer - 1, place)
        };
        let numbers = bytes.unwrap();
        let numbers = numbers.as_chunks::<4>().0.iter();
        numbers.map(|n| i32::from_le_bytes(*n)).collect()
    }
}

/// Adds the sections that are asked for.
fn give(slice: &mut Slice, sections: &[u32]) {
    for &index in sections {
        slice.add(index, section(index)).unwrap();
    }
}

#[test]
fn work_goes_on_where_another_left_off() {
    for (lo, hi) in CUTS {
        let told = Told::new(lo, hi, None);
        let mut slice = Slice::new(common::model(), lo, hi).unwrap();
        // It can take over more than once, and go back.
        for (from, to) in [(0, 9), (9, 10), (4, 15)] {
            let (openings, memory) = told.kept(from, to);
            slice
                .recall(from, told.input(from, to), &openings, &memory)
                .unwrap();
            assert_eq!(slice.len(), to as usize);
        }
        let missing = slice.missing();
        give(&mut slice, &missing);
        slice.run(15, told.input(15, WORDS), 0).unwrap();
        for t in 0..WORDS {
            assert_eq!(slice.opening(t), told.slice.opening(t), "{lo} to {hi}, {t}");
            assert_eq!(slice.memory(t), told.slice.memory(t), "{lo} to {hi}, {t}");
            assert_eq!(slice.work(t, &[5; 32]), told.slice.work(t, &[5; 32]));
            assert_eq!(slice.next(t), told.slice.next(t));
        }
    }
}

#[test]
fn one_layer_is_enough_to_show_and_to_confirm() {
    let c = common::model().config;
    let mut dice = random(1);
    for (lo, hi) in CUTS {
        let mut told = Told::new(lo, hi, None);
        let signed = Signed::new(&told.slice, WORDS - 1);
        for layer in lo..hi {
            let mut slice = told.recalled();
            give(&mut slice, &[TURNS, LAYERS + layer]);
            for place in 0..c.entries() {
                let position = [0, WORDS - 1, dice(WORDS)][dice(3) as usize];
                let row = told.row_into(position, layer);
                slice.start_at(position, layer, row).unwrap();
                let right = told.slice.shown(position, layer, place);
                assert!(right.is_some());
                assert_eq!(slice.shown(position, layer, place), right, "{place}");

                let works = signed.works(&told.slice, position);
                let ask = |slice: &mut Slice| {
                    let asked = (layer, place, 1);
                    let (case, _) = slice.ask_about(&signed.statement, position, &works, asked)?;
                    Ok::<_, Unproven>(case)
                };
                let right = ask(&mut told.slice);
                // There is no second score at position 0.
                assert!(right.is_ok() || position == 0);
                assert_eq!(ask(&mut slice), right, "{place}");
            }
        }
    }
}

#[test]
fn a_liar_shows_the_same_wrong_numbers_again() {
    let c = common::model().config;
    let lies = [
        Cheat::Nudge {
            from: 7,
            layer: 3,
            entry: Entry::Gate,
            index: 5,
        },
        Cheat::Skip { from: 7, layer: 3 },
        Cheat::Cheap,
        Cheat::Say {
            after: 7,
            token: 11,
        },
    ];
    for lie in lies {
        let mut liar = Told::new(2, 5, Some(lie));
        let mut slice = Slice::new(common::model(), 2, 5).unwrap();
        slice.cheat(lie);
        let (openings, memory) = liar.kept(0, WORDS);
        slice
            .recall(0, liar.input(0, WORDS), &openings, &memory)
            .unwrap();
        give(&mut slice, &[TURNS, LAYERS + 3]);
        for position in [6, 7, WORDS - 1] {
            let row = liar.row_into(position, 3);
            slice.start_at(position, 3, row).unwrap();
            for place in 0..c.entries() {
                let right = liar.slice.shown(position, 3, place);
                assert!(right.is_some(), "{lie:?}, {place}");
                assert_eq!(slice.shown(position, 3, place), right, "{lie:?}, {place}");
            }
        }
        // It can also go on, and stays the same liar.
        let missing = slice.missing();
        give(&mut slice, &missing);
        let rows = liar.rows[20 * c.d as usize..].to_vec();
        for slice in [&mut slice, &mut liar.slice] {
            slice.run(20, Input::Rows(&rows), 0).unwrap();
        }
        assert_eq!(slice.opening(WORDS - 1), liar.slice.opening(WORDS - 1));
    }
}

/// Has a slice accuse a device that told a lie. Returns the first position that is wrong, the
/// difference there, and what `accuse` says.
struct Accusation {
    signed: Signed,
    position: u32,
    difference: Difference,
    works: Vec<[u8; 32]>,
    opening: Vec<u8>,
    shown: Option<Vec<u8>>,
}

impl Accusation {
    fn new(right: &Slice, liar: &mut Slice) -> Self {
        let signed = Signed::new(liar, WORDS - 1);
        let position = (0..WORDS)
            .find(|&t| liar.opening(t) != right.opening(t))
            .expect("a lie leaves a trace");
        let opening = liar.opening(position).unwrap().to_vec();
        let difference = right.difference(position, &opening).unwrap();
        let shown = match difference {
            Difference::Entry { layer, place } => liar.shown(position, layer, place),
            _ => None,
        };
        Self {
            works: signed.works(liar, position),
            signed,
            position,
            difference,
            opening,
            shown,
        }
    }

    fn made_by(&self, slice: &mut Slice) -> Result<(Vec<u8>, Verdict), Unproven> {
        slice.accuse(
            &self.signed.statement,
            self.position,
            &self.works,
            &self.opening,
            self.shown.as_deref(),
        )
    }
}

#[test]
fn one_layer_is_enough_to_accuse() {
    let c = common::model().config;
    let mut dice = random(2);
    let nudge = |from, layer, place| Cheat::Nudge {
        from,
        layer,
        entry: c.entry(place).unwrap(),
        index: 0,
    };
    for (lo, hi) in CUTS {
        let mut told = Told::new(lo, hi, None);
        let mut lies: Vec<_> = (0..c.entries())
            .map(|place| nudge(dice(WORDS), lo + dice(hi - lo), place))
            .collect();
        lies.push(Cheat::Skip {
            from: 7,
            layer: hi - 1,
        });
        if hi == c.layers {
            lies.push(Cheat::Say {
                after: 11,
                token: 500,
            });
        }
        for lie in lies {
            let mut liar = Told::new(lo, hi, Some(lie));
            let case = Accusation::new(&told.slice, &mut liar.slice);
            let mut slice = told.recalled();
            assert_eq!(
                slice.difference(case.position, &case.opening),
                Some(case.difference),
                "nothing is needed to see the difference"
            );
            let layer = match case.difference {
                Difference::Entry { layer, .. } => {
                    give(&mut slice, &[TURNS]);
                    assert_eq!(case.made_by(&mut slice), Err(Unproven::Missing));
                    give(&mut slice, &[LAYERS + layer]);
                    layer
                }
                Difference::Next => {
                    give(&mut slice, &[LAST_NORM]);
                    assert_eq!(case.made_by(&mut slice), Err(Unproven::Missing));
                    give(&mut slice, &[WORDS_OUT]);
                    hi
                }
                other => panic!("{lie:?} leads to {other:?}"),
            };
            let row = told.row_into(case.position, layer);
            slice.start_at(case.position, layer, row).unwrap();
            let right = case.made_by(&mut told.slice).unwrap();
            assert!(right.1.guilty);
            assert_eq!(case.made_by(&mut slice), Ok(right), "{lie:?}");
        }
    }
}

#[test]
fn a_wrong_word_is_proven_with_the_table_alone() {
    let mut told = Told::new(0, 2, None);
    let mut forger = common::Forger::new(0, 2, 9);
    let mut wrong = forger.slice.shown_word(8).unwrap();
    wrong[4 * 63] ^= 1;
    forger.slice = Slice::new(common::model(), 0, 2).unwrap();
    let (openings, memory) = told.kept(0, 9);
    forger
        .slice
        .recall(0, told.input(0, 9), &openings, &memory)
        .unwrap();
    give(&mut forger.slice, &[WORDS_IN]);
    let hash = whole_ai::judge::Sha256::hash(&whole_ai_engine::Hasher, &[&wrong]);
    let verdict = forger.convict(2, hash, Some(&wrong));
    assert_eq!(verdict.fault, whole_ai::judge::Fault::Word { index: 63 });
    // Without the table it can still show the row, if somebody gives it.
    let mut slice = told.recalled();
    let place = common::model().config.entries();
    assert_eq!(slice.shown(8, 0, place), None);
    let row = told.row_into(8, 0);
    slice.start_at(8, 0, row).unwrap();
    assert_eq!(slice.shown(8, 0, place), told.slice.shown(8, 0, place));
}

#[test]
fn what_is_missing_is_noticed() {
    let mut told = Told::new(1, 4, None);
    let signed = Signed::new(&told.slice, WORDS - 1);
    let works = signed.works(&told.slice, 9);
    let look = |slice: &mut Slice, layer| {
        let answer = slice.ask_about(&signed.statement, 9, &works, (layer, 2, 0));
        (
            slice.shown(9, layer, 2).is_some(),
            answer.map(|_| "an answer"),
        )
    };
    let nothing = (false, Err(Unproven::Missing));
    let everything = (true, Ok("an answer"));
    let mut slice = told.recalled();
    give(&mut slice, &[LAYERS + 1, LAYERS + 2]);
    assert_eq!(look(&mut slice, 1), nothing, "the turns are not there");
    give(&mut slice, &[TURNS]);
    // The slice has the rows that entered it, so it can work from its first layer on.
    assert_eq!(look(&mut slice, 1), everything);
    assert_eq!(look(&mut slice, 2), everything);
    assert_eq!(look(&mut slice, 3), nothing, "this layer is not there");
    slice.start_at(9, 3, told.row_into(9, 3)).unwrap();
    assert_eq!(look(&mut slice, 3), nothing);
    give(&mut slice, &[LAYERS + 3]);
    assert_eq!(look(&mut slice, 3), everything);
    // A row is only good for its own place.
    let mut slice = told.recalled();
    give(&mut slice, &[TURNS, LAYERS + 3]);
    slice.start_at(8, 3, told.row_into(8, 3)).unwrap();
    assert_eq!(look(&mut slice, 3), nothing);
    slice.start_at(9, 4, told.row_into(9, 4)).unwrap();
    assert_eq!(look(&mut slice, 3), nothing);
}

#[test]
fn a_row_that_is_not_the_right_one_is_refused() {
    let mut told = Told::new(1, 4, None);
    let mut slice = told.recalled();
    for layer in 1..=4 {
        let row = told.row_into(9, layer);
        assert_eq!(slice.start_at(9, layer, row.clone()), Ok(()));
        for (position, other) in [
            (8, layer),
            (9, layer % 4 + 1),
            (WORDS, layer),
            (9, 0),
            (9, 5),
        ] {
            assert_eq!(slice.start_at(position, other, row.clone()), Err(BadInput));
        }
        assert_eq!(slice.start_at(9, layer, row[1..].to_vec()), Err(BadInput));
        for index in [0, row.len() - 1] {
            let mut wrong = row.clone();
            wrong[index] ^= 1;
            assert_eq!(slice.start_at(9, layer, wrong), Err(BadInput));
        }
    }
}

#[test]
fn a_wrong_bit_never_goes_unnoticed() {
    let mut dice = random(3);
    let device = [5; 32];
    for (lo, hi) in CUTS {
        let told = Told::new(lo, hi, None);
        let right: Vec<_> = (0..WORDS).map(|t| told.slice.work(t, &device)).collect();
        let (openings, memory) = told.kept(0, WORDS);
        let mut slice = Slice::new(common::model(), lo, hi).unwrap();
        for _ in 0..300 {
            let mut wrong = memory.clone();
            wrong[dice(memory.len() as u32) as usize] ^= 1 << dice(16);
            let taken = slice.recall(0, told.input(0, WORDS), &openings, &wrong);
            assert_eq!(taken, Err(BadInput), "the hashes cover the keys and values");

            let mut wrong = openings.clone();
            wrong[dice(openings.len() as u32) as usize] ^= 1 << dice(8);
            let taken = slice.recall(0, told.input(0, WORDS), &wrong, &memory);
            let same = (0..WORDS).all(|t| slice.work(t, &device) == right[t as usize]);
            assert!(taken.is_err() || !same, "the work hashes cover the opening");
        }
        let short = |openings, memory| {
            let mut slice = Slice::new(common::model(), lo, hi).unwrap();
            slice.recall(0, told.input(0, WORDS), openings, memory)
        };
        assert_eq!(short(&openings, &memory), Ok(()));
        assert_eq!(short(&openings[32..], &memory), Err(BadInput));
        assert_eq!(short(&openings, &memory[1..]), Err(BadInput));
        assert_eq!(short(&[], &[]), Err(BadInput));
    }
}

#[test]
fn a_slice_that_took_over_nonsense_says_nothing() {
    // The scores are not behind anything that is taken over, so only the layer itself can tell.
    let mut told = Told::new(1, 4, None);
    let (mut openings, memory) = told.kept(0, WORDS);
    let c = common::model().config;
    let bytes = openings.len() / WORDS as usize;
    let place = c.place(Entry::Scores(0));
    openings[9 * bytes + 96 + 32 * place as usize] ^= 1;
    let mut slice = Slice::new(common::model(), 1, 4).unwrap();
    slice
        .recall(0, told.input(0, WORDS), &openings, &memory)
        .unwrap();
    give(&mut slice, &[TURNS, LAYERS + 1, LAYERS + 2]);
    slice.start_at(9, 1, told.row_into(9, 1)).unwrap();
    for shown in 0..c.entries() {
        assert_eq!(slice.shown(9, 1, shown), None);
        assert_eq!(slice.shown(8, 1, shown), told.slice.shown(8, 1, shown));
    }
}
