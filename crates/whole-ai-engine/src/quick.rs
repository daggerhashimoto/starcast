//! The sums of products for newer processors, which take 16 weights at a time.
//!
//! Their instruction multiplies numbers of 8 bits with others of 7 bits. The weights have 8. The numbers in a
//! row have 16, but nearly all of them fit into 14, and then `x + 2^13 = low + 2^7 * high`: two digits of 7
//! bits. The few that do not fit are cut down to that, and what they lack is added one by one.

use crate::kernels;
use crate::model::Table;
use bytemuck::{cast, pod_collect_to_vec};
use core::arch::wasm32::*;
use whole_ai::layout::ROW_HEAD;
use whole_ai::math::Scale;

/// What is added to every number of a row, so that no digit is negative.
const SHIFT: i16 = 1 << 13;

/// A row in digits.
struct Digits {
    /// The low and the high digits of 16 numbers at a time.
    digits: Vec<[v128; 2]>,
    /// Places of the numbers that do not fit, and what each of them lacks.
    far: Vec<(usize, i32)>,
}

impl Digits {
    /// Nothing if so many numbers do not fit that it is not worth it.
    fn of(x: &[i16]) -> Option<Self> {
        let mut far = Vec::new();
        let mut digits = Vec::with_capacity(x.len().div_ceil(16));
        for (i, part) in x.chunks(16).enumerate() {
            let (mut low, mut high) = ([0u8; 16], [0u8; 16]);
            for (n, &x) in part.iter().enumerate() {
                let near = x.clamp(-SHIFT, SHIFT - 1);
                if near != x {
                    far.push((16 * i + n, i32::from(x) - i32::from(near)));
                }
                let near = near + SHIFT;
                (low[n], high[n]) = ((near & 127) as u8, (near >> 7) as u8);
            }
            debug_assert!([low, high].as_flattened().iter().all(|&digit| digit < 128));
            digits.push([cast(low), cast(high)]);
        }
        (far.len() <= x.len() / 16).then_some(Self { digits, far })
    }

    /// Sums of products with four rows of weights. `all` are the sums of these weights.
    ///
    /// This is exact on every processor: the specification only leaves open how a digit is read whose top bit
    /// is set, which none has, and whether two products together saturate at 16 bits, but they are at most
    /// `2 * 128 * 127 = 32512`.
    ///
    /// Every step adds four products to a lane. The longest row takes 1536 steps, so 32 bits are enough.
    #[target_feature(enable = "relaxed-simd")]
    fn dot4(&self, w: [&[u8]; 4], all: [i32; 4]) -> [i64; 4] {
        let step = |[low, high]: [v128; 2], digits: &[v128; 2], w: &[u8; 16]| {
            let w = cast(*w);
            [
                i32x4_relaxed_dot_i8x16_i7x16_add(w, digits[0], low),
                i32x4_relaxed_dot_i8x16_i7x16_add(w, digits[1], high),
            ]
        };
        let (count, rest) = (w[0].len() / 16, w[0].len() % 16);
        let ws = w.map(|w| &w.as_chunks::<16>().0[..count]);
        let mut sums = [[i32x4_splat(0); 2]; 4];
        for (i, digits) in self.digits[..count].iter().enumerate() {
            sums[0] = step(sums[0], digits, &ws[0][i]);
            sums[1] = step(sums[1], digits, &ws[1][i]);
            sums[2] = step(sums[2], digits, &ws[2][i]);
            sums[3] = step(sums[3], digits, &ws[3][i]);
        }
        std::array::from_fn(|n| {
            let mut sums = sums[n];
            if rest > 0 {
                let mut last = [0; 16];
                last[..rest].copy_from_slice(&w[n][16 * count..]);
                sums = step(sums, &self.digits[count], &last);
            }
            let [low, high] = sums.map(|sum| i64::from(total(sum)));
            let far = self.far.iter().map(|&(i, x)| x * i32::from(w[n][i] as i8));
            low + (high << 7) - (i64::from(all[n]) << 13) + far.map(i64::from).sum::<i64>()
        })
    }
}

/// The four numbers together. The sum of all products of a digit with a row of weights fits into 32 bits.
fn total(x: v128) -> i32 {
    let [a, b, c, d]: [i32; 4] = cast(x);
    a + b + c + d
}

/// The sum of a row of weights.
pub fn sum(w: &[u8]) -> i32 {
    let (sixteens, rest) = w.as_chunks::<16>();
    let four = sixteens.iter().fold(i32x4_splat(0), |sum, w| {
        let pairs = i16x8_extadd_pairwise_i8x16(cast(*w));
        i32x4_add(sum, i32x4_extadd_pairwise_i16x8(pairs))
    });
    total(four) + rest.iter().map(|&w| i32::from(w as i8)).sum::<i32>()
}

/// Does the same as [`kernels::multiply`].
pub fn multiply(table: Table<'_>, xs: &[Vec<i16>], mut put: impl FnMut(usize, usize, Scale, i64)) {
    let Some(xs) = xs.iter().map(|x| Digits::of(x)).collect::<Option<Vec<_>>>() else {
        return kernels::multiply(table, xs, put);
    };
    let mut rows = table.rows().zip(table.sums).enumerate();
    while rows.len() >= 4 {
        let four: [_; 4] = std::array::from_fn(|_| rows.next().expect("four rows are left"));
        let (w, all) = (
            four.map(|(_, ((_, w), _))| w),
            four.map(|(_, (_, all))| *all),
        );
        for (i, x) in xs.iter().enumerate() {
            for ((row, ((scale, _), _)), sum) in four.into_iter().zip(x.dot4(w, all)) {
                put(i, row, scale, sum);
            }
        }
    }
    for (row, ((scale, w), &all)) in rows {
        for (i, x) in xs.iter().enumerate() {
            put(i, row, scale, x.dot4([w; 4], [all; 4])[0]);
        }
    }
}

/// Multiplies a row with any number of rows of weights, for tests.
pub fn products(x: &[u8], rows: &[u8]) -> Vec<i64> {
    let x: Vec<i16> = pod_collect_to_vec(x);
    let stride = ROW_HEAD + x.len();
    let sums: Vec<_> = rows
        .chunks_exact(stride)
        .map(|row| sum(&row[ROW_HEAD..]))
        .collect();
    let mut out = Vec::new();
    multiply(Table::new(rows, x.len(), &sums), &[x], |_, _, _, sum| {
        out.push(sum)
    });
    out
}

/// Does the same as [`kernels::exercise_sum`].
pub fn exercise_sum() -> i64 {
    let weights: Vec<u8> = (0..1 << 20).map(|i: u32| (i * 7) as u8).collect();
    let rows = weights.as_chunks::<{ 1 << 10 }>().0;
    let row: Vec<i16> = (0..1 << 10).map(|i| i * 7).collect();
    let x = Digits::of(&row).expect("all numbers fit");
    let mut all = 0;
    for _ in 0..16 {
        for four in rows.as_chunks::<4>().0 {
            let sums = x.dot4(four.each_ref().map(|w| &w[..]), [0; 4]);
            all += sums.iter().sum::<i64>();
        }
    }
    all
}
