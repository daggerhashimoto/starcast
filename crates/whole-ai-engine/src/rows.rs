//! The rows of a layer at one position, and the list of their hashes. Section 4 of `docs/SWARM.md`.

use crate::{hash, Hasher};
use bytemuck::{cast_slice, Pod};
use std::ops::Range;
use whole_ai::judge::entry_hash;
use whole_ai::layout::PART;
use whole_ai::{Config, Entry};

#[cfg(target_endian = "big")]
compile_error!("rows are hashed as they lie in memory, which must be little-endian");

#[derive(Clone, Debug, Default)]
pub struct Rows {
    /// The state that enters the layer.
    pub x: Vec<i32>,
    pub q: Vec<i16>,
    pub k: Vec<i16>,
    pub v: Vec<i16>,
    /// The scores of all heads, one head after the other.
    pub s: Vec<i32>,
    pub z: Vec<i16>,
    pub xm: Vec<i32>,
    pub g: Vec<i16>,
    pub u: Vec<i16>,
    pub xo: Vec<i32>,
}

/// The numbers of an entry inside the row that holds them.
fn within(c: &Config, entry: Entry, row: usize) -> Range<usize> {
    let head = c.head as usize;
    match entry {
        Entry::Keys(group) => {
            let start = group as usize * head;
            start..start + head
        }
        Entry::Values(group, part) => {
            let start = group as usize * head + (part * PART) as usize;
            start..start + c.part_len(part) as usize
        }
        Entry::Scores(h) => {
            let count = row / c.heads as usize;
            h as usize * count..(h as usize + 1) * count
        }
        _ => 0..row,
    }
}

fn part<'a, T: Pod>(c: &Config, entry: Entry, row: &'a [T]) -> &'a [u8] {
    cast_slice(&row[within(c, entry, row.len())])
}

impl Rows {
    /// What a device has that never ran the layer.
    pub fn blank(c: &Config, x: Vec<i32>, position: usize) -> Self {
        let (inner, grouped, ff) = (c.inner() as usize, c.grouped() as usize, c.ff as usize);
        Self {
            q: vec![0; inner],
            k: vec![0; grouped],
            v: vec![0; grouped],
            s: vec![0; c.heads as usize * (position + 1)],
            z: vec![0; inner],
            xm: x.clone(),
            g: vec![0; ff],
            u: vec![0; ff],
            xo: x.clone(),
            x,
        }
    }

    /// The bytes behind an entry, without the chain hash in front of them.
    pub fn bytes(&self, c: &Config, entry: Entry) -> &[u8] {
        match entry {
            Entry::Keys(_) => part(c, entry, &self.k),
            Entry::Values(..) => part(c, entry, &self.v),
            Entry::Queries => part(c, entry, &self.q),
            Entry::Scores(_) => part(c, entry, &self.s),
            Entry::Mixed => part(c, entry, &self.z),
            Entry::Middle => part(c, entry, &self.xm),
            Entry::Gate => part(c, entry, &self.g),
            Entry::Up => part(c, entry, &self.u),
            Entry::Out => part(c, entry, &self.xo),
        }
    }

    /// Adds one to a number.
    pub fn nudge(&mut self, c: &Config, entry: Entry, index: usize) {
        let (short, long) = match entry {
            Entry::Keys(_) => (Some(&mut self.k), None),
            Entry::Values(..) => (Some(&mut self.v), None),
            Entry::Queries => (Some(&mut self.q), None),
            Entry::Scores(_) => (None, Some(&mut self.s)),
            Entry::Mixed => (Some(&mut self.z), None),
            Entry::Middle => (None, Some(&mut self.xm)),
            Entry::Gate => (Some(&mut self.g), None),
            Entry::Up => (Some(&mut self.u), None),
            Entry::Out => (None, Some(&mut self.xo)),
        };
        if let Some(row) = short {
            let range = within(c, entry, row.len());
            row[range][index] ^= 1;
        }
        if let Some(row) = long {
            let range = within(c, entry, row.len());
            row[range][index] ^= 1;
        }
    }

    /// The hashes of all entries. `before` is the list of the same layer one position earlier.
    pub fn list(&self, c: &Config, before: Option<&[u8]>) -> Vec<u8> {
        let mut list = Vec::with_capacity(32 * c.entries() as usize);
        for place in 0..c.entries() {
            let entry = c.entry(place).expect("there are as many entries as places");
            let row = self.bytes(c, entry);
            let hash = if entry.is_chain() {
                let place = 32 * place as usize;
                let before = before.map_or(&[0; 32][..], |list| &list[place..place + 32]);
                entry_hash(&Hasher, entry, &[before, row].concat())
                    .expect("a chain hash is in front")
            } else {
                hash(&[row])
            };
            list.extend(hash);
        }
        list
    }
}
