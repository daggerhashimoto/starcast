//! What the longest calls cost, measured with the contract as the network runs it. Build it first:
//!
//! ```sh
//! stellar contract build --package starcast-swarm
//! cargo test -p starcast-swarm costs:: -- --ignored --nocapture
//! ```

use super::big::{Proof, Scene, BIG};
use super::measure::{measure, signers};
use super::tiny::{model, Worker, LAYERS};
use super::{made_up, outcome, Harness, TURN, WINDOW};
use crate::limits::{proof_sizes, CASE_MAX, DEVICES_MAX, POSITIONS_MAX, SLICES_MAX};
use crate::storage::{set, Key};
use crate::{Answer, Share};
use soroban_sdk::{Address, Vec};
use std::borrow::ToOwned;
use std::vec::Vec as List;
use whole_ai::judge::Hash;
use whole_ai::Config;
use whole_ai_engine::Device as Signer;

/// The contract as `stellar contract build` made it. It lies next to this test.
fn built() -> Harness {
    let test = std::env::current_exe().unwrap();
    let target = test.ancestors().nth(3).unwrap();
    let path = target.join("wasm32v1-none/release/starcast_swarm.wasm");
    let code = std::fs::read(&path).unwrap_or_else(|_| panic!("{path:?} is missing"));
    Harness::wasm(&code)
}

/// A question about a made-up model, and the only text that answers it.
struct Asked<'a> {
    h: &'a Harness,
    id: u64,
    c: Config,
    prompt: List<u32>,
    tokens: List<u32>,
}

impl<'a> Asked<'a> {
    fn new(h: &'a Harness, c: Config, positions: u32) -> Self {
        let half = positions as usize / 2;
        let prompt = std::vec![5; half];
        let tokens = std::vec![6; positions as usize + 1 - half];
        let model = h.hash(made_up::model_id(&c));
        let words = tokens.len() as u32;
        let ask = (
            Vec::from_slice(&h.env, &prompt),
            words,
            7u32,
            2_000i128,
            1_000i128,
        );
        let (who, none) = (h.person(), &None);
        let id = h
            .swarm
            .ask(&who, &model, &ask.0, &ask.1, &ask.2, &ask.3, &ask.4, none);
        measure(h, &std::format!("ask, {half} tokens"), ask);
        Self {
            h,
            id,
            c,
            prompt,
            tokens,
        }
    }

    /// Brings the answer. `slices` are the devices and where each one ends.
    fn answer(&self, slices: &[(&Signer, u32)], note: &str) {
        let stakes = slices.iter().map(|(signer, _)| (*signer, 2_000));
        self.h.stake(&stakes.collect::<List<_>>());
        let (prompt, tokens) = (&self.prompt, &self.tokens);
        let draft = made_up::draft(self.h, self.id, &self.c, prompt, tokens, slices).bytes();
        self.h.answer(self.id, &draft).unwrap();
        let (count, positions) = (slices.len(), prompt.len() + tokens.len() - 1);
        let call = std::format!("answer, {count} slices, {positions} positions{note}");
        measure(self.h, &call, self.h.bytes(&draft));
    }
}

#[test]
#[ignore = "needs the contract from `stellar contract build`"]
fn every_proof_about_a_big_model_fits() {
    let h = built();
    let session = h.start(1_000);
    let last = BIG.positions - 1;
    let layers = BIG.layers;
    // Two of them grow with the position. For the others, the longest case is about the first
    // position of a statement about all of them.
    type Kind = (&'static str, u32, fn(&mut Scene) -> Proof);
    let kinds: [Kind; 9] = [
        ("query", 0, Scene::query),
        ("score", last, Scene::score),
        ("mixed value", last, Scene::mixed),
        ("state after attention", 0, Scene::middle),
        ("gate", 0, Scene::gate),
        ("state after a layer", 0, Scene::out),
        ("chain", 1, Scene::chain),
        ("next token", 0, Scene::next),
        ("word", 0, Scene::word),
    ];
    for (number, (kind, position, prove)) in kinds.into_iter().enumerate() {
        let mut scene = Scene::new(&BIG, number as u8, (0, layers), position);
        let proof = prove(&mut scene);
        if let Some(size) = proof_sizes(&BIG, layers, position).get(number) {
            assert_eq!(proof.1.len() as u32, *size, "{kind}");
        }
        h.stake(&[(&scene.signer(), 1_000)]);
        let case = scene.case(&h, session, last - position, &proof);
        assert_eq!(h.prove(&case).unwrap().burned, 500, "{kind}");
        let rest = measure(&h, &std::format!("prove, {kind}"), h.bytes(&case));
        assert!(
            CASE_MAX + rest <= 132_096,
            "the longest case leaves room for the rest"
        );
    }
}

/// Asks about a model, and stores the longest answer there can be. The last device behind it is
/// `signer`.
fn long_answer(h: &Harness, model: Hash, signer: &Signer) -> u64 {
    let id = h.ask_model(model);
    let others = signers(100, SLICES_MAX - 1);
    let shares = others.iter().chain([signer]).map(|signer| Share {
        device: h.key(signer),
        layers: 1,
        final_from: h.now() + WINDOW,
    });
    let answer = Answer {
        tokens: Vec::from_slice(&h.env, &[5; POSITIONS_MAX as usize]),
        shares: Vec::from_iter(&h.env, shares),
        posted: h.now(),
        paid: false,
        told: false,
    };
    let store = || set(&h.env, &Key::Answer(id), &answer);
    h.env.as_contract(&h.swarm.address, store);
    id
}

#[test]
#[ignore = "needs the contract from `stellar contract build`"]
fn every_step_of_a_dispute_fits() {
    let deep = Config { layers: 63, ..BIG };
    let wide = Config { d: 16_000, ..BIG };
    for (name, c, later) in [
        ("big", BIG, 1023),
        ("deepest", deep, 0),
        ("widest", wide, 0),
    ] {
        let (h, mut scene) = (built(), Scene::new(&c, 1, (0, c.layers), 0));
        h.stake(&[(&scene.signer(), 1_000)]);
        let row = scene.shown_state();
        // Every step also moves back the ledger at which an answer is final.
        let question = long_answer(&h, scene.model_id(), &scene.signer());
        let claim = scene.claim(&h, question, later);
        let measure = |step, bytes: &[u8]| {
            measure(&h, &std::format!("{step}, {name} model"), h.bytes(bytes));
        };
        let dispute = h.accuse(&h.buyer, &claim).unwrap();
        measure("accuse", &claim);
        h.show(dispute, &scene.opening()).unwrap();
        measure("show the lists", &scene.opening());
        h.point(dispute, c.layers - 1, c.place(whole_ai::Entry::Out))
            .unwrap();
        measure("point", &[]);
        h.show(dispute, &row).unwrap();
        measure("show a row", &row);
        h.wait(TURN + 1);
        h.late(dispute).unwrap();
        measure("late, gave up", &[]);
        let dispute = h.accuse(&h.buyer, &claim).unwrap();
        h.wait(TURN + 1);
        assert!(h.late(dispute).unwrap().is_some());
        measure("late, silent", &[]);
    }
}

#[test]
#[ignore = "needs the contract from `stellar contract build`"]
fn long_answers_and_lists_fit() {
    let many = Config {
        d: 64,
        layers: 128,
        heads: 4,
        groups: 1,
        head: 16,
        ff: 128,
        ms: 1 << 18,
        ..BIG
    };
    let (devices, others) = (signers(100, DEVICES_MAX), signers(1, 16));
    let split = |ends: &[u32]| -> List<_> { devices.iter().zip(ends.iter().copied()).collect() };
    let everyone = split(&core::array::from_fn::<_, 32, _>(|n| 4 * n as u32 + 4));
    assert_eq!(everyone.len() as u32, SLICES_MAX);
    let h = built();
    for (positions, ends) in [
        (120, &[5, 10, 15, 20, 24][..]),
        (440, &[5, 10, 15, 20, 24]),
        (POSITIONS_MAX, &[12, 24]),
    ] {
        Asked::new(&h, BIG, positions).answer(&split(ends), "");
    }
    let asked = Asked::new(&h, many, 56);
    asked.answer(&everyone, "");
    h.wait(WINDOW);
    assert_eq!(h.settle(asked.id, false), Ok(false));
    measure(&h, "settle, 32 devices", ());

    let session = h.start(10_000);
    let amounts = |amount| -> List<_> { devices.iter().map(|d| (d, amount)).collect() };
    for (number, total) in [(1, 10), (2, 20)] {
        assert_eq!(h.pay(session, number, &amounts(total)), Ok(640));
        let call = std::format!("pay, 64 devices, list {number}");
        measure(&h, &call, h.list(&amounts(total)));
    }
    h.stake(&amounts(1));
    measure(&h, "stake, 64 devices", h.list(&amounts(1)));

    // The first of these answers is final when all its devices are caught. The others fall.
    let [last, better, over] = [(); 3].map(|()| Asked::new(&h, many, 56));
    last.answer(&everyone, "");
    h.wait(WINDOW);
    better.answer(&everyone, "");
    over.answer(&everyone, "");
    h.swarm.stop(&over.id);
    devices.iter().for_each(|device| h.silence(device));
    assert_eq!(h.settle(last.id, false), Ok(false));
    measure(&h, "settle, 32 caught devices", ());
    assert_eq!(h.pay(session, 3, &amounts(30)), Ok(640));
    measure(&h, "pay, 64 caught devices", h.list(&amounts(30)));
    // The transaction also names the devices behind the answer that fell. So this one has less room.
    let stand_ins: List<_> = others.iter().zip((1..=16).map(|n| 8 * n)).collect();
    better.answer(&stand_ins, " again");
    h.wait(WINDOW);
    assert_eq!(h.refund(over.id), Ok(1_000));
    measure(&h, "refund, 32 caught devices", ());
}

#[test]
#[ignore = "needs the contract from `stellar contract build`"]
fn the_tiny_model_and_short_calls() {
    let h = built();
    h.wait(17_281);
    h.start(1);
    measure(&h, "start, the first call of a day", (&h.buyer,));
    let session = h.start(1_000);
    measure(&h, "start", (&h.buyer,));
    let c = model().config;
    let mut honest = Worker::new(&h, session, 1, (0, LAYERS), 12, None);
    h.stake(&[(&honest.signer, 100)]);
    let mut names = List::new();
    for place in 0..c.entries() {
        let entry = c.entry(place).unwrap();
        let name = std::format!("{entry:?}")
            .split('(')
            .next()
            .unwrap()
            .to_owned();
        if !names.contains(&name) {
            let case = honest.ask_about(11, (LAYERS - 1, place, 0));
            h.check(&case).unwrap();
            measure(
                &h,
                &std::format!("check, tiny model, {name}"),
                h.bytes(&case),
            );
            names.push(name);
        }
    }
    let claim = honest.claim(0);
    let dispute = h.accuse(&h.buyer, &claim).unwrap();
    measure(&h, "accuse, tiny model", h.bytes(&claim));
    let lists = honest.slice.opening(0).unwrap().to_vec();
    h.show(dispute, &lists).unwrap();
    measure(&h, "show, tiny model", h.bytes(&lists));

    let post = (h.hash([1; 32]), h.bytes(&[7; 256]));
    let posts = Vec::from_iter(&h.env, (0..32).map(|_| post.clone()));
    outcome(h.swarm.try_say(&h.hash([1; 32]), &posts)).unwrap();
    measure(&h, "say, 32 posts of 256 bytes", posts);
    let to: Address = h.person();
    h.leave(&h.purse, 0, &to).unwrap_err();
    h.stake(&[(&h.purse, 5)]);
    h.leave(&h.purse, 0, &to).unwrap();
    measure(&h, "leave", (&to,));
    h.wait(WINDOW);
    h.take(&h.purse).unwrap();
    measure(&h, "take", ());
    h.swarm.stop(&session);
    measure(&h, "stop", ());
    h.wait(WINDOW);
    h.refund(session).unwrap();
    measure(&h, "refund", ());
}
