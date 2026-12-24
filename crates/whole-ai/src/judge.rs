//! Decides whether a device got a number wrong. Section 6 of `docs/SWARM.md`.
//!
//! The contract runs this to take a stake, and the browser runs it before it sends a case, so both
//! always agree. All sizes come from the model's config, and every hash is checked before its bytes
//! are used.

use crate::layout::{
    depth, Config, Entry, Matrix, Work, LAST_NORM, LAYERS, NORM_HEAD, PART, ROW_HEAD, TURNS,
    WORDS_IN, WORDS_OUT, WORK_BYTES,
};
use crate::math::{
    add_state, clip, gated, gated_down, round_shift, score, turn, Norm, Scale, Weigh,
    MAX_MULTIPLIER, QUERY_MAX, ROW_MAX, UNIT_BITS,
};

pub type Hash = [u8; 32];
const ZERO: Hash = [0; 32];

/// SHA-256 over the parts, one after the other.
pub trait Sha256 {
    fn hash(&self, parts: &[&[u8]]) -> Hash;
}

/// Why a case does not convict anybody.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Reject {
    /// The case has the wrong length or names something that does not exist.
    Malformed = 1,
    /// A row or list is not the one the device signed.
    NotSigned = 2,
    /// A weight is not part of the model.
    NotTheModel = 3,
    /// The device was right.
    NoFault = 4,
}

/// What is said to be wrong.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    /// `base` or `out` is not the hash it must equal.
    Link,
    /// Number `index` of the word's row, the one that enters layer 0.
    Word { index: u32 },
    /// Number `index` of the row behind an entry.
    Number { layer: u32, place: u32, index: u32 },
    /// The keys or values do not continue those of the position before.
    Chain { layer: u32, place: u32 },
    /// Another token scores higher than the one the device named.
    Next { better: u32 },
}

impl Fault {
    /// Bytes of a fault in a case: its kind and three numbers.
    pub const BYTES: usize = 16;

    pub fn to_bytes(self) -> [u8; Self::BYTES] {
        let words = match self {
            Self::Link => [0, 0, 0, 0],
            Self::Word { index } => [1, 0, 0, index],
            Self::Number {
                layer,
                place,
                index,
            } => [2, layer, place, index],
            Self::Chain { layer, place } => [3, layer, place, 0],
            Self::Next { better } => [4, 0, 0, better],
        };
        let mut out = [0; Self::BYTES];
        for (place, word) in out.as_chunks_mut::<4>().0.iter_mut().zip(words) {
            *place = word.to_le_bytes();
        }
        out
    }
}

/// What comes out of looking at a case. The caller still has to check `signature` over `message`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Verdict {
    pub session: u64,
    pub model: Hash,
    pub device: Hash,
    pub signature: [u8; 64],
    pub message: [u8; WORK_BYTES],
    pub position: u32,
    pub fault: Fault,
    /// Whether the device broke the rules.
    pub guilty: bool,
    /// What the device said and what the rules give, where the fault is about one number.
    pub said: i64,
    pub right: i64,
}

/// What the device said and what is right. Both are 0 where the fault is not about one number.
struct Finding {
    guilty: bool,
    said: i64,
    right: i64,
}

impl Finding {
    const fn broken(guilty: bool) -> Self {
        Self {
            guilty,
            said: 0,
            right: 0,
        }
    }

    const fn number(said: i64, right: i64) -> Self {
        Self {
            guilty: said != right,
            said,
            right,
        }
    }
}

/// A signed statement and the work hash it puts at one position.
pub struct Claim<'a> {
    pub session: u64,
    pub lo: u32,
    pub hi: u32,
    pub t: u32,
    pub until: u32,
    pub device: &'a Hash,
    pub signature: &'a [u8; 64],
    pub position: u32,
    /// The chain before `position`.
    pub before: &'a Hash,
    /// The work hash at `position`.
    pub work: &'a Hash,
    /// The chain after `t`, which is what the device signed.
    pub chain: Hash,
}

pub struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    pub const fn new(bytes: &'a [u8]) -> Self {
        Self(bytes)
    }

    fn take(&mut self, count: usize) -> Result<&'a [u8], Reject> {
        let (head, rest) = self.0.split_at_checked(count).ok_or(Reject::Malformed)?;
        self.0 = rest;
        Ok(head)
    }

    fn array<const N: usize>(&mut self) -> Result<&'a [u8; N], Reject> {
        let (head, rest) = self.0.split_first_chunk().ok_or(Reject::Malformed)?;
        self.0 = rest;
        Ok(head)
    }

    fn u32(&mut self) -> Result<u32, Reject> {
        self.array().map(|b| u32::from_le_bytes(*b))
    }

    fn u64(&mut self) -> Result<u64, Reject> {
        self.array().map(|b| u64::from_le_bytes(*b))
    }

    /// A row whose length the device chose.
    fn sized(&mut self) -> Result<&'a [u8], Reject> {
        let count = self.u32()? as usize;
        self.take(count)
    }

    fn fault(&mut self) -> Result<Fault, Reject> {
        let (kind, layer, place, index) = (self.u32()?, self.u32()?, self.u32()?, self.u32()?);
        match kind {
            0 => Ok(Fault::Link),
            1 => Ok(Fault::Word { index }),
            2 => Ok(Fault::Number {
                layer,
                place,
                index,
            }),
            3 => Ok(Fault::Chain { layer, place }),
            4 => Ok(Fault::Next { better: index }),
            _ => Err(Reject::Malformed),
        }
    }

    fn end(&self) -> Result<(), Reject> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(Reject::Malformed)
        }
    }
}

fn short(row: &[u8], i: usize) -> i16 {
    i16::from_le_bytes([row[2 * i], row[2 * i + 1]])
}

fn long(row: &[u8], i: usize) -> i32 {
    i32::from_le_bytes([row[4 * i], row[4 * i + 1], row[4 * i + 2], row[4 * i + 3]])
}

fn shorts(row: &[u8]) -> impl ExactSizeIterator<Item = i16> + Clone + '_ {
    row.as_chunks::<2>()
        .0
        .iter()
        .map(|b| i16::from_le_bytes(*b))
}

fn longs(row: &[u8]) -> impl ExactSizeIterator<Item = i32> + Clone + '_ {
    row.as_chunks::<4>()
        .0
        .iter()
        .map(|b| i32::from_le_bytes(*b))
}

/// Sum of products of two rows.
fn dot(a: impl Iterator<Item = i64>, b: impl Iterator<Item = i64>) -> i64 {
    a.zip(b).map(|(a, b)| a * b).sum()
}

/// One row of weights with its scale.
#[derive(Clone, Copy)]
struct Weights<'a> {
    scale: Scale,
    row: &'a [u8],
}

impl Weights<'_> {
    fn sum(&self, x: impl Iterator<Item = i64>) -> i64 {
        dot(x, self.row.iter().map(|&w| i64::from(w as i8)))
    }

    fn apply(&self, x: impl Iterator<Item = i64>) -> i64 {
        self.scale.apply(self.sum(x))
    }
}

/// The gains of a norm, together with the row it is applied to.
struct Normed<'a> {
    norm: Norm,
    y: u32,
    gains: &'a [u8],
    x: &'a [u8],
}

impl<'a> Normed<'a> {
    fn row(&self) -> impl Iterator<Item = i64> + '_ {
        longs(self.x)
            .zip(longs(self.gains))
            .map(|(x, gain)| i64::from(self.norm.apply(x, gain, self.y)))
    }
}

/// The agreed part of a case: what the device signed for one position, opened up.
struct Opened<'a, H> {
    h: &'a H,
    c: Config,
    roots: &'a [u8],
    device: &'a Hash,
    lo: u32,
    hi: u32,
    t: u32,
    into: &'a Hash,
    out: &'a Hash,
    base: &'a Hash,
    lists: &'a [u8],
}

fn hash_at(hashes: &[u8], place: usize) -> &[u8] {
    &hashes[32 * place..32 * place + 32]
}

/// The bytes behind a work hash: `in`, `out`, `base` and the lists of the layers.
type Opening<'a> = (&'a Hash, &'a Hash, &'a Hash, &'a [u8]);

fn read_opening<'a>(r: &mut Reader<'a>, c: &Config, layers: u32) -> Result<Opening<'a>, Reject> {
    Ok((
        r.array()?,
        r.array()?,
        r.array()?,
        r.take((layers * c.entries() * 32) as usize)?,
    ))
}

/// The work hash of an opening. The key of the device is part of it, so nobody can sign for work that
/// they copied: they could not open it.
fn work_hash<H: Sha256>(
    h: &H,
    c: &Config,
    device: &Hash,
    (into, out, base, lists): Opening,
) -> Hash {
    // The body covers one hash per layer. 128 layers is the most a config allows.
    let mut layers = [0; 32 * 128];
    let mut end = 0;
    for list in lists.chunks_exact((c.entries() * 32) as usize) {
        layers[end..end + 32].copy_from_slice(&h.hash(&[list]));
        end += 32;
    }
    h.hash(&[into, out, &h.hash(&[device, base, &layers[..end]])])
}

/// Checks that the bytes shown for a position are the ones behind the `work` that `device` signed.
pub fn is_opening<H: Sha256>(
    h: &H,
    c: &Config,
    layers: u32,
    device: &Hash,
    bytes: &[u8],
    work: &Hash,
) -> bool {
    let mut r = Reader::new(bytes);
    read_opening(&mut r, c, layers)
        .is_ok_and(|o| r.0.is_empty() && work_hash(h, c, device, o) == *work)
}

/// The hash behind an entry, given what was shown for it: the chain hash in front, if it has one, and the row.
pub fn entry_hash<H: Sha256>(h: &H, entry: Entry, shown: &[u8]) -> Option<Hash> {
    match entry {
        Entry::Keys(_) => {
            let (before, row) = shown.split_at_checked(32)?;
            Some(h.hash(&[before, &h.hash(&[row])]))
        }
        _ => Some(h.hash(&[shown])),
    }
}

impl<'a, H: Sha256> Opened<'a, H> {
    /// The hash a device signed for an entry.
    fn entry(&self, layer: u32, entry: Entry) -> &'a [u8] {
        let place = (layer - self.lo) * self.c.entries() + self.c.place(entry);
        hash_at(self.lists, place as usize)
    }

    /// The hash of the row that enters a layer.
    fn state(&self, layer: u32) -> &'a [u8] {
        if layer == self.lo {
            self.base
        } else {
            self.entry(layer - 1, Entry::Out)
        }
    }

    /// Reads a row both sides agree on.
    fn agreed(&self, r: &mut Reader<'a>, bytes: u32, hash: &[u8]) -> Result<&'a [u8], Reject> {
        let row = r.take(bytes as usize)?;
        if self.h.hash(&[row]) == *hash {
            Ok(row)
        } else {
            Err(Reject::NotSigned)
        }
    }

    /// Reads a leaf of the model and its path to the root of its section.
    fn leaf(
        &self,
        r: &mut Reader<'a>,
        section: u32,
        index: u32,
        bytes: usize,
    ) -> Result<&'a [u8], Reject> {
        let leaves = self.c.leaves(section);
        if index >= leaves {
            return Err(Reject::Malformed);
        }
        let leaf = r.take(bytes)?;
        let mut node = self.h.hash(&[&[0], leaf]);
        for level in 0..depth(leaves) {
            let other = r.take(32)?;
            node = if index >> level & 1 == 0 {
                self.h.hash(&[&[1], &node, other])
            } else {
                self.h.hash(&[&[1], other, &node])
            };
        }
        if node == *hash_at(self.roots, section as usize) {
            Ok(leaf)
        } else {
            Err(Reject::NotTheModel)
        }
    }

    fn weights(
        &self,
        r: &mut Reader<'a>,
        section: u32,
        index: u32,
        columns: u32,
    ) -> Result<Weights<'a>, Reject> {
        let leaf = self.leaf(r, section, index, ROW_HEAD + columns as usize)?;
        let (head, row) = leaf.split_at(ROW_HEAD);
        let scale = Scale {
            m: long(head, 0),
            shift: long(head, 1) as u32,
        };
        if scale.is_valid() {
            Ok(Weights { scale, row })
        } else {
            Err(Reject::NotTheModel)
        }
    }

    fn matrix(
        &self,
        r: &mut Reader<'a>,
        layer: u32,
        matrix: Matrix,
        row: u32,
    ) -> Result<Weights<'a>, Reject> {
        self.weights(
            r,
            LAYERS + layer,
            self.c.leaf(matrix, row),
            self.c.shape(matrix).1,
        )
    }

    /// Reads the gains of a norm and applies them to a row.
    fn normed(
        &self,
        r: &mut Reader<'a>,
        section: u32,
        index: u32,
        x: &'a [u8],
    ) -> Result<Normed<'a>, Reject> {
        let leaf = self.leaf(r, section, index, NORM_HEAD + 4 * self.c.d as usize)?;
        let (head, gains) = leaf.split_at(NORM_HEAD);
        let y = long(head, 0) as u32;
        if !(4..=20).contains(&y) || longs(gains).any(|g| g.unsigned_abs() >= 1 << 24) {
            return Err(Reject::NotTheModel);
        }
        Ok(Normed {
            norm: Norm::of(longs(x)),
            y,
            gains,
            x,
        })
    }

    /// One number of a turned query or key: column `j` of a head whose first weight row is `first`.
    fn turned(
        &self,
        r: &mut Reader<'a>,
        layer: u32,
        matrix: Matrix,
        first: u32,
        j: u32,
    ) -> Result<i64, Reject> {
        let half = self.c.head / 2;
        let i = j % half;
        let x = self.agreed(r, 4 * self.c.d, self.state(layer))?;
        let n = self.normed(r, LAYERS + layer, 0, x)?;
        let a = self.matrix(r, layer, matrix, first + i)?;
        let b = self.matrix(r, layer, matrix, first + i + half)?;
        let table = self.leaf(r, TURNS, self.t, 2 * self.c.head as usize)?;
        let (cos, sin) = (short(table, i as usize), short(table, (i + half) as usize));
        if cos.unsigned_abs().max(sin.unsigned_abs()) > 1 << UNIT_BITS {
            return Err(Reject::NotTheModel);
        }
        let (a, b) = turn(
            clip(a.apply(n.row()), QUERY_MAX) as i16,
            clip(b.apply(n.row()), QUERY_MAX) as i16,
            cos,
            sin,
        );
        Ok(i64::from(if j < half { a } else { b }))
    }

    /// Works out one number of the row behind an entry.
    fn number(
        &self,
        r: &mut Reader<'a>,
        layer: u32,
        entry: Entry,
        index: u32,
    ) -> Result<i64, Reject> {
        let (c, head) = (&self.c, self.c.head);
        match entry {
            Entry::Keys(group) => self.turned(r, layer, Matrix::Key, group * head, index),
            Entry::Queries => {
                self.turned(r, layer, Matrix::Query, index - index % head, index % head)
            }
            Entry::Values(group, part) => {
                let x = self.agreed(r, 4 * c.d, self.state(layer))?;
                let n = self.normed(r, LAYERS + layer, 0, x)?;
                let row = group * head + part * PART + index;
                Ok(clip(
                    self.matrix(r, layer, Matrix::Value, row)?.apply(n.row()),
                    ROW_MAX,
                ))
            }
            Entry::Scores(h) => {
                let queries = self.agreed(
                    r,
                    c.row_bytes(Entry::Queries, self.t),
                    self.entry(layer, Entry::Queries),
                )?;
                let mut chain = *r.array()?;
                if index == 0 && chain != ZERO {
                    return Err(Reject::NotSigned);
                }
                let keys = r.take(2 * head as usize)?;
                chain = self.h.hash(&[&chain, &self.h.hash(&[keys])]);
                for _ in index..self.t {
                    chain = self.h.hash(&[&chain, r.take(32)?]);
                }
                if chain != *self.entry(layer, Entry::Keys(c.group_of(h))) {
                    return Err(Reject::NotSigned);
                }
                let query = &queries[2 * (h * head) as usize..][..2 * head as usize];
                let sum = dot(shorts(query).map(i64::from), shorts(keys).map(i64::from));
                Ok(i64::from(score(sum, c.ms)))
            }
            Entry::Mixed => {
                let (h, column) = (index / head, index % head);
                let (group, part) = (c.group_of(h), column / PART);
                let scores = self.agreed(
                    r,
                    c.row_bytes(Entry::Scores(h), self.t),
                    self.entry(layer, Entry::Scores(h)),
                )?;
                let weigh = Weigh::of(longs(scores));
                let (mut chain, mut sum) = (ZERO, 0);
                for s in longs(scores) {
                    let values = r.take(2 * c.part_len(part) as usize)?;
                    chain = self.h.hash(&[&chain, values]);
                    sum += i64::from(weigh.share(s))
                        * i64::from(short(values, (column % PART) as usize));
                }
                if chain != *self.entry(layer, Entry::Values(group, part)) {
                    return Err(Reject::NotSigned);
                }
                Ok(sum >> UNIT_BITS)
            }
            Entry::Middle => {
                let x = self.agreed(r, 4 * c.d, self.state(layer))?;
                let mixed = self.agreed(
                    r,
                    c.row_bytes(Entry::Mixed, self.t),
                    self.entry(layer, Entry::Mixed),
                )?;
                let y = self
                    .matrix(r, layer, Matrix::Mix, index)?
                    .apply(shorts(mixed).map(i64::from));
                Ok(i64::from(add_state(long(x, index as usize), y)))
            }
            Entry::Gate | Entry::Up => {
                let x = self.agreed(r, 4 * c.d, self.entry(layer, Entry::Middle))?;
                let n = self.normed(r, LAYERS + layer, 1, x)?;
                let matrix = if entry == Entry::Gate {
                    Matrix::Gate
                } else {
                    Matrix::Up
                };
                Ok(clip(
                    self.matrix(r, layer, matrix, index)?.apply(n.row()),
                    ROW_MAX,
                ))
            }
            Entry::Out => {
                let x = self.agreed(r, 4 * c.d, self.entry(layer, Entry::Middle))?;
                let gate = self.agreed(r, 2 * c.ff, self.entry(layer, Entry::Gate))?;
                let up = self.agreed(r, 2 * c.ff, self.entry(layer, Entry::Up))?;
                let down = self.matrix(r, layer, Matrix::Down, index)?;
                let products = shorts(gate).zip(shorts(up)).map(|(g, u)| gated(g, u));
                let less = gated_down(products.clone().map(i32::unsigned_abs).max().unwrap_or(0));
                let sum = down.sum(products.map(|p| i64::from(p >> less)));
                let y = round_shift(sum * i64::from(down.scale.m), down.scale.shift - less);
                Ok(i64::from(add_state(long(x, index as usize), y)))
            }
        }
    }

    /// The token a device named as the next one, if `out` is well-formed.
    fn named(&self) -> Option<u32> {
        let (mark, token) = self.out.split_at(28);
        let token = u32::from_le_bytes([token[0], token[1], token[2], token[3]]);
        (mark[0] == 1 && mark[1..].iter().all(|&b| b == 0) && token < self.c.vocab).then_some(token)
    }

    /// Whether `base` and `out` are the hashes they must be.
    fn links(&self) -> bool {
        let out = if self.hi == self.c.layers {
            *self.out == ZERO || self.named().is_some()
        } else {
            self.out == self.entry(self.hi - 1, Entry::Out)
        };
        out && (self.lo == 0 || self.base == self.into)
    }

    /// Looks at what is said to be wrong.
    fn look(&self, r: &mut Reader<'a>, fault: Fault, before: &Hash) -> Result<Finding, Reject> {
        match fault {
            Fault::Link => Ok(Finding::broken(!self.links())),
            Fault::Word { index } => self.look_at_word(r, index),
            Fault::Number {
                layer,
                place,
                index,
            } => self.look_at_number(r, layer, place, index),
            Fault::Chain { layer, place } => self.look_at_chain(r, layer, place, before),
            Fault::Next { better } => self.look_at_next(r, better),
        }
    }

    fn look_at_word(&self, r: &mut Reader<'a>, index: u32) -> Result<Finding, Reject> {
        let shown = r.sized()?;
        if self.lo != 0 || index >= self.c.d {
            return Err(Reject::Malformed);
        }
        if self.h.hash(&[shown]) != *self.base {
            return Err(Reject::NotSigned);
        }
        if shown.len() != 4 * self.c.d as usize {
            return Ok(Finding::broken(true));
        }
        let token = r.u32()?;
        if self.h.hash(&[&token.to_le_bytes()]) != *self.into {
            return Err(Reject::NotSigned);
        }
        let word = self.weights(r, WORDS_IN, token, self.c.d)?;
        let right = word.scale.apply(i64::from(word.row[index as usize] as i8));
        Ok(Finding::number(
            i64::from(long(shown, index as usize)),
            right,
        ))
    }

    fn look_at_number(
        &self,
        r: &mut Reader<'a>,
        layer: u32,
        place: u32,
        index: u32,
    ) -> Result<Finding, Reject> {
        let entry = self.named_entry(layer, place)?;
        let shown = r.sized()?;
        if entry_hash(self.h, entry, shown).is_none_or(|hash| hash != *self.entry(layer, entry)) {
            return Err(Reject::NotSigned);
        }
        let row = &shown[if entry.is_chain() {
            32.min(shown.len())
        } else {
            0
        }..];
        let bytes = self.c.row_bytes(entry, self.t) as usize;
        if row.len() != bytes {
            return Ok(Finding::broken(true));
        }
        let at = index as usize;
        let said = match entry {
            Entry::Scores(_) | Entry::Middle | Entry::Out if at < bytes / 4 => {
                i64::from(long(row, at))
            }
            Entry::Scores(_) | Entry::Middle | Entry::Out => return Err(Reject::Malformed),
            _ if at < bytes / 2 => i64::from(short(row, at)),
            _ => return Err(Reject::Malformed),
        };
        Ok(Finding::number(said, self.number(r, layer, entry, index)?))
    }

    fn look_at_chain(
        &self,
        r: &mut Reader<'a>,
        layer: u32,
        place: u32,
        before: &Hash,
    ) -> Result<Finding, Reject> {
        let entry = self.named_entry(layer, place)?;
        let shown: &Hash = r.array()?;
        let rest = r.sized()?;
        if !entry.is_chain() {
            return Err(Reject::Malformed);
        }
        if self.h.hash(&[shown, rest]) != *self.entry(layer, entry) {
            return Err(Reject::NotSigned);
        }
        if self.t == 0 {
            return Ok(Finding::broken(*shown != ZERO));
        }
        let earlier: &Hash = r.array()?;
        let opening = read_opening(r, &self.c, self.hi - self.lo)?;
        if self
            .h
            .hash(&[earlier, &work_hash(self.h, &self.c, self.device, opening)])
            != *before
        {
            return Err(Reject::NotSigned);
        }
        let place = (layer - self.lo) * self.c.entries() + place;
        Ok(Finding::broken(shown != hash_at(opening.3, place as usize)))
    }

    fn look_at_next(&self, r: &mut Reader<'a>, better: u32) -> Result<Finding, Reject> {
        if self.hi != self.c.layers {
            return Err(Reject::Malformed);
        }
        let named = self.named().ok_or(Reject::Malformed)?;
        let x = self.agreed(r, 4 * self.c.d, self.entry(self.hi - 1, Entry::Out))?;
        let n = self.normed(r, LAST_NORM, 0, x)?;
        let mut points = |token| {
            let word = self.weights(r, WORDS_OUT, token, self.c.d)?;
            Ok(word.sum(n.row()) * i64::from(word.scale.m))
        };
        let (said, right) = (points(named)?, points(better)?);
        let guilty = right > said || (right == said && better < named);
        Ok(Finding {
            guilty,
            said,
            right,
        })
    }

    fn named_entry(&self, layer: u32, place: u32) -> Result<Entry, Reject> {
        if !(self.lo..self.hi).contains(&layer) {
            return Err(Reject::Malformed);
        }
        self.c.entry(place).ok_or(Reject::Malformed)
    }
}

impl Scale {
    /// Whether a weight row keeps to the limits of the rules.
    pub const fn is_valid(self) -> bool {
        self.m >= 0 && self.m <= MAX_MULTIPLIER && self.shift >= 17 && self.shift <= 62
    }
}

/// Reads a signed statement and follows its chain from the disputed position to the signed one.
pub fn read_claim<'a, H: Sha256>(h: &H, r: &mut Reader<'a>) -> Result<Claim<'a>, Reject> {
    let session = r.u64()?;
    let (lo, hi, t, until) = (r.u32()?, r.u32()?, r.u32()?, r.u32()?);
    let (device, signature) = (r.array()?, r.array()?);
    let position = r.u32()?;
    let before = r.array()?;
    if lo >= hi || position > t {
        return Err(Reject::Malformed);
    }
    let work = r.array()?;
    let mut chain = h.hash(&[before, work]);
    for _ in position..t {
        chain = h.hash(&[&chain, r.take(32)?]);
    }
    Ok(Claim {
        session,
        lo,
        hi,
        t,
        until,
        device,
        signature,
        position,
        before,
        work,
        chain,
    })
}

/// Reads the config and the roots of a model, and works out its id.
pub fn read_model<'a, H: Sha256>(
    h: &H,
    r: &mut Reader<'a>,
) -> Result<(Config, &'a [u8], Hash), Reject> {
    let head = r.array::<{ Config::BYTES }>()?;
    let c = Config::from_bytes(head);
    if !c.is_valid() {
        return Err(Reject::Malformed);
    }
    let roots = r.take(32 * c.sections() as usize)?;
    Ok((c, roots, h.hash(&[crate::layout::MODEL_TAG, head, roots])))
}

impl Claim<'_> {
    /// The bytes the device must have signed.
    pub fn message(&self, network: &Hash, contract: &Hash, model: &Hash) -> [u8; WORK_BYTES] {
        Work {
            network,
            contract,
            session: self.session,
            model,
            lo: self.lo,
            hi: self.hi,
            t: self.t,
            until: self.until,
            chain: &self.chain,
        }
        .message()
    }
}

/// Looks at a whole case, also at one where the device was right.
pub fn examine<H: Sha256>(
    h: &H,
    network: &Hash,
    contract: &Hash,
    case: &[u8],
) -> Result<Verdict, Reject> {
    let mut r = Reader::new(case);
    let claim = read_claim(h, &mut r)?;
    let (c, roots, model) = read_model(h, &mut r)?;
    if claim.hi > c.layers || claim.t >= c.positions {
        return Err(Reject::Malformed);
    }
    let opening = read_opening(&mut r, &c, claim.hi - claim.lo)?;
    if work_hash(h, &c, claim.device, opening) != *claim.work {
        return Err(Reject::NotSigned);
    }
    let (into, out, base, lists) = opening;
    let (lo, hi, t) = (claim.lo, claim.hi, claim.position);
    let opened = Opened {
        h,
        c,
        roots,
        device: claim.device,
        lo,
        hi,
        t,
        into,
        out,
        base,
        lists,
    };
    let fault = r.fault()?;
    let Finding {
        guilty,
        said,
        right,
    } = opened.look(&mut r, fault, claim.before)?;
    r.end()?;
    Ok(Verdict {
        session: claim.session,
        model,
        device: *claim.device,
        signature: *claim.signature,
        message: claim.message(network, contract, &model),
        position: t,
        fault,
        guilty,
        said,
        right,
    })
}

/// Looks at a case and only returns if it convicts the device.
pub fn judge<H: Sha256>(
    h: &H,
    network: &Hash,
    contract: &Hash,
    case: &[u8],
) -> Result<Verdict, Reject> {
    let verdict = examine(h, network, contract, case)?;
    if verdict.guilty {
        Ok(verdict)
    } else {
        Err(Reject::NoFault)
    }
}
