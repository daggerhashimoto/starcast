//! The sums of products, where nearly all the time goes.
//!
//! Every function is exact for every input. The blocks are short enough that no 32-bit sum can
//! overflow, even with the largest numbers the types can hold.

use crate::model::Table;
use whole_ai::math::Scale;

/// Multiplies every row of `xs` with every row of weights, and hands each sum to `put(x, row, scale, sum)`.
///
/// The weights are the big part, so each row of them is read once for all of `xs`.
pub fn multiply(table: Table<'_>, xs: &[Vec<i16>], mut put: impl FnMut(usize, usize, Scale, i64)) {
    let mut rows = table.rows().enumerate();
    while rows.len() >= 4 {
        let four: [_; 4] = std::array::from_fn(|_| rows.next().expect("four rows are left"));
        for (i, x) in xs.iter().enumerate() {
            let sums = dot4(x, four.map(|(_, (_, w))| w));
            for ((row, (scale, _)), sum) in four.into_iter().zip(sums) {
                put(i, row, scale, sum);
            }
        }
    }
    for (row, (scale, w)) in rows {
        for (i, x) in xs.iter().enumerate() {
            put(i, row, scale, dot4(x, [w; 4])[0]);
        }
    }
}

/// Multiplies `2^24` made-up weights the way [`multiply`] does and returns the sum of everything.
#[cfg(target_arch = "wasm32")]
pub fn exercise_sum() -> i64 {
    let weights: Vec<u8> = (0..1 << 20).map(|i: u32| (i * 7) as u8).collect();
    let row: Vec<i16> = (0..1 << 10).map(|i| i * 31).collect();
    let mut sum = 0;
    for _ in 0..16 {
        for four in weights.chunks_exact(4 << 10) {
            let rows = std::array::from_fn(|i| &four[i << 10..(i + 1) << 10]);
            sum += dot4(&row, rows).iter().sum::<i64>();
        }
    }
    sum
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
mod plain {
    /// Sums of products of a row with four rows of weights.
    #[inline]
    pub fn dot4(x: &[i16], w: [&[u8]; 4]) -> [i64; 4] {
        w.map(|w| {
            let block = |(x, w): (&[i16], &[u8])| {
                let sum: i32 = x
                    .iter()
                    .zip(w)
                    .map(|(&x, &w)| i32::from(x) * i32::from(w as i8))
                    .sum();
                i64::from(sum)
            };
            x.chunks(256).zip(w.chunks(256)).map(block).sum()
        })
    }

    /// Sum of products of a query and a key.
    #[inline]
    pub fn dot_turned(q: &[i16], k: &[i16]) -> i64 {
        q.iter()
            .zip(k)
            .map(|(&q, &k)| i64::from(i32::from(q) * i32::from(k)))
            .sum()
    }

    /// Adds `share` times the values to the sums.
    #[inline]
    pub fn add_share(sums: &mut [i32], share: i16, values: &[i16]) {
        for (sum, &v) in sums.iter_mut().zip(values) {
            *sum += i32::from(share) * i32::from(v);
        }
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod simd {
    use core::arch::wasm32::*;

    fn total(x: v128) -> i64 {
        let two = i64x2_add(i64x2_extend_low_i32x4(x), i64x2_extend_high_i32x4(x));
        i64x2_extract_lane::<0>(two) + i64x2_extract_lane::<1>(two)
    }

    fn eight(x: &[i16; 8]) -> v128 {
        // SAFETY: the array holds exactly the 16 bytes that are read, and any alignment is allowed.
        unsafe { v128_load(x.as_ptr().cast()) }
    }

    fn eight_weights(w: &[u8; 8]) -> v128 {
        // SAFETY: the array holds exactly the 8 bytes that are read, and any alignment is allowed.
        unsafe { i16x8_load_extend_i8x8(w.as_ptr().cast()) }
    }

    /// Sums of products of a row with four rows of weights.
    #[inline]
    pub fn dot4(x: &[i16], w: [&[u8]; 4]) -> [i64; 4] {
        let (xs, x_rest) = x.as_chunks::<8>();
        let ws = w.map(|w| w[..x.len()].as_chunks::<8>().0);
        let mut out = [0; 4];
        // One step adds at most 2 * 2^15 * 2^7 to a lane, so 128 steps stay below 2^31.
        for start in (0..xs.len()).step_by(128) {
            let end = (start + 128).min(xs.len());
            let (xs, ws) = (&xs[start..end], ws.map(|w| &w[start..end]));
            let mut sums = [i32x4_splat(0); 4];
            for i in 0..xs.len() {
                let x = eight(&xs[i]);
                sums[0] = i32x4_add(sums[0], i32x4_dot_i16x8(x, eight_weights(&ws[0][i])));
                sums[1] = i32x4_add(sums[1], i32x4_dot_i16x8(x, eight_weights(&ws[1][i])));
                sums[2] = i32x4_add(sums[2], i32x4_dot_i16x8(x, eight_weights(&ws[2][i])));
                sums[3] = i32x4_add(sums[3], i32x4_dot_i16x8(x, eight_weights(&ws[3][i])));
            }
            for (out, sum) in out.iter_mut().zip(sums) {
                *out += total(sum);
            }
        }
        for (out, w) in out.iter_mut().zip(w) {
            for (&x, &w) in x_rest.iter().zip(&w[8 * xs.len()..]) {
                *out += i64::from(i32::from(x) * i32::from(w as i8));
            }
        }
        out
    }

    /// Sum of products of a query and a key, whose numbers are at most 2^14.
    #[inline]
    pub fn dot_turned(q: &[i16], k: &[i16]) -> i64 {
        let (qs, q_rest) = q.as_chunks::<8>();
        let (ks, k_rest) = k.as_chunks::<8>();
        let mut out = 0;
        // One step adds at most 2 * 2^28 to a lane, so 3 steps stay below 2^31.
        for (qs, ks) in qs.chunks(3).zip(ks.chunks(3)) {
            let steps = qs
                .iter()
                .zip(ks)
                .map(|(q, k)| i32x4_dot_i16x8(eight(q), eight(k)));
            out += total(steps.fold(i32x4_splat(0), |a, b| i32x4_add(a, b)));
        }
        out + q_rest
            .iter()
            .zip(k_rest)
            .map(|(&q, &k)| i64::from(i32::from(q) * i32::from(k)))
            .sum::<i64>()
    }

    /// Adds `share` times the values to the sums.
    #[inline]
    pub fn add_share(sums: &mut [i32], share: i16, values: &[i16]) {
        let (eights, rest) = sums.as_chunks_mut::<8>();
        let (vs, v_rest) = values.as_chunks::<8>();
        let shares = i16x8_splat(share);
        for (sum, v) in eights.iter_mut().zip(vs) {
            let v = eight(v);
            let (low, high) = sum.split_at_mut(4);
            // SAFETY: both halves hold exactly the 16 bytes that are read and written.
            unsafe {
                let (low, high) = (low.as_mut_ptr().cast(), high.as_mut_ptr().cast());
                v128_store(
                    low,
                    i32x4_add(v128_load(low), i32x4_extmul_low_i16x8(shares, v)),
                );
                v128_store(
                    high,
                    i32x4_add(v128_load(high), i32x4_extmul_high_i16x8(shares, v)),
                );
            }
        }
        for (sum, &v) in rest.iter_mut().zip(v_rest) {
            *sum += i32::from(share) * i32::from(v);
        }
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
pub use plain::*;
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
pub use simd::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_largest_numbers_do_not_overflow() {
        for (x, w) in [
            (i16::MIN, -128i8),
            (i16::MIN, 127),
            (i16::MAX, -128),
            (i16::MAX, 127),
        ] {
            for count in [1, 7, 8, 255, 256, 257, 4096, 8192 + 5] {
                let row = vec![w as u8; count];
                let right = i64::from(x) * i64::from(w) * count as i64;
                assert_eq!(dot4(&vec![x; count], [&row; 4]), [right; 4]);
            }
        }
        for count in [2, 8, 32, 64, 128, 130] {
            let big = vec![-(1 << 14); count];
            assert_eq!(dot_turned(&big, &big), (1i64 << 28) * count as i64);
        }
    }
}
