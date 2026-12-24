//! Funds go in, wait, and come out again, and nobody but the device can ask for them.

use super::{outcome, refused, Harness, Outcome, Refusal, NO_TRUSTLINE, PURSE, TOO_POOR, WINDOW};
use crate::events::{Left, Staked, Taken};
use crate::storage::Key;
use crate::Error;
use soroban_sdk::testutils::storage::Persistent;
use soroban_sdk::testutils::{Address as _, Deployer as _, Ledger as _};
use soroban_sdk::xdr::ToXdr;
use soroban_sdk::Address;
use std::vec::Vec;
use whole_ai_engine::Device as Signer;

fn devices() -> [Signer; 3] {
    [1, 2, 3].map(|seed| Signer::new(&[seed; 32]))
}

impl Harness {
    /// The bytes behind a `leave`, written down once more from the rulebook.
    fn leave_bytes(&self, number: u64, to: &Address) -> Vec<u8> {
        let (place, to) = (self.place(0), to.to_xdr(&self.env));
        [
            &b"starcast-swarm-w"[..],
            &place.network,
            &place.contract,
            &number.to_le_bytes(),
            &self.env.crypto().sha256(&to).to_array(),
        ]
        .concat()
    }

    pub fn leave(&self, signer: &Signer, number: u64, to: &Address) -> Outcome<()> {
        let signature = self.signature(signer.sign(&self.leave_bytes(number, to)));
        outcome(self.swarm.try_leave(&self.key(signer), to, &signature))
    }

    pub fn take(&self, signer: &Signer) -> Outcome<i128> {
        outcome(self.swarm.try_take(&self.key(signer)))
    }
}

#[test]
fn stake_adds_to_several_devices_at_once() {
    let (h, [a, b, c]) = (Harness::new(), devices());
    let friend = h.person();
    h.swarm
        .stake(&friend, &h.list(&[(&a, 5), (&b, 7), (&a, 11)]));
    assert_eq!(h.env.auths()[0].0, friend);
    let staked = |device, amount| Staked { device, amount };
    let events = [(&a, 5), (&b, 7), (&a, 11)].map(|(who, amount)| staked(h.key(who), amount));
    assert_eq!(h.events(), events.map(|event| h.event(&event)));
    assert_eq!(
        [&a, &b, &c].map(|d| h.device(d).funds),
        [16, 7, 0],
        "a device that nobody has heard of has nothing"
    );
    assert_eq!(h.token.balance(&friend), PURSE - 23);
}

#[test]
fn bad_stakes_are_refused_as_a_whole() {
    let (h, [a, b, _]) = (Harness::new(), devices());
    for list in [
        &[][..],
        &[(&a, 0)],
        &[(&a, 5), (&b, -1)],
        &[(&a, i128::MAX), (&b, 1)],
        &[(&a, i128::MIN)],
    ] {
        let result = h.swarm.try_stake(&h.buyer, &h.list(list));
        assert_eq!(
            outcome(result),
            refused(Error::BadAmount),
            "{:?}",
            list.len()
        );
    }
    let more_than_there_is = h.swarm.try_stake(&h.buyer, &h.list(&[(&a, PURSE + 1)]));
    assert_eq!(outcome(more_than_there_is), Err(TOO_POOR));
    assert_eq!((h.device(&a).funds, h.device(&b).funds), (0, 0));
}

#[test]
fn funds_leave_after_the_window() {
    let (h, [a, ..]) = (Harness::new(), devices());
    let to = Address::generate(&h.env);
    h.stake(&[(&a, 40)]);
    assert_eq!(h.take(&a), refused(Error::NotLeaving));

    h.env.set_auths(&[]);
    assert_eq!(h.leave(&a, 0, &to), Ok(()), "needs no Stellar account");
    let from = h.now() + WINDOW;
    let left = Left {
        device: h.key(&a),
        to: to.clone(),
        amount: 40,
        from,
    };
    assert_eq!(h.events(), [h.event(&left)]);
    let device = h.device(&a);
    assert_eq!((device.funds, device.leaving), (40, 40));
    assert_eq!(
        (&device.leaving_to, device.leaving_from),
        (&Some(to.clone()), from)
    );

    h.wait_until(from - 1);
    assert_eq!(h.take(&a), refused(Error::TooEarly));
    h.wait_until(from);
    assert_eq!(h.take(&a), Ok(40));
    let taken = Taken {
        device: h.key(&a),
        to: to.clone(),
        amount: 40,
    };
    assert_eq!(h.events(), [h.event(&taken)]);
    assert_eq!((h.token.balance(&to), h.device(&a).funds), (40, 0));
    assert_eq!(h.take(&a), refused(Error::NotLeaving), "only once");
}

#[test]
fn a_leave_counts_once_and_only_as_it_was_signed() {
    let (h, [a, b, _]) = (Harness::new(), devices());
    let (to, thief) = (Address::generate(&h.env), h.person());
    h.stake(&[(&a, 40), (&b, 40)]);
    let (key, other) = (h.key(&a), h.key(&b));
    let signature = h.signature(a.sign(&h.leave_bytes(0, &to)));

    let refused_by_network = Err(Refusal::Network);
    let leave = |device, to| outcome(h.swarm.try_leave(device, to, &signature));
    assert_eq!(leave(&key, &thief), refused_by_network, "another receiver");
    assert_eq!(leave(&other, &to), refused_by_network, "another device");
    assert_eq!(h.leave(&a, 1, &to), refused_by_network, "another number");
    assert_eq!(leave(&key, &to), Ok(()));
    assert_eq!(leave(&key, &to), refused_by_network, "right again");
    h.wait(WINDOW);
    assert_eq!(h.take(&a), Ok(40));

    h.stake(&[(&a, 60)]);
    assert_eq!(
        leave(&key, &to),
        refused_by_network,
        "after it was paid out"
    );
    assert_eq!(h.device(&a).leaves, 1);
    assert_eq!(h.leave(&a, 1, &to), Ok(()));
}

#[test]
fn a_signature_for_another_contract_does_not_count() {
    let (h, [a, ..]) = (Harness::new(), devices());
    h.stake(&[(&a, 40)]);
    let to = Address::generate(&h.env);
    let mut bytes = h.leave_bytes(0, &to);
    bytes[48..80].fill(9);
    let signature = h.signature(a.sign(&bytes));
    let result = h.swarm.try_leave(&h.key(&a), &to, &signature);
    assert_eq!(outcome(result), Err(Refusal::Network));
}

#[test]
fn asking_again_starts_over() {
    let (h, [a, ..]) = (Harness::new(), devices());
    let to = Address::generate(&h.env);
    h.stake(&[(&a, 40)]);
    h.leave(&a, 0, &h.outsider()).unwrap();
    h.wait(WINDOW);
    assert_eq!(h.take(&a), Err(NO_TRUSTLINE));

    h.leave(&a, 1, &to).unwrap();
    assert_eq!(h.take(&a), refused(Error::TooEarly));
    h.wait(WINDOW);
    assert_eq!(h.take(&a), Ok(40));
    assert_eq!(h.token.balance(&to), 40);
}

#[test]
fn money_that_comes_later_has_to_wait_as_well() {
    let (h, [a, ..]) = (Harness::new(), devices());
    let to = Address::generate(&h.env);
    h.stake(&[(&a, 40)]);
    h.leave(&a, 0, &to).unwrap();
    h.wait(WINDOW);
    h.stake(&[(&a, 7)]);
    assert_eq!(h.device(&a).leaving, 40);
    assert_eq!(h.take(&a), Ok(40));
    assert_eq!(h.device(&a).funds, 7);
    assert_eq!(h.take(&a), refused(Error::NotLeaving));
    h.leave(&a, 1, &to).unwrap();
    assert_eq!(h.take(&a), refused(Error::TooEarly));
}

#[test]
fn there_must_be_something_to_leave_with() {
    let (h, [a, ..]) = (Harness::new(), devices());
    let to = Address::generate(&h.env);
    assert_eq!(h.leave(&a, 0, &to), refused(Error::Empty));
    assert_eq!(h.take(&a), refused(Error::NotLeaving));
    assert_eq!(h.leave_bytes(0, &to).len(), 120);
}

/// Every network has its own minimum for a new record. The last two are those of Testnet and Mainnet.
#[test]
fn a_change_keeps_the_record_for_a_month() {
    for minimum in [1_000, 120_960, 2_073_600] {
        let (h, [a, ..]) = (Harness::new(), devices());
        h.env.ledger().set_min_persistent_entry_ttl(minimum);
        let (key, month) = (Key::Device(h.key(&a)), 518_400);
        let left = || {
            let ttl = || h.env.storage().persistent().get_ttl(&key);
            h.env.as_contract(&h.swarm.address, ttl)
        };
        h.stake(&[(&a, 5)]);
        assert!(left() >= month, "{minimum}");
        h.wait(month - 1);
        h.stake(&[(&a, 5)]);
        assert!(left() >= month, "{minimum}");
    }
}

/// The code is so large that its rent for a month costs far more than any call. If any call could have
/// to pay that, somebody would wait for the right moment to accuse a device that cannot.
#[test]
fn whoever_pays_in_keeps_the_contract_for_one_more_day() {
    let (h, month, day) = (Harness::new(), 518_400, 17_280);
    let left = || {
        let contract = &h.swarm.address;
        h.env.deployer().get_contract_instance_ttl(contract)
    };
    assert_eq!(left(), month, "whoever creates the contract pays for this");
    let start = || h.swarm.start(&h.person(), &h.key(&h.purse), &1);
    h.wait(day - 1);
    start();
    assert_eq!(left(), month - day + 1, "a day is not over yet");
    h.wait(2 * day + 1);
    let session = start();
    assert_eq!(left(), month - 2 * day, "nobody pays for the days before");
    h.swarm.stop(&session);
    assert_eq!(left(), month - 2 * day, "only those who pay in");
    for _ in 0..3 {
        start();
    }
    assert_eq!(left(), month);
}
