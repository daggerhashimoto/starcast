//! More than a thousand random calls. After every one all money still adds up, and nobody has lost
//! any that the rules do not let them lose.

use super::court::catch;
use super::disputes::wanted;
use super::made_up;
use super::tiny::{random, Worker};
use super::{outcome, Books, Harness, Outcome, BOND, WINDOW, WON};
use crate::{questions, Dispute, Step};
use soroban_sdk::{Address, Vec};
use std::collections::BTreeMap;
use std::vec::Vec as List;
use whole_ai::Config;
use whole_ai_engine::Cheat;

const RUNS: u64 = 16;
/// After more calls than this, nobody can be accused any more, because the statements have expired.
const CALLS: u32 = 100;
const LIARS: usize = 3;
const WORKERS: usize = 8;

/// Every call, named as often as it should be tried.
const KINDS: [&str; 42] = [
    "stake", "stake", "stake", "start", "add", "pay", "pay", "stop", "stop", "refund", "refund",
    "refund", "refund", "leave", "leave", "take", "take", "take", "take", "take", "take", "take",
    "accuse", "accuse", "show", "show", "show", "point", "point", "point", "late", "late", "late",
    "prove", "ask", "ask", "answer", "answer", "answer", "settle", "settle", "settle",
];

/// A model for the questions, of which the contract sees only hashes.
const SMALL: Config = Config {
    d: 8,
    layers: 4,
    heads: 1,
    groups: 1,
    head: 2,
    ff: 8,
    vocab: 100,
    positions: 8,
    ms: 1 << 20,
};

struct World {
    h: Harness,
    people: List<Address>,
    /// The first ones got a number wrong. All of them worked for the first session.
    workers: List<Worker>,
    /// The proofs against the first ones.
    cases: List<List<u8>>,
    /// The worker that each dispute is about.
    accused: BTreeMap<u64, usize>,
    sessions: List<u64>,
    questions: List<u64>,
    burned: i128,
}

impl World {
    fn new() -> Self {
        let h = Harness::new();
        let people: List<Address> = (0..4).map(|_| h.person()).collect();
        let session = h.swarm.start(&people[0], &h.key(&h.purse), &5_000);
        let worker = |number: usize| {
            let cheat = Cheat::Skip { from: 1, layer: 1 };
            let cheat = (number < LIARS).then_some(cheat);
            Worker::new(&h, session, number as u8 + 1, (0, 2), 3, cheat)
        };
        let mut workers: List<Worker> = (0..WORKERS).map(worker).collect();
        workers
            .iter()
            .for_each(|worker| h.stake(&[(&worker.signer, 300)]));
        let cases = workers[..LIARS].iter_mut().map(|w| catch(w).0).collect();
        Self {
            h,
            people,
            workers,
            cases,
            accused: BTreeMap::new(),
            sessions: std::vec![session],
            questions: List::new(),
            burned: 0,
        }
    }

    fn is_caught(&self, worker: usize) -> bool {
        self.h.device(&self.workers[worker].signer).caught
    }

    /// What a session has paid the devices that are caught by now.
    fn paid_to_caught(&self, session: u64) -> i128 {
        let caught = (0..WORKERS).filter(|worker| self.is_caught(*worker));
        let keys = caught.map(|worker| self.h.key(&self.workers[worker].signer));
        keys.map(|key| self.h.swarm.paid(&session, &key)).sum()
    }

    /// Makes a call with random arguments. Returns what it has to burn by the rules.
    fn call(
        &mut self,
        kind: &str,
        open: &BTreeMap<u64, Dispute>,
        dice: &mut impl FnMut(u32) -> u32,
    ) -> Outcome<i128> {
        let person = self.people[dice(4) as usize].clone();
        let (who, other) = (dice(WORKERS as u32) as usize, dice(WORKERS as u32) as usize);
        let amount = i128::from(dice(300));
        // One more than there are, so that some do not exist.
        let mut one_of = |ids: &[u64]| ids.get(dice(ids.len() as u32 + 1) as usize).copied();
        let session = one_of(&self.sessions).unwrap_or(1);
        let question = one_of(&self.questions).unwrap_or(session);
        let either = [session, question][dice(2) as usize];
        // One that waits for this call, if there is any.
        let waiting = open.iter().filter(|(_, dispute)| match kind {
            "show" => dispute.waits_for_device(),
            "point" => dispute.step == Step::Point,
            _ => true,
        });
        let waiting: List<_> = waiting.map(|(id, _)| *id).collect();
        let dispute = waiting.get(dice(waiting.len().max(1) as u32) as usize);
        let dispute = dispute.copied().unwrap_or(1);

        let h = &self.h;
        let (signer, other) = (&self.workers[who].signer, &self.workers[other].signer);
        let done = match kind {
            "stake" => outcome(h.swarm.try_stake(&person, &h.list(&[(signer, amount)]))),
            "start" => {
                let start = h.swarm.try_start(&person, &h.key(&h.purse), &amount);
                self.sessions.push(outcome(start)?);
                Ok(())
            }
            "add" => outcome(h.swarm.try_add(&session, &person, &amount)),
            "pay" => {
                let mut total = || i128::from(dice(900)) - 100;
                let list = [(signer, total()), (other, total())];
                let before = self.paid_to_caught(session);
                h.pay(session, dice(9).into(), &list)?;
                return Ok(self.paid_to_caught(session) - before);
            }
            "stop" => outcome(h.swarm.try_stop(&either)),
            "refund" => h.refund(either).map(drop),
            "leave" => h.leave(signer, h.device(signer).leaves, &person),
            "take" => h.take(signer).map(drop),
            "accuse" => {
                let claim = self.workers[who].claim(dice(3));
                self.accused.insert(h.accuse(&person, &claim)?, who);
                Ok(())
            }
            "show" => {
                let state = outcome(h.swarm.try_dispute(&dispute))?;
                let who = self.accused[&dispute];
                let wanted = wanted(&mut self.workers[who], &state);
                h.show(dispute, &wanted)
            }
            "point" => h.point(dispute, dice(2), dice(23)),
            "late" => {
                let loss = h.late(dispute)?;
                let gave_up = !self.is_caught(self.accused[&dispute]);
                return Ok(match loss {
                    Some(loss) => loss.burned,
                    None if gave_up => BOND - WON,
                    None => 0,
                });
            }
            "prove" => {
                let loss = h.prove_for(other, &self.cases[who % LIARS])?;
                return Ok(loss.burned);
            }
            "ask" => {
                let (model, prompt) = (h.hash(made_up::model_id(&SMALL)), [1, 2]);
                let prompt = Vec::from_slice(&h.env, &prompt);
                // Some of them offer more than half of the stake.
                let (stake, reward) = (100, dice(60).into());
                let ask = h
                    .swarm
                    .try_ask(&person, &model, &prompt, &1, &99, &stake, &reward, &None);
                self.questions.push(outcome(ask)?);
                Ok(())
            }
            "answer" => {
                let slices = [(signer, 1 + dice(3)), (other, 4)];
                let draft = made_up::draft(h, question, &SMALL, &[1, 2], &[7], &slices);
                h.answer(question, &draft.bytes())
            }
            "settle" => {
                let before = self.paid_to_caught(question);
                h.settle(question, false)?;
                return Ok(self.paid_to_caught(question) - before);
            }
            _ => unreachable!(),
        };
        done.map(|()| 0)
    }

    /// While an answer can still be paid, its reward is there. While a part of it can still bring it
    /// down, the device behind that part has a stake in the contract for this answer alone. Returns
    /// how many such parts there are.
    fn expect_stakes(&self) -> usize {
        let h = &self.h;
        let must_be_paid = |id: &&u64| {
            let look = || questions::must_be_paid(&h.env, **id);
            h.env.as_contract(&h.swarm.address, look)
        };
        let mut open = List::new();
        for id in self.questions.iter().filter(must_be_paid) {
            let (question, answer) = (h.swarm.question(id), h.swarm.answer_to(id).unwrap());
            assert!(h.swarm.session(id).left >= question.reward);
            let shares = answer.shares.iter();
            let shares = shares.filter(|share| h.now() < share.final_from);
            open.extend(shares.map(|share| (share.device.to_array(), question.stake)));
        }
        let mut needed = BTreeMap::new();
        for (device, stake) in &open {
            *needed.entry(*device).or_insert(0) += stake;
        }
        for (device, stakes) in needed {
            let device = h.swarm.device(&h.hash(device));
            assert!(device.funds >= device.behind && device.behind >= stakes);
        }
        open.len()
    }

    /// What everybody has, and what was burned.
    fn all_tokens(&self, books: &Books) -> i128 {
        let balances = self
            .people
            .iter()
            .map(|person| self.h.token.balance(person));
        balances.sum::<i128>() + books.sum() + self.burned
    }
}

/// Whether anybody has less than before.
fn fell<K: Ord>(before: &BTreeMap<K, i128>, after: &BTreeMap<K, i128>) -> bool {
    before.iter().any(|(who, amount)| after[who] < *amount)
}

#[test]
fn money_adds_up_whatever_happens() {
    let mut done = KINDS
        .map(|kind| (kind, 0))
        .into_iter()
        .collect::<BTreeMap<_, _>>();
    let mut open_parts = 0;
    for run in 1..=RUNS {
        let (mut world, mut dice) = (World::new(), random(run));
        let mut before = world.h.count_money();
        let all = world.all_tokens(&before);
        for _ in 0..CALLS {
            let kind = KINDS[dice(KINDS.len() as u32) as usize];
            let burned = world.call(kind, &before.disputes, &mut dice);
            world.burned += burned.unwrap_or(0);
            let after = world.h.count_money();
            assert_eq!(world.all_tokens(&after), all, "{kind}");
            open_parts += world.expect_stakes();
            if fell(&before.funds, &after.funds) {
                assert!(
                    ["take", "prove", "late"].contains(&kind),
                    "{kind} took funds"
                );
            }
            if fell(&before.deposits, &after.deposits) {
                assert!(
                    ["pay", "refund", "settle"].contains(&kind),
                    "{kind} took a deposit"
                );
            }
            *done.get_mut(kind).unwrap() += u32::from(burned.is_ok());
            before = after;
            // Time creeps, so that disputes can go on, and sometimes jumps past a window.
            world.h.wait(if dice(25) == 0 {
                dice(2 * WINDOW)
            } else {
                dice(2)
            });
        }
    }
    // Without this, the test could pass because nothing ever happened.
    assert!(done.values().all(|times| *times >= 5), "{done:?}");
    assert!(open_parts >= 100, "{open_parts}");
}
