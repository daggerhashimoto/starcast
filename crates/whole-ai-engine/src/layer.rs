//! Runs one layer. Section 2 of `docs/SWARM.md`.

use crate::cheat::Cheat;
use crate::kernels::{add_share, dot_turned};
use crate::model::{Gains, Section, Table};
use crate::multiply;
use crate::rows::Rows;
use whole_ai::math::{
    add_state, clip, gated, gated_down, round_shift, score, turn, Norm, Weigh, QUERY_MAX, ROW_MAX,
    UNIT_BITS,
};
use whole_ai::{Config, Entry, Matrix};

/// Keys and values of all positions so far, for every group. They only take memory once there is work:
/// anybody can ask for a slice of a model of any shape.
#[derive(Default)]
pub struct Cache {
    keys: Vec<Vec<i16>>,
    values: Vec<Vec<i16>>,
}

impl Cache {
    pub(crate) fn store(&mut self, c: &Config, position: usize, rows: &Rows) {
        let head = c.head as usize;
        let (start, end) = (position * head, (position + 1) * head);
        for (groups, row) in [(&mut self.keys, &rows.k), (&mut self.values, &rows.v)] {
            groups.resize(c.groups as usize, Vec::new());
            for (group, new) in groups.iter_mut().zip(row.chunks_exact(head)) {
                group.resize(group.len().max(end), 0);
                group[start..end].copy_from_slice(new);
            }
        }
    }

    /// The keys of a group from one position to another.
    pub fn keys(&self, c: &Config, group: u32, positions: std::ops::Range<usize>) -> &[i16] {
        let head = c.head as usize;
        &self.keys[group as usize][positions.start * head..positions.end * head]
    }

    /// The values of a group from position 0 up to, but without, `end`.
    pub fn values(&self, c: &Config, group: u32, end: usize) -> &[i16] {
        &self.values[group as usize][..end * c.head as usize]
    }

    /// How well the queries of a position fit every key up to that position.
    fn scores(&self, c: &Config, position: usize, q: &[i16]) -> Vec<i32> {
        let head = c.head as usize;
        let mut out = Vec::with_capacity(c.heads as usize * (position + 1));
        for (h, q) in (0..).zip(q.chunks_exact(head)) {
            let keys = self.keys(c, c.group_of(h), 0..position + 1);
            out.extend(
                keys.chunks_exact(head)
                    .map(|k| score(dot_turned(q, k), c.ms)),
            );
        }
        out
    }

    /// The values that the scores ask for, mixed together.
    fn mix(&self, c: &Config, scores: &[i32]) -> Vec<i16> {
        let head = c.head as usize;
        let count = scores.len() / c.heads as usize;
        let mut out = Vec::with_capacity(c.inner() as usize);
        for (h, scores) in (0..).zip(scores.chunks_exact(count)) {
            let weigh = Weigh::of(scores.iter().copied());
            let mut sums = vec![0; head];
            let values = self.values(c, c.group_of(h), count);
            for (&s, values) in scores.iter().zip(values.chunks_exact(head)) {
                let share = weigh.share(s);
                if share != 0 {
                    add_share(&mut sums, share, values);
                }
            }
            out.extend(sums.into_iter().map(|sum| (sum >> UNIT_BITS) as i16));
        }
        out
    }
}

/// Brings every row to a standard size.
pub fn normed<'a>(rows: impl Iterator<Item = &'a [i32]>, leaf: &[u8]) -> Vec<Vec<i16>> {
    let (y, gains) = Gains::read(leaf);
    rows.map(|x| {
        let norm = Norm::of(x.iter().copied());
        x.iter()
            .zip(&gains)
            .map(|(&x, &gain)| norm.apply(x, gain, y))
            .collect()
    })
    .collect()
}

/// Multiplies every row with a matrix.
fn linear(table: Table, xs: &[Vec<i16>], most: i64) -> Vec<Vec<i16>> {
    let mut out = vec![vec![0; table.len()]; xs.len()];
    multiply(table, xs, |i, row, scale, sum| {
        out[i][row] = clip(scale.apply(sum), most) as i16
    });
    out
}

/// Multiplies every row with a matrix and adds the result to the state in `out`. `less` is how far
/// each row was moved down before.
fn add_linear(table: Table, xs: &[Vec<i16>], less: &[u32], out: &mut [Vec<i32>]) {
    multiply(table, xs, |i, row, scale, sum| {
        let y = round_shift(sum * i64::from(scale.m), scale.shift - less[i]);
        out[i][row] = add_state(out[i][row], y);
    });
}

/// Turns the queries or keys of a position. `angles` holds its cosines, then its sines.
fn turned(mut row: Vec<i16>, angles: &[i16]) -> Vec<i16> {
    let (cos, sin) = angles.split_at(angles.len() / 2);
    for head in row.chunks_exact_mut(angles.len()) {
        let (a, b) = head.split_at_mut(cos.len());
        for (((a, b), &cos), &sin) in a.iter_mut().zip(b).zip(cos).zip(sin) {
            (*a, *b) = turn(*a, *b, cos, sin);
        }
    }
    row
}

/// The gated row, moved down until it fits into 16 bits, and how far it was moved.
fn gate(g: &[i16], u: &[i16]) -> (Vec<i16>, u32) {
    let products: Vec<i32> = g.iter().zip(u).map(|(&g, &u)| gated(g, u)).collect();
    let less = gated_down(products.iter().map(|p| p.unsigned_abs()).max().unwrap_or(0));
    (
        products.into_iter().map(|p| (p >> less) as i16).collect(),
        less,
    )
}

/// One layer of a slice, with all it needs to run.
pub struct Layer<'a> {
    pub config: &'a Config,
    pub index: u32,
    pub section: &'a Section,
    pub turns: &'a [i16],
    pub cache: &'a mut Cache,
    pub cheats: &'a [Cheat],
}

impl Layer<'_> {
    fn table(&self, matrix: Matrix) -> Table<'_> {
        self.section
            .table(self.config.leaf(matrix, 0), self.config.shape(matrix))
    }

    /// Runs the positions `from`, `from + 1`, ... whose states are given.
    pub fn run(&mut self, from: usize, states: Vec<Vec<i32>>) -> Vec<Rows> {
        let c = self.config;
        let mut rows = self.queries(from, states);
        self.spoil(
            from,
            &[Entry::Keys(0), Entry::Values(0, 0), Entry::Queries],
            &mut rows,
        );

        rows.iter()
            .enumerate()
            .for_each(|(i, r)| self.cache.store(c, from + i, r));
        rows.iter_mut()
            .enumerate()
            .for_each(|(i, r)| r.s = self.cache.scores(c, from + i, &r.q));
        self.spoil(from, &[Entry::Scores(0)], &mut rows);
        rows.iter_mut().for_each(|r| r.z = self.cache.mix(c, &r.s));
        self.spoil(from, &[Entry::Mixed], &mut rows);

        let z: Vec<_> = rows.iter().map(|r| r.z.clone()).collect();
        let mut states: Vec<_> = rows.iter().map(|r| r.x.clone()).collect();
        add_linear(self.table(Matrix::Mix), &z, &vec![0; z.len()], &mut states);
        rows.iter_mut().zip(states).for_each(|(r, x)| r.xm = x);
        self.spoil(from, &[Entry::Middle], &mut rows);

        let n = normed(
            rows.iter().map(|r| &r.xm[..]),
            self.section.leaf(c.norm_leaf(true)),
        );
        let gates = linear(self.table(Matrix::Gate), &n, ROW_MAX);
        let ups = linear(self.table(Matrix::Up), &n, ROW_MAX);
        rows.iter_mut()
            .zip(gates)
            .zip(ups)
            .for_each(|((r, g), u)| (r.g, r.u) = (g, u));
        self.spoil(from, &[Entry::Gate, Entry::Up], &mut rows);

        let (p, less): (Vec<_>, Vec<_>) = rows.iter().map(|r| gate(&r.g, &r.u)).unzip();
        let mut states: Vec<_> = rows.iter().map(|r| r.xm.clone()).collect();
        add_linear(self.table(Matrix::Down), &p, &less, &mut states);
        rows.iter_mut().zip(states).for_each(|(r, x)| r.xo = x);
        self.spoil(from, &[Entry::Out], &mut rows);
        rows
    }

    /// Queries, keys and values.
    fn queries(&self, from: usize, states: Vec<Vec<i32>>) -> Vec<Rows> {
        let n = normed(
            states.iter().map(|x| &x[..]),
            self.section.leaf(self.config.norm_leaf(false)),
        );
        let q = linear(self.table(Matrix::Query), &n, QUERY_MAX);
        let k = linear(self.table(Matrix::Key), &n, QUERY_MAX);
        let v = linear(self.table(Matrix::Value), &n, ROW_MAX);
        let angles = self
            .turns
            .chunks_exact(self.config.head as usize)
            .skip(from);
        let all = states.into_iter().zip(q).zip(k).zip(v).zip(angles);
        all.map(|((((x, q), k), v), angles)| Rows {
            x,
            q: turned(q, angles),
            k: turned(k, angles),
            v,
            ..Rows::default()
        })
        .collect()
    }

    /// Lets a dishonest device change what it just computed.
    fn spoil(&self, from: usize, done: &[Entry], rows: &mut [Rows]) {
        for cheat in self.cheats {
            for (position, rows) in (from..).zip(&mut *rows) {
                if cheat.skips(position as u32, self.index) {
                    let kept = Rows::blank(self.config, std::mem::take(&mut rows.x), position);
                    *rows = kept;
                }
                cheat.nudge(self.config, position as u32, self.index, done, rows);
            }
        }
    }
}
