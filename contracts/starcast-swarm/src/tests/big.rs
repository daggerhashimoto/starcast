//! One position of a model as big as the ones we want to run. Its weights are not needed for this:
//! the rows are random, and of the model only the leaves exist that a case shows. Every hash and
//! signature is real.

use super::made_up::sign;
use super::tiny::random;
use super::Harness;
use std::boxed::Box;
use std::collections::BTreeMap;
use std::vec::Vec;
use whole_ai::judge::{Hash, Sha256};
use whole_ai::layout::{depth, next_token, LAST_NORM, LAYERS, TURNS, WORDS_IN, WORDS_OUT};
use whole_ai::layout::{Matrix, MODEL_TAG};
use whole_ai::{Config, Entry, Fault};
use whole_ai_engine::{Device as Signer, Hasher};

pub const BIG: Config = Config {
    d: 1536,
    layers: 24,
    heads: 16,
    groups: 2,
    head: 128,
    ff: 4608,
    vocab: 130_560,
    positions: 1024,
    ms: 92_682,
};

fn hash(parts: &[&[u8]]) -> Hash {
    Hasher.hash(parts)
}

/// A row with its length in front.
fn sized(row: &[u8]) -> Vec<u8> {
    [&(row.len() as u32).to_le_bytes(), row].concat()
}

/// What is said to be wrong, and the bytes that prove it.
pub type Proof = (Fault, Vec<u8>);

pub struct Scene {
    c: Config,
    /// The device that signs it has a key made from this.
    seed: u8,
    dice: Box<dyn FnMut(u32) -> u32>,
    layers: (u32, u32),
    position: u32,
    /// The leaves of the model that exist, by section and place.
    leaves: BTreeMap<(u32, u32), Vec<u8>>,
    /// The chain before the position.
    before: Hash,
    /// What enters the slice, what it passes on, and the row that enters its first layer.
    ends: [Hash; 3],
    /// The hashes that matter in the lists, by layer and place.
    lists: BTreeMap<(u32, u32), Hash>,
}

impl Scene {
    pub fn new(c: &Config, seed: u8, layers: (u32, u32), position: u32) -> Self {
        Self {
            c: *c,
            seed,
            dice: Box::new(random(9)),
            layers,
            position,
            leaves: BTreeMap::new(),
            before: [1; 32],
            ends: [[2; 32], [3; 32], [4; 32]],
            lists: BTreeMap::new(),
        }
    }

    pub fn signer(&self) -> Signer {
        Signer::new(&[self.seed; 32])
    }

    fn longs(&mut self, count: u32) -> Vec<u8> {
        let mut long = || (self.dice)(1 << 20) as i32 - (1 << 19);
        (0..count).flat_map(|_| long().to_le_bytes()).collect()
    }

    fn shorts(&mut self, count: u32) -> Vec<u8> {
        let mut short = || (self.dice)(1 << 16) as u16;
        (0..count).flat_map(|_| short().to_le_bytes()).collect()
    }

    fn entry(&mut self, layer: u32, entry: Entry, hash: Hash) {
        self.lists.insert((layer, self.c.place(entry)), hash);
    }

    fn weights(&mut self, section: u32, place: u32, columns: u32) {
        let head = [1 << 20, 30].map(u32::to_le_bytes);
        let row = (0..columns).map(|_| (self.dice)(256) as u8);
        let leaf = head.as_flattened().iter().copied().chain(row).collect();
        self.leaves.insert((section, place), leaf);
    }

    fn norm(&mut self, section: u32, place: u32) {
        let gains = self.longs(self.c.d);
        let leaf = [&8u32.to_le_bytes()[..], &gains].concat();
        self.leaves.insert((section, place), leaf);
    }

    /// A node of a section's tree. Those above no leaf that exists have a made-up hash.
    fn node(&self, section: u32, level: u32, place: u32) -> Hash {
        let is_below = |(s, leaf): &(u32, u32)| *s == section && leaf >> level == place;
        if !self.leaves.keys().any(is_below) {
            return [9; 32];
        }
        if level == 0 {
            return hash(&[&[0], &self.leaves[&(section, place)]]);
        }
        let [left, right] = [0, 1].map(|side| self.node(section, level - 1, 2 * place + side));
        hash(&[&[1], &left, &right])
    }

    /// A leaf and its path to the root.
    fn leaf(&self, section: u32, place: u32) -> Vec<u8> {
        let levels = 0..depth(self.c.leaves(section));
        let path = levels.flat_map(|level| self.node(section, level, (place >> level) ^ 1));
        let leaf = self.leaves[&(section, place)].iter().copied();
        leaf.chain(path).collect()
    }

    /// The last layer of the slice.
    fn last(&self) -> u32 {
        self.layers.1 - 1
    }

    /// A row that is not right, signed as an entry of the last layer.
    fn wrong(&mut self, entry: Entry, row: &[u8], index: u32) -> Fault {
        let layer = self.last();
        self.entry(layer, entry, hash(&[row]));
        Fault::Number {
            layer,
            place: self.c.place(entry),
            index,
        }
    }

    /// A mixed value takes a score and a part of the values of every position.
    pub fn mixed(&mut self) -> Proof {
        let (layer, head, part) = (self.last(), self.c.heads - 1, self.c.parts() - 1);
        let shown = self.shorts(self.c.inner());
        let scores = self.longs(self.position + 1);
        let values: Vec<_> = (0..=self.position).map(|_| self.shorts(32)).collect();
        let chain = values
            .iter()
            .fold([0; 32], |chain, part| hash(&[&chain, part]));
        self.entry(layer, Entry::Scores(head), hash(&[&scores]));
        self.entry(layer, Entry::Values(self.c.group_of(head), part), chain);
        let fault = self.wrong(Entry::Mixed, &shown, self.c.inner() - 1);
        (fault, [sized(&shown), scores, values.concat()].concat())
    }

    /// The score of the first position takes the hashes of all keys after it.
    pub fn score(&mut self) -> Proof {
        let (layer, head) = (self.last(), self.c.heads - 1);
        let shown = self.longs(self.position + 1);
        let (queries, keys) = (self.shorts(self.c.inner()), self.shorts(self.c.head));
        let later: Vec<Hash> = (0..self.position)
            .map(|t| hash(&[&t.to_le_bytes()]))
            .collect();
        let first = hash(&[&[0; 32], &hash(&[&keys])]);
        let chain = later
            .iter()
            .fold(first, |chain, keys| hash(&[&chain, keys]));
        self.entry(layer, Entry::Queries, hash(&[&queries]));
        self.entry(layer, Entry::Keys(self.c.group_of(head)), chain);
        let fault = self.wrong(Entry::Scores(head), &shown, 0);
        let shown = sized(&shown);
        (
            fault,
            [&shown[..], &queries, &[0; 32], &keys, later.as_flattened()].concat(),
        )
    }

    /// The last number of the row that leaves a layer.
    pub fn out(&mut self) -> Proof {
        let (layer, index) = (self.last(), self.c.d - 1);
        let place = self.c.leaf(Matrix::Down, index);
        self.weights(LAYERS + layer, place, self.c.ff);
        let (shown, state) = (self.longs(self.c.d), self.longs(self.c.d));
        let (gate, up) = (self.shorts(self.c.ff), self.shorts(self.c.ff));
        self.entry(layer, Entry::Middle, hash(&[&state]));
        self.entry(layer, Entry::Gate, hash(&[&gate]));
        self.entry(layer, Entry::Up, hash(&[&up]));
        let fault = self.wrong(Entry::Out, &shown, index);
        let weights = self.leaf(LAYERS + layer, place);
        (fault, [sized(&shown), state, gate, up, weights].concat())
    }

    /// The last number of the row after attention.
    pub fn middle(&mut self) -> Proof {
        let (layer, index) = (self.last(), self.c.d - 1);
        let place = self.c.leaf(Matrix::Mix, index);
        self.weights(LAYERS + layer, place, self.c.inner());
        let (shown, state) = (self.longs(self.c.d), self.longs(self.c.d));
        let mixed = self.shorts(self.c.inner());
        self.entry(layer - 1, Entry::Out, hash(&[&state]));
        self.entry(layer, Entry::Mixed, hash(&[&mixed]));
        let fault = self.wrong(Entry::Middle, &shown, index);
        let weights = self.leaf(LAYERS + layer, place);
        (fault, [sized(&shown), state, mixed, weights].concat())
    }

    /// The last number of a gate.
    pub fn gate(&mut self) -> Proof {
        let (layer, index) = (self.last(), self.c.ff - 1);
        let place = self.c.leaf(Matrix::Gate, index);
        self.norm(LAYERS + layer, 1);
        self.weights(LAYERS + layer, place, self.c.d);
        let (shown, state) = (self.shorts(self.c.ff), self.longs(self.c.d));
        self.entry(layer, Entry::Middle, hash(&[&state]));
        let fault = self.wrong(Entry::Gate, &shown, index);
        let [norm, weights] = [1, place].map(|leaf| self.leaf(LAYERS + layer, leaf));
        (fault, [sized(&shown), state, norm, weights].concat())
    }

    /// The last number of a query.
    pub fn query(&mut self) -> Proof {
        let (layer, index) = (self.last(), self.c.inner() - 1);
        let places = [index - self.c.head / 2, index].map(|row| self.c.leaf(Matrix::Query, row));
        self.norm(LAYERS + layer, 0);
        for place in places {
            self.weights(LAYERS + layer, place, self.c.d);
        }
        let turn = self.shorts(self.c.head);
        let turn = turn
            .as_chunks()
            .0
            .iter()
            .map(|n| (i16::from_le_bytes(*n) / 2).to_le_bytes());
        let turn = turn.flatten().collect();
        self.leaves.insert((TURNS, self.position), turn);
        let (shown, state) = (self.shorts(self.c.inner()), self.longs(self.c.d));
        self.entry(layer - 1, Entry::Out, hash(&[&state]));
        let fault = self.wrong(Entry::Queries, &shown, index);
        let norm = self.leaf(LAYERS + layer, 0);
        let weights = places
            .map(|place| self.leaf(LAYERS + layer, place))
            .concat();
        let turn = self.leaf(TURNS, self.position);
        (fault, [sized(&shown), state, norm, weights, turn].concat())
    }

    /// The last number of the row that a word begins with.
    pub fn word(&mut self) -> Proof {
        let (token, index) = (self.c.vocab - 1, self.c.d - 1);
        self.weights(WORDS_IN, token, self.c.d);
        let (shown, token_bytes) = (self.longs(self.c.d), token.to_le_bytes());
        self.ends[0] = hash(&[&token_bytes]);
        self.ends[2] = hash(&[&shown]);
        let weights = self.leaf(WORDS_IN, token);
        (
            Fault::Word { index },
            [&sized(&shown)[..], &token_bytes, &weights].concat(),
        )
    }

    /// Values that do not continue those of the position before, whose lists are needed for this.
    pub fn chain(&mut self) -> Proof {
        let (layer, entry) = (self.last(), Entry::Values(1, 3));
        let (shown, values) = ([5; 32], self.shorts(32));
        let earlier = Self::new(&self.c, self.seed, self.layers, self.position - 1);
        self.before = hash(&[&earlier.before, &earlier.work()]);
        self.entry(layer, entry, hash(&[&shown, &values]));
        let place = self.c.place(entry);
        let proof = [
            &shown[..],
            &sized(&values),
            &earlier.before,
            &earlier.opening(),
        ]
        .concat();
        (Fault::Chain { layer, place }, proof)
    }

    /// The device names a token that no weight speaks for.
    pub fn next(&mut self) -> Proof {
        let (named, better) = (self.c.vocab - 1, self.c.vocab - 2);
        self.norm(LAST_NORM, 0);
        self.weights(WORDS_OUT, named, self.c.d);
        let state = self.longs(self.c.d);
        self.ends[1] = next_token(Some(named));
        let layer = self.last();
        self.entry(layer, Entry::Out, hash(&[&state]));
        // Weights with the sign of the state, where all gains are above zero.
        let gains = std::vec![4096i32; self.c.d as usize]
            .into_iter()
            .flat_map(i32::to_le_bytes);
        let norm = 8u32.to_le_bytes().into_iter().chain(gains).collect();
        self.leaves.insert((LAST_NORM, 0), norm);
        let mut weights = self.leaves[&(WORDS_OUT, named)].clone();
        for (weight, number) in weights[8..].iter_mut().zip(state.as_chunks::<4>().0) {
            *weight = if i32::from_le_bytes(*number) < 0 {
                -127i8 as u8
            } else {
                127
            };
        }
        self.leaves.insert((WORDS_OUT, better), weights);
        let words = [named, better]
            .map(|token| self.leaf(WORDS_OUT, token))
            .concat();
        let proof = [state, self.leaf(LAST_NORM, 0), words].concat();
        (Fault::Next { better }, proof)
    }

    /// The row that leaves the last layer, for `show`.
    pub fn shown_state(&mut self) -> Vec<u8> {
        let (layer, row) = (self.last(), self.longs(self.c.d));
        self.entry(layer, Entry::Out, hash(&[&row]));
        row
    }

    /// The hashes `in`, `out` and `base`, and the lists of all layers.
    pub fn opening(&self) -> Vec<u8> {
        let ((lo, hi), entries) = (self.layers, self.c.entries());
        let places = (lo..hi).flat_map(|layer| (0..entries).map(move |place| (layer, place)));
        let lists = places.flat_map(|at| self.lists.get(&at).copied().unwrap_or([8; 32]));
        let ends = self.ends.as_flattened().iter().copied();
        ends.chain(lists).collect()
    }

    fn work(&self) -> Hash {
        let opening = self.opening();
        let lists = opening[96..].chunks(32 * self.c.entries() as usize);
        let layers: Vec<Hash> = lists.map(|list| hash(&[list])).collect();
        let key = self.signer().key();
        let body = hash(&[&key, &opening[64..96], layers.as_flattened()]);
        hash(&[&opening[..64], &body])
    }

    /// The config and the roots.
    fn model(&self) -> Vec<u8> {
        let roots = (0..self.c.sections()).flat_map(|s| self.node(s, depth(self.c.leaves(s)), 0));
        self.c.to_bytes().into_iter().chain(roots).collect()
    }

    pub fn model_id(&self) -> Hash {
        hash(&[MODEL_TAG, &self.model()])
    }

    /// The claim as `accuse` takes it, about a position with `later` more after it.
    pub fn claim(&self, h: &Harness, session: u64, later: u32) -> Vec<u8> {
        let (signer, work) = (self.signer(), self.work());
        let later: Vec<Hash> = (0..later).map(|t| hash(&[&t.to_le_bytes()])).collect();
        let chain = hash(&[&self.before, &work]);
        let chain = later
            .iter()
            .fold(chain, |chain, work| hash(&[&chain, work]));
        let (t, until) = (self.position + later.len() as u32, h.now() + 1_000);
        let (model, id) = (self.model(), self.model_id());
        let signature = sign(h, session, &signer, &id, self.layers, (t, until), &chain);
        let numbers = [self.layers.0, self.layers.1, t, until].map(u32::to_le_bytes);
        [
            &session.to_le_bytes()[..],
            numbers.as_flattened(),
            &signer.key(),
            &signature,
            &self.position.to_le_bytes(),
            &self.before,
            &work,
            later.as_flattened(),
            &model,
        ]
        .concat()
    }

    /// The case that `prove` takes.
    pub fn case(&self, h: &Harness, session: u64, later: u32, (fault, proof): &Proof) -> Vec<u8> {
        let claim = self.claim(h, session, later);
        [&claim[..], &self.opening(), &fault.to_bytes(), proof].concat()
    }
}
