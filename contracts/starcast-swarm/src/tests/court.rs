//! Any wrong number costs a device everything, and no honest device can be convicted.

use super::tiny::{honest, model, random, slice, story, Worker, LAYERS};
use super::{outcome, refused, Harness, Outcome, Refusal, PURSE, WINDOW};
use crate::events::{Caught, Checked};
use crate::{Error, Finding, Loss};
use soroban_sdk::testutils::{Address as _, Events};
use soroban_sdk::{Address, Bytes};
use std::vec::Vec;
use whole_ai::judge::{entry_hash, Fault, Hash, Sha256};
use whole_ai::layout::{next_token, Work};
use whole_ai::{Config, Entry, Verdict};
use whole_ai_engine::{Cheat, Device as Signer, Difference, Hasher, Input, Slice, Statement};

impl Harness {
    pub fn bytes(&self, bytes: &[u8]) -> Bytes {
        Bytes::from_slice(&self.env, bytes)
    }

    pub fn prove(&self, case: &[u8]) -> Outcome<Loss> {
        self.prove_for(&self.finder, case)
    }

    pub fn prove_for(&self, finder: &Signer, case: &[u8]) -> Outcome<Loss> {
        let finder = self.key(finder);
        outcome(self.swarm.try_prove(&finder, &self.bytes(case)))
    }

    pub fn check(&self, case: &[u8]) -> Outcome<Finding> {
        outcome(self.swarm.try_check(&self.bytes(case)))
    }
}

/// Numbers in the row behind an entry.
pub fn numbers(c: &Config, entry: Entry, position: u32) -> u32 {
    let is_wide = matches!(entry, Entry::Scores(_) | Entry::Middle | Entry::Out);
    c.row_bytes(entry, position) / if is_wide { 4 } else { 2 }
}

/// Runs a device's slice once more, honestly, and returns the case against its first mistake.
pub fn catch(liar: &mut Worker) -> (Vec<u8>, Verdict) {
    let mut checker = honest(liar.layers, &liar.text, liar.asked);
    let wrong = (0..=liar.statement.t)
        .find(|&t| liar.slice.opening(t) != checker.opening(t))
        .expect("a lie leaves a trace");
    let opening = liar.slice.opening(wrong).unwrap().to_vec();
    let shown = match checker.difference(wrong, &opening).unwrap() {
        Difference::Entry { layer, place } => liar.slice.shown(wrong, layer, place),
        Difference::Word => liar.slice.shown_word(wrong),
        _ => None,
    };
    let works = liar.works(wrong);
    checker
        .accuse(&liar.statement, wrong, &works, &opening, shown.as_deref())
        .unwrap()
}

/// A device that is honest until its last position, where it signs one made-up hash.
pub struct Forger {
    pub slice: Slice,
    lo: u32,
    hi: u32,
}

impl Forger {
    pub fn new(lo: u32, hi: u32) -> Self {
        let slice = honest((lo, hi), &story(9), 0);
        Self { slice, lo, hi }
    }

    fn last(&self) -> u32 {
        self.slice.len() as u32 - 1
    }

    /// Puts a hash at a place of the last opening, signs that, and returns the case against it.
    pub fn forge(
        &mut self,
        h: &Harness,
        session: u64,
        (place, hash): (usize, Hash),
        shown: Option<&[u8]>,
    ) -> (Vec<u8>, Verdict) {
        let last = self.last();
        let c = self.slice.model().config;
        let mut opening = self.slice.opening(last).unwrap().to_vec();
        opening[32 * place..][..32].copy_from_slice(&hash);
        let lists = opening[96..].chunks_exact(32 * c.entries() as usize);
        let layers: Vec<Hash> = lists.map(|list| Hasher.hash(&[list])).collect();
        let (signer, place) = (Signer::new(&[4; 32]), h.place(session));
        let key = signer.key();
        let body = Hasher.hash(&[&key, &opening[64..96], layers.as_flattened()]);
        let work = Hasher.hash(&[&opening[..64], &body]);
        let before = self.slice.chain(last, &key).unwrap();
        let message = Work {
            network: &place.network,
            contract: &place.contract,
            session,
            model: &self.slice.model().id,
            lo: self.lo,
            hi: self.hi,
            t: last,
            until: 9_999,
            chain: &Hasher.hash(&[&before, &work]),
        };
        let statement = Statement {
            session: place,
            t: last,
            until: 9_999,
            device: key,
            signature: signer.sign(&message.message()),
        };
        self.slice
            .accuse(&statement, last, &[work], &opening, shown)
            .unwrap()
    }
}

#[test]
fn one_wrong_number_costs_everything() {
    let h = Harness::new();
    let (c, mut dice) = (model().config, random(1));
    let session = h.start(1_000);
    let kinds = [
        Entry::Keys(1),
        Entry::Values(3, 0),
        Entry::Queries,
        Entry::Scores(5),
        Entry::Mixed,
        Entry::Middle,
        Entry::Gate,
        Entry::Up,
        Entry::Out,
    ];
    let slices = [(0, 2), (2, 4), (3, 5)];
    let mut seed = 0;
    for (entry, (lo, hi)) in kinds.into_iter().flat_map(|e| slices.map(|s| (e, s))) {
        let (from, layer) = (dice(12), lo + dice(hi - lo));
        let index = dice(numbers(&c, entry, from));
        let cheat = Cheat::Nudge {
            from,
            layer,
            entry,
            index,
        };
        seed += 1;
        let mut liar = Worker::new(&h, session, seed, (lo, hi), 12, Some(cheat));
        h.stake(&[(&liar.signer, 1_003)]);
        let (case, verdict) = catch(&mut liar);
        let shares = || (h.device(&h.finder).funds, h.swarm.session(&session).left);
        let before = shares();

        h.env.set_auths(&[]);
        let loss = Loss {
            burned: 503,
            finder: 250,
            buyer: 250,
        };
        assert_eq!(h.prove(&case), Ok(loss.clone()), "{entry:?}");
        let finding = Finding {
            session,
            device: h.key(&liar.signer),
            position: from,
            kind: 2,
            layer,
            place: c.place(entry),
            index,
            said: verdict.said,
            right: verdict.right,
            guilty: true,
        };
        assert_eq!((finding.said - finding.right).abs(), 1);
        let caught = Caught {
            session,
            device: finding.device.clone(),
            by: Some(h.key(&h.finder)),
            loss,
            finding: Some(finding),
        };
        assert_eq!(h.events(), [h.event(&caught)]);
        assert_eq!(shares(), (before.0 + 250, before.1 + 250));
        let device = h.device(&liar.signer);
        assert_eq!((device.funds, device.caught), (0, true));
        h.env.mock_all_auths();
    }
}

#[test]
fn made_up_hashes_cost_everything() {
    let h = Harness::new();
    let c = model().config;
    let hash = |bytes: &[u8]| Hasher.hash(&[bytes]);
    let mut cases = Vec::new();
    let mut add = |mut forger: Forger, forged, shown: Option<&[u8]>, fault| {
        let session = h.start(10 + cases.len() as i128);
        let (case, verdict) = forger.forge(&h, session, forged, shown);
        assert_eq!(verdict.fault, fault);
        cases.push((session, case, fault));
    };

    add(Forger::new(2, 5), (2, [0; 32]), None, Fault::Link);
    add(Forger::new(0, 2), (1, [0; 32]), None, Fault::Link);
    add(Forger::new(2, 5), (1, [1; 32]), None, Fault::Link);
    let no_token = next_token(Some(c.vocab));
    add(Forger::new(2, 5), (1, no_token), None, Fault::Link);

    let mut word = Forger::new(0, 2).slice.shown_word(8).unwrap();
    word[4 * 63] ^= 1;
    let fault = Fault::Word { index: 63 };
    add(Forger::new(0, 2), (2, hash(&word)), Some(&word), fault);

    let better = Forger::new(2, 5).slice.next(8).unwrap();
    let worse = next_token(Some(better ^ 1));
    add(Forger::new(2, 5), (1, worse), None, Fault::Next { better });

    for place in [0, c.place(Entry::Values(2, 0))] {
        let entry = c.entry(place).unwrap();
        let honest = Forger::new(2, 5).slice.shown(8, 2, place).unwrap();
        let forgets = [&[0; 32][..], &honest[32..]].concat();
        let longer = [&honest[..], &[7, 7]].concat();
        let chain = Fault::Chain { layer: 2, place };
        let length = Fault::Number {
            layer: 2,
            place,
            index: 0,
        };
        for (row, fault) in [(forgets, chain), (longer, length)] {
            let hash = entry_hash(&Hasher, entry, &row).unwrap();
            let forged = (3 + place as usize, hash);
            add(Forger::new(2, 5), forged, Some(&row), fault);
        }
    }

    // All of them are signed with the same key, so each needs a contract that has not caught it.
    for (session, case, fault) in &cases {
        let finding = h.check(case).unwrap();
        assert!(finding.guilty, "{fault:?}");
        assert_eq!(finding.kind, u32::from(fault.to_bytes()[0]), "{fault:?}");
        assert_eq!(finding.session, *session);
    }
    let (_, last, _) = cases.last().unwrap();
    assert!(h.prove(last).is_ok());
}

#[test]
fn the_wrong_next_token_costs_everything() {
    let h = Harness::new();
    let session = h.start(10);
    let mut forger = Forger::new(3, 5);
    let better = forger.slice.next(8).unwrap();
    let named = better ^ 1;
    let (case, _) = forger.forge(&h, session, (1, next_token(Some(named))), None);
    h.stake(&[(&Signer::new(&[4; 32]), 8)]);
    let finding = h.check(&case).unwrap();
    assert_eq!(
        (finding.kind, finding.index, finding.position),
        (4, better, 8)
    );
    assert!(finding.right >= finding.said && finding.guilty);
    let loss = h.prove(&case).unwrap();
    assert_eq!((loss.burned, loss.finder, loss.buyer), (4, 2, 2));
}

#[test]
fn every_number_of_an_honest_device_is_confirmed() {
    let h = Harness::new();
    let (c, mut dice) = (model().config, random(2));
    // No session is needed for this, and no money moves.
    let mut honest = Worker::new(&h, 77, 1, (1, 4), 12, None);
    h.stake(&[(&honest.signer, 500)]);
    h.env.set_auths(&[]);
    for place in 0..c.entries() {
        let (position, layer) = (dice(12), 1 + dice(3));
        let index = dice(numbers(&c, c.entry(place).unwrap(), position));
        let case = honest.ask_about(position, (layer, place, index));
        let finding = h.check(&case).unwrap();
        let checked = Checked {
            session: 77,
            device: h.key(&honest.signer),
            finding: finding.clone(),
        };
        assert_eq!(
            h.env.events().all(),
            [h.event(&checked)],
            "nothing but this happened"
        );
        assert_eq!(
            (
                finding.position,
                finding.layer,
                finding.place,
                finding.index
            ),
            (position, layer, place, index)
        );
        assert!(!finding.guilty && finding.said == finding.right);
        assert_eq!(h.prove(&case), refused(Error::NoFault));
    }
    assert_eq!(h.device(&honest.signer).funds, 500);
}

#[test]
fn strange_input_does_not_make_an_honest_device_look_guilty() {
    let h = Harness::new();
    let (c, mut dice) = (model().config, random(3));
    let (d, count) = (c.d as usize, 4);
    let mut wild = random(4);
    let inputs = [
        std::vec![i32::MIN; d * count],
        std::vec![i32::MAX; d * count],
        std::vec![0; d * count],
        (0..d * count)
            .map(|i| [i32::MIN, i32::MAX, 1, -1][i % 4])
            .collect(),
        (0..d * count).map(|_| wild(u32::MAX) as i32).collect(),
    ];
    for (seed, input) in (1..).zip(inputs) {
        let mut slice = slice(2, LAYERS);
        slice.run(0, Input::Rows(&input), 0).unwrap();
        let mut honest = Worker::sign(&h, 1, seed, (2, LAYERS), slice, Vec::new());
        for place in 0..c.entries() {
            let (position, layer) = (dice(count as u32), 2 + dice(3));
            let index = dice(numbers(&c, c.entry(place).unwrap(), position));
            let case = honest.ask_about(position, (layer, place, index));
            let finding = h.check(&case).unwrap();
            assert!(!finding.guilty, "{finding:?}");
        }
    }
}

#[test]
fn no_bent_case_convicts_an_honest_device() {
    let h = Harness::new();
    let (c, mut dice) = (model().config, random(5));
    let session = h.start(1_000);
    let mut honest = Worker::new(&h, session, 1, (0, 5), 6, None);
    h.stake(&[(&honest.signer, 1_000)]);
    for round in 0..400 {
        let (position, layer, place) = (dice(6), dice(5), round % c.entries());
        let index = dice(numbers(&c, c.entry(place).unwrap(), position));
        let mut case = honest.ask_about(position, (layer, place, index));
        for _ in 0..=dice(3) {
            let at = dice(case.len() as u32) as usize;
            match dice(4) {
                0 => case[at] ^= 1 << dice(8),
                1 => case.truncate(at.max(1)),
                2 => case.insert(at, dice(256) as u8),
                _ => case[at] = case[dice(case.len() as u32) as usize],
            }
        }
        assert!(h.prove(&case).is_err());
        if let Ok(finding) = h.check(&case) {
            assert!(!finding.guilty, "{finding:?}");
        }
    }
    let device = h.device(&honest.signer);
    assert_eq!((device.funds, device.caught), (1_000, false));
}

fn cheater(h: &Harness, session: u64, seed: u8) -> Worker {
    let cheat = Cheat::Skip { from: 2, layer: 1 };
    Worker::new(h, session, seed, (0, 2), 5, Some(cheat))
}

#[test]
fn nobody_is_convicted_twice() {
    let h = Harness::new();
    let (one, two) = (h.start(50), h.start(100));
    let mut liar = cheater(&h, one, 1);
    let mut again = cheater(&h, two, 1);
    let bystander = Signer::new(&[2; 32]);
    h.stake(&[(&liar.signer, 400), (&bystander, 400)]);
    let cases = [catch(&mut liar).0, catch(&mut again).0];
    assert!(h.prove(&cases[0]).is_ok());
    for case in &cases {
        assert_eq!(h.prove(case), refused(Error::Caught));
        assert!(h.check(case).unwrap().guilty, "checking still works");
    }

    // Its key is worth nothing any more.
    assert_eq!(h.leave(&liar.signer, 0, &h.buyer), refused(Error::Caught));
    assert_eq!(h.take(&liar.signer), refused(Error::NotLeaving));
    let stake = h.list(&[(&bystander, 5), (&liar.signer, 5)]);
    let stake = h.swarm.try_stake(&h.buyer, &stake);
    assert_eq!(outcome(stake), refused(Error::Caught));
    assert_eq!(
        h.pay(two, 1, &[(&liar.signer, 60), (&bystander, 40)]),
        Ok(40)
    );
    assert_eq!(h.device(&bystander).funds, 440);

    // What it was owed goes back to the buyer.
    h.swarm.stop(&two);
    h.wait(WINDOW);
    assert_eq!(h.swarm.refund(&two), 60);
}

#[test]
fn funds_that_are_leaving_can_still_be_lost() {
    let h = Harness::new();
    let session = h.start(100);
    let mut liar = cheater(&h, session, 1);
    h.stake(&[(&liar.signer, 400)]);
    h.leave(&liar.signer, 0, &h.person()).unwrap();
    h.wait(WINDOW - 1);
    let case = catch(&mut liar).0;
    assert_eq!(h.prove(&case).unwrap().burned, 200);
    h.wait(1);
    assert_eq!(h.take(&liar.signer), refused(Error::NotLeaving));
}

#[test]
fn a_statement_counts_only_where_it_was_signed() {
    let (h, other) = (Harness::new(), Harness::new());
    let session = h.start(100);
    let mut liar = cheater(&h, session, 1);
    let case = catch(&mut liar).0;

    // The same session number, but on another network. Test contracts all have the same address.
    assert_eq!(other.start(100), session);
    let mut info = soroban_sdk::testutils::Ledger::get(&other.env.ledger());
    info.network_id = [9; 32];
    soroban_sdk::testutils::Ledger::set(&other.env.ledger(), info);
    assert_eq!(other.prove(&case), Err(Refusal::Network));

    // Another session number is another statement.
    let mut elsewhere = case.clone();
    elsewhere[..8].copy_from_slice(&h.start(50).to_le_bytes());
    assert_eq!(h.prove(&elsewhere), Err(Refusal::Network));

    let mut unknown = cheater(&h, 55, 1);
    let unknown = catch(&mut unknown).0;
    assert_eq!(h.prove(&unknown), refused(Error::Unknown));
    let question = h.ask_model([8; 32]);
    let mut mistaken = cheater(&h, question, 1);
    let mistaken = catch(&mut mistaken).0;
    assert_eq!(h.prove(&mistaken), refused(Error::OtherModel));
    assert!(h.prove(&case).is_ok());
}

#[test]
fn a_loss_is_split_to_the_last_unit() {
    let h = Harness::new();
    let session = h.start(100);
    for funds in 0..9 {
        let mut liar = cheater(&h, session, funds as u8 + 1);
        if funds > 0 {
            h.stake(&[(&liar.signer, funds)]);
        }
        let loss = h.prove(&catch(&mut liar).0).unwrap();
        assert_eq!((loss.finder, loss.buyer), (funds / 4, funds / 4));
        assert_eq!(loss.burned + loss.finder + loss.buyer, funds);
        assert!(loss.burned >= funds - funds / 2);
    }
}

#[test]
fn the_buyers_part_waits_in_the_session() {
    let h = Harness::new();
    let session = h.start(100);
    let mut liars = [1, 2].map(|seed| cheater(&h, session, seed));
    let honest = Signer::new(&[3; 32]);
    h.stake(&[(&liars[0].signer, 400), (&liars[1].signer, 80)]);
    h.prove(&catch(&mut liars[0]).0).unwrap();
    assert_eq!(h.swarm.session(&session).left, 200);
    assert_eq!(h.pay(session, 1, &[(&honest, 150)]), Ok(150));
    h.swarm.stop(&session);
    h.wait(WINDOW);
    assert_eq!(h.swarm.refund(&session), 50);

    // Somebody finds another fault after everything was paid back.
    h.prove(&catch(&mut liars[1]).0).unwrap();
    assert_eq!(h.swarm.refund(&session), 20);
    assert_eq!(h.token.balance(&h.buyer), PURSE - 100 + 70);
    assert_eq!(outcome(h.swarm.try_refund(&session)), refused(Error::Empty));
}

#[test]
fn a_finder_builds_a_stake_without_an_account() {
    let h = Harness::new();
    let session = h.start(100);
    let mut liar = cheater(&h, session, 1);
    h.stake(&[(&liar.signer, 400)]);
    let case = catch(&mut liar).0;
    h.env.set_auths(&[]);
    assert_eq!(h.device(&h.finder).funds, 0);
    h.prove(&case).unwrap();
    assert_eq!(h.device(&h.finder).funds, 100);
    let to = Address::generate(&h.env);
    h.leave(&h.finder, 0, &to).unwrap();
    h.wait(WINDOW);
    assert_eq!(h.take(&h.finder), Ok(100));
    assert_eq!(h.token.balance(&to), 100);
}

#[test]
fn nobody_gains_from_being_caught() {
    let h = Harness::new();
    let session = h.start(100);
    let mut liars = [1, 2].map(|seed| cheater(&h, session, seed));
    h.stake(&[(&liars[0].signer, 400), (&liars[1].signer, 400)]);
    let cases = [0, 1].map(|who: usize| catch(&mut liars[who]).0);
    let own = h.prove_for(&liars[0].signer, &cases[0]);
    assert_eq!(own, refused(Error::BadFinder));
    h.prove_for(&liars[1].signer, &cases[0]).unwrap();
    assert_eq!(
        h.device(&liars[1].signer).funds,
        500,
        "it was not caught yet"
    );
    let by_caught = h.prove_for(&liars[0].signer, &cases[1]);
    assert_eq!(by_caught, refused(Error::BadFinder));
    assert_eq!(h.prove(&cases[1]).unwrap().finder, 125);
}
