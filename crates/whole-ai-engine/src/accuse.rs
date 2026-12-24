//! Finds where another device went wrong and builds the case against it. Section 6 of `docs/SWARM.md`.

use crate::rows::Rows;
use crate::sign::{is_signed, Session};
use crate::slice::Slice;
use crate::{hash, Hasher};
use bytemuck::cast_slice;
use whole_ai::judge::{examine, Fault, Hash, Reject, Verdict};
use whole_ai::layout::{LAST_NORM, LAYERS, TURNS, WORDS_IN, WORDS_OUT};
use whole_ai::{Entry, Matrix};

/// The first thing in another device's work at a position that differs from ours.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Difference {
    /// The device worked on another input than we did, so nothing can be said about its work.
    Input,
    /// Two hashes that must be equal are not.
    Link,
    /// The row of the word that enters layer 0.
    Word,
    /// The row behind an entry.
    Entry { layer: u32, place: u32 },
    /// The next token.
    Next,
}

/// What a device sent along with a message: its signature over everything up to position `t`.
#[derive(Clone, Copy, Debug)]
pub struct Statement {
    pub session: Session,
    pub t: u32,
    pub until: u32,
    pub device: Hash,
    pub signature: [u8; 64],
}

/// Why no case could be built.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unproven {
    /// The device did the same as we did, or worked on another input.
    Same,
    /// The bytes behind the entry are needed first.
    Hidden,
    /// The device did not sign this.
    NotSigned,
    /// A part of the model is missing, or this slice took over work that is not right.
    Missing,
    /// The judge does not follow the case.
    Rejected(Reject),
}

/// Bytes behind a hash whose length the other device chose.
fn sized(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend((bytes.len() as u32).to_le_bytes());
    out.extend(bytes);
}

impl Slice {
    /// Compares the bytes behind another device's work hash with ours.
    pub fn difference(&self, position: u32, theirs: &[u8]) -> Option<Difference> {
        let ours = self.opening(position)?;
        let c = &self.model.config;
        let hashes = |bytes: &[u8]| bytes.as_chunks::<32>().0.to_vec();
        let (ours, theirs) = (hashes(ours), hashes(theirs));
        if theirs.len() != ours.len() || theirs[0] != ours[0] {
            return Some(Difference::Input);
        }
        let first = ours.iter().zip(&theirs).skip(2).position(|(a, b)| a != b);
        match first {
            Some(0) if self.lo == 0 => Some(Difference::Word),
            Some(0) => Some(Difference::Link),
            Some(n) => {
                let (layer, place) = ((n as u32 - 1) / c.entries(), (n as u32 - 1) % c.entries());
                Some(Difference::Entry {
                    layer: self.lo + layer,
                    place,
                })
            }
            None if ours[1] == theirs[1] => None,
            None if self.hi < c.layers => Some(Difference::Link),
            None => Some(Difference::Next),
        }
    }

    /// The bytes behind an entry, as a device shows them: the chain hash in front, if it has one, and
    /// the row. The row of the word itself counts as one more entry of layer 0.
    pub fn shown(&mut self, position: u32, layer: u32, place: u32) -> Option<Vec<u8>> {
        if (self.lo, layer, place) == (0, 0, self.model.config.entries()) {
            return self.shown_word(position);
        }
        if !self.has_row(position, layer, place) {
            return None;
        }
        let entry = self.model.config.entry(place)?;
        let rows = self.rows(position, layer)?;
        let row = rows.bytes(&self.model.config, entry);
        Some(if entry.is_chain() {
            [&self.chain_before(position, layer, entry), row].concat()
        } else {
            row.to_vec()
        })
    }

    /// Whether there is a row for [`shown`](Self::shown).
    pub fn has_row(&self, position: u32, layer: u32, place: u32) -> bool {
        let entries = self.model.config.entries();
        (position as usize) < self.len()
            && (self.lo..self.hi).contains(&layer)
            && (place < entries || (layer, place) == (0, entries))
    }

    /// The bytes behind `base`: the row that enters the first layer of the slice.
    pub fn shown_word(&self, position: u32) -> Option<Vec<u8>> {
        self.first(position).map(|row| cast_slice(&row).to_vec())
    }

    /// The chain hash of an entry one position earlier.
    fn chain_before(&self, position: u32, layer: u32, entry: Entry) -> Hash {
        let place = 32 * self.model.config.place(entry) as usize;
        let list = position
            .checked_sub(1)
            .map(|t| self.list(t as usize, layer));
        list.and_then(|list| list[place..].first_chunk())
            .copied()
            .unwrap_or([0; 32])
    }

    /// Builds the case against a device that did the same slice and got `position` wrong first.
    ///
    /// `works` are its work hashes from `position` to `statement.t`, `opening` the bytes behind the
    /// first of them, and `shown` the bytes behind the entry that differs, once the device gave them.
    pub fn accuse(
        &mut self,
        statement: &Statement,
        position: u32,
        works: &[Hash],
        opening: &[u8],
        shown: Option<&[u8]>,
    ) -> Result<(Vec<u8>, Verdict), Unproven> {
        let (fault, witness) = match self.difference(position, opening).ok_or(Unproven::Same)? {
            Difference::Input => return Err(Unproven::Same),
            Difference::Link => (Fault::Link, Vec::new()),
            Difference::Next => self
                .next_witness(position, opening)
                .ok_or(Unproven::Missing)?,
            Difference::Word => self
                .word_witness(position, shown.ok_or(Unproven::Hidden)?)
                .ok_or(Unproven::Missing)?,
            Difference::Entry { layer, place } => {
                let shown = shown.ok_or(Unproven::Hidden)?;
                self.entry_witness(&statement.device, position, layer, place, shown)?
            }
        };
        let (case, verdict) = self.case(statement, position, works, opening, fault, &witness)?;
        if verdict.guilty {
            Ok((case, verdict))
        } else {
            Err(Unproven::Rejected(Reject::NoFault))
        }
    }

    /// Builds a case about any number in the work of a device that did the same as we did, to have
    /// it confirmed.
    pub fn ask_about(
        &mut self,
        statement: &Statement,
        position: u32,
        works: &[Hash],
        (layer, place, index): (u32, u32, u32),
    ) -> Result<(Vec<u8>, Verdict), Unproven> {
        let c = self.model.config;
        let entry = c
            .entry(place)
            .filter(|_| self.has_row(position, layer, place))
            .ok_or(Unproven::Hidden)?;
        let rows = self.rows(position, layer).ok_or(Unproven::Missing)?;
        if index as usize >= rows.bytes(&c, entry).len() / bytes_in(entry) {
            return Err(Unproven::Hidden);
        }
        let shown = self
            .shown(position, layer, place)
            .ok_or(Unproven::Missing)?;
        let mut witness = Vec::new();
        sized(&mut witness, &shown);
        self.number_witness(&rows, position, layer, entry, index, &mut witness);
        let opening = self.steps[position as usize].opening.clone();
        self.case(
            statement,
            position,
            works,
            &opening,
            Fault::Number {
                layer,
                place,
                index,
            },
            &witness,
        )
    }

    /// Puts a case together and looks at it the way the contract will.
    fn case(
        &self,
        statement: &Statement,
        position: u32,
        works: &[Hash],
        opening: &[u8],
        fault: Fault,
        witness: &[u8],
    ) -> Result<(Vec<u8>, Verdict), Unproven> {
        let claim = self.claim(statement, position, works);
        let case = [
            &claim,
            &self.model.to_bytes()[..],
            opening,
            &fault.to_bytes(),
            witness,
        ]
        .concat();
        let Session {
            network, contract, ..
        } = &statement.session;
        let verdict = examine(&Hasher, network, contract, &case).map_err(Unproven::Rejected)?;
        if is_signed(&verdict.device, &verdict.message, &verdict.signature) {
            Ok((case, verdict))
        } else {
            Err(Unproven::NotSigned)
        }
    }

    /// The first part of a case: what the device signed, and how that leads to the position.
    pub fn claim(&self, statement: &Statement, position: u32, works: &[Hash]) -> Vec<u8> {
        let mut out = statement.session.id.to_le_bytes().to_vec();
        for number in [self.lo, self.hi, statement.t, statement.until] {
            out.extend(number.to_le_bytes());
        }
        out.extend(statement.device);
        out.extend(statement.signature);
        out.extend(position.to_le_bytes());
        // Up to here the device did the same as we did, so its chain is the one that we get for its key.
        out.extend(self.chain_of(&statement.device, position));
        out.extend(works.as_flattened());
        out
    }

    /// The chain that a device signs after the first `count` positions, if it did the same as we did.
    fn chain_of(&self, device: &Hash, count: u32) -> Hash {
        self.chain(count, device)
            .expect("only positions that we have are looked at")
    }

    fn leaf(&self, section: u32, index: u32) -> Vec<u8> {
        self.sections[&section].proof(index)
    }

    fn weights(&self, layer: u32, matrix: Matrix, row: u32) -> Vec<u8> {
        self.leaf(LAYERS + layer, self.model.config.leaf(matrix, row))
    }

    fn next_witness(&mut self, position: u32, opening: &[u8]) -> Option<(Fault, Vec<u8>)> {
        let state = self.state(position, self.hi)?;
        if !self.has(LAST_NORM) || !self.has(WORDS_OUT) {
            return None;
        }
        let better = self.pick(std::slice::from_ref(&state))[0];
        let named = u32::from_le_bytes([opening[60], opening[61], opening[62], opening[63]]);
        if opening[32] != 1 || opening[33..60] != [0; 27] || named >= self.model.config.vocab {
            return Some((Fault::Link, Vec::new()));
        }
        let mut out = cast_slice(&state).to_vec();
        out.extend(self.leaf(LAST_NORM, 0));
        out.extend(self.leaf(WORDS_OUT, named));
        out.extend(self.leaf(WORDS_OUT, better));
        Some((Fault::Next { better }, out))
    }

    fn word_witness(&self, position: u32, shown: &[u8]) -> Option<(Fault, Vec<u8>)> {
        let first = self.first(position)?;
        let token = self.step(position)?.token?;
        if !self.has(WORDS_IN) {
            return None;
        }
        let ours: &[u8] = cast_slice(&first);
        let mut out = Vec::new();
        sized(&mut out, shown);
        if shown.len() != ours.len() {
            return Some((Fault::Word { index: 0 }, out));
        }
        out.extend(token.to_le_bytes());
        out.extend(self.leaf(WORDS_IN, token));
        let index = first_difference(ours, shown, 4);
        Some((Fault::Word { index }, out))
    }

    fn entry_witness(
        &mut self,
        device: &Hash,
        position: u32,
        layer: u32,
        place: u32,
        shown: &[u8],
    ) -> Result<(Fault, Vec<u8>), Unproven> {
        let c = self.model.config;
        let entry = c.entry(place).ok_or(Unproven::NotSigned)?;
        let rows = self.rows(position, layer).ok_or(Unproven::Missing)?;
        let ours = rows.bytes(&c, entry);
        let mut out = Vec::new();
        let mut row = shown;
        if entry.is_chain() {
            let (before, theirs) = shown.split_at_checked(32).ok_or(Unproven::NotSigned)?;
            if before != self.chain_before(position, layer, entry) {
                out.extend(before);
                match entry {
                    Entry::Keys(_) => sized(&mut out, &hash(&[theirs])),
                    _ => sized(&mut out, theirs),
                }
                if let Some(t) = position.checked_sub(1) {
                    out.extend(self.chain_of(device, t));
                    out.extend(&self.steps[t as usize].opening);
                }
                return Ok((Fault::Chain { layer, place }, out));
            }
            row = theirs;
        }
        sized(&mut out, shown);
        if row.len() != ours.len() {
            return Ok((
                Fault::Number {
                    layer,
                    place,
                    index: 0,
                },
                out,
            ));
        }
        let index = first_difference(ours, row, bytes_in(entry));
        self.number_witness(&rows, position, layer, entry, index, &mut out);
        Ok((
            Fault::Number {
                layer,
                place,
                index,
            },
            out,
        ))
    }

    /// Everything the judge needs to work out one number, in the order in which it reads it.
    fn number_witness(
        &self,
        rows: &Rows,
        position: u32,
        layer: u32,
        entry: Entry,
        index: u32,
        out: &mut Vec<u8>,
    ) {
        let c = &self.model.config;
        let half = c.head / 2;
        let norm = |second| self.leaf(LAYERS + layer, c.norm_leaf(second));
        let mut turned = |matrix, first: u32| {
            out.extend(cast_slice::<_, u8>(&rows.x));
            out.extend(norm(false));
            out.extend(self.weights(layer, matrix, first));
            out.extend(self.weights(layer, matrix, first + half));
            out.extend(self.leaf(TURNS, position));
        };
        match entry {
            Entry::Keys(group) => turned(Matrix::Key, group * c.head + index % half),
            Entry::Queries => turned(Matrix::Query, index - index % c.head + index % half),
            Entry::Values(group, part) => {
                out.extend(cast_slice::<_, u8>(&rows.x));
                out.extend(norm(false));
                let row = group * c.head + part * whole_ai::layout::PART + index;
                out.extend(self.weights(layer, Matrix::Value, row));
            }
            Entry::Scores(h) => {
                let group = c.group_of(h);
                let cache = &self.caches[(layer - self.lo) as usize];
                let keys = cache.keys(c, group, index as usize..position as usize + 1);
                let (here, later) = keys.split_at(c.head as usize);
                out.extend(cast_slice::<_, u8>(&rows.q));
                out.extend(self.chain_before(index, layer, Entry::Keys(group)));
                out.extend(cast_slice::<_, u8>(here));
                later
                    .chunks_exact(c.head as usize)
                    .for_each(|k| out.extend(hash(&[cast_slice(k)])));
            }
            Entry::Mixed => {
                let (h, part) = (index / c.head, index % c.head / whole_ai::layout::PART);
                let start = (part * whole_ai::layout::PART) as usize;
                let cache = &self.caches[(layer - self.lo) as usize];
                let values = cache.values(c, c.group_of(h), position as usize + 1);
                out.extend(rows.bytes(c, Entry::Scores(h)));
                for v in values.chunks_exact(c.head as usize) {
                    out.extend(cast_slice::<_, u8>(
                        &v[start..start + c.part_len(part) as usize],
                    ));
                }
            }
            Entry::Middle => {
                out.extend(cast_slice::<_, u8>(&rows.x));
                out.extend(cast_slice::<_, u8>(&rows.z));
                out.extend(self.weights(layer, Matrix::Mix, index));
            }
            Entry::Gate | Entry::Up => {
                let matrix = if entry == Entry::Gate {
                    Matrix::Gate
                } else {
                    Matrix::Up
                };
                out.extend(cast_slice::<_, u8>(&rows.xm));
                out.extend(norm(true));
                out.extend(self.weights(layer, matrix, index));
            }
            Entry::Out => {
                out.extend(cast_slice::<_, u8>(&rows.xm));
                out.extend(cast_slice::<_, u8>(&rows.g));
                out.extend(cast_slice::<_, u8>(&rows.u));
                out.extend(self.weights(layer, Matrix::Down, index));
            }
        }
    }
}

/// How long the numbers of an entry are.
fn bytes_in(entry: Entry) -> usize {
    match entry {
        Entry::Scores(_) | Entry::Middle | Entry::Out => 4,
        _ => 2,
    }
}

/// Place of the first number that differs in two rows of the same length.
fn first_difference(ours: &[u8], theirs: &[u8], bytes: usize) -> u32 {
    ours.iter()
        .zip(theirs)
        .position(|(a, b)| a != b)
        .map_or(0, |i| (i / bytes) as u32)
}
