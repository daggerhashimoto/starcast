//! The tiny model that the engine really runs, and devices that work with it.

use super::Harness;
use std::fs;
use std::path::PathBuf;
use std::vec::Vec;
use whole_ai::judge::{Hash, Sha256};
use whole_ai::Config;
use whole_ai_engine::{Cheat, Device as Signer, Hasher, Input, Model, Slice, Statement};

pub const LAYERS: u32 = 5;

fn testdata(name: &str) -> PathBuf {
    let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testdata/swarm");
    PathBuf::from(root).join(name)
}

fn json(name: &str) -> serde_json::Value {
    serde_json::from_str(&fs::read_to_string(testdata(name)).unwrap()).unwrap()
}

fn numbers(list: &serde_json::Value) -> Vec<u32> {
    let list = list.as_array().unwrap().iter();
    list.map(|n| n.as_u64().unwrap() as u32).collect()
}

fn hash(hex: &str) -> Hash {
    core::array::from_fn(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
}

pub fn model() -> Model {
    let manifest = json("tiny/model.json");
    let config: Vec<u8> = numbers(&manifest["config"])
        .into_iter()
        .flat_map(u32::to_le_bytes)
        .collect();
    let roots = manifest["roots"].as_array().unwrap().iter();
    let roots = roots.map(|r| hash(r.as_str().unwrap())).collect();
    Model::new(Config::from_bytes(config.first_chunk().unwrap()), roots).unwrap()
}

/// The first tokens of a story.
pub fn story(words: usize) -> Vec<u32> {
    numbers(&json("tiny.json")["tokens"])[..words].to_vec()
}

pub fn slice(lo: u32, hi: u32) -> Slice {
    let mut slice = Slice::new(model(), lo, hi).unwrap();
    for index in slice.missing() {
        let bytes = fs::read(testdata(&std::format!("tiny/{index}-0.bin"))).unwrap();
        slice.add(index, bytes).unwrap();
    }
    slice
}

/// Lets a slice read a text from the start. Its input is right, whatever the slice does with it.
/// The next token is wanted from position `asked` on.
pub fn read(slice: &mut Slice, lo: u32, text: &[u32], asked: u32) {
    if lo == 0 {
        slice.run(0, Input::Tokens(text), asked).unwrap();
    } else {
        let mut before = self::slice(0, lo);
        let rows = before.run(0, Input::Tokens(text), 0).unwrap();
        slice.run(0, Input::Rows(&rows), asked).unwrap();
    }
}

/// An honest slice that has read a text.
pub fn honest((lo, hi): (u32, u32), text: &[u32], asked: u32) -> Slice {
    let mut slice = slice(lo, hi);
    read(&mut slice, lo, text, asked);
    slice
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

/// A device with its slice, the text it read, and its signature over all positions.
pub struct Worker {
    pub signer: Signer,
    pub slice: Slice,
    pub layers: (u32, u32),
    pub text: Vec<u32>,
    /// The first position after which a next token was wanted.
    pub asked: u32,
    pub statement: Statement,
}

impl Worker {
    /// Lets a device read the start of the story and sign its work.
    pub fn new(
        h: &Harness,
        session: u64,
        seed: u8,
        (lo, hi): (u32, u32),
        words: usize,
        cheat: Option<Cheat>,
    ) -> Self {
        let (mut slice, text) = (slice(lo, hi), story(words));
        if let Some(cheat) = cheat {
            slice.cheat(cheat);
        }
        read(&mut slice, lo, &text, 0);
        Self::sign(h, session, seed, (lo, hi), slice, text)
    }

    /// Signs everything that a slice has run.
    pub fn sign(
        h: &Harness,
        session: u64,
        seed: u8,
        layers: (u32, u32),
        slice: Slice,
        text: Vec<u32>,
    ) -> Self {
        let signer = Signer::new(&[seed; 32]);
        let (place, t) = (h.place(session), slice.len() as u32 - 1);
        let until = h.now() + 500;
        let signature = signer.sign_work(&slice, &place, t, until).unwrap();
        let statement = Statement {
            session: place,
            t,
            until,
            device: signer.key(),
            signature,
        };
        Self {
            signer,
            slice,
            layers,
            text,
            asked: 0,
            statement,
        }
    }

    /// The work hashes from a position to the signed one.
    pub fn works(&self, position: u32) -> Vec<Hash> {
        let key = self.signer.key();
        (position..=self.statement.t)
            .map(|t| Hasher.hash(&[self.slice.work(t, &key).unwrap().as_flattened()]))
            .collect()
    }

    /// The statement and the model, as `accuse` takes them.
    pub fn claim(&self, position: u32) -> Vec<u8> {
        let works = self.works(position);
        let mut claim = self.slice.claim(&self.statement, position, &works);
        claim.extend(self.slice.model().to_bytes());
        claim
    }

    /// A case about any number of this device.
    pub fn ask_about(&mut self, position: u32, number: (u32, u32, u32)) -> Vec<u8> {
        let works = self.works(position);
        let case = self
            .slice
            .ask_about(&self.statement, position, &works, number);
        case.unwrap().0
    }
}
