//! Checks that signatures lead from a question, through every layer, to the last word of its
//! answer. Section 7 of `docs/SWARM.md`.

use crate::crypto::{verify, Hasher, Here};
use crate::error::Error;
use crate::limits::{can_prove, SLICES_MAX};
use crate::storage::setup;
use crate::types::{Answer, Device, Question, Share};
use crate::{devices, sessions};
use alloc::vec::Vec;
use soroban_sdk::{Bytes, BytesN, Env};
use whole_ai::judge::{read_model, Hash, Reader, Sha256};
use whole_ai::layout::{next_token, Work};
use whole_ai::Config;

/// What one device did for an answer: the layers `lo` to `hi - 1` at every position.
struct Slice<'a> {
    lo: u32,
    hi: u32,
    until: u32,
    device: &'a Hash,
    signature: &'a [u8; 64],
}

fn take<'a, const N: usize>(bytes: &mut &'a [u8]) -> Result<&'a [u8; N], Error> {
    let (first, rest) = bytes.split_first_chunk().ok_or(Error::Malformed)?;
    *bytes = rest;
    Ok(first)
}

fn take_u32(bytes: &mut &[u8]) -> Result<u32, Error> {
    take(bytes).map(|b| u32::from_le_bytes(*b))
}

/// Reads the tokens of the answer and returns them after those of the question. They have to end at
/// the first `stop`, or else after as many as the question allows.
fn read_text(bytes: &mut &[u8], question: &Question, c: &Config) -> Result<Vec<u32>, Error> {
    let count = take_u32(bytes)?;
    if count == 0 {
        return Err(Error::BadText);
    }
    let mut text: Vec<u32> = question.prompt.iter().collect();
    for number in 1..=count {
        let token = take_u32(bytes)?;
        let ends = token == question.stop || number == question.words;
        if ends != (number == count) {
            return Err(Error::BadText);
        }
        text.push(token);
    }
    let fits = text.len() - 1 <= c.positions as usize;
    if !fits || text.iter().any(|&token| token >= c.vocab) {
        return Err(Error::BadText);
    }
    Ok(text)
}

/// Reads the slices. Each starts where the one before ended, so there cannot be a gap.
fn read_slices<'a>(bytes: &mut &'a [u8], layers: u32) -> Result<Vec<Slice<'a>>, Error> {
    let mut slices = Vec::new();
    let mut lo = 0;
    while lo < layers {
        let hi = take_u32(bytes)?;
        if hi <= lo || hi > layers {
            return Err(Error::BadSlices);
        }
        slices.push(Slice {
            lo,
            hi,
            until: take_u32(bytes)?,
            device: take(bytes)?,
            signature: take(bytes)?,
        });
        lo = hi;
    }
    if slices.len() > SLICES_MAX as usize {
        return Err(Error::TooLong);
    }
    Ok(slices)
}

/// Goes through all positions of a slice and returns the work hashes that its device must have
/// signed. `rows` are the hashes of what enters the slice, and afterwards of what it passes on. The
/// last slice passes on no rows, but the `ends` that follow from the text.
fn follow(
    h: &Hasher,
    bytes: &mut &[u8],
    rows: &mut [Hash],
    ends: Option<&[Hash]>,
) -> Result<Vec<Hash>, Error> {
    let work = |(t, row): (usize, &mut Hash)| {
        let out = match ends {
            Some(ends) => ends[t],
            None => *take(bytes)?,
        };
        let body: &Hash = take(bytes)?;
        let work = h.hash(&[row, &out, body]);
        *row = out;
        Ok(work)
    };
    rows.iter_mut().enumerate().map(work).collect()
}

/// What a device signed, as the first part of a claim about position 0. Only the model is missing.
fn claim(env: &Env, id: u64, slice: &Slice, works: &[Hash]) -> Bytes {
    let last = works.len() as u32 - 1;
    let mut claim = Bytes::from_array(env, &id.to_le_bytes());
    for number in [slice.lo, slice.hi, last, slice.until] {
        claim.extend_from_array(&number.to_le_bytes());
    }
    claim.extend_from_array(slice.device);
    claim.extend_from_array(slice.signature);
    // The position, and the chain before it.
    claim.extend_from_array(&[0; 4 + 32]);
    claim.extend_from_slice(works.as_flattened());
    claim
}

/// Makes sure that a device has something to lose, and can be made to talk while others check the
/// answer.
fn expect_liable(env: &Env, slice: &Slice, window_end: u32) -> Result<Device, Error> {
    let device = devices::load(env, &BytesN::from_array(env, slice.device));
    if device.caught {
        return Err(Error::Caught);
    }
    if slice.until < window_end {
        return Err(Error::ShortUntil);
    }
    Ok(device)
}

/// Reads an answer to question `id` and works out everything that its devices must have signed. That
/// comes along as a claim about each of them.
pub fn read(
    env: &Env,
    id: u64,
    question: &Question,
    bytes: &[u8],
) -> Result<(Answer, Vec<Bytes>), Error> {
    let posted = env.ledger().sequence();
    let window_end = posted + setup(env).window;
    let (h, here) = (Hasher(env), Here::new(env));
    let (c, roots, model) = read_model(&h, &mut Reader::new(bytes))?;
    sessions::expect_model(env, id, &model)?;
    let bytes = &mut &bytes[Config::BYTES + roots.len()..];
    let text = read_text(bytes, question, &c)?;
    let slices = read_slices(bytes, c.layers)?;

    // Every token but the last enters the first layer. From the end of the question on, the last
    // layer states the next one.
    let (last, asked) = (text.len() - 2, question.prompt.len() as usize - 1);
    let enter = |t: usize| h.hash(&[&text[t].to_le_bytes()]);
    let end = |t: usize| next_token((t >= asked).then(|| text[t + 1]));
    let mut rows: Vec<Hash> = (0..=last).map(enter).collect();
    let ends: Vec<Hash> = (0..=last).map(end).collect();
    let (mut shares, mut claims) = (soroban_sdk::Vec::new(env), Vec::new());
    for slice in &slices {
        let (layers, t) = (slice.hi - slice.lo, last as u32);
        if !can_prove(&c, layers, t) {
            return Err(Error::TooLong);
        }
        let device = expect_liable(env, slice, window_end)?;
        let ends = (slice.hi == c.layers).then_some(&ends[..]);
        let works = follow(&h, bytes, &mut rows, ends)?;
        let chain = works
            .iter()
            .fold([0; 32], |chain, work| h.hash(&[&chain, work]));
        let work = Work {
            network: &here.network,
            contract: &here.contract,
            session: id,
            model: &model,
            lo: slice.lo,
            hi: slice.hi,
            t,
            until: slice.until,
            chain: &chain,
        };
        verify(env, slice.device, &work.message(), slice.signature);
        claims.push(claim(env, id, slice, &works));
        shares.push_back(Share {
            device: BytesN::from_array(env, slice.device),
            layers,
            // Somebody may have accused it before the answer was brought.
            final_from: window_end.max(device.bound_until + 1),
        });
    }
    if !bytes.is_empty() {
        return Err(Error::Malformed);
    }
    let answer = Answer {
        tokens: soroban_sdk::Vec::from_slice(env, &text[asked + 1..]),
        shares,
        posted,
        paid: false,
        told: false,
    };
    Ok((answer, claims))
}
