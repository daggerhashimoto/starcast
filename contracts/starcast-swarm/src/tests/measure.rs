//! What a call costs on the network, as far as a test can tell.

use super::Harness;
use soroban_sdk::testutils::{AuthorizedFunction, AuthorizedInvocation};
use soroban_sdk::{xdr::ToXdr, Env, IntoVal, Val};
use std::vec::Vec;
use whole_ai_engine::Device as Signer;

/// What the network charges for 1,024 bytes of a transaction, in stroops.
const FEE_PER_KB: i64 = 406 + 4_059;

/// Bytes of what somebody signs for a call: its arguments once more, and those of calls it makes.
fn signed_size(env: &Env, signed: &AuthorizedInvocation) -> u32 {
    let own = match &signed.function {
        AuthorizedFunction::Contract((_, _, arguments)) => arguments.to_xdr(env).len(),
        _ => unreachable!("nothing is deployed"),
    };
    let calls = signed.sub_invocations.iter();
    100 + own + calls.map(|call| signed_size(env, call)).sum::<u32>()
}

/// Prints what the last call used, makes sure that the network allows it, and returns how large its
/// transaction is without the arguments.
pub fn measure(h: &Harness, call: &str, arguments: impl IntoVal<Env, Val>) -> u32 {
    let used = h.env.cost_estimate().resources();
    let fee = h.env.cost_estimate().fee().total;
    // What follows is work of this test, and not of the call.
    h.env.cost_estimate().budget().reset_unlimited();
    let signatures = h.env.auths();
    let signatures = signatures
        .iter()
        .map(|(_, signed)| 250 + signed_size(&h.env, signed));
    // The envelope takes about 500 bytes, and the key of an entry that the call uses at most 130.
    let entries = used.disk_read_entries + used.memory_read_entries;
    let rest = 500 + 130 * entries + signatures.sum::<u32>();
    let size = rest + arguments.to_xdr(&h.env).len();
    let fee = fee + i64::from(size) * FEE_PER_KB / 1_024;
    std::println!(
        "{call:<44} {:>6.1} M instructions {:>5.1} MB memory {size:>7} B transaction \
         {:>6} B written {:>4} entries written {:>6} B events {:>7.4} XLM",
        used.instructions as f64 / 1e6,
        used.mem_bytes as f64 / 1e6,
        used.write_bytes,
        used.write_entries,
        used.contract_events_size_bytes,
        fee as f64 / 1e7,
    );
    assert!(used.instructions <= 400_000_000);
    assert!(used.mem_bytes <= 41_943_040);
    assert!(size <= 132_096);
    assert!(used.write_bytes <= 132_096);
    assert!(used.write_entries <= 200);
    assert!(used.contract_events_size_bytes <= 16_384);
    rest
}

/// Devices whose keys are made from `first` and the numbers after it.
pub fn signers(first: u8, count: u32) -> Vec<Signer> {
    let seeds = (first..).take(count as usize);
    seeds.map(|seed| Signer::new(&[seed; 32])).collect()
}
