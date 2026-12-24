//! A buyer pays devices with signed lists, and gets back what no device earned.

use super::tiny::Worker;
use super::{outcome, refused, Harness, Outcome, Refusal, PURSE, TURN, WINDOW};
use crate::events::{Added, Burned, Paid, Refunded, Said, Started, Stopped};
use crate::limits::DEVICES_MAX;
use crate::{Error, Session};
use soroban_sdk::testutils::Events;
use soroban_sdk::{Address, Bytes, BytesN, Vec};
use whole_ai_engine::{pay_message, Device as Signer};

fn devices() -> [Signer; 3] {
    [1, 2, 3].map(|seed| Signer::new(&[seed; 32]))
}

#[test]
fn a_session_from_start_to_refund() {
    let (h, [a, b, _]) = (Harness::new(), devices());
    let session = h.start(100);
    let started = Started {
        session,
        buyer: h.buyer.clone(),
        deposit: 100,
    };
    assert_eq!(h.events(), [h.event(&started)]);
    let open = Session {
        buyer: h.buyer.clone(),
        key: Some(h.key(&h.purse)),
        model: None,
        left: 100,
        refund_from: None,
    };
    assert_eq!(h.swarm.session(&session), open);

    h.env.set_auths(&[]);
    assert_eq!(
        h.pay(session, 1, &[(&a, 10), (&b, 5)]),
        Ok(15),
        "anyone may send it"
    );
    let paid = |who, amount| Paid {
        session,
        device: h.key(who),
        amount,
    };
    assert_eq!(h.events(), [h.event(&paid(&a, 10)), h.event(&paid(&b, 5))]);
    assert_eq!(h.pay(session, 2, &[(&a, 25), (&b, 5)]), Ok(15));
    assert_eq!((h.device(&a).funds, h.device(&b).funds), (25, 5));
    assert_eq!(h.swarm.paid(&session, &h.key(&a)), 25);

    h.env.mock_all_auths();
    h.swarm.add(&session, &h.person(), &20);
    let added = Added {
        session,
        amount: 20,
    };
    assert_eq!(h.events(), [h.event(&added)]);
    assert_eq!(h.swarm.session(&session).left, 90);
    assert_eq!(
        outcome(h.swarm.try_refund(&session)),
        refused(Error::NotStopped)
    );
    h.swarm.stop(&session);
    assert_eq!(h.env.auths()[0].0, h.buyer);
    let refund_from = h.now() + WINDOW;
    let stopped = Stopped {
        session,
        refund_from,
    };
    assert_eq!(h.events(), [h.event(&stopped)]);
    assert_eq!(h.swarm.session(&session).refund_from, Some(refund_from));

    h.wait_until(refund_from - 1);
    assert_eq!(
        outcome(h.swarm.try_refund(&session)),
        refused(Error::TooEarly)
    );
    assert_eq!(
        h.pay(session, 3, &[(&a, 30)]),
        Ok(5),
        "the last list may come late"
    );
    h.wait_until(refund_from);
    h.env.set_auths(&[]);
    assert_eq!(h.swarm.refund(&session), 85);
    let refunded = Refunded {
        session,
        amount: 85,
    };
    assert_eq!(h.events(), [h.event(&refunded)]);
    assert_eq!(h.token.balance(&h.buyer), PURSE - 100 + 85);
    assert_eq!(outcome(h.swarm.try_refund(&session)), refused(Error::Empty));
    assert_eq!(h.pay(session, 4, &[(&a, 99)]), Ok(0), "nothing is left");
}

#[test]
fn no_list_takes_anything_back() {
    let (h, [a, b, c]) = (Harness::new(), devices());
    let session = h.start(100);
    assert_eq!(h.pay(session, 2, &[(&a, 20)]), Ok(20));
    assert_eq!(h.pay(session, 2, &[(&a, 20)]), Ok(0), "the same list again");
    assert_eq!(
        h.pay(session, 3, &[(&a, 5), (&b, -9), (&c, i128::MIN)]),
        Ok(0)
    );
    assert_eq!(h.pay(session, 4, &[]), Ok(0));
    assert_eq!([&a, &b, &c].map(|d| h.device(d).funds), [20, 0, 0]);

    // The buyer leaves `b` out of the newest list. Its own last list still counts.
    assert_eq!(h.pay(session, 9, &[(&a, 30), (&c, 1)]), Ok(11));
    assert_eq!(h.pay(session, 5, &[(&a, 22), (&b, 8)]), Ok(8));
    assert_eq!([&a, &b, &c].map(|d| h.device(d).funds), [30, 8, 1]);
}

#[test]
fn a_device_may_be_in_a_list_twice() {
    let (h, [a, ..]) = (Harness::new(), devices());
    let session = h.start(100);
    assert_eq!(h.pay(session, 1, &[(&a, 20), (&a, 30), (&a, 25)]), Ok(30));
    assert_eq!(h.device(&a).funds, 30);
}

#[test]
fn the_deposit_is_the_limit() {
    let (h, [a, b, c]) = (Harness::new(), devices());
    let (session, other) = (h.start(100), h.start(1_000));
    let list = [(&a, 60), (&b, 60), (&c, 1)];
    assert_eq!(h.pay(session, 1, &list), Ok(100));
    assert_eq!(h.events().len(), 2, "the last device got nothing");
    assert_eq!([&a, &b, &c].map(|d| h.device(d).funds), [60, 40, 0]);
    assert_eq!(h.pay(session, 1, &list), Ok(0));
    assert_eq!(h.events(), []);
    h.swarm.add(&session, &h.buyer, &50);
    assert_eq!(
        h.pay(session, 1, &list),
        Ok(21),
        "the same list pays the rest"
    );
    assert_eq!([&a, &b, &c].map(|d| h.device(d).funds), [60, 60, 1]);
    assert_eq!(
        h.pay(session, 2, &[(&a, i128::MAX), (&b, i128::MAX)]),
        Ok(29)
    );
    assert_eq!(h.swarm.session(&other).left, 1_000);
}

/// A buyer signed what it owes a device, and accuses it once it is away.
#[test]
fn nobody_saves_money_by_accusing_a_device_that_is_away() {
    let (h, [_, here, _]) = (Harness::new(), devices());
    let session = h.start(100);
    let away = Worker::new(&h, session, 1, (0, 2), 4, None);
    let list = [(&away.signer, 40), (&here, 10)];
    let dispute = h.accuse(&h.buyer, &away.claim(1)).unwrap();
    h.wait(TURN + 1);
    h.late(dispute).unwrap();

    assert_eq!(h.pay(session, 1, &list), Ok(50));
    let burned = Burned {
        session,
        device: h.key(&away.signer),
        amount: 40,
    };
    let paid = Paid {
        session,
        device: h.key(&here),
        amount: 10,
    };
    assert_eq!(h.events(), [h.event(&burned), h.event(&paid)]);
    assert_eq!(h.device(&away.signer).funds, 0);
    assert_eq!(h.pay(session, 1, &list), Ok(0), "not a second time");
    h.swarm.stop(&session);
    h.wait(WINDOW);
    assert_eq!(h.refund(session), Ok(50));
}

/// If this did not fit into a transaction, a buyer would never have to pay anybody.
#[test]
fn a_list_full_of_silent_devices_still_pays() {
    let (h, honest) = (Harness::new(), Signer::new(&[200; 32]));
    let silent = (1..DEVICES_MAX as u8).map(|seed| Signer::new(&[seed; 32]));
    let silent: std::vec::Vec<_> = silent.collect();
    silent.iter().for_each(|signer| h.silence(signer));
    let session = h.start(1_000);
    let list = silent.iter().chain([&honest]).map(|signer| (signer, 10));
    let list: std::vec::Vec<_> = list.collect();
    assert_eq!(h.pay(session, 1, &list), Ok(640));
    assert_eq!(h.device(&honest).funds, 10);
}

#[test]
fn only_the_buyers_signature_pays() {
    let (h, [a, b, _]) = (Harness::new(), devices());
    let (session, other) = (h.start(100), h.start(50));
    let list = h.list(&[(&a, 10)]);
    let message = pay_message(&h.place(session), 1, &[(a.key(), 10)]);
    let good = h.signature(h.purse.sign(&message));
    let by_device = h.signature(a.sign(&message));
    let pay = |session, number, list: &Vec<_>, signature| {
        outcome(h.swarm.try_pay(session, number, list, signature))
    };
    assert_eq!(pay(&session, &1, &list, &by_device), Err(Refusal::Network));
    assert_eq!(
        pay(&session, &2, &list, &good),
        Err(Refusal::Network),
        "another number"
    );
    assert_eq!(
        pay(&other, &1, &list, &good),
        Err(Refusal::Network),
        "another session"
    );
    assert_eq!(
        pay(&session, &1, &h.list(&[(&a, 11)]), &good),
        Err(Refusal::Network)
    );
    assert_eq!(
        pay(&session, &1, &h.list(&[(&b, 10)]), &good),
        Err(Refusal::Network)
    );
    assert_eq!(pay(&9, &1, &list, &good), refused(Error::Unknown));
    assert_eq!(pay(&session, &1, &list, &good), Ok(10));
}

#[test]
fn a_list_has_a_longest_length() {
    let h = Harness::new();
    let session = h.start(1_000);
    let signers = (0..=DEVICES_MAX as u8).map(|seed| Signer::new(&[seed; 32]));
    let signers: std::vec::Vec<_> = signers.collect();
    let list: std::vec::Vec<_> = signers.iter().map(|s| (s, 10)).collect();
    assert_eq!(h.pay(session, 1, &list), refused(Error::TooLong));
    assert_eq!(
        h.pay(session, 1, &list[1..]),
        Ok(10 * i128::from(DEVICES_MAX))
    );
}

#[test]
fn a_stopped_session_is_over() {
    let h = Harness::new();
    let session = h.start(100);
    h.swarm.stop(&session);
    let refund_from = h.swarm.session(&session).refund_from;
    h.wait(1);
    assert_eq!(outcome(h.swarm.try_stop(&session)), refused(Error::Stopped));
    assert_eq!(h.swarm.session(&session).refund_from, refund_from);
    let add = h.swarm.try_add(&session, &h.buyer, &5);
    assert_eq!(outcome(add), refused(Error::Stopped));
}

#[test]
fn only_the_buyer_stops_and_only_the_giver_gives() {
    let h = Harness::new();
    let session = h.start(100);
    h.env.set_auths(&[]);
    assert_eq!(outcome(h.swarm.try_stop(&session)), Err(Refusal::Network));
    assert_eq!(
        outcome(h.swarm.try_add(&session, &h.buyer, &5)),
        Err(Refusal::Network)
    );
    let start = h.swarm.try_start(&h.buyer, &h.hash([1; 32]), &5);
    assert_eq!(outcome(start), Err(Refusal::Network));
    let stake = h.swarm.try_stake(&h.buyer, &h.list(&[(&h.purse, 5)]));
    assert_eq!(outcome(stake), Err(Refusal::Network));
}

#[test]
fn bad_amounts_and_unknown_sessions_are_refused() {
    let h = Harness::new();
    let session = h.start(100);
    let key = h.hash([1; 32]);
    for amount in [0, -1, i128::MIN] {
        let start = h.swarm.try_start(&h.buyer, &key, &amount);
        assert_eq!(outcome(start), refused(Error::BadAmount));
        let add = h.swarm.try_add(&session, &h.buyer, &amount);
        assert_eq!(outcome(add), refused(Error::BadAmount));
    }
    for unknown in [0, 2, u64::MAX] {
        let add = h.swarm.try_add(&unknown, &h.buyer, &5);
        assert_eq!(outcome(add), refused(Error::Unknown));
        assert_eq!(outcome(h.swarm.try_stop(&unknown)), refused(Error::Unknown));
        assert_eq!(
            outcome(h.swarm.try_refund(&unknown)),
            refused(Error::Unknown)
        );
        assert_eq!(
            outcome(h.swarm.try_session(&unknown)),
            refused(Error::Unknown)
        );
    }
}

#[test]
fn the_number_of_a_session_follows_from_its_arguments() {
    let h = Harness::new();
    let (buyer, key) = (h.buyer.clone(), h.key(&h.purse));
    let start = |buyer: &Address, key: &BytesN<32>, deposit: i128| {
        outcome(h.swarm.try_start(buyer, key, &deposit))
    };
    let expected = h.number((buyer.clone(), key.clone(), 100i128)) & (u64::MAX >> 1);
    assert_eq!(start(&buyer, &key, 100), Ok(expected));
    assert_eq!(start(&buyer, &key, 100), refused(Error::Again));
    assert_eq!(h.token.balance(&buyer), PURSE - 100);
    for other in [
        start(&h.person(), &key, 100),
        start(&buyer, &h.hash([5; 32]), 100),
        start(&buyer, &key, 101),
    ] {
        assert!(other.is_ok_and(|id| id != expected && id >> 63 == 0));
    }
    h.swarm.stop(&expected);
    h.wait(WINDOW);
    h.swarm.refund(&expected);
    let used = start(&buyer, &key, 100);
    assert_eq!(used, refused(Error::Again), "a number is never used again");
}

impl Harness {
    /// Says as many posts as there are sizes.
    fn say(&self, sizes: &[usize]) -> Outcome<()> {
        let post = |(to, size): (u8, &usize)| {
            let data = Bytes::from_slice(&self.env, &std::vec![5; *size]);
            (self.hash([to; 32]), data)
        };
        let posts = Vec::from_iter(&self.env, (0..).zip(sizes).map(post));
        outcome(self.swarm.try_say(&self.hash([9; 32]), &posts))
    }
}

#[test]
fn saying_something_only_tells_it() {
    let h = Harness::new();
    h.env.set_auths(&[]);
    h.say(&[3, 0]).unwrap();
    let told = [(0, 3), (1, 0)].map(|(to, size)| {
        h.event(&Said {
            room: h.hash([9; 32]),
            to: h.hash([to; 32]),
            data: Bytes::from_slice(&h.env, &[5, 5, 5][..size]),
        })
    });
    assert_eq!(h.env.events().all(), told);
    assert!(h.records().is_empty());
}

#[test]
fn the_longest_posts_fit_into_the_events_of_a_transaction() {
    let h = Harness::new();
    // An uneven size is rounded up in the event, so these take a little more than 256 each.
    let mut uneven = [253; 32];
    uneven[31] = 8192 - 31 * 253;
    for sizes in [&[8192][..], &[256; 32], &uneven] {
        assert_eq!(sizes.iter().sum::<usize>(), 8192);
        assert_eq!(h.say(sizes), Ok(()));
        let events = h.env.cost_estimate().resources().contract_events_size_bytes;
        std::println!("{} posts: {events} bytes of events", sizes.len());
        assert!(events <= 16_384);
    }
    assert_eq!(h.say(&[8193]), refused(Error::TooLong));
    assert_eq!(h.say(&[4096, 4097]), refused(Error::TooLong));
    assert_eq!(h.say(&[1; 33]), refused(Error::TooLong));
    assert_eq!(h.say(&[]), refused(Error::Empty));
}
