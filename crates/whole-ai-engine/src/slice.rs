//! Runs the layers of a slice and keeps what the device signs. Section 4 of `docs/SWARM.md`.

use crate::cheat::Cheat;
use crate::hash;
use crate::layer::{normed, Cache, Layer};
use crate::model::{turning_table, BadModel, Model, Section};
use crate::multiply;
use crate::rows::Rows;
use bytemuck::cast_slice;
use std::collections::BTreeMap;
use std::rc::Rc;
use whole_ai::judge::Hash;
use whole_ai::layout::{next_token, LAST_NORM, LAYERS, TURNS, WORDS_IN, WORDS_OUT};
use whole_ai::Entry;

/// Positions that go through a layer together, so that the weights are read once for all of them.
const TOGETHER: usize = 8;

/// What enters a slice: tokens for the first one, rows of the running state for the others.
#[derive(Clone, Copy, Debug)]
pub enum Input<'a> {
    Tokens(&'a [u32]),
    Rows(&'a [i32]),
}

/// What a slice hands on: rows for the next one, or the next tokens if it ends with the last layer.
#[derive(Debug, Default)]
pub struct Passed {
    pub rows: Vec<i32>,
    /// One token for every position from the first that was asked for.
    pub picked: Vec<u32>,
}

/// The input does not fit this slice or this position.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BadInput;

/// What is kept of a position.
pub(crate) struct Step {
    /// The token, for the slice that starts at layer 0.
    pub token: Option<u32>,
    /// The row that enters the first layer of the other slices.
    first: Vec<i32>,
    /// `in`, `out`, `base`, then the lists of all layers: the bytes behind the work hash.
    pub opening: Vec<u8>,
    /// `base` and the hash of every layer. The body covers them and the key of the device.
    layers: Vec<Hash>,
}

/// What enters a slice at a position: a token at layer 0, and a row everywhere else.
type First = (Option<u32>, Vec<i32>);

/// The row that enters a layer at a position, from somebody who has worked it out.
struct Start {
    position: u32,
    layer: u32,
    row: Vec<i32>,
}

/// Positions that went through all layers but are not hashed yet.
struct Fresh {
    firsts: Vec<First>,
    /// The hashes of the rows that entered the first layer.
    bases: Vec<Hash>,
    /// The rows of every layer, for every position.
    layers: Vec<Vec<Rows>>,
    /// What this slice says about the next token after every position, if it ends with the last layer.
    picked: Vec<Option<u32>>,
}

/// The layers `lo` to `hi - 1` of a model, and the conversation so far.
pub struct Slice {
    pub(crate) model: Model,
    pub(crate) lo: u32,
    pub(crate) hi: u32,
    pub(crate) sections: BTreeMap<u32, Rc<Section>>,
    pub(crate) steps: Vec<Step>,
    fresh: Option<Fresh>,
    start: Option<Start>,
    turns: Vec<i16>,
    pub(crate) caches: Vec<Cache>,
    cheats: Vec<Cheat>,
}

impl Slice {
    pub fn new(model: Model, lo: u32, hi: u32) -> Result<Self, BadModel> {
        if lo >= hi || hi > model.config.layers {
            return Err(BadModel::Slice);
        }
        let caches = (lo..hi).map(|_| Cache::default()).collect();
        Ok(Self {
            model,
            lo,
            hi,
            sections: BTreeMap::new(),
            steps: Vec::new(),
            fresh: None,
            start: None,
            turns: Vec::new(),
            caches,
            cheats: Vec::new(),
        })
    }

    /// Takes the bytes of a section, if they are the ones in the model's fingerprint.
    pub fn add(&mut self, index: u32, bytes: Vec<u8>) -> Result<(), BadModel> {
        let section = Section::check(&self.model, index, bytes)?;
        self.keep_section(index, Rc::new(section));
        Ok(())
    }

    /// Shares the sections that another slice of the same model already has.
    pub fn share(&mut self, other: &Self) {
        if self.model.id != other.model.id || !other.cheats.is_empty() {
            return;
        }
        for index in self.missing() {
            if let Some(section) = other.sections.get(&index) {
                self.keep_section(index, Rc::clone(section));
            }
        }
    }

    fn keep_section(&mut self, index: u32, section: Rc<Section>) {
        if index == TURNS {
            self.turns = turning_table(&section);
        }
        self.sections.insert(index, section);
        if self.cheats.contains(&Cheat::Cheap) {
            self.round(index);
        }
    }

    /// Sections that are still missing.
    pub fn missing(&self) -> Vec<u32> {
        let needed = self.model.needed(self.lo, self.hi);
        needed
            .into_iter()
            .filter(|i| !self.sections.contains_key(i))
            .collect()
    }

    /// Makes this device dishonest. It can lie in more than one way.
    pub fn cheat(&mut self, cheat: Cheat) {
        if cheat == Cheat::Cheap {
            (LAYERS + self.lo..LAYERS + self.hi).for_each(|index| self.round(index));
        }
        self.cheats.push(cheat);
    }

    /// Rounds the weights of a layer to 4 bits, if it is there.
    fn round(&mut self, index: u32) {
        if index >= LAYERS {
            if let Some(section) = self.sections.get_mut(&index) {
                Rc::make_mut(section).make_coarse();
            }
        }
    }

    /// Whether this slice ends with the last layer and picks the next token.
    pub fn ends(&self) -> bool {
        self.hi == self.model.config.layers
    }

    /// Whether this slice reads tokens instead of rows.
    pub fn starts(&self) -> bool {
        self.lo == 0
    }

    pub fn model(&self) -> &Model {
        &self.model
    }

    /// Number of positions so far.
    pub fn len(&self) -> usize {
        self.steps.len()
    }

    pub fn is_empty(&self) -> bool {
        self.steps.is_empty()
    }

    pub(crate) fn step(&self, position: u32) -> Option<&Step> {
        self.steps.get(position as usize)
    }

    /// `in`, `out` and the body of a position, which are different for every device that signs them.
    pub fn work(&self, position: u32, device: &Hash) -> Option<[Hash; 3]> {
        self.step(position).map(|s| {
            let hashes = s.opening.as_chunks::<32>().0;
            let body = hash(&[device, s.layers.as_flattened()]);
            [hashes[0], hashes[1], body]
        })
    }

    /// The body without the key of a device. It is the same for everybody who did the same work.
    pub fn sum(&self, position: u32) -> Option<Hash> {
        self.step(position)
            .map(|s| hash(&[s.layers.as_flattened()]))
    }

    /// The chain that a device signs after the first `count` positions.
    pub fn chain(&self, count: u32, device: &Hash) -> Option<Hash> {
        (0..count).try_fold([0; 32], |before, t| {
            let work = self.work(t, device)?;
            Some(hash(&[&before, &hash(&[work.as_flattened()])]))
        })
    }

    /// The bytes behind a work hash: `in`, `out`, `base` and the lists.
    pub fn opening(&self, position: u32) -> Option<&[u8]> {
        self.step(position).map(|s| &s.opening[..])
    }

    /// Runs the positions `from`, `from + 1`, ... and returns the rows to pass on. Everything after
    /// `from` that was there before is forgotten. `asked` is the first position whose next token is
    /// wanted.
    pub fn run(&mut self, from: u32, input: Input, asked: u32) -> Result<Vec<i32>, BadInput> {
        let passed = self.run_ahead(from, input, asked)?;
        self.settle();
        Ok(passed.rows)
    }

    /// Like [`run`](Self::run), but leaves the last hashes to [`settle`](Self::settle), so that the
    /// next device can already start.
    pub fn run_ahead(&mut self, from: u32, input: Input, asked: u32) -> Result<Passed, BadInput> {
        let firsts = self.enter(from, input)?;
        let mut passed = Passed::default();
        for batch in firsts.chunks(TOGETHER) {
            self.settle();
            self.batch(batch.to_vec(), asked, &mut passed);
        }
        Ok(passed)
    }

    /// Takes over positions that somebody else has worked on, such as a graphics card. Everything from
    /// `from` on that was there before is forgotten. No part of the model is needed for this.
    ///
    /// `openings` are the bytes behind the work hashes, and `memory` is what [`memory`](Self::memory)
    /// returns for these positions. Fails if the keys and values are not the ones behind the hashes.
    /// Whether the hashes are right shows when [`work`](Self::work) is compared with what was signed.
    pub fn recall(
        &mut self,
        from: u32,
        input: Input,
        openings: &[u8],
        memory: &[i16],
    ) -> Result<(), BadInput> {
        let firsts = self.enter(from, input)?;
        let (opening, kept) = (
            96 + self.caches.len() * self.list_bytes(),
            self.caches.len() * 2 * self.model.config.grouped() as usize,
        );
        if openings.len() != firsts.len() * opening || memory.len() != firsts.len() * kept {
            return Err(BadInput);
        }
        let all = firsts
            .into_iter()
            .zip(openings.chunks_exact(opening))
            .zip(memory.chunks_exact(kept));
        for (((token, first), opening), memory) in all {
            self.remember(&opening[96..], memory)?;
            let base = match token {
                Some(_) => *opening[64..].first_chunk().ok_or(BadInput)?,
                None => hash(&[cast_slice(&first)]),
            };
            let picked = self.ends().then(|| named(opening));
            self.keep(token, first, base, &opening[96..], picked);
            if self.steps.last().is_none_or(|step| step.opening != opening) {
                self.steps.pop();
                return Err(BadInput);
            }
        }
        Ok(())
    }

    /// Stores the keys and values of the next position, if they are the ones behind the hashes in `lists`.
    fn remember(&mut self, lists: &[u8], memory: &[i16]) -> Result<(), BadInput> {
        let (c, position) = (self.model.config, self.steps.len());
        let grouped = c.grouped() as usize;
        let chains = 32 * c.place(Entry::Queries) as usize;
        let layers = lists
            .chunks_exact(self.list_bytes())
            .zip(memory.chunks_exact(2 * grouped));
        for (l, (list, memory)) in (self.lo..).zip(layers) {
            let (k, v) = memory.split_at(grouped);
            let rows = Rows {
                k: k.to_vec(),
                v: v.to_vec(),
                ..Rows::default()
            };
            let before = position.checked_sub(1).map(|t| self.list(t, l));
            if rows.list(&c, before)[..chains] != list[..chains] {
                return Err(BadInput);
            }
            self.caches[(l - self.lo) as usize].store(&c, position, &rows);
        }
        Ok(())
    }

    /// The keys and values of a position: for every layer the keys of all groups, then the values.
    pub fn memory(&self, position: u32) -> Option<Vec<i16>> {
        self.step(position)?;
        let (c, t) = (&self.model.config, position as usize);
        let of_layer = |cache: &Cache| {
            let keys = (0..c.groups).flat_map(|g| cache.keys(c, g, t..t + 1));
            let values =
                (0..c.groups).flat_map(|g| &cache.values(c, g, t + 1)[t * c.head as usize..]);
            keys.chain(values).copied().collect::<Vec<_>>()
        };
        Some(self.caches.iter().flat_map(of_layer).collect())
    }

    /// Takes the row that enters a layer at a position from somebody who has worked it out. Then only
    /// this layer is needed to show or prove something about it, and none of those before. `layer` can
    /// also be the end of the slice. Fails if the row is not the one behind the hash.
    pub fn start_at(&mut self, position: u32, layer: u32, row: Vec<i32>) -> Result<(), BadInput> {
        if !(self.lo..=self.hi).contains(&layer) {
            return Err(BadInput);
        }
        // `base` and every list end with the hash of a row that enters a layer.
        let place = 64 + (layer - self.lo) as usize * self.list_bytes();
        let opening = self.opening(position).ok_or(BadInput)?;
        if hash(&[cast_slice(&row)]) != opening[place..place + 32] {
            return Err(BadInput);
        }
        self.start = Some(Start {
            position,
            layer,
            row,
        });
        Ok(())
    }

    /// The tokens or rows with which new positions start. Forgets everything from `from` on.
    fn enter(&mut self, from: u32, input: Input) -> Result<Vec<First>, BadInput> {
        let c = self.model.config;
        let d = c.d as usize;
        self.settle();
        let from = from as usize;
        // A stranger may send far too much, so this comes before anything that takes memory.
        let numbers = match input {
            Input::Tokens(tokens) => tokens.len(),
            Input::Rows(rows) => rows.len() / d,
        };
        if from > self.steps.len() || numbers == 0 || numbers > c.positions as usize - from {
            return Err(BadInput);
        }
        let firsts = match input {
            Input::Tokens(tokens) if self.starts() && tokens.iter().all(|&t| t < c.vocab) => {
                tokens.iter().map(|&t| (Some(t), Vec::new())).collect()
            }
            Input::Rows(rows) if !self.starts() && rows.len().is_multiple_of(d) => rows
                .chunks_exact(d)
                .map(|row| (None, row.to_vec()))
                .collect(),
            _ => return Err(BadInput),
        };
        self.steps.truncate(from);
        self.start = None;
        Ok(firsts)
    }

    /// The token that this slice picked after a position, if it was asked for one.
    pub fn next(&self, position: u32) -> Option<u32> {
        self.opening(position)
            .filter(|_| self.ends())
            .and_then(named)
    }

    /// Runs a few positions through all layers and adds what comes out to `passed`.
    fn batch(&mut self, firsts: Vec<First>, asked: u32, passed: &mut Passed) {
        let from = self.steps.len();
        let first = |(token, row): &First| match token {
            Some(token) => self
                .word(*token)
                .expect("a slice only runs with all its sections"),
            None => row.clone(),
        };
        let mut states: Vec<_> = firsts.iter().map(first).collect();
        let bases = states.iter().map(|row| hash(&[cast_slice(row)])).collect();
        let mut layers = Vec::new();
        for l in self.lo..self.hi {
            let rows = self.layer(l, from, states);
            states = rows.iter().map(|r| r.xo.clone()).collect();
            layers.push(rows);
        }
        let mut picked = Vec::new();
        if self.ends() {
            let first_asked = (asked as usize).saturating_sub(from).min(states.len());
            let mut tokens = self.pick(&states[first_asked..]);
            for (position, token) in (from + first_asked..).zip(&mut tokens) {
                let said = self.cheats.iter().find_map(|c| c.says(position as u32));
                *token = said.unwrap_or(*token);
            }
            picked = vec![None; first_asked];
            picked.extend(tokens.iter().copied().map(Some));
            passed.picked.extend(tokens);
        } else {
            passed.rows.extend(states.into_iter().flatten());
        }
        self.fresh = Some(Fresh {
            firsts,
            bases,
            layers,
            picked,
        });
    }

    /// Hashes the positions that are not hashed yet.
    pub fn settle(&mut self) {
        let Some(fresh) = self.fresh.take() else {
            return;
        };
        for (i, (token, first)) in fresh.firsts.into_iter().enumerate() {
            let before = self.steps.len().checked_sub(1);
            let mut lists = Vec::with_capacity((self.hi - self.lo) as usize * self.list_bytes());
            for (l, rows) in (self.lo..).zip(&fresh.layers) {
                let before = before.map(|t| self.list(t, l));
                lists.extend(rows[i].list(&self.model.config, before));
            }
            let picked = fresh.picked.get(i).copied();
            self.keep(token, first, fresh.bases[i], &lists, picked);
        }
    }

    /// Adds a finished position. `picked` is the next token, if this slice ends with the last layer.
    fn keep(
        &mut self,
        token: Option<u32>,
        first: Vec<i32>,
        base: Hash,
        lists: &[u8],
        picked: Option<Option<u32>>,
    ) {
        let mut layers = vec![base];
        layers.extend(lists.chunks_exact(self.list_bytes()).map(|l| hash(&[l])));
        let into = token.map_or(base, |t| hash(&[&t.to_le_bytes()]));
        let out = match picked {
            Some(next) => next_token(next),
            None => *lists.last_chunk().expect("a slice has at least one layer"),
        };
        let opening = [&into[..], &out, &base, lists].concat();
        self.steps.push(Step {
            token,
            first,
            opening,
            layers,
        });
    }

    fn list_bytes(&self) -> usize {
        32 * self.model.config.entries() as usize
    }

    /// The list of a layer at a position.
    pub(crate) fn list(&self, position: usize, layer: u32) -> &[u8] {
        let bytes = self.list_bytes();
        &self.steps[position].opening[96 + (layer - self.lo) as usize * bytes..][..bytes]
    }

    /// The row that enters a layer at a position, if somebody has given it.
    fn given(&self, position: u32, layer: u32) -> Option<Vec<i32>> {
        let start = self.start.as_ref()?;
        ((start.position, start.layer) == (position, layer)).then(|| start.row.clone())
    }

    /// The row that enters the slice at a position. None if the table of words is missing.
    pub(crate) fn first(&self, position: u32) -> Option<Vec<i32>> {
        self.given(position, self.lo).or_else(|| {
            let step = self.step(position)?;
            match step.token {
                Some(token) => self.word(token).ok(),
                None => Some(step.first.clone()),
            }
        })
    }

    /// The row that enters a layer at a position, or the one that leaves the slice if `layer` is its
    /// end. None under the same conditions as for [`rows`](Self::rows).
    pub(crate) fn state(&mut self, position: u32, layer: u32) -> Option<Vec<i32>> {
        if layer == self.lo {
            return self.first(position);
        }
        self.given(position, layer)
            .or_else(|| Some(self.rows(position, layer - 1)?.xo))
    }

    /// Works out the rows of a layer at a position again. None if a part of the model is missing, or if
    /// the rows are not the ones behind the hashes.
    pub(crate) fn rows(&mut self, position: u32, layer: u32) -> Option<Rows> {
        let state = self.state(position, layer)?;
        if !self.has(TURNS) || !self.has(LAYERS + layer) {
            return None;
        }
        let t = position as usize;
        let rows = self.layer(layer, t, vec![state]).swap_remove(0);
        let before = t.checked_sub(1).map(|t| self.list(t, layer));
        let list = rows.list(&self.model.config, before);
        (list == self.list(t, layer)).then_some(rows)
    }

    /// Whether a section is there.
    pub(crate) fn has(&self, section: u32) -> bool {
        self.sections.contains_key(&section)
    }

    /// The row of a token, the one that enters layer 0.
    fn word(&self, token: u32) -> Result<Vec<i32>, BadInput> {
        let c = &self.model.config;
        let words = self.sections.get(&WORDS_IN).ok_or(BadInput)?;
        if token >= c.vocab {
            return Err(BadInput);
        }
        let (scale, w) = words.table(token, (1, c.d)).rows().next().ok_or(BadInput)?;
        Ok(w.iter()
            .map(|&w| scale.apply(i64::from(w as i8)) as i32)
            .collect())
    }

    /// The token with the highest score after each of these states. The lowest token wins a tie.
    pub(crate) fn pick(&self, states: &[Vec<i32>]) -> Vec<u32> {
        let c = &self.model.config;
        let states = normed(
            states.iter().map(|x| &x[..]),
            self.sections[&LAST_NORM].leaf(0),
        );
        let mut best = vec![(i64::MIN, 0); states.len()];
        multiply(
            self.sections[&WORDS_OUT].table(0, (c.vocab, c.d)),
            &states,
            |i, token, scale, sum| {
                let points = sum * i64::from(scale.m);
                if points > best[i].0 {
                    best[i] = (points, token as u32);
                }
            },
        );
        best.into_iter().map(|(_, token)| token).collect()
    }

    /// Runs one layer for the positions `from`, `from + 1`, ... whose states are given.
    fn layer(&mut self, l: u32, from: usize, states: Vec<Vec<i32>>) -> Vec<Rows> {
        let mut layer = Layer {
            config: &self.model.config,
            index: l,
            section: &self.sections[&(LAYERS + l)],
            turns: &self.turns,
            cache: &mut self.caches[(l - self.lo) as usize],
            cheats: &self.cheats,
        };
        layer.run(from, states)
    }
}

/// The next token in an opening of a slice that ends with the last layer.
fn named(opening: &[u8]) -> Option<u32> {
    let out = &opening[32..64];
    (out[0] == 1).then(|| u32::from_le_bytes([out[28], out[29], out[30], out[31]]))
}
