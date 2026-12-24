//! A device that keeps quiet is made to talk, and nobody can use that against an honest one.

use super::big::BIG;
use super::court::Forger;
use super::made_up;
use super::tiny::{honest, model, random, story, Worker, LAYERS};
use super::{
    outcome, refused, Harness, Outcome, Refusal, BOND, PURSE, TOO_POOR, TURN, WINDOW, WON,
};
use crate::events::{Accused, Caught, Closed, Pointed, Shown};
use crate::storage::Key;
use crate::{Dispute, Error, Loss, Step};
use soroban_sdk::testutils::storage::Temporary;
use soroban_sdk::Address;
use std::collections::BTreeMap;
use std::vec::Vec;
use whole_ai::judge::{entry_hash, Sha256};
use whole_ai::{Config, Entry, Verdict};
use whole_ai_engine::{Cheat, Device as Signer, Difference, Hasher, Slice};

impl Harness {
    pub fn accuse(&self, by: &Address, claim: &[u8]) -> Outcome<u64> {
        outcome(self.swarm.try_accuse(by, &self.bytes(claim)))
    }

    pub fn show(&self, dispute: u64, shown: &[u8]) -> Outcome<()> {
        outcome(self.swarm.try_show(&dispute, &self.bytes(shown)))
    }

    pub fn point(&self, dispute: u64, layer: u32, place: u32) -> Outcome<()> {
        outcome(self.swarm.try_point(&dispute, &layer, &place))
    }

    pub fn late(&self, dispute: u64) -> Outcome<Option<Loss>> {
        outcome(self.swarm.try_late(&dispute))
    }

    /// What was shown so far, as anyone can read it from the ledger.
    fn shown(&self, dispute: u64) -> Vec<Vec<u8>> {
        let shown = self.swarm.shown(&dispute);
        shown.iter().map(|part| part.to_alloc_vec()).collect()
    }
}

/// What a device shows when somebody points at an entry.
pub fn row_behind(slice: &mut Slice, position: u32, layer: u32, place: u32) -> Vec<u8> {
    let row = slice.shown(position, layer, place);
    row.or_else(|| slice.shown_word(position)).unwrap()
}

/// What a device has to show next in a dispute.
pub fn wanted(worker: &mut Worker, dispute: &Dispute) -> Vec<u8> {
    match dispute.step {
        Step::Row(layer, place, _) => row_behind(&mut worker.slice, dispute.position, layer, place),
        _ => worker.slice.opening(dispute.position).unwrap().to_vec(),
    }
}

/// Makes a liar talk about a position, using nothing but what it signed and what the ledger shows,
/// and returns the case against it.
fn make_talk(
    h: &Harness,
    accuser: &Address,
    liar: &mut Worker,
    checker: &mut Slice,
    position: u32,
) -> (u64, Vec<u8>, Verdict) {
    let dispute = h.accuse(accuser, &liar.claim(position)).unwrap();
    h.show(dispute, liar.slice.opening(position).unwrap())
        .unwrap();
    let lists = h.shown(dispute).remove(0);
    let difference = checker.difference(position, &lists).unwrap();
    if let Difference::Entry { layer, place } = difference {
        h.point(dispute, layer, place).unwrap();
        h.show(
            dispute,
            &row_behind(&mut liar.slice, position, layer, place),
        )
        .unwrap();
    }
    let row = h.shown(dispute).get(1).cloned();
    let works = liar.works(position);
    let (case, verdict) = checker
        .accuse(&liar.statement, position, &works, &lists, row.as_deref())
        .unwrap();
    (dispute, case, verdict)
}

#[test]
fn a_liar_that_keeps_quiet_is_convicted_all_the_same() {
    let h = Harness::new();
    let session = h.start(100);
    let nudge = |layer, entry| Cheat::Nudge {
        from: 3,
        layer,
        entry,
        index: 2,
    };
    let cheats = [
        ((1, 3), nudge(2, Entry::Keys(1))),
        ((1, 3), nudge(1, Entry::Values(0, 0))),
        ((0, 3), nudge(0, Entry::Mixed)),
        ((3, LAYERS), nudge(4, Entry::Out)),
        ((0, 2), Cheat::Skip { from: 3, layer: 1 }),
        ((0, LAYERS), Cheat::Cheap),
    ];
    for (seed, (layers, cheat)) in (1..).zip(cheats) {
        let mut liar = Worker::new(&h, session, seed, layers, 8, Some(cheat));
        let mut checker = honest(layers, &story(8), 0);
        h.stake(&[(&liar.signer, 400)]);
        let wrong = (0..8).find(|&t| liar.slice.opening(t) != checker.opening(t));
        let accuser = h.person();
        let (dispute, case, verdict) =
            make_talk(&h, &accuser, &mut liar, &mut checker, wrong.unwrap());
        assert_eq!(h.token.balance(&accuser), PURSE - BOND);
        assert_eq!(h.late(dispute), refused(Error::TooEarly));

        assert_eq!(h.prove(&case).unwrap().finder, 100, "{cheat:?}");
        assert!(verdict.guilty && verdict.position == wrong.unwrap());
        assert_eq!(h.late(dispute), Ok(None), "no need to wait");
        assert_eq!(h.token.balance(&accuser), PURSE, "the bond is back");
        assert_eq!(h.device(&liar.signer).disputes, 0);
    }
}

#[test]
fn a_dispute_tells_everyone_whose_turn_it_is() {
    let h = Harness::new();
    let session = h.start(100);
    let mut honest = Worker::new(&h, session, 1, (1, 3), 6, None);
    h.stake(&[(&honest.signer, 400)]);
    let (accuser, device) = (h.person(), h.key(&honest.signer));

    let dispute = h.accuse(&accuser, &honest.claim(4)).unwrap();
    let deadline = h.now() + TURN;
    let accused = Accused {
        dispute,
        device: device.clone(),
        session,
        position: 4,
        deadline,
    };
    assert_eq!(h.events(), [h.event(&accused)]);
    let state = h.swarm.dispute(&dispute);
    assert_eq!((state.accuser, state.began), (accuser, h.now()));
    assert_eq!((state.step, state.deadline), (Step::Lists, deadline));
    assert_eq!((state.lo, state.hi, state.position), (1, 3, 4));
    assert!(h.shown(dispute).is_empty());

    h.wait(3);
    let lists = honest.slice.opening(4).unwrap().to_vec();
    h.show(dispute, &lists).unwrap();
    let deadline = h.now() + TURN;
    let shown = |deadline| Shown {
        dispute,
        device: device.clone(),
        deadline,
    };
    assert_eq!(h.events(), [h.event(&shown(deadline))]);
    assert_eq!(h.swarm.dispute(&dispute).step, Step::Point);
    assert_eq!(h.shown(dispute), std::slice::from_ref(&lists));

    h.wait(TURN);
    h.point(dispute, 2, 5).unwrap();
    let deadline = h.now() + TURN;
    let pointed = Pointed {
        dispute,
        device: device.clone(),
        layer: 2,
        place: 5,
        deadline,
    };
    assert_eq!(h.events(), [h.event(&pointed)]);
    assert!(matches!(h.swarm.dispute(&dispute).step, Step::Row(2, 5, _)));

    let row = honest.slice.shown(4, 2, 5).unwrap();
    h.show(dispute, &row).unwrap();
    assert_eq!(h.events(), [h.event(&shown(deadline))]);
    assert_eq!(h.swarm.dispute(&dispute).step, Step::Proof);
    assert_eq!(h.shown(dispute), [lists, row]);

    h.wait(TURN + 1);
    h.late(dispute).unwrap();
    let closed = Closed {
        dispute,
        device: device.clone(),
        gave_up: true,
    };
    assert_eq!(h.events(), [h.event(&closed)]);
    assert_eq!(
        outcome(h.swarm.try_dispute(&dispute)),
        refused(Error::Unknown)
    );
    assert_eq!(h.late(dispute), refused(Error::Unknown), "only once");
}

#[test]
fn the_number_of_a_dispute_follows_from_who_accuses_whom_of_what() {
    let h = Harness::new();
    let session = h.start(100);
    let honest = Worker::new(&h, session, 1, (1, 3), 6, None);
    h.stake(&[(&honest.signer, 400)]);
    let (accuser, claim) = (h.person(), honest.claim(4));
    let expected = h.number((accuser.clone(), h.bytes(&claim)));
    assert_eq!(h.accuse(&accuser, &claim), Ok(expected));
    assert_eq!(h.accuse(&accuser, &claim), refused(Error::Again));
    assert_eq!(h.token.balance(&accuser), PURSE - BOND, "one bond");
    for other in [
        h.accuse(&h.person(), &claim),
        h.accuse(&accuser, &honest.claim(3)),
    ] {
        assert!(other.is_ok_and(|id| id != expected));
    }

    // Once it is over, it can come again, and starts from the beginning.
    let lists = honest.slice.opening(4).unwrap().to_vec();
    h.show(expected, &lists).unwrap();
    h.wait(3 * TURN + 1);
    assert_eq!(h.late(expected), Ok(None));
    assert_eq!(h.shown(expected), [lists], "others may still need it");
    assert_eq!(h.accuse(&accuser, &claim), Ok(expected));
    assert_eq!(h.swarm.dispute(&expected).step, Step::Lists);
    assert!(h.shown(expected).is_empty());
}

#[test]
fn silence_costs_everything_and_nobody_earns_it() {
    let h = Harness::new();
    let session = h.start(100);
    for (seed, shows_lists) in [(1, false), (2, true)] {
        let silent = Worker::new(&h, session, seed, (0, 2), 4, None);
        h.stake(&[(&silent.signer, 403)]);
        let accuser = h.person();
        let before = h.token.balance(&h.swarm.address);
        let dispute = h.accuse(&accuser, &silent.claim(2)).unwrap();
        if shows_lists {
            h.show(dispute, silent.slice.opening(2).unwrap()).unwrap();
            h.point(dispute, 1, 3).unwrap();
        }
        h.wait(TURN);
        assert_eq!(h.late(dispute), refused(Error::TooEarly), "the last ledger");
        h.wait(1);
        assert_eq!(h.show(dispute, b""), refused(Error::TooLate));

        h.env.set_auths(&[]);
        let loss = Loss {
            burned: 403,
            finder: 0,
            buyer: 0,
        };
        assert_eq!(
            h.late(dispute),
            Ok(Some(loss.clone())),
            "anyone may call it"
        );
        let device = h.key(&silent.signer);
        let closed = Closed {
            dispute,
            device: device.clone(),
            gave_up: false,
        };
        let caught = Caught {
            session,
            device,
            by: None,
            loss,
            finding: None,
        };
        assert_eq!(h.events(), [h.event(&closed), h.event(&caught)]);
        h.env.mock_all_auths();
        assert_eq!(h.token.balance(&accuser), PURSE, "only the bond is back");
        assert_eq!(h.swarm.session(&session).left, 100);
        assert_eq!(h.token.balance(&h.swarm.address), before - 403);
        let device = h.device(&silent.signer);
        assert_eq!((device.funds, device.disputes), (0, 0));
        assert!(device.caught && !device.lied);
        assert_eq!(device.caught_at, h.now());
    }
}

#[test]
fn an_accuser_who_gives_up_loses_the_bond() {
    let h = Harness::new();
    let session = h.start(100);
    let mut honest = Worker::new(&h, session, 1, (0, 2), 4, None);
    h.stake(&[(&honest.signer, 400)]);
    let accuser = h.person();
    for (round, points) in [(1, false), (2, true)] {
        let dispute = h.accuse(&accuser, &honest.claim(2)).unwrap();
        h.show(dispute, honest.slice.opening(2).unwrap()).unwrap();
        if points {
            h.point(dispute, 1, 3).unwrap();
            h.show(dispute, &row_behind(&mut honest.slice, 2, 1, 3))
                .unwrap();
        }
        h.wait(TURN);
        assert_eq!(h.late(dispute), refused(Error::TooEarly), "the last ledger");
        h.wait(1);
        assert_eq!(h.point(dispute, 1, 3), refused(Error::TooLate));
        assert_eq!(h.late(dispute), Ok(None));
        let device = h.device(&honest.signer);
        assert_eq!(device.funds, 400 + round * WON);
        assert!(!device.caught);
        assert_eq!(h.token.balance(&accuser), PURSE - round * BOND);
    }
}

/// Everything is shown by somebody who did the same work and who needs nobody's permission. So
/// whoever has the inputs can defend a device that is away.
#[test]
fn a_stranger_can_explain_every_row_of_an_honest_device() {
    let h = Harness::new();
    let c = model().config;
    let session = h.start(100);
    let mut dice = random(6);
    let mut away = Worker::new(&h, session, 1, (0, LAYERS), 6, None);
    let mut stranger = honest((0, LAYERS), &story(6), 0);
    let show = |dispute, bytes: &[u8]| {
        h.env.set_auths(&[]);
        h.show(dispute, bytes).unwrap();
        h.env.mock_all_auths();
    };
    h.stake(&[(&away.signer, 1_000)]);
    let accuser = h.person();
    for place in 0..=c.entries() {
        // The word's row comes after the last entry of layer 0.
        let is_word = place == c.entries();
        let (position, layer) = (dice(6), if is_word { 0 } else { dice(LAYERS) });
        let dispute = h.accuse(&accuser, &away.claim(position)).unwrap();
        show(dispute, stranger.opening(position).unwrap());
        h.point(dispute, layer, place).unwrap();
        let row = row_behind(&mut stranger, position, layer, place);
        show(dispute, &row);
        if !is_word {
            let case = away.ask_about(position, (layer, place, 0));
            assert_eq!(h.prove(&case), refused(Error::NoFault));
        }
        h.wait(TURN + 1);
        assert_eq!(h.late(dispute), Ok(None));
    }
    let device = h.device(&away.signer);
    let won = i128::from(c.entries() + 1) * WON;
    assert_eq!(device.funds, 1_000 + won);
    assert!(!device.caught);
}

#[test]
fn only_the_accuser_points() {
    let h = Harness::new();
    let session = h.start(100);
    let honest = Worker::new(&h, session, 1, (0, 2), 4, None);
    let accuser = h.person();
    let dispute = h.accuse(&accuser, &honest.claim(3)).unwrap();
    h.show(dispute, honest.slice.opening(3).unwrap()).unwrap();
    h.env.set_auths(&[]);
    assert_eq!(h.point(dispute, 1, 4), Err(Refusal::Network));
    h.env.mock_all_auths();
    h.point(dispute, 1, 4).unwrap();
    assert_eq!(h.env.auths()[0].0, accuser);
}

#[test]
fn only_what_was_signed_can_be_shown() {
    let h = Harness::new();
    let session = h.start(100);
    let mut honest = Worker::new(&h, session, 1, (0, 2), 4, None);
    let dispute = h.accuse(&h.person(), &honest.claim(2)).unwrap();
    let before = h.swarm.dispute(&dispute);
    let lists = honest.slice.opening(2).unwrap().to_vec();
    let other_position = honest.slice.opening(1).unwrap().to_vec();
    let longer = [&lists[..], &[0]].concat();
    let mut bent = lists.clone();
    bent[100] ^= 1;
    for wrong in [&[][..], &lists[1..], &longer, &bent, &other_position] {
        assert_eq!(h.show(dispute, wrong), refused(Error::NotSigned));
    }
    assert_eq!(h.swarm.dispute(&dispute), before);
    h.show(dispute, &lists).unwrap();

    // The keys have the hash of the position before in front of them.
    h.point(dispute, 1, 0).unwrap();
    let row = row_behind(&mut honest.slice, 2, 1, 0);
    let elsewhere = row_behind(&mut honest.slice, 2, 0, 0);
    let mut bent = row.clone();
    bent[0] ^= 1;
    for wrong in [&[][..], &row[..31], &row[32..], &bent, &elsewhere] {
        assert_eq!(h.show(dispute, wrong), refused(Error::NotSigned));
    }
    h.show(dispute, &row).unwrap();
}

#[test]
fn a_row_of_the_wrong_length_cannot_be_shown() {
    let c = model().config;
    let (keys, queries) = (0, c.place(Entry::Queries));
    let word = c.entries();
    for ((lo, hi), layer, place) in [((2, 5), 2, keys), ((2, 5), 3, queries), ((0, 2), 0, word)] {
        let h = Harness::new();
        let session = h.start(100);
        let mut forger = Forger::new(lo, hi);
        let row = forger.slice.shown(8, layer, place);
        let row = row.or_else(|| forger.slice.shown_word(8)).unwrap();
        let longer = [&row[..], &[7, 7]].concat();
        let (at, hash) = match c.entry(place) {
            Some(entry) => {
                let at = 3 + (layer - lo) * c.entries() + place;
                (at, entry_hash(&Hasher, entry, &longer).unwrap())
            }
            None => (2, Hasher.hash(&[&longer])),
        };
        let (case, _) = forger.forge(&h, session, (at as usize, hash), Some(&longer));
        let (claim, rest) = case.split_at(188 + model().to_bytes().len());
        let lists = &rest[..(96 + 32 * (hi - lo) * c.entries()) as usize];

        let dispute = h.accuse(&h.buyer, claim).unwrap();
        h.show(dispute, lists).unwrap();
        h.point(dispute, layer, place).unwrap();
        for shown in [&longer, &row] {
            assert_eq!(h.show(dispute, shown), refused(Error::NotSigned));
        }
        h.wait(TURN + 1);
        assert!(h.late(dispute).unwrap().is_some(), "it can only lose");
    }
}

#[test]
fn every_step_has_its_turn() {
    let h = Harness::new();
    let session = h.start(100);
    let mut honest = Worker::new(&h, session, 1, (0, 2), 4, None);
    let dispute = h.accuse(&h.person(), &honest.claim(2)).unwrap();
    let lists = honest.slice.opening(2).unwrap().to_vec();
    let row = row_behind(&mut honest.slice, 2, 1, 4);
    let wrong_step = refused(Error::OtherStep);

    assert_eq!(h.point(dispute, 1, 4), wrong_step);
    assert_eq!(h.show(dispute, &row), refused(Error::NotSigned));
    h.show(dispute, &lists).unwrap();
    assert_eq!(h.show(dispute, &lists), wrong_step);
    h.point(dispute, 1, 4).unwrap();
    assert_eq!(h.point(dispute, 1, 5), wrong_step);
    h.show(dispute, &row).unwrap();
    assert_eq!(h.point(dispute, 1, 5), wrong_step);
    assert_eq!(h.show(dispute, &row), wrong_step);
    for unknown in [0, 2, u64::MAX] {
        assert_eq!(h.show(unknown, &row), refused(Error::Unknown));
        assert_eq!(h.point(unknown, 1, 4), refused(Error::Unknown));
        assert_eq!(h.late(unknown), refused(Error::Unknown));
    }
}

#[test]
fn an_accuser_can_only_point_at_what_exists() {
    let h = Harness::new();
    let entries = model().config.entries();
    let session = h.start(100);
    let there = |layers, point: (u32, u32)| {
        let worker = Worker::new(&h, session, 1, layers, 2, None);
        let dispute = h.accuse(&h.person(), &worker.claim(1)).unwrap();
        h.show(dispute, worker.slice.opening(1).unwrap()).unwrap();
        h.point(dispute, point.0, point.1)
    };
    assert_eq!(there((1, 3), (1, 0)), Ok(()));
    assert_eq!(there((1, 3), (2, entries - 1)), Ok(()));
    assert_eq!(there((0, 2), (0, entries)), Ok(()), "the word's row");
    for (layers, point) in [
        ((1, 3), (0, 0)),
        ((1, 3), (3, 0)),
        ((1, 3), (u32::MAX, 0)),
        ((1, 3), (1, entries)),
        ((1, 3), (0, entries)),
        ((0, 2), (1, entries)),
        ((0, 2), (0, entries + 1)),
        ((0, 2), (0, u32::MAX)),
    ] {
        assert_eq!(there(layers, point), refused(Error::Malformed), "{point:?}");
    }
}

#[test]
fn nobody_is_accused_of_what_could_not_be_shown() {
    let h = Harness::new();
    let signer = Signer::new(&[1; 32]);
    // 16 + 2 * (1 + 4) + 6 = 32 entries, so the lists of a layer take 1024 bytes.
    let c = Config { layers: 128, ..BIG };
    let session = h.start(100);
    let accuse = |c: &Config, layers, t| {
        let claim = made_up::claim(&h, session, &signer, c, layers, t);
        h.accuse(&h.buyer, &claim)
    };
    assert_eq!(accuse(&c, (0, 64), 5), refused(Error::TooLong));
    assert!(accuse(&c, (0, 63), 5).is_ok());
    assert_eq!(accuse(&c, (0, 1), 1024), refused(Error::Malformed));
    assert!(accuse(&c, (0, 1), 1023).is_ok());
    assert_eq!(accuse(&c, (0, 129), 5), refused(Error::Malformed));
    assert_eq!(accuse(&c, (5, 5), 5), refused(Error::Malformed));

    // A state of 16384 numbers takes 65536 bytes.
    let wide = Config { d: 16_384, ..c };
    assert_eq!(accuse(&wide, (0, 1), 5), refused(Error::TooLong));
    let odd = Config { head: 127, ..c };
    assert_eq!(accuse(&odd, (0, 1), 5), refused(Error::Malformed));
}

#[test]
fn a_claim_counts_only_as_it_was_signed() {
    let h = Harness::new();
    let session = h.start(100);
    let worker = Worker::new(&h, session, 1, (0, 2), 4, None);
    let claim = worker.claim(1);
    for length in [0, 1, 187, 188, claim.len() - 1] {
        let short = h.accuse(&h.buyer, &claim[..length]);
        assert_eq!(short, refused(Error::Malformed), "{length}");
    }
    let longer = [&claim[..], &[0]].concat();
    assert_eq!(h.accuse(&h.buyer, &longer), refused(Error::Malformed));

    // The session, the layers, the last ledger, the key, the signature, the chain, a later hash,
    // the model.
    for (at, refusal) in [
        (0, refused(Error::Unknown)),
        (12, Err(Refusal::Network)),
        (20, Err(Refusal::Network)),
        (24, Err(Refusal::Network)),
        (60, Err(Refusal::Network)),
        (130, Err(Refusal::Network)),
        (200, Err(Refusal::Network)),
        (claim.len() - 1, Err(Refusal::Network)),
    ] {
        let mut bent = claim.clone();
        bent[at] ^= 1;
        assert_eq!(h.accuse(&h.buyer, &bent), refusal, "byte {at}");
    }
    let question = h.ask_model([8; 32]);
    let mistaken = Worker::new(&h, question, 1, (0, 2), 4, None);
    let before = h.token.balance(&h.buyer);
    let mistaken = h.accuse(&h.buyer, &mistaken.claim(1));
    assert_eq!(mistaken, refused(Error::OtherModel));
    h.env.set_auths(&[]);
    assert_eq!(h.accuse(&h.buyer, &claim), Err(Refusal::Network));
    assert_eq!(h.device(&worker.signer).disputes, 0);
    assert_eq!(h.token.balance(&h.buyer), before, "no bond was taken");
}

#[test]
fn accusing_ends_with_the_ledger_the_device_named() {
    let h = Harness::new();
    let session = h.start(100);
    let worker = Worker::new(&h, session, 1, (0, 2), 4, None);
    h.wait_until(worker.statement.until);
    assert!(h.accuse(&h.buyer, &worker.claim(1)).is_ok());
    h.wait(1);
    let late = h.accuse(&h.buyer, &worker.claim(2));
    assert_eq!(late, refused(Error::TooLate));
}

#[test]
fn a_bond_has_to_be_there() {
    let h = Harness::new();
    let session = h.start(100);
    let worker = Worker::new(&h, session, 1, (0, 2), 4, None);
    let accuser = h.person();
    h.token.transfer(&accuser, &h.buyer, &(PURSE - BOND + 1));
    assert_eq!(h.accuse(&accuser, &worker.claim(1)), Err(TOO_POOR));
    h.token.transfer(&h.buyer, &accuser, &1);
    assert!(h.accuse(&accuser, &worker.claim(1)).is_ok());
    assert_eq!(h.token.balance(&accuser), 0);
}

/// Attackers accuse a device as often as possible and point at anything. The device does one thing
/// after the other and needs a whole turn for each.
#[test]
fn nobody_can_overwhelm_an_honest_device() {
    let h = Harness::new();
    let session = h.start(100);
    let mut honest = Worker::new(&h, session, 1, (0, 2), 6, None);
    h.stake(&[(&honest.signer, 1_000)]);
    let mut dice = random(7);
    let (mut open, mut accused) = (BTreeMap::new(), 0);
    // The dispute that the device works on, and the ledger at which it is done.
    let mut job: Option<(u64, u32)> = None;
    while accused < 40 || !open.is_empty() {
        if let Some((id, _)) = job.filter(|(_, done)| *done == h.now()) {
            h.show(id, &wanted(&mut honest, &open[&id])).unwrap();
            open.insert(id, h.swarm.dispute(&id));
            job = None;
        }
        if accused < 40 && dice(10) == 0 {
            for _ in 0..=dice(9) {
                let id = h.accuse(&h.person(), &honest.claim(dice(6))).unwrap();
                open.insert(id, h.swarm.dispute(&id));
                accused += 1;
            }
        }
        for (id, dispute) in open.clone() {
            if dispute.step == Step::Point && dice(5) == 0 {
                h.point(id, dice(2), dice(22)).unwrap();
                open.insert(id, h.swarm.dispute(&id));
            } else if dispute.deadline < h.now() {
                assert_eq!(h.late(id), Ok(None), "only the attackers are ever late");
                open.remove(&id);
            }
        }
        if job.is_none() {
            let waiting = open.iter().filter(|(_, d)| d.waits_for_device());
            let most_urgent = waiting.min_by_key(|(_, d)| d.deadline);
            job = most_urgent.map(|(id, _)| (*id, h.now() + TURN));
        }
        h.wait(1);
    }
    let device = h.device(&honest.signer);
    let funds = 1_000 + accused * WON;
    assert_eq!((device.funds, device.caught), (funds, false));
}

#[test]
fn everybody_has_a_turn_for_every_open_dispute() {
    let h = Harness::new();
    let session = h.start(100);
    let mut honest = Worker::new(&h, session, 1, (0, 2), 4, None);
    let left = |id| h.swarm.dispute(&id).deadline - h.now();
    let ids = [0, 1, 2].map(|position| {
        let id = h.accuse(&h.buyer, &honest.claim(position)).unwrap();
        h.show(id, honest.slice.opening(position).unwrap()).unwrap();
        id
    });
    assert_eq!(ids.map(left), [TURN, 2 * TURN, 3 * TURN]);
    let first = ids[0];
    h.point(first, 1, 4).unwrap();
    assert_eq!(left(first), 3 * TURN);
    let row = row_behind(&mut honest.slice, 0, 1, 4);
    h.show(first, &row).unwrap();
    assert_eq!(left(first), 3 * TURN);

    // Disputes that are over do not count.
    h.wait(3 * TURN + 1);
    for id in ids {
        assert_eq!(h.late(id), Ok(None));
    }
    let next = h.accuse(&h.buyer, &honest.claim(3)).unwrap();
    assert_eq!(left(next), TURN);
}

#[test]
fn a_device_remembers_how_long_its_disputes_can_take() {
    let h = Harness::new();
    let session = h.start(100);
    let honest = Worker::new(&h, session, 1, (0, 2), 4, None);
    let until = || h.device(&honest.signer).bound_until - h.now();
    let begin = |position| {
        let id = h.accuse(&h.buyer, &honest.claim(position)).unwrap();
        h.show(id, honest.slice.opening(position).unwrap()).unwrap();
        id
    };
    let [first, second, third] = [0, 1, 2].map(begin);
    assert_eq!(until(), 6 * TURN);
    h.wait(TURN);
    begin(3);
    assert_eq!(until(), 8 * TURN);

    // The third one goes on, but it can only last until just before the fourth.
    h.wait(TURN + 1);
    assert_eq!([first, second].map(|id| h.late(id)), [Ok(None), Ok(None)]);
    h.point(third, 0, 7).unwrap();
    assert_eq!(until(), 7 * TURN - 1);
}

/// A device accuses itself, so that the dispute that matters takes long. Its own disputes are over
/// when it shows something at the last moment. Its accuser has as much time again.
#[test]
fn nobody_can_wait_until_the_other_one_stops_looking() {
    let h = Harness::new();
    let session = h.start(100);
    let mut worker = Worker::new(&h, session, 1, (0, 2), 4, None);
    let friend = h.person();
    let own = [0, 1, 2].map(|position| {
        let id = h.accuse(&friend, &worker.claim(position)).unwrap();
        h.show(id, worker.slice.opening(position).unwrap()).unwrap();
        id
    });
    let dispute = h.accuse(&h.person(), &worker.claim(3)).unwrap();
    let left = || h.swarm.dispute(&dispute).deadline - h.now();
    assert_eq!(left(), 4 * TURN);
    h.wait(4 * TURN);
    assert_eq!(own.map(|id| h.late(id)), [Ok(None), Ok(None), Ok(None)]);
    h.show(dispute, worker.slice.opening(3).unwrap()).unwrap();
    assert_eq!(left(), 4 * TURN);
    h.wait(4 * TURN);
    h.point(dispute, 1, 4).unwrap();
    h.show(dispute, &row_behind(&mut worker.slice, 3, 1, 4))
        .unwrap();
    assert_eq!(left(), 4 * TURN);
}

#[test]
fn several_people_can_accuse_at_once() {
    let h = Harness::new();
    let session = h.start(100);
    let silent = Worker::new(&h, session, 1, (0, 2), 4, None);
    h.stake(&[(&silent.signer, 400)]);
    let accusers = [h.person(), h.person(), h.person()];
    let [first, second, third] = [0, 1, 2].map(|n| {
        let id = h.accuse(&accusers[n], &silent.claim(n as u32)).unwrap();
        h.wait(1);
        id
    });
    assert_eq!(h.device(&silent.signer).disputes, 3);

    // The first missed deadline decides. The others get their bonds back without waiting.
    h.wait(TURN - 2);
    assert_eq!(h.late(third), refused(Error::TooEarly));
    assert!(h.late(first).unwrap().is_some());
    assert_eq!(h.late(third), Ok(None));
    assert_eq!(h.late(second), Ok(None));
    assert_eq!(accusers.map(|a| h.token.balance(&a)), [PURSE; 3]);
    let again = h.accuse(&h.buyer, &silent.claim(1));
    assert_eq!(again, refused(Error::Caught));
}

#[test]
fn nothing_leaves_while_a_dispute_is_open() {
    let h = Harness::new();
    let session = h.start(100);
    let worker = Worker::new(&h, session, 1, (0, 2), 4, None);
    h.stake(&[(&worker.signer, 400)]);
    h.leave(&worker.signer, 0, &h.person()).unwrap();
    h.wait(WINDOW - 1);
    let dispute = h.accuse(&h.buyer, &worker.claim(1)).unwrap();
    h.wait(1);
    assert_eq!(h.take(&worker.signer), refused(Error::Bound));
    h.show(dispute, worker.slice.opening(1).unwrap()).unwrap();

    // A device that missed a deadline does not get away because nobody has noticed yet.
    h.wait(5 * TURN);
    assert!(h.device(&worker.signer).bound_until < h.now());
    assert_eq!(h.take(&worker.signer), refused(Error::Bound));
    h.late(dispute).unwrap();
    assert_eq!(h.take(&worker.signer), Ok(400));
    let left = h.device(&worker.signer).funds;
    assert_eq!(left, WON, "it did not ask for that");
}

#[test]
fn what_was_shown_stays_until_the_dispute_must_be_over() {
    let h = Harness::new();
    let session = h.start(100);
    let mut honest = Worker::new(&h, session, 1, (0, 2), 4, None);
    let dispute = h.accuse(&h.person(), &honest.claim(2)).unwrap();
    let ledgers = |part| {
        let temporary = || h.env.storage().temporary();
        let ttl = || temporary().get_ttl(&Key::Shown(dispute, part));
        h.env.as_contract(&h.swarm.address, ttl)
    };
    h.show(dispute, honest.slice.opening(2).unwrap()).unwrap();
    assert_eq!(ledgers(0), 2 * TURN);

    // Others make this one longer.
    for position in 0..3 {
        h.accuse(&h.person(), &honest.claim(position)).unwrap();
    }
    h.point(dispute, 1, 4).unwrap();
    assert_eq!(ledgers(0), 8 * TURN);
    h.wait(4 * TURN);
    h.show(dispute, &row_behind(&mut honest.slice, 2, 1, 4))
        .unwrap();
    assert_eq!([ledgers(0), ledgers(1)], [8 * TURN; 2]);
    h.wait(8 * TURN);
    assert_eq!(h.shown(dispute).len(), 2);
    h.wait(1);
    assert_eq!(h.shown(dispute).len(), 0, "the ledger forgets it");
    assert_eq!(h.late(dispute), Ok(None));
}
