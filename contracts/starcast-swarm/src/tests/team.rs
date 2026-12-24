//! Devices that work out an answer together, with the real tiny model.

use super::made_up::{Draft, Part};
use super::tiny::{model, slice, Worker};
use super::{Harness, Question};
use std::vec::Vec;
use whole_ai_engine::{Cheat, Input, Slice};

/// Devices and the layers at which their slices end.
pub type Team<'a> = &'a [(u8, u32)];

/// Lets devices work out the answer to a question on the ledger.
pub fn work_out(
    h: &Harness,
    question: u64,
    team: Team,
    cheat: Option<(usize, Cheat)>,
) -> (Vec<Worker>, Draft) {
    solve(h, question, &h.swarm.question(&question), team, cheat)
}

/// Lets devices work out an answer together, one after the other for every word. Nobody has to have
/// asked the question yet.
pub fn solve(
    h: &Harness,
    question: u64,
    asked: &Question,
    team: Team,
    cheat: Option<(usize, Cheat)>,
) -> (Vec<Worker>, Draft) {
    let mut text: Vec<u32> = asked.prompt.iter().collect();
    let first_asked = text.len() as u32 - 1;
    let mut lo = 0;
    let layers: Vec<(u32, u32)> = team
        .iter()
        .map(|&(_, hi)| (std::mem::replace(&mut lo, hi), hi))
        .collect();
    let mut slices: Vec<Slice> = layers.iter().map(|&(lo, hi)| slice(lo, hi)).collect();
    if let Some((who, cheat)) = cheat {
        slices[who].cheat(cheat);
    }
    let (mut from, mut tokens) = (0, Vec::new());
    while tokens.len() < asked.words as usize && tokens.last() != Some(&asked.stop) {
        let mut rows = Vec::new();
        for slice in &mut slices {
            let input = if slice.starts() {
                Input::Tokens(&text[from..])
            } else {
                Input::Rows(&rows)
            };
            rows = slice.run(from as u32, input, first_asked).unwrap();
        }
        from = text.len();
        let last = slices.last().unwrap();
        tokens.push(last.next(from as u32 - 1).unwrap());
        text.extend(tokens.last());
    }
    text.pop();
    let workers = slices.into_iter().zip(layers).zip(team);
    let workers: Vec<Worker> = workers
        .map(|((slice, layers), &(seed, _))| Worker {
            asked: first_asked,
            ..Worker::sign(h, question, seed, layers, slice, text.clone())
        })
        .collect();
    let draft = Draft {
        model: model().to_bytes(),
        tokens,
        parts: workers.iter().map(part).collect(),
    };
    (workers, draft)
}

fn part(worker: &Worker) -> Part {
    let key = worker.signer.key();
    let works = (0..worker.slice.len() as u32).map(|t| worker.slice.work(t, &key).unwrap());
    Part {
        hi: worker.layers.1,
        until: worker.statement.until,
        device: worker.signer.key(),
        signature: worker.statement.signature,
        hashes: works.map(|[_, out, body]| [out, body]).collect(),
    }
}
