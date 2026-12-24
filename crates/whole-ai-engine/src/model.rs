//! A converted model: its sections, checked against the fingerprint. Section 3 of `docs/SWARM.md`.

use crate::cheat::coarse;
use crate::hash;
use whole_ai::judge::Hash;
use whole_ai::layout::{
    Config, Matrix, LAST_NORM, LAYERS, MODEL_TAG, NORM_HEAD, ROW_HEAD, TURNS, WORDS_IN, WORDS_OUT,
};
use whole_ai::math::{Scale, UNIT_BITS};

/// Why a model cannot be used.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BadModel {
    /// The config or the number of roots makes no sense.
    Config,
    /// A section has the wrong length.
    Length,
    /// The weights are not the ones in the fingerprint.
    Fingerprint,
    /// A weight row, norm or turning table breaks a limit of the rules.
    Limits,
    /// The slice does not exist in this model.
    Slice,
}

/// The shape and fingerprint of a model.
#[derive(Clone, Debug)]
pub struct Model {
    pub config: Config,
    pub roots: Vec<Hash>,
    pub id: Hash,
}

impl Model {
    pub fn new(config: Config, roots: Vec<Hash>) -> Result<Self, BadModel> {
        if !config.is_valid() || roots.len() != config.sections() as usize {
            return Err(BadModel::Config);
        }
        let id = hash(&[MODEL_TAG, &config.to_bytes(), roots.as_flattened()]);
        Ok(Self { config, roots, id })
    }

    /// Reads the config and the roots, one after the other.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, BadModel> {
        let (config, roots) = bytes.split_first_chunk().ok_or(BadModel::Config)?;
        let (roots, rest) = roots.as_chunks::<32>();
        if !rest.is_empty() {
            return Err(BadModel::Config);
        }
        Self::new(Config::from_bytes(config), roots.to_vec())
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        [&self.config.to_bytes(), self.roots.as_flattened()].concat()
    }

    /// Length of a section.
    pub fn section_bytes(&self, index: u32) -> Result<usize, BadModel> {
        if index >= self.config.sections() {
            return Err(BadModel::Slice);
        }
        let runs = runs(&self.config, index);
        Ok(runs.iter().map(|r| r.leaves * r.bytes).sum())
    }

    /// Sections needed to run the layers `lo` to `hi - 1`.
    pub fn needed(&self, lo: u32, hi: u32) -> Vec<u32> {
        let mut all = vec![TURNS];
        if lo == 0 {
            all.push(WORDS_IN);
        }
        if hi == self.config.layers {
            all.extend([LAST_NORM, WORDS_OUT]);
        }
        all.extend((lo..hi).map(|l| LAYERS + l));
        all
    }
}

/// Leaves of the same size that follow each other in a section.
#[derive(Clone, Copy, Debug)]
struct Run {
    leaves: usize,
    bytes: usize,
}

fn runs(c: &Config, section: u32) -> Vec<Run> {
    let run = |leaves: u32, bytes: usize| Run {
        leaves: leaves as usize,
        bytes,
    };
    let norm = NORM_HEAD + 4 * c.d as usize;
    match section {
        WORDS_IN | WORDS_OUT => vec![run(c.vocab, ROW_HEAD + c.d as usize)],
        TURNS => vec![run(c.positions, 2 * c.head as usize)],
        LAST_NORM => vec![run(1, norm)],
        _ => {
            let rows = |m| {
                let (rows, columns) = c.shape(m);
                run(rows, ROW_HEAD + columns as usize)
            };
            std::iter::once(run(2, norm))
                .chain(Matrix::ALL.map(rows))
                .collect()
        }
    }
}

/// The bytes of a section and the tree of hashes over its leaves.
#[derive(Clone)]
pub struct Section {
    bytes: Vec<u8>,
    runs: Vec<Run>,
    tree: Vec<Vec<Hash>>,
    /// The sum of the weights in every row.
    #[cfg(quick)]
    sums: Vec<i32>,
}

impl Section {
    /// Takes the bytes of a section if they belong to the model.
    pub fn check(model: &Model, index: u32, bytes: Vec<u8>) -> Result<Self, BadModel> {
        if model.section_bytes(index)? != bytes.len() {
            return Err(BadModel::Length);
        }
        let root = model.roots[index as usize];
        let mut section = Self {
            bytes,
            runs: runs(&model.config, index),
            tree: Vec::new(),
            #[cfg(quick)]
            sums: Vec::new(),
        };
        section.tree = tree(section.leaves().map(|leaf| hash(&[&[0], leaf])).collect());
        if section.tree.last().is_none_or(|top| *top != [root]) {
            return Err(BadModel::Fingerprint);
        }
        let limit = |(i, leaf): (usize, &[u8])| keeps_limits(index, i, leaf);
        if !section.leaves().enumerate().all(limit) {
            return Err(BadModel::Limits);
        }
        #[cfg(quick)]
        section.add_up();
        Ok(section)
    }

    /// Has to be done again when weights change.
    #[cfg(quick)]
    fn add_up(&mut self) {
        let sum = |leaf: &[u8]| crate::quick::sum(&leaf[ROW_HEAD..]);
        self.sums = self.leaves().map(sum).collect();
    }

    fn leaves(&self) -> impl Iterator<Item = &[u8]> {
        let mut rest = &self.bytes[..];
        self.runs.iter().flat_map(move |run| {
            let (here, after) = rest.split_at(run.leaves * run.bytes);
            rest = after;
            here.chunks_exact(run.bytes)
        })
    }

    /// Where a leaf starts, and its length.
    fn place(&self, index: u32) -> (usize, usize) {
        let (mut start, mut index) = (0, index as usize);
        for run in &self.runs {
            if index < run.leaves {
                return (start + index * run.bytes, run.bytes);
            }
            start += run.leaves * run.bytes;
            index -= run.leaves;
        }
        unreachable!("the section has no such leaf")
    }

    pub fn leaf(&self, index: u32) -> &[u8] {
        let (start, bytes) = self.place(index);
        &self.bytes[start..start + bytes]
    }

    /// A leaf followed by its path to the root, as the judge reads it.
    pub fn proof(&self, index: u32) -> Vec<u8> {
        let mut out = self.leaf(index).to_vec();
        let mut empty = [0; 32];
        for (level, row) in self.tree[..self.tree.len() - 1].iter().enumerate() {
            let other = (index as usize >> level) ^ 1;
            out.extend(row.get(other).unwrap_or(&empty));
            empty = hash(&[&[1], &empty, &empty]);
        }
        out
    }

    /// Rounds the weights of a layer to 4 bits, as a device would that wants to save memory.
    pub fn make_coarse(&mut self) {
        let mut rest = &mut self.bytes[..];
        for (i, run) in self.runs.iter().enumerate() {
            let (here, after) = rest.split_at_mut(run.leaves * run.bytes);
            rest = after;
            if i > 0 {
                let rows = here.chunks_exact_mut(run.bytes);
                rows.flat_map(|leaf| &mut leaf[ROW_HEAD..])
                    .for_each(|w| *w = coarse(*w));
            }
        }
        #[cfg(quick)]
        self.add_up();
    }

    /// The rows of a matrix that starts at leaf `first`.
    pub fn table(&self, first: u32, (rows, columns): (u32, u32)) -> Table<'_> {
        let (start, stride) = self.place(first);
        Table {
            bytes: &self.bytes[start..start + rows as usize * stride],
            columns: columns as usize,
            #[cfg(quick)]
            sums: &self.sums[first as usize..][..rows as usize],
        }
    }
}

/// Whether a leaf of a section keeps to the limits of the rules.
fn keeps_limits(section: u32, index: usize, leaf: &[u8]) -> bool {
    let norms = if section >= LAYERS {
        2
    } else {
        usize::from(section == LAST_NORM)
    };
    if section == TURNS {
        shorts(leaf).all(|x| x.unsigned_abs() <= 1 << UNIT_BITS)
    } else if index < norms {
        let (y, gains) = Gains::read(leaf);
        (4..=20).contains(&y) && gains.iter().all(|g| g.unsigned_abs() < 1 << 24)
    } else {
        scale(leaf).is_valid()
    }
}

/// Checks a section that comes in pieces and is kept somewhere else, such as on a graphics card.
pub struct Checker {
    section: u32,
    root: Hash,
    runs: Vec<Run>,
    /// The start of a leaf whose end has not come yet.
    begun: Vec<u8>,
    hashes: Vec<Hash>,
    keeps_limits: bool,
}

impl Checker {
    pub fn new(model: &Model, section: u32) -> Result<Self, BadModel> {
        let root = *model.roots.get(section as usize).ok_or(BadModel::Slice)?;
        Ok(Self {
            section,
            root,
            runs: runs(&model.config, section),
            begun: Vec::new(),
            hashes: Vec::new(),
            keeps_limits: true,
        })
    }

    /// Length of the leaf that comes next, or whose start is here. Fails if there is none.
    fn next_bytes(&self) -> Result<usize, BadModel> {
        let mut index = self.hashes.len();
        for run in &self.runs {
            if index < run.leaves {
                return Ok(run.bytes);
            }
            index -= run.leaves;
        }
        Err(BadModel::Length)
    }

    /// Takes the next bytes of the section.
    pub fn take(&mut self, mut piece: &[u8]) -> Result<(), BadModel> {
        while !piece.is_empty() {
            let missing = self.next_bytes()? - self.begun.len();
            let (part, rest) = piece.split_at(missing.min(piece.len()));
            piece = rest;
            if part.len() < missing {
                self.begun.extend_from_slice(part);
            } else if self.begun.is_empty() {
                self.leaf(part);
            } else {
                let leaf = [&std::mem::take(&mut self.begun), part].concat();
                self.leaf(&leaf);
            }
        }
        Ok(())
    }

    fn leaf(&mut self, leaf: &[u8]) {
        self.keeps_limits &= keeps_limits(self.section, self.hashes.len(), leaf);
        self.hashes.push(hash(&[&[0], leaf]));
    }

    /// Says whether all of the section came, and belongs to the model.
    pub fn finish(self) -> Result<(), BadModel> {
        if self.next_bytes().is_ok() {
            return Err(BadModel::Length);
        }
        if tree(self.hashes)
            .last()
            .is_none_or(|top| *top != [self.root])
        {
            return Err(BadModel::Fingerprint);
        }
        if !self.keeps_limits {
            return Err(BadModel::Limits);
        }
        Ok(())
    }
}

/// Every level of the tree over the hashes of the leaves, the root last.
fn tree(leaves: Vec<Hash>) -> Vec<Vec<Hash>> {
    let mut levels = vec![leaves];
    let mut empty = [0; 32];
    while levels[levels.len() - 1].len() > 1 {
        let next = levels[levels.len() - 1]
            .chunks(2)
            .map(|pair| hash(&[&[1], &pair[0], pair.get(1).unwrap_or(&empty)]))
            .collect();
        levels.push(next);
        empty = hash(&[&[1], &empty, &empty]);
    }
    levels
}

fn shorts(bytes: &[u8]) -> impl Iterator<Item = i16> + '_ {
    bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|b| i16::from_le_bytes(*b))
}

fn word(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn scale(leaf: &[u8]) -> Scale {
    Scale {
        m: word(leaf, 0) as i32,
        shift: word(leaf, 4),
    }
}

/// The turning table as numbers, one row of cosines and sines per position.
pub fn turning_table(section: &Section) -> Vec<i16> {
    shorts(&section.bytes).collect()
}

/// The gains of a norm.
pub struct Gains;

impl Gains {
    pub fn read(leaf: &[u8]) -> (u32, Vec<i32>) {
        let gains = leaf[NORM_HEAD..]
            .as_chunks::<4>()
            .0
            .iter()
            .map(|b| i32::from_le_bytes(*b))
            .collect();
        (word(leaf, 0), gains)
    }
}

/// A weight matrix. Every row starts with its scale.
#[derive(Clone, Copy)]
pub struct Table<'a> {
    bytes: &'a [u8],
    columns: usize,
    /// The sum of the weights in every row.
    #[cfg(quick)]
    pub sums: &'a [i32],
}

impl<'a> Table<'a> {
    #[cfg(quick)]
    pub fn new(bytes: &'a [u8], columns: usize, sums: &'a [i32]) -> Self {
        Self {
            bytes,
            columns,
            sums,
        }
    }

    /// Number of rows.
    pub fn len(&self) -> usize {
        self.bytes.len() / (ROW_HEAD + self.columns)
    }

    pub fn rows(&self) -> impl ExactSizeIterator<Item = (Scale, &'a [u8])> + use<'a> {
        self.bytes
            .chunks_exact(ROW_HEAD + self.columns)
            .map(|leaf| (scale(leaf), &leaf[ROW_HEAD..]))
    }
}
