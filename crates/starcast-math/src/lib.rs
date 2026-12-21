#![no_std]
#![forbid(unsafe_code)]

//! Pure-integer, zero-float quantized linear row verifiers for Stellar Soroban OpML fraud proofs.
//!
//! Compiles to Stellar Soroban's `wasm32v1-none` target with zero floating-point types or
//! instructions, supporting INT8 (`Qwen3-30B-A3B`, `DeepSeek-R1-32B`), INT4, and 1.58-bit ternary
//! single-row dot products inside `contracts/opml-judge`.

/// Fixed-point fractional precision (Q10: 1.0 == 1024).
pub const Q_SHIFT: u32 = 10;
pub const Q_SCALE: i32 = 1 << Q_SHIFT;

/// Effective dequantization scale shift for 1.58-bit ternary single-row verifiers (`eff_scale_q24`).
pub const SCALE_SHIFT: u32 = 24;

/// Effective dequantization scale shift for INT8 & INT4 single-row verifiers (`eff_scale_q31`).
pub const SCALE_SHIFT_Q31: u32 = 31;

/// Quantization scheme identifiers registered on `opml-judge`.
pub const QUANT_TERNARY_158: u32 = 0;
pub const QUANT_INT8: u32 = 1;
pub const QUANT_INT4: u32 = 2;

/// Validation error returned by single-row linear verifiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MathError {
    InvalidConfig,
    InvalidWeightsLength,
    InvalidTritByte,
    Overflow,
}

/// Compile-time lookup table unpacking 1 base-3 packed byte into 5 ternary weights in `{-1, 0, +1}`.
///
/// Encoding: `b = t0 + 3*t1 + 9*t2 + 27*t3 + 81*t4`, where `t_i = w_i + 1 in {0, 1, 2}`.
/// Avoids runtime division/modulo instructions in Soroban WASM.
pub const TRIT_LUT: [[i8; 5]; 243] = {
    let mut lut = [[0i8; 5]; 243];
    let mut b = 0usize;
    while b < 243 {
        let mut x = b;
        let mut i = 0usize;
        while i < 5 {
            lut[b][i] = (x % 3) as i8 - 1;
            x /= 3;
            i += 1;
        }
        b += 1;
    }
    lut
};

/// Rounding arithmetic right shift `(x + (1 << (shift - 1))) >> shift` (`1 <= shift < 63`).
///
/// Uses `i128` intermediate arithmetic so values near `i64::MAX` never wrap negative.
#[inline(always)]
pub const fn rshift_round(x: i64, shift: u32) -> i64 {
    assert!(shift >= 1 && shift < 63, "shift must be in 1..63");
    (((x as i128) + (1i128 << (shift - 1))) >> shift) as i64
}

/// Checked helper packing 5 ternary weights in `{-1, 0, +1}` into a single byte `[0..=242]`.
#[inline(always)]
pub const fn try_pack_5_trits(w: [i8; 5]) -> Result<u8, MathError> {
    if w[0] < -1
        || w[0] > 1
        || w[1] < -1
        || w[1] > 1
        || w[2] < -1
        || w[2] > 1
        || w[3] < -1
        || w[3] > 1
        || w[4] < -1
        || w[4] > 1
    {
        return Err(MathError::InvalidConfig);
    }
    let t0 = (w[0] + 1) as u8;
    let t1 = (w[1] + 1) as u8;
    let t2 = (w[2] + 1) as u8;
    let t3 = (w[3] + 1) as u8;
    let t4 = (w[4] + 1) as u8;
    Ok(t0 + 3 * t1 + 9 * t2 + 27 * t3 + 81 * t4)
}

/// Pack 5 ternary weights in `{-1, 0, +1}` into a single byte `[0..=242]`.
///
/// Panics in both debug and release builds if any trit is outside `-1..=1`.
#[inline(always)]
pub const fn pack_5_trits(w: [i8; 5]) -> u8 {
    match try_pack_5_trits(w) {
        Ok(b) => b,
        Err(_) => panic!("trit weight out of range [-1, +1]"),
    }
}

/// Checked helper unpacking a base-3 byte (`0..=242`) into 5 ternary weights in `{-1, 0, +1}`.
#[inline(always)]
pub const fn try_unpack_5_trits(byte: u8) -> Result<[i8; 5], MathError> {
    if byte >= 243 {
        return Err(MathError::InvalidTritByte);
    }
    Ok(TRIT_LUT[byte as usize])
}

/// Unpack a base-3 byte (`0..=242`) into 5 ternary weights in `{-1, 0, +1}`.
///
/// Panics in both debug and release builds if `byte >= 243`.
#[inline(always)]
pub const fn unpack_5_trits(byte: u8) -> [i8; 5] {
    assert!(byte < 243, "packed trit byte must be < 243");
    TRIT_LUT[byte as usize]
}

/// Number of packed bytes required for one row of `d_in` ternary weights: `ceil(d_in / 5)`.
#[inline(always)]
pub const fn row_bytes(d_in: usize) -> usize {
    d_in.div_ceil(5)
}

/// Number of packed bytes required for one row of `d_in` INT4 weights (2 nibbles/byte): `ceil(d_in / 2)`.
#[inline(always)]
pub const fn int4_row_bytes(d_in: usize) -> usize {
    d_in.div_ceil(2)
}

/// Checked helper packing 2 signed INT4 weights in `[-7, +7]` into a single byte
/// (`lo` in low nibble, `hi` in high nibble).
#[inline(always)]
pub const fn try_pack_2_int4(lo: i8, hi: i8) -> Result<u8, MathError> {
    if lo < -7 || lo > 7 || hi < -7 || hi > 7 {
        return Err(MathError::InvalidConfig);
    }
    Ok(((lo + 7) as u8) | (((hi + 7) as u8) << 4))
}

/// Pack 2 signed INT4 weights in `[-7, +7]` into a single byte (`lo` in low nibble, `hi` in high nibble).
///
/// Panics in both debug and release builds if either nibble is outside `-7..=7`.
#[inline(always)]
pub const fn pack_2_int4(lo: i8, hi: i8) -> u8 {
    match try_pack_2_int4(lo, hi) {
        Ok(b) => b,
        Err(_) => panic!("int4 weight out of range [-7, +7]"),
    }
}

/// Checked rounding shift of a Q-scaled `i128` product down to `i32` without silent truncation.
#[inline(always)]
fn finalize_scaled_i32(
    acc: i64,
    input_max_abs_q10: i32,
    eff_scale: i32,
    shift: u32,
) -> Result<i32, MathError> {
    let prod = (acc as i128)
        .checked_mul(input_max_abs_q10 as i128)
        .and_then(|v| v.checked_mul(eff_scale as i128))
        .ok_or(MathError::Overflow)?;
    let rounded = prod
        .checked_add(1i128 << (shift - 1))
        .ok_or(MathError::Overflow)?;
    let shifted = rounded >> shift;
    i32::try_from(shifted).map_err(|_| MathError::Overflow)
}

/// Single-row 1.58-bit ternary linear verifier (`QUANT_TERNARY_158 = 0`).
///
/// Validates:
/// - `input_max_abs_q10 >= 0` and `eff_scale_q24 >= 0` (`MathError::InvalidConfig`)
/// - `packed_row.len() == ceil(input_qx.len() / 5)` (`MathError::InvalidWeightsLength`)
/// - every packed byte `< 243` (`MathError::InvalidTritByte`)
/// - canonical zero padding trits when `input_qx.len() % 5 != 0` (`MathError::InvalidConfig`)
/// - every `qx` in `-127..=127` (`MathError::InvalidConfig`)
/// - final scaled output fits in `i32` (`MathError::Overflow`)
pub fn bitlinear_single_row(
    packed_row: &[u8],
    input_qx: &[i8],
    input_max_abs_q10: i32,
    eff_scale_q24: i32,
) -> Result<i32, MathError> {
    if input_max_abs_q10 < 0 || eff_scale_q24 < 0 {
        return Err(MathError::InvalidConfig);
    }

    let d_in = input_qx.len();
    let expected_bytes = row_bytes(d_in);
    if packed_row.len() != expected_bytes {
        return Err(MathError::InvalidWeightsLength);
    }

    let full_bytes = d_in / 5;
    let (full_packed, rem_packed) = packed_row.split_at(full_bytes);
    let (full_chunks, rem_qx) = input_qx.as_chunks::<5>();

    let mut acc: i64 = 0;
    for (&b, q5) in full_packed.iter().zip(full_chunks.iter()) {
        if b >= 243 {
            return Err(MathError::InvalidTritByte);
        }
        let q0 = q5[0];
        let q1 = q5[1];
        let q2 = q5[2];
        let q3 = q5[3];
        let q4 = q5[4];
        if q0 == i8::MIN || q1 == i8::MIN || q2 == i8::MIN || q3 == i8::MIN || q4 == i8::MIN {
            return Err(MathError::InvalidConfig);
        }
        let t = TRIT_LUT[b as usize];
        let s = (t[0] as i32) * (q0 as i32)
            + (t[1] as i32) * (q1 as i32)
            + (t[2] as i32) * (q2 as i32)
            + (t[3] as i32) * (q3 as i32)
            + (t[4] as i32) * (q4 as i32);
        acc = acc.checked_add(s as i64).ok_or(MathError::Overflow)?;
    }

    if !rem_qx.is_empty() {
        let b = rem_packed[0];
        if b >= 243 {
            return Err(MathError::InvalidTritByte);
        }
        let t = TRIT_LUT[b as usize];
        for &pad in &t[rem_qx.len()..] {
            if pad != 0 {
                return Err(MathError::InvalidConfig);
            }
        }
        for (k, &q) in rem_qx.iter().enumerate() {
            if q == i8::MIN {
                return Err(MathError::InvalidConfig);
            }
            let term = (t[k] as i64) * (q as i64);
            acc = acc.checked_add(term).ok_or(MathError::Overflow)?;
        }
    }

    finalize_scaled_i32(acc, input_max_abs_q10, eff_scale_q24, SCALE_SHIFT)
}

/// Single-row symmetric INT8 linear verifier (`QUANT_INT8 = 1`).
///
/// Used on-chain for Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`, `d_model = 2048`)
/// and Model Slot #2 (`DeepSeek-R1-Distill-Qwen-32B`, `d_model = 5120`).
///
/// Validates:
/// - `input_max_abs_q10 >= 0` and `eff_scale_q31 >= 0` (`MathError::InvalidConfig`)
/// - `weight_row.len() == input_qx.len()` (`MathError::InvalidWeightsLength`)
/// - every weight and activation lies in `-127..=127` (rejects `i8::MIN == -128`)
/// - final scaled output fits in `i32` (`MathError::Overflow`)
pub fn int8_linear_single_row(
    weight_row: &[i8],
    input_qx: &[i8],
    input_max_abs_q10: i32,
    eff_scale_q31: i32,
) -> Result<i32, MathError> {
    if input_max_abs_q10 < 0 || eff_scale_q31 < 0 {
        return Err(MathError::InvalidConfig);
    }
    if weight_row.len() != input_qx.len() {
        return Err(MathError::InvalidWeightsLength);
    }

    let mut acc: i64 = 0;
    let (w_chunks, w_rem) = weight_row.as_chunks::<4>();
    let (q_chunks, q_rem) = input_qx.as_chunks::<4>();

    for (wc, qc) in w_chunks.iter().zip(q_chunks.iter()) {
        let w0 = wc[0];
        let w1 = wc[1];
        let w2 = wc[2];
        let w3 = wc[3];
        let q0 = qc[0];
        let q1 = qc[1];
        let q2 = qc[2];
        let q3 = qc[3];
        if w0 == i8::MIN
            || w1 == i8::MIN
            || w2 == i8::MIN
            || w3 == i8::MIN
            || q0 == i8::MIN
            || q1 == i8::MIN
            || q2 == i8::MIN
            || q3 == i8::MIN
        {
            return Err(MathError::InvalidConfig);
        }
        let s = (w0 as i32) * (q0 as i32)
            + (w1 as i32) * (q1 as i32)
            + (w2 as i32) * (q2 as i32)
            + (w3 as i32) * (q3 as i32);
        acc = acc.checked_add(s as i64).ok_or(MathError::Overflow)?;
    }

    for (&w, &q) in w_rem.iter().zip(q_rem.iter()) {
        if w == i8::MIN || q == i8::MIN {
            return Err(MathError::InvalidConfig);
        }
        let term = (w as i64) * (q as i64);
        acc = acc.checked_add(term).ok_or(MathError::Overflow)?;
    }

    finalize_scaled_i32(acc, input_max_abs_q10, eff_scale_q31, SCALE_SHIFT_Q31)
}

/// Single-row symmetric INT4 linear verifier (`QUANT_INT4 = 2`).
///
/// Packs 2 signed nibbles per byte (`lo = (b & 0x0F) - 7`, `hi = (b >> 4) - 7`, in `[-7, +7]`).
/// Validates canonical zero high-nibble padding (`hi_nib == 7`, weight `0`) when `input_qx.len()` is odd.
pub fn int4_linear_single_row(
    packed_weight_row: &[u8],
    input_qx: &[i8],
    input_max_abs_q10: i32,
    eff_scale_q31: i32,
) -> Result<i32, MathError> {
    if input_max_abs_q10 < 0 || eff_scale_q31 < 0 {
        return Err(MathError::InvalidConfig);
    }

    let d_in = input_qx.len();
    let expected_bytes = int4_row_bytes(d_in);
    if packed_weight_row.len() != expected_bytes {
        return Err(MathError::InvalidWeightsLength);
    }

    let full_bytes = d_in / 2;
    let (full_packed, rem_packed) = packed_weight_row.split_at(full_bytes);
    let (full_chunks, rem_qx) = input_qx.as_chunks::<2>();

    let mut acc: i64 = 0;
    for (&b, q2) in full_packed.iter().zip(full_chunks.iter()) {
        let lo_nib = b & 0x0F;
        let hi_nib = b >> 4;
        if lo_nib > 14 || hi_nib > 14 {
            return Err(MathError::InvalidConfig);
        }
        let q0 = q2[0];
        let q1 = q2[1];
        if q0 == i8::MIN || q1 == i8::MIN {
            return Err(MathError::InvalidConfig);
        }
        let w0 = (lo_nib as i8) - 7;
        let w1 = (hi_nib as i8) - 7;
        let s = (w0 as i32) * (q0 as i32) + (w1 as i32) * (q1 as i32);
        acc = acc.checked_add(s as i64).ok_or(MathError::Overflow)?;
    }

    if !rem_qx.is_empty() {
        let b = rem_packed[0];
        let lo_nib = b & 0x0F;
        let hi_nib = b >> 4;
        if lo_nib > 14 || hi_nib != 7 {
            return Err(MathError::InvalidConfig);
        }
        let q0 = rem_qx[0];
        if q0 == i8::MIN {
            return Err(MathError::InvalidConfig);
        }
        let w0 = (lo_nib as i8) - 7;
        let term = (w0 as i64) * (q0 as i64);
        acc = acc.checked_add(term).ok_or(MathError::Overflow)?;
    }

    finalize_scaled_i32(acc, input_max_abs_q10, eff_scale_q31, SCALE_SHIFT_Q31)
}

#[cfg(test)]
mod tests {
    extern crate alloc;
    use super::*;
    use alloc::vec;

    #[test]
    fn trit_pack_unpack_roundtrip() {
        for b in 0u8..243 {
            let t = unpack_5_trits(b);
            assert_eq!(pack_5_trits(t), b);
            assert_eq!(try_unpack_5_trits(b), Ok(t));
            assert_eq!(try_pack_5_trits(t), Ok(b));
        }
        assert_eq!(try_unpack_5_trits(243), Err(MathError::InvalidTritByte));
        assert_eq!(try_pack_5_trits([2, 0, 0, 0, 0]), Err(MathError::InvalidConfig));
        assert_eq!(try_pack_5_trits([0, 0, -2, 0, 0]), Err(MathError::InvalidConfig));
        assert_eq!(try_pack_2_int4(8, 0), Err(MathError::InvalidConfig));
        assert_eq!(try_pack_2_int4(0, -8), Err(MathError::InvalidConfig));
        assert_eq!(try_pack_2_int4(-7, 7), Ok(0xE0));
    }

    #[test]
    fn rshift_round_no_i64_max_wrap() {
        assert_eq!(rshift_round(i64::MAX, 1), 1i64 << 62);
        assert_eq!(rshift_round(i64::MIN, 1), -(1i64 << 62));
        assert_eq!(rshift_round(3, 1), 2);
        assert_eq!(rshift_round(-3, 1), -1);
    }

    #[test]
    fn int8_single_row_qwen30b_dim_2048() {
        let w: alloc::vec::Vec<i8> = (0i32..2048)
            .map(|i| (((i * 17) % 253) - 126) as i8)
            .collect();
        let qx: alloc::vec::Vec<i8> = (0i32..2048)
            .map(|i| (((i * 31) % 253) - 126) as i8)
            .collect();
        let max_abs = 2048;
        let eff_scale = 1_048_576;
        let y = int8_linear_single_row(&w, &qx, max_abs, eff_scale).unwrap();
        let dot: i128 = w
            .iter()
            .zip(qx.iter())
            .map(|(&a, &b)| (a as i128) * (b as i128))
            .sum();
        let expected =
            ((dot * (max_abs as i128) * (eff_scale as i128) + (1i128 << 30)) >> 31) as i32;
        assert_eq!(y, expected);
    }

    #[test]
    fn int8_rejects_i8_min_bad_len_negative_scale_and_overflow() {
        assert_eq!(
            int8_linear_single_row(&[i8::MIN, 1], &[1, 1], 1024, 1024),
            Err(MathError::InvalidConfig)
        );
        assert_eq!(
            int8_linear_single_row(&[1, 1], &[1], 1024, 1024),
            Err(MathError::InvalidWeightsLength)
        );
        assert_eq!(
            int8_linear_single_row(&[1], &[1], -1, 1024),
            Err(MathError::InvalidConfig)
        );
        assert_eq!(
            int8_linear_single_row(&[1], &[1], 1024, -1),
            Err(MathError::InvalidConfig)
        );
        // Overflow past i32::MAX must return Overflow instead of silently wrapping
        let big_w = vec![127i8; 2048];
        let big_q = vec![127i8; 2048];
        assert_eq!(
            int8_linear_single_row(&big_w, &big_q, 100_000_000, 1_048_576),
            Err(MathError::Overflow)
        );
    }

    #[test]
    fn int4_single_row_odd_even_padding_and_overflow() {
        let packed = vec![pack_2_int4(-7, 7), pack_2_int4(3, 0)];
        let qx = vec![10i8, -20, 5];
        let y = int4_linear_single_row(&packed, &qx, 1024, 1 << 21).unwrap();
        let dot: i128 = (-7 * 10) + (7 * -20) + (3 * 5);
        let expected = ((dot * 1024 * (1i128 << 21) + (1i128 << 30)) >> 31) as i32;
        assert_eq!(y, expected);
        assert_eq!(
            int4_linear_single_row(&[0xFF], &[1, 1], 1024, 1024),
            Err(MathError::InvalidConfig)
        );
        // Non-canonical non-zero high nibble on odd d_in rejected
        let bad_pad = vec![pack_2_int4(-7, 7), pack_2_int4(3, 1)];
        assert_eq!(
            int4_linear_single_row(&bad_pad, &qx, 1024, 1 << 21),
            Err(MathError::InvalidConfig)
        );
        assert_eq!(
            int4_linear_single_row(&packed, &qx, 1024, -5),
            Err(MathError::InvalidConfig)
        );
        let big_p = vec![pack_2_int4(7, 7); 1024];
        let big_q = vec![127i8; 2048];
        assert_eq!(
            int4_linear_single_row(&big_p, &big_q, i32::MAX, 1 << 25),
            Err(MathError::Overflow)
        );
    }

    #[test]
    fn ternary_single_row_exact_padding_and_overflow() {
        let packed = vec![pack_5_trits([1, -1, 0, 1, -1]), pack_5_trits([1, 0, 0, 0, 0])];
        let qx = vec![100i8, 50, 127, -25, 10, 40];
        let y = bitlinear_single_row(&packed, &qx, 1024, 1 << 14).unwrap();
        let dot: i128 = 100 - 50 - 25 - 10 + 40;
        let expected = ((dot * 1024 * (1i128 << 14) + (1i128 << 23)) >> 24) as i32;
        assert_eq!(y, expected);
        assert_eq!(
            bitlinear_single_row(&[243], &[1, 1, 1, 1, 1], 1024, 1024),
            Err(MathError::InvalidTritByte)
        );
        // Non-canonical non-zero trailing padding trit rejected
        let bad_pad = vec![pack_5_trits([1, -1, 0, 1, -1]), pack_5_trits([1, 1, 0, 0, 0])];
        assert_eq!(
            bitlinear_single_row(&bad_pad, &qx, 1024, 1 << 14),
            Err(MathError::InvalidConfig)
        );
        assert_eq!(
            bitlinear_single_row(&packed, &qx, 1024, -1),
            Err(MathError::InvalidConfig)
        );
        let big_p = vec![pack_5_trits([1, 1, 1, 1, 1]); 400];
        let big_q = vec![127i8; 2000];
        assert_eq!(
            bitlinear_single_row(&big_p, &big_q, i32::MAX, 1 << 20),
            Err(MathError::Overflow)
        );
    }
}
