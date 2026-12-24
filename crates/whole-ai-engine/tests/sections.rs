//! Sections that are not the ones of the model are refused, whether they come in one piece or in many.

mod common;

use common::{hash, model, random, section};
use whole_ai::layout::{LAST_NORM, LAYERS, TURNS, WORDS_IN, WORDS_OUT};
use whole_ai_engine::{BadModel, Checker, Model, Section};

const KINDS: [u32; 5] = [WORDS_IN, WORDS_OUT, TURNS, LAST_NORM, LAYERS + 3];

fn in_pieces(
    model: &Model,
    index: u32,
    bytes: &[u8],
    mut next: impl FnMut() -> usize,
) -> Result<(), BadModel> {
    let mut checker = Checker::new(model, index)?;
    let mut rest = bytes;
    while !rest.is_empty() {
        let (piece, after) = rest.split_at(next().min(rest.len()));
        checker.take(piece)?;
        rest = after;
    }
    checker.finish()
}

/// Checks a section in both ways, and in pieces of several sizes.
fn check(model: &Model, index: u32, bytes: &[u8]) -> Result<(), BadModel> {
    let whole = Section::check(model, index, bytes.to_vec()).map(|_| ());
    let mut size = random(5);
    assert_eq!(in_pieces(model, index, bytes, || bytes.len()), whole);
    assert_eq!(in_pieces(model, index, bytes, || 1), whole);
    assert_eq!(
        in_pieces(model, index, bytes, || size(3000) as usize),
        whole
    );
    whole
}

#[test]
fn a_section_of_the_model_is_taken() {
    for index in 0..model().config.sections() {
        assert_eq!(check(&model(), index, &section(index)), Ok(()));
    }
    assert!(Checker::new(&model(), model().config.sections()).is_err());
}

#[test]
fn a_section_with_a_wrong_byte_or_length_is_refused() {
    let model = model();
    for index in KINDS {
        let right = section(index);
        for at in [0, right.len() / 2, right.len() - 1] {
            let mut wrong = right.clone();
            wrong[at] ^= 1;
            assert_eq!(check(&model, index, &wrong), Err(BadModel::Fingerprint));
        }
        let long = [&right[..], &[0]].concat();
        for wrong in [&right[1..], &long, &[]] {
            assert_eq!(check(&model, index, wrong), Err(BadModel::Length));
        }
    }
    assert_eq!(
        check(&model, WORDS_IN, &section(LAYERS)),
        Err(BadModel::Length)
    );
}

/// A model can have any fingerprint, so its numbers have to keep to the limits too.
#[test]
fn a_section_that_breaks_the_limits_is_refused() {
    // The first leaf of these starts with the scale of a row, or with the scale of a norm.
    for index in [WORDS_IN, WORDS_OUT, LAST_NORM, LAYERS + 3] {
        let mut bytes = section(index);
        bytes[..4].copy_from_slice(&(-1_i32).to_le_bytes());
        let mut model = model();
        model.roots[index as usize] = root(&model, index, &bytes);
        assert_eq!(check(&model, index, &bytes), Err(BadModel::Limits));
    }
    let mut bytes = section(TURNS);
    let last = bytes.len() - 2;
    bytes[last..].copy_from_slice(&16_385_i16.to_le_bytes());
    let mut model = model();
    model.roots[TURNS as usize] = root(&model, TURNS, &bytes);
    assert_eq!(check(&model, TURNS, &bytes), Err(BadModel::Limits));
}

/// The root of the tree over the leaves of a section, worked out in the simplest way.
fn root(model: &Model, index: u32, bytes: &[u8]) -> [u8; 32] {
    let c = &model.config;
    let digest = |parts: &[&[u8]]| {
        use whole_ai::judge::Sha256;
        whole_ai_engine::Hasher.hash(parts)
    };
    let row = |columns: u32| 8 + columns as usize;
    let norm = 4 + 4 * c.d as usize;
    let sizes: Vec<(u32, usize)> = match index {
        WORDS_IN | WORDS_OUT => vec![(c.vocab, row(c.d))],
        TURNS => vec![(c.positions, 2 * c.head as usize)],
        LAST_NORM => vec![(1, norm)],
        _ => vec![
            (2, norm),
            (c.heads * c.head + 2 * c.groups * c.head, row(c.d)),
            (c.d, row(c.heads * c.head)),
            (2 * c.ff, row(c.d)),
            (c.d, row(c.ff)),
        ],
    };
    let mut rest = bytes;
    let mut level = Vec::new();
    for (count, size) in sizes {
        for _ in 0..count {
            let (leaf, after) = rest.split_at(size);
            level.push(digest(&[&[0], leaf]));
            rest = after;
        }
    }
    assert!(rest.is_empty());
    let mut empty = hash(&"00".repeat(32));
    while level.len() > 1 {
        let pairs = level.chunks(2);
        level = pairs
            .map(|pair| digest(&[&[1], &pair[0], pair.get(1).unwrap_or(&empty)]))
            .collect();
        empty = digest(&[&[1], &empty, &empty]);
    }
    level[0]
}
