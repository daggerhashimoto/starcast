//! The tiny model that all tests use.
#![allow(dead_code, reason = "every test file uses its own part of this")]

use std::fs;
use std::path::{Path, PathBuf};
use whole_ai::judge::{Hash, Sha256};
use whole_ai::layout::Work;
use whole_ai::{Config, Verdict};
use whole_ai_engine::{Device, Hasher, Input, Model, Session, Slice, Statement};

fn testdata() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../testdata/swarm")
}

fn json(path: PathBuf) -> serde_json::Value {
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

pub fn reference() -> serde_json::Value {
    json(testdata().join("tiny.json"))
}

pub fn hash(hex: &str) -> Hash {
    std::array::from_fn(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
}

pub fn model() -> Model {
    let manifest = json(testdata().join("tiny/model.json"));
    let numbers: Vec<u8> = manifest["config"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|n| (n.as_u64().unwrap() as u32).to_le_bytes())
        .collect();
    let config = Config::from_bytes(numbers.first_chunk().unwrap());
    let roots = manifest["roots"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| hash(r.as_str().unwrap()))
        .collect();
    let model = Model::new(config, roots).unwrap();
    assert_eq!(model.id, hash(manifest["id"].as_str().unwrap()));
    model
}

pub fn section(index: u32) -> Vec<u8> {
    fs::read(testdata().join(format!("tiny/{index}-0.bin"))).unwrap()
}

pub fn slice(lo: u32, hi: u32) -> Slice {
    let mut slice = Slice::new(model(), lo, hi).unwrap();
    for index in slice.missing() {
        slice.add(index, section(index)).unwrap();
    }
    slice
}

pub const SESSION: Session = Session {
    network: [1; 32],
    contract: [2; 32],
    id: 7,
};

pub fn story() -> Vec<u32> {
    reference()["tokens"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t.as_u64().unwrap() as u32)
        .collect()
}

/// Whole numbers below a limit that look random but are the same in every run.
pub fn random(seed: u64) -> impl FnMut(u32) -> u32 {
    let mut state = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    move |limit| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        ((state >> 32) % u64::from(limit)) as u32
    }
}

fn work_hash(slice: &Slice, position: u32, device: &Hash) -> Hash {
    Hasher.hash(&[slice.work(position, device).unwrap().as_flattened()])
}

/// A device's signature over its work up to a position.
pub struct Signed {
    pub statement: Statement,
}

impl Signed {
    pub fn new(slice: &Slice, t: u32) -> Self {
        let device = Device::new(&[3; 32]);
        let signature = device.sign_work(slice, &SESSION, t, 500).unwrap();
        Self {
            statement: Statement {
                session: SESSION,
                t,
                until: 500,
                device: device.key(),
                signature,
            },
        }
    }

    /// The work hashes from a position to the signed one.
    pub fn works(&self, slice: &Slice, position: u32) -> Vec<Hash> {
        (position..=self.statement.t)
            .map(|t| work_hash(slice, t, &self.statement.device))
            .collect()
    }
}

/// A device that runs honestly and then signs something else for its last position.
pub struct Forger {
    pub slice: Slice,
    lo: u32,
    hi: u32,
    last: u32,
}

impl Forger {
    pub fn new(lo: u32, hi: u32, words: u32) -> Self {
        let tokens = &story()[..words as usize];
        let mut slice = slice(lo, hi);
        if lo == 0 {
            slice.run(0, Input::Tokens(tokens), 0).unwrap();
        } else {
            let rows = self::slice(0, lo).run(0, Input::Tokens(tokens), 0).unwrap();
            slice.run(0, Input::Rows(&rows), 0).unwrap();
        }
        Self {
            slice,
            lo,
            hi,
            last: words - 1,
        }
    }

    pub fn signed(&self) -> Signed {
        Signed::new(&self.slice, self.last)
    }

    /// Replaces one hash of the last opening, signs that, and has it judged.
    pub fn convict(&mut self, place: usize, hash: Hash, shown: Option<&[u8]>) -> Verdict {
        let mut opening = self.slice.opening(self.last).unwrap().to_vec();
        opening[32 * place..][..32].copy_from_slice(&hash);
        let bytes = 32 * self.slice.model().config.entries() as usize;
        let layers: Vec<Hash> = opening[96..]
            .chunks_exact(bytes)
            .map(|list| Hasher.hash(&[list]))
            .collect();
        let device = Device::new(&[4; 32]);
        let body = Hasher.hash(&[&device.key(), &opening[64..96], layers.as_flattened()]);
        let work = Hasher.hash(&[&opening[..64], &body]);
        let before = self.slice.chain(self.last, &device.key()).unwrap();
        let message = Work {
            network: &SESSION.network,
            contract: &SESSION.contract,
            session: SESSION.id,
            model: &self.slice.model().id,
            lo: self.lo,
            hi: self.hi,
            t: self.last,
            until: 500,
            chain: &Hasher.hash(&[&before, &work]),
        }
        .message();
        let signature = device.sign(&message);
        let statement = Statement {
            session: SESSION,
            t: self.last,
            until: 500,
            device: device.key(),
            signature,
        };
        self.slice
            .accuse(&statement, self.last, &[work], &opening, shown)
            .unwrap()
            .1
    }
}
