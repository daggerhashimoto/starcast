//! What still fits. Stellar takes transactions of up to 132,096 bytes and keeps entries of up to
//! 65,536 bytes, their keys included.

use whole_ai::layout::{depth, LAST_NORM, LAYERS, NORM_HEAD, ROW_HEAD, TURNS, WORDS_OUT};
use whole_ai::{Config, Fault};

/// The most posts in one `say`, and the most bytes in all of them together. Their events have to
/// stay under 16,384 bytes, and each takes about 180 besides its data.
pub const POSTS_MAX: u32 = 32;
pub const SAY_MAX: u32 = 8192;
/// The most devices in one list, so that paying them fits in a transaction.
pub const DEVICES_MAX: u32 = 64;
/// The most slices of an answer. The contract keeps what each of their devices signed. If the answer
/// before it fell, it also writes down that the devices behind that one are free.
pub const SLICES_MAX: u32 = 32;
/// The most positions of a question and its answer together.
pub const POSITIONS_MAX: u32 = 1024;
/// The most bytes to show at once in a dispute.
const SHOWN_MAX: u32 = 65_000;
/// The most bytes of a case. The rest of its transaction is a signature and the keys of what it
/// changes.
pub const CASE_MAX: u32 = 130_000;

/// Bytes of a claim about the last signed position. Every earlier position adds one hash.
pub const CLAIM: u32 = 8 + 4 * 4 + 32 + 64 + 4 + 32 + 32;
/// Bytes in front of the lists of a position: the hashes `in`, `out` and `base`.
pub const LISTS: u32 = 3 * 32;

/// Whether a device can show its lists and any row of a position. If not, even an honest one would
/// lose a dispute, so nobody may accuse it.
pub fn can_show(c: &Config, layers: u32, position: u32) -> bool {
    let mut rows = (0..c.entries()).filter_map(|place| c.entry(place));
    lists_size(c, layers) <= SHOWN_MAX && rows.all(|e| 32 + c.row_bytes(e, position) <= SHOWN_MAX)
}

/// Whether anybody can prove any wrong number in the positions up to `t`. If not, a device could
/// get away with one. What fits into a proof can also be shown.
pub fn can_prove(c: &Config, layers: u32, t: u32) -> bool {
    let model = Config::BYTES as u32 + 32 * c.sections();
    let head = CLAIM + model + lists_size(c, layers) + Fault::BYTES as u32;
    let case = |position| {
        let longest = proof_sizes(c, layers, position)
            .into_iter()
            .fold(0, u32::max);
        head + 32 * (t - position) + longest
    };
    // From one position to the next, every kind of case grows or shrinks by the same number of
    // bytes. So the longest is at one of the two ends.
    case(0).max(case(t)) <= CASE_MAX
}

/// Bytes of the lists of a position and the hashes in front of them.
fn lists_size(c: &Config, layers: u32) -> u32 {
    LISTS + 32 * layers * c.entries()
}

/// Bytes that the longest case of each kind has after the fault, as the judge reads them. Two kinds
/// are left out: values take less than keys, and the word's row takes less than the next token.
pub fn proof_sizes(c: &Config, layers: u32, position: u32) -> [u32; 8] {
    let path = |section| 32 * depth(c.leaves(section));
    let weights = |section, columns| ROW_HEAD as u32 + columns + path(section);
    let norm = |section| NORM_HEAD as u32 + 4 * c.d + path(section);
    let (state, inner, wide, head) = (4 * c.d, 2 * c.inner(), 2 * c.ff, 2 * c.head);
    let query = 4 + inner.max(32 + head);
    let (values, positions) = (2 * c.part_len(0), position + 1);
    [
        // A query or a key: the row, the state, its norm, two rows of weights, and the turn.
        query + state + norm(LAYERS) + 2 * weights(LAYERS, c.d) + head + path(TURNS),
        // A score: the row, the queries, and the keys from the first position on.
        4 + 4 * positions + inner + 32 + head + 32 * position,
        // A mixed value: the row, and for every position its score and its values.
        4 + inner + (4 + values) * positions,
        // The state after attention: the row, the state before, the mixed values, their weights.
        4 + state + state + inner + weights(LAYERS, c.inner()),
        // A gate: the row, the state, its norm, and the weights.
        4 + wide + state + norm(LAYERS) + weights(LAYERS, c.d),
        // The state after a layer: the row, the state before, both gates, and the weights.
        4 + state + state + wide + wide + weights(LAYERS, c.ff),
        // A chain: its hash and the rest of the row, and the lists of the position before.
        32 + 4 + values.max(32) + 32 + lists_size(c, layers),
        // The next token: the state, its norm, and the weights of two tokens.
        state + norm(LAST_NORM) + 2 * weights(WORDS_OUT, c.d),
    ]
}
