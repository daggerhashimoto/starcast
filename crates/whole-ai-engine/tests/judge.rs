//! Every kind of lie is caught, and nobody honest can be convicted.

mod common;

use common::{random, slice, story, Forger, Signed, SESSION};
use whole_ai::judge::{examine, is_opening, judge, Fault, Reject, Sha256};
use whole_ai::{Config, Entry};
use whole_ai_engine::{Cheat, Difference, Hasher, Input, Slice, Unproven};

/// Runs the story through a slice, whose input comes from the honest layers before it.
fn tell(slice: &mut Slice, lo: u32, words: usize, asked: u32) {
    let tokens = &story()[..words];
    if lo == 0 {
        slice.run(0, Input::Tokens(tokens), asked).unwrap();
    } else {
        let rows = common::slice(0, lo)
            .run(0, Input::Tokens(tokens), asked)
            .unwrap();
        slice.run(0, Input::Rows(&rows), asked).unwrap();
    }
}

/// Lets a dishonest device tell the story, checks it, and returns what the judge says.
fn catch(lo: u32, hi: u32, cheat: Cheat) -> whole_ai::Verdict {
    let words = 24;
    let (mut liar, mut checker) = (slice(lo, hi), slice(lo, hi));
    liar.cheat(cheat);
    tell(&mut liar, lo, words, 0);
    tell(&mut checker, lo, words, 0);
    let signed = Signed::new(&liar, words as u32 - 1);
    let wrong = (0..words as u32)
        .find(|&t| liar.opening(t) != checker.opening(t))
        .expect("a lie leaves a trace");
    let opening = liar.opening(wrong).unwrap().to_vec();
    let shown = match checker.difference(wrong, &opening).unwrap() {
        Difference::Entry { layer, place } => liar.shown(wrong, layer, place),
        _ => None,
    };
    let works = signed.works(&liar, wrong);
    let (_, verdict) = checker
        .accuse(&signed.statement, wrong, &works, &opening, shown.as_deref())
        .unwrap();
    assert_eq!(
        (verdict.position, verdict.device, verdict.session),
        (wrong, signed.statement.device, SESSION.id)
    );
    verdict
}

/// Numbers in the row behind an entry.
fn numbers(c: &Config, entry: Entry, position: u32) -> u32 {
    let wide = matches!(entry, Entry::Scores(_) | Entry::Middle | Entry::Out);
    c.row_bytes(entry, position) / if wide { 4 } else { 2 }
}

#[test]
fn one_wrong_number_anywhere_is_caught() {
    let c = common::model().config;
    let mut dice = random(1);
    for (lo, hi) in [(0, 2), (2, 4), (3, 5)] {
        for place in 0..c.entries() {
            let entry = c.entry(place).unwrap();
            let (from, layer) = (dice(24), lo + dice(hi - lo));
            let index = dice(numbers(&c, entry, from));
            let verdict = catch(
                lo,
                hi,
                Cheat::Nudge {
                    from,
                    layer,
                    entry,
                    index,
                },
            );
            assert_eq!(
                verdict.fault,
                Fault::Number {
                    layer,
                    place,
                    index
                },
                "{entry:?} at {from}"
            );
            assert_eq!(
                (verdict.position, (verdict.said - verdict.right).abs()),
                (from, 1),
                "{entry:?} at {from}"
            );
        }
    }
}

#[test]
fn a_lazy_device_is_caught() {
    for (lo, hi, from, layer) in [(0, 5, 0, 0), (0, 2, 7, 1), (2, 5, 23, 4)] {
        let verdict = catch(lo, hi, Cheat::Skip { from, layer });
        assert!(matches!(verdict.fault, Fault::Number { layer: l, .. } if l == layer));
        assert_eq!(verdict.position, from);
    }
    assert!(matches!(
        catch(0, 5, Cheat::Cheap).fault,
        Fault::Number { layer: 0, .. }
    ));
}

#[test]
fn a_word_that_was_not_picked_is_caught() {
    for (lo, after) in [(0, 0), (3, 11), (4, 23)] {
        let token = 500;
        let verdict = catch(lo, 5, Cheat::Say { after, token });
        assert!(matches!(verdict.fault, Fault::Next { better } if better != token));
        assert_eq!(verdict.position, after);
    }
}

#[test]
fn any_number_of_an_honest_device_is_confirmed() {
    let c = common::model().config;
    let mut dice = random(2);
    let mut honest = slice(1, 4);
    tell(&mut honest, 1, 24, 0);
    let signed = Signed::new(&honest, 23);
    for place in (0..c.entries()).chain(0..c.entries()) {
        let (position, layer) = (dice(24), 1 + dice(3));
        let index = dice(numbers(&c, c.entry(place).unwrap(), position));
        let works = signed.works(&honest, position);
        let asked = (layer, place, index);
        let (case, verdict) = honest
            .ask_about(&signed.statement, position, &works, asked)
            .unwrap();
        assert!(
            !verdict.guilty && verdict.said == verdict.right,
            "{asked:?}"
        );
        assert_eq!(
            judge(&Hasher, &SESSION.network, &SESSION.contract, &case),
            Err(Reject::NoFault)
        );
        let beyond = numbers(&c, c.entry(place).unwrap(), position);
        let mut bent = case.clone();
        let at = case.len() - witness_bytes(&case, &honest, position) - 4;
        bent[at..at + 4].copy_from_slice(&beyond.to_le_bytes());
        assert_eq!(
            examine(&Hasher, &SESSION.network, &SESSION.contract, &bent),
            Err(Reject::Malformed)
        );
    }
}

/// Bytes of a case after the fault.
fn witness_bytes(case: &[u8], slice: &Slice, position: u32) -> usize {
    let claim = 8 + 4 * 4 + 32 + 64 + 4 + 32 + 32 * (slice.len() - position as usize);
    case.len()
        - claim
        - slice.model().to_bytes().len()
        - slice.opening(position).unwrap().len()
        - Fault::BYTES
}

#[test]
fn no_bent_case_convicts_an_honest_device() {
    let c = common::model().config;
    let mut dice = random(3);
    let mut honest = slice(0, 5);
    tell(&mut honest, 0, 12, 0);
    let signed = Signed::new(&honest, 11);
    for round in 0..3000 {
        let (position, layer, place) = (dice(12), dice(5), round % c.entries());
        let index = dice(numbers(&c, c.entry(place).unwrap(), position));
        let works = signed.works(&honest, position);
        let (mut case, _) = honest
            .ask_about(&signed.statement, position, &works, (layer, place, index))
            .unwrap();
        for _ in 0..1 + dice(3) {
            let at = dice(case.len() as u32) as usize;
            match dice(4) {
                0 => case[at] ^= 1 << dice(8),
                1 => case.truncate(at),
                2 => case.insert(at, dice(256) as u8),
                _ => {
                    let from = dice(case.len() as u32) as usize;
                    case[at] = case[from];
                }
            }
            if case.is_empty() {
                break;
            }
        }
        if let Ok(verdict) = judge(&Hasher, &SESSION.network, &SESSION.contract, &case) {
            let is_ours =
                whole_ai_engine::is_signed(&verdict.device, &verdict.message, &verdict.signature);
            assert!(!is_ours, "an honest device was convicted: {verdict:?}");
        }
    }
}

#[test]
fn made_up_hashes_are_caught() {
    let c = common::model().config;
    let zero = [0; 32];
    // The hash at a place of the opening is replaced, and the device can show bytes behind it.
    let hash = |bytes: &[u8]| whole_ai::judge::Sha256::hash(&Hasher, &[bytes]);
    let forger = |lo, hi| Forger::new(lo, hi, 9);

    for (lo, hi) in [(0, 2), (2, 5)] {
        for place in 0..c.entries() {
            let entry = c.entry(place).unwrap();
            let mut forger = forger(lo, hi);
            let honest = forger.slice.shown(8, lo, place).unwrap();
            for length in [honest.len() - 1, honest.len() + 2] {
                let mut row = honest.clone();
                row.resize(length, 7);
                let signed = whole_ai::judge::entry_hash(&Hasher, entry, &row).unwrap();
                let verdict = forger.convict(3 + place as usize, signed, Some(&row));
                assert_eq!(
                    verdict.fault,
                    Fault::Number {
                        layer: lo,
                        place,
                        index: 0
                    },
                    "{entry:?} with {length} bytes"
                );
            }
            if entry.is_chain() {
                let row = [&zero[..], &honest[32..]].concat();
                let signed = whole_ai::judge::entry_hash(&Hasher, entry, &row).unwrap();
                let verdict = forger.convict(3 + place as usize, signed, Some(&row));
                assert_eq!(
                    verdict.fault,
                    Fault::Chain { layer: lo, place },
                    "{entry:?} forgets the past"
                );
            }
        }
    }

    let word = forger(0, 2).slice.shown_word(8).unwrap();
    let mut wrong = word.clone();
    wrong[4 * 63] ^= 1;
    assert_eq!(
        forger(0, 2).convict(2, hash(&wrong), Some(&wrong)).fault,
        Fault::Word { index: 63 }
    );
    assert_eq!(
        forger(0, 2)
            .convict(2, hash(&word[1..]), Some(&word[1..]))
            .fault,
        Fault::Word { index: 0 }
    );

    assert_eq!(
        forger(2, 5).convict(2, zero, None).fault,
        Fault::Link,
        "base differs from in"
    );
    assert_eq!(
        forger(0, 2).convict(1, zero, None).fault,
        Fault::Link,
        "out differs from the last state"
    );
    assert_eq!(
        forger(2, 5).convict(1, [1; 32], None).fault,
        Fault::Link,
        "not a token"
    );
    let token = whole_ai::layout::next_token;
    assert_eq!(
        forger(2, 5).convict(1, token(Some(c.vocab)), None).fault,
        Fault::Link,
        "no such token"
    );
    let right = forger(2, 5).slice.next(8).unwrap();
    for wrong in [right ^ 1, (right + 200) % c.vocab] {
        assert_eq!(
            forger(2, 5).convict(1, token(Some(wrong)), None).fault,
            Fault::Next { better: right }
        );
    }
}

#[test]
fn nothing_is_said_without_a_reason() {
    let mut forger = Forger::new(2, 5, 9);
    let works = forger.signed().works(&forger.slice, 8);
    let opening = forger.slice.opening(8).unwrap().to_vec();
    let statement = forger.signed().statement;
    assert_eq!(
        forger.slice.accuse(&statement, 8, &works, &opening, None),
        Err(Unproven::Same)
    );

    let mut other_input = opening.clone();
    other_input[..32].fill(9);
    assert_eq!(
        forger
            .slice
            .accuse(&statement, 8, &works, &other_input, None),
        Err(Unproven::Same)
    );

    let mut unsigned = opening;
    unsigned[32..64].copy_from_slice(&whole_ai::layout::next_token(Some(3)));
    let result = forger.slice.accuse(&statement, 8, &works, &unsigned, None);
    assert_eq!(result, Err(Unproven::Rejected(Reject::NotSigned)));
}

#[test]
fn a_question_about_nothing_is_refused() {
    let c = common::model().config;
    let mut honest = slice(1, 4);
    tell(&mut honest, 1, 6, 0);
    let signed = Signed::new(&honest, 5);
    let works = signed.works(&honest, 5);
    let mut ask = |position, asked| {
        let answer = honest.ask_about(&signed.statement, position, &works, asked);
        answer.map(|_| "an answer")
    };
    for place in 0..c.entries() {
        let count = numbers(&c, c.entry(place).unwrap(), 5);
        assert_eq!(ask(5, (1, place, count - 1)), Ok("an answer"));
        for index in [count, count + 1, 1 << 20, u32::MAX] {
            let answer = ask(5, (1, place, index));
            assert_eq!(answer, Err(Unproven::Hidden), "{place}, {index}");
        }
    }
    let far = u32::MAX;
    for (layer, place) in [(0, 0), (4, 0), (far, 0), (1, c.entries()), (1, far)] {
        assert_eq!(ask(5, (layer, place, 0)), Err(Unproven::Hidden));
    }
    assert_eq!(ask(6, (1, 0, 0)), Err(Unproven::Hidden));
    assert_eq!(ask(far, (1, 0, 0)), Err(Unproven::Hidden));
}

#[test]
fn copied_work_cannot_be_opened() {
    let mut honest = slice(0, 2);
    tell(&mut honest, 0, 6, 0);
    let c = common::model().config;
    let (author, copier) = ([5; 32], [6; 32]);
    let opening = honest.opening(5).unwrap();
    let work = |device| Hasher.hash(&[honest.work(5, device).unwrap().as_flattened()]);
    assert!(is_opening(&Hasher, &c, 2, &author, opening, &work(&author)));
    assert!(is_opening(&Hasher, &c, 2, &copier, opening, &work(&copier)));
    // The copier has everything that the author sent, but signs it with another key.
    assert!(!is_opening(
        &Hasher,
        &c,
        2,
        &copier,
        opening,
        &work(&author)
    ));
}
