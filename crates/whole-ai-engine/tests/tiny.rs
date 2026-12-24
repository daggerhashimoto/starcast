//! Runs the tiny model in `testdata/swarm` and compares it with the reference in `ml/whole_ai.py`.

mod common;

use common::{reference, slice};
use whole_ai_engine::Input;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn every_way_of_cutting_and_batching_gives_the_reference() {
    let reference = reference();
    let device = common::hash(reference["device"].as_str().unwrap());
    let tokens: Vec<u32> = reference["tokens"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t.as_u64().unwrap() as u32)
        .collect();
    for batch in [1, 3, 8, 13, tokens.len()] {
        let mut rows = vec![Vec::new(); tokens.len().div_ceil(batch)];
        for cut in reference["slices"].as_array().unwrap() {
            let (lo, hi) = (
                cut["lo"].as_u64().unwrap() as u32,
                cut["hi"].as_u64().unwrap() as u32,
            );
            let mut slice = slice(lo, hi);
            for (i, (tokens, rows)) in tokens.chunks(batch).zip(&mut rows).enumerate() {
                let input = if lo == 0 {
                    Input::Tokens(tokens)
                } else {
                    Input::Rows(rows)
                };
                *rows = slice.run((i * batch) as u32, input, 0).unwrap();
            }
            for (t, right) in (0..).zip(cut["positions"].as_array().unwrap()) {
                let [into, out, body] = slice.work(t, &device).unwrap();
                let sum = slice.sum(t).unwrap();
                for (name, hash) in [("in", into), ("out", out), ("body", body), ("sum", sum)] {
                    assert_eq!(
                        right[name].as_str().unwrap(),
                        hex(&hash),
                        "{name} of layers {lo} to {hi}, position {t}, batches of {batch}"
                    );
                }
                let chain = slice.chain(t + 1, &device).unwrap();
                assert_eq!(right["chain"].as_str().unwrap(), hex(&chain));
            }
            let last = &reference["lists"];
            let opening = slice.opening(last["t"].as_u64().unwrap() as u32).unwrap();
            let layers = &last["layers"].as_array().unwrap()[lo as usize..hi as usize];
            let lists: String = layers
                .iter()
                .flat_map(|l| l.as_array().unwrap())
                .map(|h| h.as_str().unwrap())
                .collect();
            assert_eq!(hex(&opening[96..]), lists);
        }
    }
}

#[test]
fn going_back_leaves_no_trace() {
    let story = [1, 403, 407, 261, 378];
    let mut straight = slice(0, 5);
    straight.run(0, Input::Tokens(&story), 0).unwrap();
    let mut wavering = slice(0, 5);
    wavering
        .run(0, Input::Tokens(&[1, 403, 9, 9, 9, 9, 9]), 0)
        .unwrap();
    wavering.run(2, Input::Tokens(&story[2..]), 0).unwrap();
    assert_eq!(wavering.len(), 5);
    assert_eq!(wavering.opening(4), straight.opening(4));
    assert_eq!(wavering.next(4), straight.next(4));
}

#[test]
fn odd_input_is_refused() {
    let mut first = slice(0, 2);
    assert!(
        first.run(0, Input::Tokens(&[512]), 0).is_err(),
        "no such token"
    );
    assert!(first.run(1, Input::Tokens(&[1]), 0).is_err(), "a gap");
    assert!(first.run(0, Input::Tokens(&[]), 0).is_err());
    assert!(
        first.run(0, Input::Rows(&[0; 64]), 0).is_err(),
        "rows for the slice that reads words"
    );
    let mut second = slice(2, 5);
    assert!(second.run(0, Input::Rows(&[0; 63]), 0).is_err());
    assert!(
        second.run(0, Input::Rows(&[0; 64 * 1025]), 0).is_err(),
        "longer than the longest conversation"
    );
    for extreme in [i32::MIN, i32::MAX, 0, -1] {
        second.run(0, Input::Rows(&[extreme; 64 * 3]), 0).unwrap();
    }
}
