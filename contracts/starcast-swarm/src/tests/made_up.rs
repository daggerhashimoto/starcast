//! Claims and answers that devices sign without any model behind them. The contract cannot see
//! that, so they reach every limit that the tiny model is too small for.

use super::Harness;
use std::vec::Vec;
use whole_ai::judge::{Hash, Sha256};
use whole_ai::layout::{next_token, Work, MODEL_TAG};
use whole_ai::Config;
use whole_ai_engine::{Device as Signer, Hasher};

pub const UNTIL: u32 = 9_999;

fn hash(parts: &[&[u8]]) -> Hash {
    Hasher.hash(parts)
}

/// The config and the roots of a model that nobody has.
pub fn model_bytes(c: &Config) -> Vec<u8> {
    [&c.to_bytes()[..], &std::vec![7; 32 * c.sections() as usize]].concat()
}

pub fn model_id(c: &Config) -> Hash {
    hash(&[MODEL_TAG, &model_bytes(c)])
}

/// Signs a statement about the positions up to `t`.
pub fn sign(
    h: &Harness,
    session: u64,
    signer: &Signer,
    model: &Hash,
    (lo, hi): (u32, u32),
    (t, until): (u32, u32),
    chain: &Hash,
) -> [u8; 64] {
    let place = h.place(session);
    let work = Work {
        network: &place.network,
        contract: &place.contract,
        session,
        model,
        lo,
        hi,
        t,
        until,
        chain,
    };
    signer.sign(&work.message())
}

/// A claim about the last signed position, as `accuse` takes it.
pub fn claim(
    h: &Harness,
    session: u64,
    signer: &Signer,
    c: &Config,
    (lo, hi): (u32, u32),
    t: u32,
) -> Vec<u8> {
    let (before, work) = ([1; 32], [2; 32]);
    let (id, chain) = (model_id(c), hash(&[&before, &work]));
    let signature = sign(h, session, signer, &id, (lo, hi), (t, UNTIL), &chain);
    let numbers = [lo, hi, t, UNTIL].map(u32::to_le_bytes);
    [
        &session.to_le_bytes()[..],
        numbers.as_flattened(),
        &signer.key(),
        &signature,
        &t.to_le_bytes(),
        &before,
        &work,
        &model_bytes(c),
    ]
    .concat()
}

/// One slice of an answer.
#[derive(Clone)]
pub struct Part {
    pub hi: u32,
    pub until: u32,
    pub device: Hash,
    pub signature: [u8; 64],
    /// `out` and the body at every position.
    pub hashes: Vec<[Hash; 2]>,
}

/// An answer before it becomes bytes.
#[derive(Clone)]
pub struct Draft {
    pub model: Vec<u8>,
    pub tokens: Vec<u32>,
    pub parts: Vec<Part>,
}

impl Draft {
    /// The bytes that `answer` takes, written down once more from the rulebook.
    pub fn bytes(&self) -> Vec<u8> {
        let mut out = self.model.clone();
        out.extend((self.tokens.len() as u32).to_le_bytes());
        for token in &self.tokens {
            out.extend(token.to_le_bytes());
        }
        for part in &self.parts {
            out.extend(part.hi.to_le_bytes());
            out.extend(part.until.to_le_bytes());
            out.extend(part.device);
            out.extend(part.signature);
        }
        for (number, part) in (1..).zip(&self.parts) {
            for [passed, body] in &part.hashes {
                // What the last slice passed on follows from the text.
                if number < self.parts.len() {
                    out.extend(passed);
                }
                out.extend(body);
            }
        }
        out
    }
}

/// An answer that every device signed as it is. `slices` are the devices and where each one ends.
pub fn draft(
    h: &Harness,
    question: u64,
    c: &Config,
    prompt: &[u32],
    tokens: &[u32],
    slices: &[(&Signer, u32)],
) -> Draft {
    let (model, id) = (model_bytes(c), model_id(c));
    let text = [prompt, tokens].concat();
    let count = text.len() - 1;
    let mut inputs: Vec<Hash> = text[..count]
        .iter()
        .map(|token| hash(&[&token.to_le_bytes()]))
        .collect();
    let mut lo = 0;
    let parts = slices.iter().map(|&(signer, hi)| {
        let mut chain = [0; 32];
        let hashes = (0..count).map(|t| {
            let next = (t + 1 >= prompt.len()).then(|| text[t + 1]);
            let ends = hi == c.layers;
            let out = if ends {
                next_token(next)
            } else {
                hash(&[&[1], &inputs[t]])
            };
            let body = hash(&[&[2], &inputs[t]]);
            chain = hash(&[&chain, &hash(&[&inputs[t], &out, &body])]);
            inputs[t] = out;
            [out, body]
        });
        let hashes = hashes.collect();
        let last = (count as u32 - 1, UNTIL);
        let signature = sign(h, question, signer, &id, (lo, hi), last, &chain);
        lo = hi;
        Part {
            hi,
            until: UNTIL,
            device: signer.key(),
            signature,
            hashes,
        }
    });
    let parts = parts.collect();
    Draft {
        model,
        tokens: tokens.to_vec(),
        parts,
    }
}
