//! Turns the decimal numbers of a published model into whole numbers, byte for byte like
//! `ml/whole_ai.py convert`.
//!
//! A section is made from **parts**, which are tables of a file: first the norms, then the
//! matrices, in the order of their leaves. Section 1 starts with the last norm too. Its leaves do not
//! hold it, but its scales depend on it.
//!
//! Rows may come in any order, and twice. The weights of a row depend on nothing else and go straight
//! to their place. Its scale can depend on numbers that come later, so a [`Conversion`] only keeps the
//! size of each row, and writes all scales at the end.

use crate::model::BadModel;
use whole_ai::layout::{
    Config, Matrix, LAST_NORM, NORM_HEAD, ROW_HEAD, TURNS, WORDS_IN, WORDS_OUT,
};
use whole_ai::math::{GATE_BITS, QUERY_BITS, ROW_MAX, STATE_BITS, UNIT_BITS, VALUE_BITS};

/// Numbers that share a scale in a packed row, and their bytes: the scale (`F16`), then one byte for
/// every number.
const BLOCK: usize = 32;
const PACKED: usize = 2 + BLOCK;

/// How a file stores its numbers. All are little-endian.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    BF16,
    F16,
    F32,
    /// `Q8_0` in GGUF files.
    Packed,
}

impl Kind {
    /// Bytes of a row.
    fn width(self, columns: usize) -> Option<usize> {
        match self {
            Self::BF16 | Self::F16 => Some(2 * columns),
            Self::F32 => Some(4 * columns),
            Self::Packed => columns
                .is_multiple_of(BLOCK)
                .then_some(columns / BLOCK * PACKED),
        }
    }

    /// Reads a row. Nothing is rounded here.
    fn read(self, raw: &[u8], out: &mut Vec<f32>) {
        let shorts = || {
            let pairs = raw.as_chunks().0;
            pairs.iter().map(|b| u32::from(u16::from_le_bytes(*b)))
        };
        out.clear();
        match self {
            Self::BF16 => out.extend(shorts().map(|x| f32::from_bits(x << 16))),
            Self::F16 => out.extend(shorts().map(half)),
            Self::F32 => out.extend(raw.as_chunks().0.iter().map(|b| f32::from_le_bytes(*b))),
            Self::Packed => {
                for [low, high, numbers @ ..] in raw.as_chunks::<PACKED>().0 {
                    let scale = half(u32::from(u16::from_le_bytes([*low, *high])));
                    out.extend(numbers.iter().map(|&n| scale * f32::from(n as i8)));
                }
            }
        }
    }
}

/// The number that 16 bits stand for. Multiplying corrects the exponent, also of the smallest numbers.
fn half(bits: u32) -> f32 {
    let size = f32::from_bits((bits & 0x7fff) << 13) * power_of_two(112) as f32;
    if bits & 0x8000 == 0 {
        size
    } else {
        -size
    }
}

/// `2^n`, for `n` from -1022 to 1023.
fn power_of_two(n: i32) -> f64 {
    f64::from_bits(((1023 + n) as u64) << 52)
}

/// The `n` for which `x / 2^n` is at least 0.5 and less than 1. It is 0 for `x = 0`.
fn exponent(x: f64) -> i32 {
    if x == 0.0 {
        0
    } else {
        ((x.to_bits() >> 52) & 0x7ff) as i32 - 1022
    }
}

/// Weight rows of the same length that follow each other in a section.
#[derive(Clone, Copy, Debug)]
struct Table {
    rows: usize,
    columns: usize,
    /// Its first byte in the section.
    start: usize,
    /// Weight rows of the section in front of it.
    before: usize,
    /// Rows of a head, if the numbers that they give turn with the position.
    turning: Option<usize>,
}

impl Table {
    /// Bytes of one row.
    fn leaf(&self) -> usize {
        ROW_HEAD + self.columns
    }

    /// Where row `i` of a file belongs. In GGUF files, the two numbers that turn together are neighbours.
    /// Here, one is in the first half of its head, and the other one in the second.
    fn place(&self, kind: Kind, i: usize) -> usize {
        match self.turning {
            Some(head) if kind == Kind::Packed => i - i % head + i % 2 * (head / 2) + i % head / 2,
            _ => i,
        }
    }
}

/// A section that is being converted.
#[derive(Clone, Debug)]
pub struct Conversion {
    config: Config,
    theta: f64,
    section: u32,
    /// `Y` of every norm that came.
    ys: Vec<Option<u32>>,
    tables: Vec<Table>,
    /// What one step of a weight stands for, for every row that came.
    steps: Vec<Option<f64>>,
    /// Length of the section.
    bytes: usize,
}

impl Conversion {
    /// `theta` belongs to the model and sets how fast queries and keys turn (`rope_theta`).
    pub fn new(config: Config, theta: f64, section: u32) -> Result<Self, BadModel> {
        let c = &config;
        if !c.is_valid() {
            return Err(BadModel::Config);
        }
        if section >= c.sections() {
            return Err(BadModel::Slice);
        }
        let (norms, shapes) = match section {
            WORDS_IN => (0, vec![(c.vocab, c.d)]),
            WORDS_OUT => (1, vec![(c.vocab, c.d)]),
            TURNS => (0, vec![]),
            LAST_NORM => (1, vec![]),
            _ => (2, Matrix::ALL.map(|m| c.shape(m)).to_vec()),
        };
        let mut bytes = match section {
            WORDS_OUT => 0,
            TURNS => 2 * (c.positions * c.head) as usize,
            _ => norms * norm_bytes(c),
        };
        let mut before = 0;
        let mut tables = Vec::new();
        for (i, (rows, columns)) in shapes.into_iter().enumerate() {
            let turns =
                section > LAST_NORM && matches!(Matrix::ALL[i], Matrix::Query | Matrix::Key);
            let table = Table {
                rows: rows as usize,
                columns: columns as usize,
                start: bytes,
                before,
                turning: turns.then_some(c.head as usize),
            };
            bytes += table.rows * table.leaf();
            before += table.rows;
            tables.push(table);
        }
        Ok(Self {
            config,
            theta,
            section,
            ys: vec![None; norms],
            tables,
            steps: vec![None; before],
            bytes,
        })
    }

    /// Length of the section.
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// Takes whole rows of a part, from row `first` of the file on, and puts them into `room`, which holds
    /// the section. A norm is a part with one row.
    pub fn take(
        &mut self,
        room: &mut [u8],
        part: usize,
        first: usize,
        kind: Kind,
        raw: &[u8],
    ) -> Result<(), BadModel> {
        if room.len() != self.bytes {
            return Err(BadModel::Length);
        }
        let Some(table) = part.checked_sub(self.ys.len()) else {
            return self.take_norm(room, part, kind, raw);
        };
        let table = *self.tables.get(table).ok_or(BadModel::Slice)?;
        let width = kind.width(table.columns).ok_or(BadModel::Config)?;
        let rows = raw.len() / width;
        if !raw.len().is_multiple_of(width) || rows > table.rows || first > table.rows - rows {
            return Err(BadModel::Length);
        }
        let mut numbers = Vec::with_capacity(table.columns);
        for (i, row) in raw.chunks_exact(width).enumerate() {
            let place = table.place(kind, first + i);
            let leaf = &mut room[table.start + place * table.leaf()..][..table.leaf()];
            kind.read(row, &mut numbers);
            self.steps[table.before + place] = Some(weights(&numbers, &mut leaf[ROW_HEAD..]));
        }
        Ok(())
    }

    fn take_norm(
        &mut self,
        room: &mut [u8],
        norm: usize,
        kind: Kind,
        raw: &[u8],
    ) -> Result<(), BadModel> {
        let count = self.config.d as usize;
        if kind.width(count) != Some(raw.len()) {
            return Err(BadModel::Length);
        }
        let mut gains = Vec::with_capacity(count);
        kind.read(raw, &mut gains);
        let y = norm_bits(&gains).ok_or(BadModel::Limits)?;
        self.ys[norm] = Some(y);
        if self.section != WORDS_OUT {
            let bytes = norm_bytes(&self.config);
            let (head, leaf) = room[norm * bytes..][..bytes].split_at_mut(NORM_HEAD);
            head.copy_from_slice(&y.to_le_bytes());
            let unit = power_of_two(STATE_BITS as i32);
            for (out, gain) in leaf.as_chunks_mut().0.iter_mut().zip(gains) {
                *out = ((f64::from(gain) * unit).round_ties_even() as i32).to_le_bytes();
            }
        }
        Ok(())
    }

    /// Writes the scale of every row, once everything came. The turning table needs nothing to come.
    pub fn finish(&self, room: &mut [u8]) -> Result<(), BadModel> {
        self.finish_as(self.section, room)
    }

    /// Some models have one table for the words that come in and for those that go out. Then both
    /// sections have the same weights, and [`WORDS_OUT`] can be finished as [`WORDS_IN`] too.
    pub fn finish_as(&self, section: u32, room: &mut [u8]) -> Result<(), BadModel> {
        if section != self.section && (self.section, section) != (WORDS_OUT, WORDS_IN) {
            return Err(BadModel::Slice);
        }
        let ys: Option<Vec<u32>> = self.ys.iter().copied().collect();
        let steps: Option<Vec<f64>> = self.steps.iter().copied().collect();
        let (Some(ys), Some(steps), true) = (ys, steps, room.len() == self.bytes) else {
            return Err(BadModel::Length);
        };
        if section == TURNS {
            room.copy_from_slice(&turning_table(&self.config, self.theta));
        }
        for (i, table) in self.tables.iter().enumerate() {
            let (from, to) = bits(section, i, &ys);
            let unit = power_of_two(to as i32 - from as i32);
            let factors = steps[table.before..][..table.rows].iter().map(|s| s * unit);
            // Words are compared by their scores, so all their rows share one shift.
            let shared =
                (section == WORDS_OUT).then(|| 26 - exponent(factors.clone().fold(0.0, f64::max)));
            let leaves = room[table.start..].chunks_exact_mut(table.leaf());
            for (leaf, factor) in leaves.zip(factors) {
                let shift = shared.unwrap_or(if factor == 0.0 {
                    62
                } else {
                    (26 - exponent(factor)).min(62)
                });
                if !(17..=62).contains(&shift) {
                    return Err(BadModel::Limits);
                }
                let m = (factor * power_of_two(shift)).round_ties_even() as i32;
                leaf[..4].copy_from_slice(&m.to_le_bytes());
                leaf[4..ROW_HEAD].copy_from_slice(&shift.to_le_bytes());
            }
        }
        Ok(())
    }
}

/// Fraction bits of the numbers that a table multiplies, and of its results.
fn bits(section: u32, table: usize, ys: &[u32]) -> (u32, u32) {
    match section {
        WORDS_IN => (0, STATE_BITS),
        WORDS_OUT => (ys[0], 0),
        _ => match Matrix::ALL[table] {
            Matrix::Query | Matrix::Key => (ys[0], QUERY_BITS),
            Matrix::Value => (ys[0], VALUE_BITS),
            Matrix::Mix => (VALUE_BITS, STATE_BITS),
            Matrix::Gate | Matrix::Up => (ys[1], GATE_BITS),
            Matrix::Down => (2 * GATE_BITS, STATE_BITS),
        },
    }
}

/// Length of a norm.
fn norm_bytes(c: &Config) -> usize {
    NORM_HEAD + 4 * c.d as usize
}

/// Rounds a row to weights from -127 to 127, and returns what one step of them stands for.
fn weights(row: &[f32], out: &mut [u8]) -> f64 {
    // Without their sign, the bits of decimal numbers are in the same order as the numbers.
    let largest = row
        .iter()
        .fold(0, |most, w| most.max(w.to_bits() & 0x7fff_ffff));
    let step = f64::from(f32::from_bits(largest)) / 127.0;
    let divisor = if step == 0.0 { 1.0 } else { step };
    for (w, out) in row.iter().zip(out) {
        *out = (f64::from(*w) / divisor).round_ties_even() as i32 as u8;
    }
    step
}

/// `Y`: the most fraction bits with which a normalised row cannot leave 16 bits.
fn norm_bits(gains: &[f32]) -> Option<u32> {
    let largest = gains.iter().map(|g| f64::from(g.abs())).fold(0.0, f64::max);
    let power = gains.len() as f64 * (largest * largest);
    let most = (ROW_MAX * ROW_MAX) as f64;
    (4..=20)
        .rev()
        .find(|&y| power * power_of_two(2 * y as i32) <= most)
}

/// Cosines and sines of every position.
fn turning_table(c: &Config, theta: f64) -> Vec<u8> {
    let speeds: Vec<f64> = (0..c.head)
        .step_by(2)
        .map(|i| theta.powf(-f64::from(i) / f64::from(c.head)))
        .collect();
    let unit = f64::from(1 << UNIT_BITS);
    let mut out = Vec::with_capacity(2 * (c.positions * c.head) as usize);
    for t in 0..c.positions {
        for wave in [f64::cos, f64::sin] {
            for speed in &speeds {
                let x = wave(f64::from(t) * speed) * unit;
                out.extend((x.round_ties_even() as i16).to_le_bytes());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Model, Section};

    const SMALL: Config = Config {
        d: 32,
        layers: 1,
        heads: 4,
        groups: 2,
        head: 16,
        ff: 64,
        vocab: 50,
        positions: 8,
        ms: 262_144,
    };

    /// The roots of the sections that `ml/whole_ai.py` makes of [`parts`].
    const ROOTS: [&str; 5] = [
        "23da5ce715c31364153dc660acb9c97c6e55661d4f411bf314feeb7a24ea4437",
        "4edc90170da1152da72350669559b89191abe7a89b90396080a878fa5a8c0fb9",
        "4af30fb4f63092d408cdff6dd835e75c3cbdebe246490c241bd2c7d4a4c32a3c",
        "c4b7c93d507fdca950b712a68f970254ff7b00c9d3a629a8933712fa2a147f9c",
        "3d1d53bf48ee8fa7379067d107949713bc31fdb56ed9cb8a069b35dbd23dcab6",
    ];

    /// A part as it is in a file.
    type Part = (Kind, Vec<Vec<u8>>);

    /// Rows of numbers that look random.
    fn matrix(rows: usize, columns: usize, seed: usize) -> Part {
        let number = |i: usize| ((i + seed) * 7919 % 251) as u8;
        let scale = |b: usize| (0x1400 + (b + seed) * 389 % 1024) as u16;
        let block = |b: usize| {
            let numbers = (32 * b..32 * (b + 1)).map(number);
            scale(b).to_le_bytes().into_iter().chain(numbers)
        };
        let row = |r| (r * columns / 32..(r + 1) * columns / 32).flat_map(block);
        (Kind::Packed, (0..rows).map(|r| row(r).collect()).collect())
    }

    fn norm(seed: usize) -> Part {
        let number = |i| ((i + seed) * 7919 % 2003) as f32 / 4096.0 - 1001.0 / 4096.0;
        let row = (0..32).flat_map(|i| number(i).to_le_bytes()).collect();
        (Kind::F32, vec![row])
    }

    fn parts(section: u32) -> Vec<Part> {
        match section {
            WORDS_IN => vec![matrix(50, 32, 1)],
            WORDS_OUT => vec![norm(3), matrix(50, 32, 2)],
            TURNS => vec![],
            LAST_NORM => vec![norm(3)],
            _ => {
                let matrices = Matrix::ALL.map(|m| SMALL.shape(m)).into_iter().enumerate();
                let matrices = matrices.map(|(i, (rows, columns))| {
                    matrix(rows as usize, columns as usize, 1000 * (i + 2))
                });
                [norm(0), norm(1000)].into_iter().chain(matrices).collect()
            }
        }
    }

    /// The same parts in a file where every number stands by itself and the halves of a head turn together.
    fn unpacked(section: u32) -> Vec<Part> {
        let mut all = parts(section);
        for (part, (kind, rows)) in all.iter_mut().enumerate() {
            let turns = section > LAST_NORM && [2, 3].contains(&part);
            let mut out = vec![Vec::new(); rows.len()];
            for (i, row) in rows.iter().enumerate() {
                let mut numbers = Vec::new();
                kind.read(row, &mut numbers);
                let (head, n) = (i / 16 * 16, i % 16);
                let place = if turns { head + n / 2 + n % 2 * 8 } else { i };
                out[place] = numbers.iter().flat_map(|x| x.to_le_bytes()).collect();
            }
            (*kind, *rows) = (Kind::F32, out);
        }
        all
    }

    fn start(section: u32) -> (Conversion, Vec<u8>) {
        let conversion = Conversion::new(SMALL, 10000.0, section).unwrap();
        let room = vec![0; conversion.bytes()];
        (conversion, room)
    }

    #[test]
    fn makes_the_same_sections_as_the_reference() {
        let root = |hex: &str| {
            std::array::from_fn(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
        };
        let model = Model::new(SMALL, ROOTS.map(root).to_vec()).unwrap();
        for (section, parts) in (0..5).flat_map(|s| [(s, parts(s)), (s, unpacked(s))]) {
            let (mut conversion, mut room) = start(section);
            // The last rows come first, and some come twice.
            for (part, (kind, rows)) in parts.iter().enumerate().rev() {
                let mut take = |first, last: usize| {
                    let raw = rows[first..rows.len().min(last)].concat();
                    conversion.take(&mut room, part, first, *kind, &raw)
                };
                for first in (0..rows.len()).rev().step_by(3) {
                    take(first, first + 5).unwrap();
                }
                take(0, 3).unwrap();
            }
            conversion.finish(&mut room).unwrap();
            assert!(
                Section::check(&model, section, room).is_ok(),
                "section {section}"
            );
        }
    }

    #[test]
    fn makes_both_ends_from_one_table() {
        let words = parts(WORDS_IN)[0].1.concat();
        let (mut both, mut room) = start(WORDS_OUT);
        let norm = parts(LAST_NORM)[0].1.concat();
        both.take(&mut room, 0, 0, Kind::F32, &norm).unwrap();
        both.take(&mut room, 1, 0, Kind::Packed, &words).unwrap();
        both.finish(&mut room).unwrap();
        let words_out = room.clone();

        let (mut single, mut words_in) = start(WORDS_IN);
        single
            .take(&mut words_in, 0, 0, Kind::Packed, &words)
            .unwrap();
        single.finish(&mut words_in).unwrap();
        both.finish_as(WORDS_IN, &mut room).unwrap();
        assert!(room == words_in);
        both.finish_as(WORDS_OUT, &mut room).unwrap();
        assert!(room == words_out);
        assert_eq!(single.finish_as(WORDS_OUT, &mut room), Err(BadModel::Slice));
    }

    #[test]
    fn turns_like_the_tiny_model() {
        let tiny = Config {
            d: 64,
            layers: 5,
            heads: 8,
            groups: 4,
            head: 8,
            ff: 172,
            vocab: 512,
            positions: 1024,
            ms: 370_728,
        };
        let conversion = Conversion::new(tiny, 10000.0, TURNS).unwrap();
        let mut room = vec![0; conversion.bytes()];
        conversion.finish(&mut room).unwrap();
        assert!(room == include_bytes!("../../../testdata/swarm/tiny/2-0.bin"));
    }

    #[test]
    fn rounds_halves_to_the_even_neighbour() {
        let mut out = [0; 4];
        assert_eq!(weights(&[-127.0, 0.5, 1.5, -2.5], &mut out), 1.0);
        assert_eq!(out.map(|w| w as i8), [-127, 0, 2, -2]);
        assert_eq!(weights(&[0.0, -0.0, 0.0, 0.0], &mut out), 0.0);
        assert_eq!(out, [0; 4]);
    }

    #[test]
    fn reads_every_kind() {
        let read = |kind: Kind, raw: &[u8]| {
            let mut out = Vec::new();
            kind.read(raw, &mut out);
            out
        };
        assert_eq!(read(Kind::BF16, &[0x80, 0x3f, 0x20, 0xc0]), [1.0, -2.5]);
        assert_eq!(read(Kind::F32, &(-2.5f32).to_le_bytes()), [-2.5]);
        for (bits, number) in [
            (0x0000, 0.0),
            (0x8001, -power_of_two(-24)),
            (0x03ff, 1023.0 * power_of_two(-24)),
            (0x0400, power_of_two(-14)),
            (0x3c00, 1.0),
            (0xc500, -5.0),
            (0x7bff, 65504.0),
        ] {
            assert_eq!(read(Kind::F16, &u16::to_le_bytes(bits)), [number as f32]);
        }
        // Two scales, 0.5 and -2, each in front of the numbers from -16 to 15.
        let numbers: Vec<u8> = (-16..16).map(|n: i8| n as u8).collect();
        let row = [&[0x00, 0x38], &numbers[..], &[0x00, 0xc0], &numbers].concat();
        let wanted = |scale| (-16..16).map(move |n: i8| scale * f32::from(n));
        let wanted: Vec<f32> = wanted(0.5).chain(wanted(-2.0)).collect();
        assert_eq!(read(Kind::Packed, &row), wanted);
    }

    #[test]
    fn refuses_what_does_not_fit() {
        let (mut conversion, mut room) = start(4);
        let mut take = |part, first, kind, length| {
            conversion.take(&mut room, part, first, kind, &vec![0; length])
        };
        for (kind, width) in [(Kind::F32, 128), (Kind::BF16, 64), (Kind::Packed, 34)] {
            assert_eq!(take(2, 0, kind, width), Ok(()));
            assert_eq!(take(2, 0, kind, width - 1), Err(BadModel::Length));
            assert_eq!(take(2, 63, kind, 2 * width), Err(BadModel::Length));
            assert_eq!(take(2, usize::MAX, kind, width), Err(BadModel::Length));
            assert_eq!(take(0, 0, kind, width - 4), Err(BadModel::Length));
            assert_eq!(take(9, 0, kind, width), Err(BadModel::Slice));
        }
        // Nothing has come yet.
        assert_eq!(conversion.finish(&mut room), Err(BadModel::Length));
        assert!(Conversion::new(SMALL, 10000.0, 5).is_err());
        // Rows of 60 numbers cannot be packed.
        let odd = Config { ff: 60, ..SMALL };
        let mut conversion = Conversion::new(odd, 10000.0, 4).unwrap();
        let mut room = vec![0; conversion.bytes()];
        let mut take = |kind, raw: &[u8]| conversion.take(&mut room, 8, 0, kind, raw);
        assert_eq!(take(Kind::F32, &[0; 240]), Ok(()));
        assert_eq!(take(Kind::Packed, &[0; 34]), Err(BadModel::Config));

        let (mut conversion, mut room) = start(WORDS_IN);
        assert_eq!(conversion.finish(&mut room[1..]), Err(BadModel::Length));
        let huge = 1e9f32.to_le_bytes().repeat(50 * 32);
        conversion.take(&mut room, 0, 0, Kind::F32, &huge).unwrap();
        assert_eq!(conversion.finish(&mut room), Err(BadModel::Limits));
    }
}
