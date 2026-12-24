//! The arithmetic, one number at a time. Section 2 of `docs/SWARM.md`.

/// Fraction bits of the running state (`X`, `XM`, `XO`).
pub const STATE_BITS: u32 = 12;
/// Fraction bits of queries and keys.
pub const QUERY_BITS: u32 = 8;
/// Fraction bits of values and mixed values.
pub const VALUE_BITS: u32 = 10;
/// Fraction bits of the gate and up rows.
pub const GATE_BITS: u32 = 8;
/// Fraction bits of attention weights and of the turning table.
pub const UNIT_BITS: u32 = 14;

/// Largest size of a query or key before it is turned.
pub const QUERY_MAX: i64 = 8191;
/// Largest size of every other 16-bit number.
pub const ROW_MAX: i64 = 32767;
/// Largest multiplier of a weight row.
pub const MAX_MULTIPLIER: i32 = 1 << 26;

/// `e^-z` is treated as 0 from here on.
const EXP_END: i64 = (1 << 17) - 1;

/// `round(2^30 * e^-n)`
#[rustfmt::skip]
const E0: [u32; 32] = [
    1073741824, 395007542, 145315154, 53458458, 19666268, 7234816, 2661540, 979126,
    360200, 132510, 48748, 17933, 6597, 2427, 893, 328,
    121, 44, 16, 6, 2, 1, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0,
];
/// `round(2^30 * e^(-n / 64))`
#[rustfmt::skip]
const E1: [u32; 64] = [
    1073741824, 1057095000, 1040706261, 1024571606, 1008687096, 993048852, 977653056, 962495950,
    947573834, 932883063, 918420052, 904181269, 890163238, 876362536, 862775794, 849399695,
    836230973, 823266414, 810502851, 797937169, 785566300, 773387223, 761396966, 749592600,
    737971244, 726530060, 715266256, 704177080, 693259826, 682511829, 671930464, 661513148,
    651257337, 641160528, 631220255, 621434092, 611799650, 602314575, 592976553, 583783304,
    574732583, 565822180, 557049920, 548413661, 539911296, 531540747, 523299971, 515186957,
    507199724, 499336321, 491594829, 483973358, 476470046, 469083063, 461810604, 454650894,
    447602185, 440662757, 433830914, 427104989, 420483340, 413964350, 407546428, 401228006,
];
/// `round(2^30 * e^(-n / 4096))`
#[rustfmt::skip]
const E2: [u32; 64] = [
    1073741824, 1073479712, 1073217664, 1072955680, 1072693760, 1072431904, 1072170111, 1071908383,
    1071646719, 1071385118, 1071123581, 1070862109, 1070600700, 1070339354, 1070078073, 1069816855,
    1069555701, 1069294611, 1069033585, 1068772622, 1068511723, 1068250888, 1067990116, 1067729408,
    1067468764, 1067208183, 1066947666, 1066687213, 1066426823, 1066166497, 1065906234, 1065646035,
    1065385899, 1065125827, 1064865818, 1064605873, 1064345991, 1064086172, 1063826417, 1063566726,
    1063307098, 1063047533, 1062788032, 1062528593, 1062269219, 1062009907, 1061750659, 1061491474,
    1061232353, 1060973295, 1060714299, 1060455368, 1060196499, 1059937694, 1059678951, 1059420272,
    1059161656, 1058903103, 1058644614, 1058386187, 1058127824, 1057869523, 1057611286, 1057353111,
];

/// Divides by `2^shift` and rounds to the nearest whole number. `shift` is at least 1.
#[inline(always)]
pub const fn round_shift(x: i64, shift: u32) -> i64 {
    (x + (1 << (shift - 1))) >> shift
}

/// Limits `x` to `-most ..= most`.
#[inline(always)]
pub const fn clip(x: i64, most: i64) -> i64 {
    if x > most {
        most
    } else if x < -most {
        -most
    } else {
        x
    }
}

/// Adds to the running state without leaving the range of `i32`.
#[inline(always)]
pub const fn add_state(x: i32, y: i64) -> i32 {
    let sum = x as i64 + y;
    if sum > i32::MAX as i64 {
        i32::MAX
    } else if sum < i32::MIN as i64 {
        i32::MIN
    } else {
        sum as i32
    }
}

/// Number of binary digits. `bits(0)` is 0.
#[inline(always)]
pub const fn bits(m: u32) -> u32 {
    32 - m.leading_zeros()
}

/// `e^(-z / 4096)` with 30 fraction bits, for `z >= 0`.
#[inline(always)]
pub const fn exp_neg(z: i64) -> i64 {
    let z = if z > EXP_END { EXP_END } else { z } as usize;
    let a = E0[z >> 12] as i64;
    let b = E1[(z >> 6) & 63] as i64;
    let c = E2[z & 63] as i64;
    (((a * b) >> 30) * c) >> 30
}

/// Turns the sum of products of a row into its number: `acc * m / 2^shift`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scale {
    pub m: i32,
    pub shift: u32,
}

impl Scale {
    #[inline(always)]
    pub const fn apply(self, acc: i64) -> i64 {
        round_shift(acc * self.m as i64, self.shift)
    }
}

/// Brings a row of the running state to a standard size (RMS normalisation).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Norm {
    down: u32,
    root: i64,
}

impl Norm {
    /// Measures the row.
    pub fn of(row: impl ExactSizeIterator<Item = i32> + Clone) -> Self {
        let count = row.len() as u64;
        let largest = row.clone().map(i32::unsigned_abs).max().unwrap_or(0);
        let down = bits(largest).saturating_sub(22);
        let squares: u64 = row
            .map(|x| {
                let x = (x >> down) as i64;
                (x * x) as u64
            })
            .sum();
        let root = ((squares / count.max(1)) << 16).isqrt() as i64;
        Self {
            down,
            root: if root < 1 { 1 } else { root },
        }
    }

    /// One number of the normalised row. `gain` has 12 fraction bits and the result has `y >= 4`.
    #[inline(always)]
    pub const fn apply(self, x: i32, gain: i32, y: u32) -> i16 {
        let scaled = ((x >> self.down) as i64 * gain as i64) << (y - 4);
        clip(scaled.div_euclid(self.root), ROW_MAX) as i16
    }
}

/// Turns a pair of query or key numbers by the angle of their position (rotary position).
#[inline(always)]
pub const fn turn(a: i16, b: i16, cos: i16, sin: i16) -> (i16, i16) {
    let (a, b, cos, sin) = (a as i32, b as i32, cos as i32, sin as i32);
    (
        ((a * cos - b * sin + 8192) >> UNIT_BITS) as i16,
        ((b * cos + a * sin + 8192) >> UNIT_BITS) as i16,
    )
}

/// How well a query fits a key. `acc` is their sum of products and `ms` comes from the config.
#[inline(always)]
pub const fn score(acc: i64, ms: u32) -> i32 {
    ((acc * ms as i64) >> 24) as i32
}

/// Turns the scores of one head into shares that add up to at most `2^14` (softmax).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Weigh {
    top: i32,
    total: i64,
}

impl Weigh {
    pub fn of(scores: impl Iterator<Item = i32> + Clone) -> Self {
        let top = scores.clone().max().unwrap_or(0);
        let total = scores.map(|s| exp_neg(top as i64 - s as i64)).sum();
        Self { top, total }
    }

    #[inline(always)]
    pub const fn share(self, score: i32) -> i16 {
        ((exp_neg(self.top as i64 - score as i64) << UNIT_BITS) / self.total) as i16
    }
}

/// `x * sigmoid(x)` for a gate number.
#[inline(always)]
pub const fn silu(gate: i16) -> i16 {
    let g = gate as i64;
    let open = (1 << 45) / ((1 << 30) + exp_neg(g.abs() << 4));
    let open = if g < 0 { (1 << 15) - open } else { open };
    ((g * open) >> 15) as i16
}

/// The gated number that goes into the last matrix of a layer.
#[inline(always)]
pub const fn gated(gate: i16, up: i16) -> i32 {
    silu(gate) as i32 * up as i32
}

/// How far a gated row must move down to fit into 16 bits, given its largest number.
#[inline(always)]
pub const fn gated_down(largest: u32) -> u32 {
    bits(largest).saturating_sub(15)
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use std::vec::Vec;

    #[test]
    fn tables_are_the_rounded_exponentials() {
        let near = |a: u32, x: f64| assert_eq!(a, (x.exp() * 2f64.powi(30)).round() as u32);
        (0..32).for_each(|n| near(E0[n], -(n as f64)));
        (0..64).for_each(|n| near(E1[n], -(n as f64) / 64.0));
        (0..64).for_each(|n| near(E2[n], -(n as f64) / 4096.0));
    }

    #[test]
    fn exp_is_within_three_units_of_the_real_one() {
        for z in 0..=EXP_END {
            let real = (-z as f64 / 4096.0).exp() * 2f64.powi(30);
            assert!((exp_neg(z) as f64 - real).abs() < 3.0, "{z}");
        }
        assert_eq!(
            (exp_neg(0), exp_neg(EXP_END), exp_neg(i64::MAX)),
            (1 << 30, 0, 0)
        );
    }

    #[test]
    fn silu_is_close_to_the_real_one() {
        for g in i16::MIN + 1..=i16::MAX {
            let x = g as f64 / 256.0;
            let real = x / (1.0 + (-x).exp()) * 256.0;
            assert!((silu(g) as f64 - real).abs() < 2.0, "{g}");
        }
    }

    #[test]
    fn turning_the_largest_numbers_stays_in_range() {
        let m = QUERY_MAX as i16;
        for step in 0..=1024 {
            let angle = step as f64 / 1024.0 * std::f64::consts::TAU;
            let (c, s) = (
                (angle.cos() * 16384.0).round() as i16,
                (angle.sin() * 16384.0).round() as i16,
            );
            for (a, b) in [(m, m), (m, -m), (-m, m), (-m, -m)] {
                let (x, y) = turn(a, b, c, s);
                assert!(x.unsigned_abs() <= 11585 && y.unsigned_abs() <= 11585);
            }
        }
    }

    #[test]
    fn shares_add_up_to_no_more_than_one() {
        let scores: Vec<i32> = (0..512).map(|i| (i * 7919 % 90001) - 45000).collect();
        let w = Weigh::of(scores.iter().copied());
        let total: i32 = scores.iter().map(|&s| w.share(s) as i32).sum();
        assert!(total <= 1 << 14 && total > (1 << 14) - 512);
        assert_eq!(Weigh::of([5].into_iter()).share(5), 1 << 14);
    }

    #[test]
    fn norm_handles_the_extremes() {
        let largest = [i32::MIN, i32::MAX, 0, 1];
        let n = Norm::of(largest.iter().copied());
        assert!(n.apply(i32::MIN, 4096, 10) < 0 && n.apply(i32::MAX, 4096, 10) > 0);
        assert_eq!(Norm::of([0; 8].into_iter()).apply(0, 4096, 10), 0);
        // A row of equal numbers has size 1, whatever the number is.
        for x in [1_000, 1_000_000, 1_000_000_000] {
            let one = Norm::of([x; 8].into_iter()).apply(x, 4096, 10);
            assert!((one - 1024).abs() <= 2, "{x} gives {one}");
        }
    }

    #[test]
    fn rounding_and_limits() {
        assert_eq!(
            (round_shift(3, 1), round_shift(-3, 1), round_shift(5, 2)),
            (2, -1, 1)
        );
        assert_eq!((clip(9, 8), clip(-9, 8), clip(3, 8)), (8, -8, 3));
        assert_eq!(
            (
                add_state(i32::MAX, 1),
                add_state(i32::MIN, -1),
                add_state(1, 2)
            ),
            (i32::MAX, i32::MIN, 3)
        );
        assert_eq!(
            (bits(0), bits(1), bits(255), bits(256), bits(u32::MAX)),
            (0, 1, 8, 9, 32)
        );
        assert_eq!(
            (
                gated_down(0),
                gated_down(32767),
                gated_down(32768),
                gated_down(1 << 30)
            ),
            (0, 0, 1, 16)
        );
    }
}
