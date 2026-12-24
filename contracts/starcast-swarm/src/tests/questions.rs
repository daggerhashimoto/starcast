//! Devices answer questions with the real tiny model, for people and for other contracts.

use super::court::catch;
use super::hostile::network_said;
use super::made_up::{self, Draft};
use super::team::{work_out, Team};
use super::tiny::{model, story, Worker, LAYERS};
use super::{outcome, refused, Harness, Outcome, Refusal, PURSE, TURN, WINDOW};
use crate::events::{Answered, Asked, Paid, Settled, Stopped, Told};
use crate::{Error, Loss, Share, SwarmClient};
use soroban_sdk::auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation};
use soroban_sdk::testutils::{Address as _, Events};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, BytesN, Env, IntoVal, Vec,
};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::vec::Vec as List;
use whole_ai::{Config, Entry};
use whole_ai_engine::{Cheat, Device as Signer, Statement};

const REWARD: i128 = 1_003;
/// The least that a question with this reward can ask for.
const STAKE: i128 = 2 * REWARD;
/// A token that the tiny model does not say in these tests.
const NEVER: u32 = 511;

const TEAM: Team = &[(1, 2), (2, 3), (3, LAYERS)];
/// What this team gets for its layers, and what it has after that.
const WAGES: [i128; 3] = [401, 200, 402];
const PAID: [i128; 3] = [STAKE + 401, STAKE + 200, STAKE + 402];

impl Harness {
    /// Asks something about any model.
    pub fn ask_model(&self, model: [u8; 32]) -> u64 {
        let (model, prompt) = (self.hash(model), Vec::from_slice(&self.env, &[1]));
        self.swarm
            .ask(&self.buyer, &model, &prompt, &1, &NEVER, &10, &5, &None)
    }

    pub fn ask(&self, prompt: &[u32], words: u32, stop: u32, reply_to: Option<Address>) -> u64 {
        self.ask_as(&self.buyer, prompt, words, stop, reply_to)
    }

    fn ask_as(
        &self,
        who: &Address,
        prompt: &[u32],
        words: u32,
        stop: u32,
        reply_to: Option<Address>,
    ) -> u64 {
        let (model, prompt) = (self.hash(model().id), Vec::from_slice(&self.env, prompt));
        self.swarm.ask(
            who, &model, &prompt, &words, &stop, &STAKE, &REWARD, &reply_to,
        )
    }

    pub fn answer(&self, question: u64, bytes: &[u8]) -> Outcome<()> {
        outcome(self.swarm.try_answer(&question, &self.bytes(bytes)))
    }

    pub fn settle(&self, question: u64, tell: bool) -> Outcome<bool> {
        outcome(self.swarm.try_settle(&question, &tell))
    }

    pub fn refund(&self, session: u64) -> Outcome<i128> {
        outcome(self.swarm.try_refund(&session))
    }
}

fn stake(h: &Harness, team: Team) {
    let signers: List<_> = team
        .iter()
        .map(|(seed, _)| Signer::new(&[*seed; 32]))
        .collect();
    let stakes: List<_> = signers.iter().map(|signer| (signer, STAKE)).collect();
    h.stake(&stakes);
}

fn funds(h: &Harness, team: Team) -> List<i128> {
    let of = |seed: u8| h.device(&Signer::new(&[seed; 32])).funds;
    team.iter().map(|(seed, _)| of(*seed)).collect()
}

#[test]
fn a_question_from_asking_to_paying() {
    let h = Harness::new();
    let prompt = story(5);
    let id = h.ask(&prompt, 4, NEVER, None);
    let asked = Asked {
        question: id,
        model: h.hash(model().id),
        from: h.buyer.clone(),
        reward: REWARD,
    };
    assert_eq!(h.events(), [h.event(&asked)]);
    assert_eq!(h.token.balance(&h.buyer), PURSE - REWARD);
    let session = h.swarm.session(&id);
    let is_about = Some(h.hash(model().id));
    assert_eq!(
        (session.left, session.key, session.model),
        (REWARD, None, is_about)
    );
    assert_eq!(h.swarm.answer_to(&id), None);
    assert_eq!(h.settle(id, true), refused(Error::NotAnswered));

    stake(&h, TEAM);
    let (_, draft) = work_out(&h, id, TEAM, None);
    h.env.set_auths(&[]);
    assert_eq!(h.answer(id, &draft.bytes()), Ok(()), "anyone may bring it");
    let final_from = h.now() + WINDOW;
    let answered = Answered {
        question: id,
        final_from,
    };
    assert_eq!(h.env.events().all(), [h.event(&answered)]);
    let answer = h.swarm.answer_to(&id).unwrap();
    assert_eq!(answer.tokens, Vec::from_slice(&h.env, &draft.tokens));
    let share = |(seed, layers)| Share {
        device: h.key(&Signer::new(&[seed; 32])),
        layers,
        final_from,
    };
    let shares = [(1, 2), (2, 1), (3, 2)].map(share);
    assert_eq!(answer.shares, Vec::from_slice(&h.env, &shares));
    assert_eq!(
        (answer.posted, answer.paid, answer.told),
        (h.now(), false, false)
    );

    h.wait(WINDOW - 1);
    assert_eq!(h.settle(id, true), refused(Error::TooEarly));
    h.wait(1);
    assert_eq!(h.settle(id, true), Ok(false), "nobody wants to be told");
    let paid = |share: &Share, amount| Paid {
        session: id,
        device: share.device.clone(),
        amount,
    };
    let settled = Settled {
        question: id,
        reward: REWARD,
    };
    assert_eq!(
        h.env.events().all(),
        [
            h.event(&paid(&shares[0], WAGES[0])),
            h.event(&paid(&shares[1], WAGES[1])),
            h.event(&paid(&shares[2], WAGES[2])),
            h.event(&settled),
        ]
    );
    assert_eq!(funds(&h, TEAM), PAID);
    assert_eq!(h.swarm.paid(&id, &shares[1].device), WAGES[1]);

    assert_eq!(h.settle(id, true), Ok(false), "it pays only once");
    assert_eq!(funds(&h, TEAM), PAID);
    assert_eq!(h.answer(id, &draft.bytes()), refused(Error::Answered));
    assert_eq!(h.refund(id), refused(Error::Empty));
}

#[test]
fn an_answer_ends_at_the_stop_token() {
    let h = Harness::new();
    let prompt = story(6);
    let long = h.ask(&prompt, 6, NEVER, None);
    stake(&h, TEAM);
    let tokens = work_out(&h, long, TEAM, None).1.tokens;
    assert_eq!(tokens.len(), 6);
    let end = (1..6).find(|&n| !tokens[..n].contains(&tokens[n])).unwrap();

    let short = h.ask(&prompt, 6, tokens[end], None);
    let (_, draft) = work_out(&h, short, TEAM, None);
    assert_eq!(draft.tokens, tokens[..=end]);
    assert_eq!(h.answer(short, &draft.bytes()), Ok(()));
    let answer = h.swarm.answer_to(&short).unwrap();
    assert_eq!(answer.tokens.len() as usize, end + 1);
}

#[test]
fn one_device_can_answer_alone_or_hold_two_slices() {
    let h = Harness::new();
    stake(&h, TEAM);
    // Every slice needs a stake of its own.
    h.stake(&[(&Signer::new(&[1; 32]), STAKE)]);
    for (team, paid) in [
        (&[(1, LAYERS)][..], [REWARD, 0]),
        (&[(1, 1), (2, 4), (1, LAYERS)], [401, 602]),
    ] {
        let before = funds(&h, &TEAM[..2]);
        let id = h.ask_as(&h.person(), &story(1), 3, NEVER, None);
        let (_, draft) = work_out(&h, id, team, None);
        h.answer(id, &draft.bytes()).unwrap();
        h.wait(WINDOW);
        h.settle(id, false).unwrap();
        let after = funds(&h, &TEAM[..2]);
        let gains: List<i128> = after.iter().zip(before).map(|(a, b)| a - b).collect();
        assert_eq!(gains, paid);
    }
}

#[test]
fn a_wrong_answer_is_taken_back_and_given_again() {
    let h = Harness::new();
    let id = h.ask(&story(5), 4, NEVER, None);
    stake(&h, &[(1, 2), (2, 3), (3, 4), (4, 5)]);
    let cheat = Cheat::Nudge {
        from: 6,
        layer: 2,
        entry: Entry::Gate,
        index: 9,
    };
    let (mut team, draft) = work_out(&h, id, TEAM, Some((1, cheat)));
    h.answer(id, &draft.bytes()).unwrap();
    let again = h.answer(id, &draft.bytes());
    assert_eq!(again, refused(Error::Answered));

    h.wait(WINDOW - 1);
    let (case, verdict) = catch(&mut team[1]);
    assert_eq!(verdict.position, 6);
    let loss = h.prove(&case).unwrap();
    assert_eq!((loss.burned, loss.finder, loss.buyer), (1_004, 501, 501));
    assert_eq!(h.swarm.session(&id).left, REWARD + loss.buyer);
    h.wait(1);
    assert_eq!(h.settle(id, true), refused(Error::Caught));
    assert_eq!(h.answer(id, &draft.bytes()), refused(Error::Caught));

    let (_, better) = work_out(&h, id, &[(1, 2), (4, 3), (3, LAYERS)], None);
    assert_eq!(h.answer(id, &better.bytes()), Ok(()));
    assert_eq!(h.settle(id, true), refused(Error::TooEarly), "a new window");
    h.wait(WINDOW);
    h.settle(id, true).unwrap();
    assert_eq!(h.swarm.paid(&id, &h.key(&Signer::new(&[2; 32]))), 0);
    let better = [(1, 2), (4, 3), (3, LAYERS)];
    assert_eq!(funds(&h, &better), PAID, "the reward is what it was");
    assert_eq!(h.refund(id), Ok(loss.buyer), "the asker gets the rest");
}

/// Somebody sees an answer before it is in the ledger, and sends it first with their own signature.
#[test]
fn whoever_copies_an_answer_cannot_explain_it() {
    let h = Harness::new();
    let id = h.ask(&story(5), 2, NEVER, None);
    let alone: Team = &[(1, LAYERS)];
    stake(&h, alone);
    let (team, draft) = work_out(&h, id, alone, None);
    let (worker, thief) = (&team[0], Signer::new(&[9; 32]));
    h.stake(&[(&thief, STAKE)]);

    let Statement { t, until, .. } = worker.statement;
    let chain = worker.slice.chain(t + 1, &worker.signer.key()).unwrap();
    let layers = (0, LAYERS);
    let stolen = Statement {
        device: thief.key(),
        signature: made_up::sign(&h, id, &thief, &model().id, layers, (t, until), &chain),
        ..worker.statement
    };
    let mut copy = draft.clone();
    copy.parts[0].device = stolen.device;
    copy.parts[0].signature = stolen.signature;
    assert_eq!(h.answer(id, &copy.bytes()), Ok(()));
    assert_eq!(h.answer(id, &draft.bytes()), refused(Error::Answered));

    let mut claim = worker.slice.claim(&stolen, 0, &worker.works(0));
    claim.extend(model().to_bytes());
    let dispute = h.accuse(&h.person(), &claim).unwrap();
    let opening = worker.slice.opening(0).unwrap();
    assert_eq!(h.show(dispute, opening), refused(Error::NotSigned));
    h.wait(TURN + 1);
    assert_eq!(h.late(dispute).unwrap().unwrap().burned, STAKE);

    assert_eq!(h.answer(id, &draft.bytes()), Ok(()));
    h.wait(WINDOW);
    h.settle(id, false).unwrap();
    assert_eq!(funds(&h, alone), [STAKE + REWARD]);
}

#[test]
fn a_paid_answer_stays_even_if_a_device_is_caught_later() {
    let h = Harness::new();
    let id = h.ask(&story(5), 2, NEVER, None);
    stake(&h, TEAM);
    let cheat = Cheat::Skip { from: 1, layer: 0 };
    let (mut team, draft) = work_out(&h, id, TEAM, Some((0, cheat)));
    h.answer(id, &draft.bytes()).unwrap();
    h.wait(WINDOW);
    h.settle(id, true).unwrap();
    let loss = h.prove(&catch(&mut team[0]).0).unwrap();
    assert_eq!(loss.burned + loss.finder + loss.buyer, PAID[0]);
    assert!(h.swarm.answer_to(&id).unwrap().paid);
    assert_eq!(h.answer(id, &draft.bytes()), refused(Error::Answered));
    assert_eq!(h.settle(id, true), Ok(false));
    assert_eq!(
        h.refund(id),
        Ok(loss.buyer),
        "the asker gets a part of the stake"
    );
    assert_eq!(h.refund(id), refused(Error::Empty));
}

/// Somebody's question, the devices that answered it, and the first ledger at which that is final.
fn answered(h: &Harness, cheat: Option<(usize, Cheat)>) -> (u64, List<Worker>, u32) {
    let id = h.ask(&story(5), 2, NEVER, None);
    stake(h, TEAM);
    let (team, draft) = work_out(h, id, TEAM, cheat);
    h.answer(id, &draft.bytes()).unwrap();
    (id, team, h.now() + WINDOW)
}

/// The last ledger at which somebody can call `late` before an answer is final. After a missed
/// deadline, that is as long as the step could take.
fn end_of(h: &Harness, dispute: u64) -> u32 {
    let dispute = h.swarm.dispute(&dispute);
    dispute.deadline + dispute.time
}

#[test]
fn an_answer_waits_for_every_step_of_a_dispute_about_it() {
    let h = Harness::new();
    let (id, mut team, final_from) = answered(&h, None);
    let is_final_after = |dispute| {
        let answer = h.swarm.answer_to(&id).unwrap();
        let parts: List<u32> = answer.shares.iter().map(|s| s.final_from).collect();
        let end = end_of(&h, dispute);
        assert_eq!(
            parts,
            [final_from, end + 1, final_from],
            "only its own part"
        );
        assert_eq!(h.settle(id, true), refused(Error::TooEarly));
    };
    h.wait(WINDOW - 1);
    let dispute = h.accuse(&h.person(), &team[1].claim(5)).unwrap();
    is_final_after(dispute);
    h.wait(TURN);
    h.show(dispute, team[1].slice.opening(5).unwrap()).unwrap();
    is_final_after(dispute);
    h.wait(TURN);
    h.point(dispute, 2, 4).unwrap();
    is_final_after(dispute);
    h.wait(TURN);
    h.show(dispute, &team[1].slice.shown(5, 2, 4).unwrap())
        .unwrap();
    is_final_after(dispute);
    h.wait(2 * TURN);
    assert_eq!(h.now(), final_from - 1 + 5 * TURN);
    assert_eq!(h.settle(id, true), refused(Error::TooEarly));
    h.wait(1);
    assert_eq!(h.settle(id, true), Ok(false));
    assert_eq!(funds(&h, TEAM), PAID);
    assert_eq!(h.late(dispute), Ok(None));
}

#[test]
fn a_liar_cannot_buy_time_until_its_answer_is_final() {
    let h = Harness::new();
    let cheat = Cheat::Skip { from: 1, layer: 2 };
    let (id, team, _) = answered(&h, Some((1, cheat)));
    let liar = &team[1];
    h.wait(WINDOW - 1);
    // Its friends accuse it, so that it has more time in the dispute that matters.
    for _ in 0..7 {
        h.accuse(&h.person(), &liar.claim(0)).unwrap();
    }
    let dispute = h.accuse(&h.person(), &liar.claim(1)).unwrap();
    let end = end_of(&h, dispute);
    assert_eq!(end, h.now() + 16 * TURN);
    h.wait_until(end);
    assert_eq!(h.settle(id, true), refused(Error::TooEarly));
    assert_eq!(h.late(dispute).unwrap().unwrap().burned, STAKE);
    assert_eq!(h.settle(id, true), refused(Error::Caught));
    assert_eq!(h.swarm.session(&id).left, REWARD, "the reward is safe");
}

#[test]
fn an_answer_waits_for_disputes_from_before_it_was_brought() {
    let h = Harness::new();
    let id = h.ask(&story(5), 2, NEVER, None);
    stake(&h, TEAM);
    let cheat = Cheat::Skip { from: 1, layer: 2 };
    let (team, draft) = work_out(&h, id, TEAM, Some((1, cheat)));
    let liar = &team[1];
    for _ in 0..WINDOW / TURN {
        h.accuse(&h.person(), &liar.claim(0)).unwrap();
    }
    let dispute = h.accuse(&h.person(), &liar.claim(1)).unwrap();
    h.answer(id, &draft.bytes()).unwrap();
    let end = end_of(&h, dispute);
    assert!(end > h.now() + WINDOW);
    h.wait_until(end);
    assert_eq!(h.settle(id, true), refused(Error::TooEarly));
    assert!(h.late(dispute).unwrap().is_some());
    assert_eq!(h.settle(id, true), refused(Error::Caught));
}

/// Gets a device caught on purpose, for something that has nothing to do with the question.
fn give_up(h: &Harness, seed: u8) -> Loss {
    let cheat = Cheat::Skip { from: 1, layer: 0 };
    let session = h.start(seed.into());
    let mut lie = Worker::new(h, session, seed, (0, 1), 3, Some(cheat));
    h.prove(&catch(&mut lie).0).unwrap()
}

/// A friend of the asker is behind the answer, and wants to leave right before it is brought. If
/// that stopped the answer, the asker could still read it in the failed transaction, for free.
#[test]
fn a_device_cannot_stop_an_answer_by_leaving() {
    let h = Harness::new();
    let id = h.ask(&story(5), 2, NEVER, None);
    stake(&h, TEAM);
    let (team, draft) = work_out(&h, id, TEAM, None);
    let friend = &team[1].signer;
    h.leave(friend, 0, &h.person()).unwrap();
    h.wait(WINDOW - 1);
    assert_eq!(h.answer(id, &draft.bytes()), Ok(()));
    for ledgers in [1, WINDOW - 2] {
        h.wait(ledgers);
        assert_eq!(h.take(friend), refused(Error::Bound), "it is still liable");
    }
    h.wait(1);
    assert_eq!(h.take(friend), Ok(STAKE));
    assert_eq!(h.settle(id, false), Ok(false));
    assert_eq!(funds(&h, TEAM), [PAID[0], WAGES[1], PAID[2]]);
}

/// Everything but the burned part of a stake can go to friends of the asker.
#[test]
fn bringing_down_an_answer_costs_as_much_as_paying_for_it() {
    let h = Harness::new();
    let (id, _, _) = answered(&h, None);
    assert!(give_up(&h, 2).burned >= REWARD);
    h.wait(WINDOW);
    assert_eq!(h.settle(id, true), refused(Error::Caught));
}

#[test]
fn a_device_with_nothing_to_lose_cannot_bring_an_answer_down() {
    let h = Harness::new();
    let (id, team, _) = answered(&h, None);
    // It leaves as soon as it can, while the answer has to wait for another device.
    h.leave(&team[1].signer, 0, &h.person()).unwrap();
    h.wait(WINDOW - 1);
    let dispute = h.accuse(&h.person(), &team[0].claim(5)).unwrap();
    h.wait(1);
    assert_eq!(h.take(&team[1].signer), Ok(STAKE));
    give_up(&h, 2);
    assert_eq!(h.settle(id, true), refused(Error::TooEarly), "not `Caught`");

    h.show(dispute, team[0].slice.opening(5).unwrap()).unwrap();
    h.wait_until(end_of(&h, dispute) + 1);
    assert_eq!(h.settle(id, true), Ok(false));
    let paid = [PAID[0], 0, PAID[2]];
    assert_eq!(funds(&h, TEAM), paid, "its part is burned");
}

#[test]
fn a_stake_stays_for_as_long_as_it_can_bring_an_answer_down() {
    let h = Harness::new();
    let (id, team, _) = answered(&h, None);
    let device = &team[1];
    h.leave(&device.signer, 0, &h.person()).unwrap();
    // A friend accuses it at the last moment and gives up, but the answer waits a bit longer.
    h.wait(WINDOW - 1);
    let dispute = h.accuse(&h.person(), &device.claim(5)).unwrap();
    h.show(dispute, device.slice.opening(5).unwrap()).unwrap();
    let end = end_of(&h, dispute);
    h.wait(TURN + 1);
    assert_eq!(h.late(dispute), Ok(None));
    h.wait_until(end);
    assert_eq!(h.settle(id, true), refused(Error::TooEarly));
    assert_eq!(h.take(&device.signer), refused(Error::Bound));
    h.wait(1);
    assert_eq!(h.take(&device.signer), Ok(STAKE));
    give_up(&h, 2);
    assert_eq!(h.settle(id, true), Ok(false));
}

/// An asker reads the answer, and brings it down because one of its devices is away. However often
/// that works, others have a whole `window` for a better one, so nobody gets an answer for free.
#[test]
fn an_answer_that_fell_can_be_repaired_even_if_the_asker_wants_to_go() {
    let h = Harness::new();
    let (id, mut team, _) = answered(&h, None);
    h.swarm.stop(&id);
    h.wait(WINDOW - 1);
    for stand_in in [4, 5] {
        let dispute = h.accuse(&h.buyer, &team[1].claim(5)).unwrap();
        h.wait(TURN + 1);
        assert!(h.late(dispute).unwrap().is_some());
        h.wait(WINDOW - 1);
        assert_eq!(h.refund(id), refused(Error::TooEarly));

        let repaired = [(1, 2), (stand_in, 3), (3, LAYERS)];
        stake(&h, &repaired);
        let (workers, draft) = work_out(&h, id, &repaired, None);
        assert_eq!(h.answer(id, &draft.bytes()), Ok(()));
        h.wait(1);
        assert_eq!(h.refund(id), refused(Error::Answered));
        team = workers;
    }
    h.wait(WINDOW);
    assert_eq!(h.settle(id, false), Ok(false));
    let paid = |worker: &Worker| h.swarm.paid(&id, &h.key(&worker.signer));
    assert_eq!(team.iter().map(paid).collect::<List<_>>(), WAGES);
}

#[test]
fn an_asker_does_not_wait_longer_than_needed() {
    // It counts from the first device that was caught, whoever is caught later.
    let h = Harness::new();
    let id = answered(&h, None).0;
    h.swarm.stop(&id);
    h.wait(5);
    give_up(&h, 1);
    h.wait(5);
    give_up(&h, 2);
    h.wait(WINDOW - 6);
    assert_eq!(h.refund(id), refused(Error::TooEarly));
    h.wait(1);
    assert_eq!(h.refund(id), Ok(REWARD));

    // If the answer fell long ago, only the asker's own `stop` counts.
    let h = Harness::new();
    let id = answered(&h, None).0;
    give_up(&h, 1);
    h.wait(WINDOW);
    h.swarm.stop(&id);
    h.wait(WINDOW - 1);
    assert_eq!(h.refund(id), refused(Error::TooEarly));
    h.wait(1);
    assert_eq!(h.refund(id), Ok(REWARD));
}

#[test]
fn an_answer_does_not_wait_for_anything_else() {
    let h = Harness::new();
    let (id, team, final_from) = answered(&h, None);
    let expect_no_change = || {
        let answer = h.swarm.answer_to(&id).unwrap();
        assert!(answer.shares.iter().all(|s| s.final_from == final_from));
    };
    // A dispute that is over long before.
    let early = h.accuse(&h.person(), &team[1].claim(5)).unwrap();
    h.show(early, team[1].slice.opening(5).unwrap()).unwrap();
    expect_no_change();
    // A dispute about something else that a device behind it did.
    let chat = h.start(100);
    let elsewhere = Worker::new(&h, chat, 2, (2, 3), 4, None);
    h.accuse(&h.person(), &elsewhere.claim(1)).unwrap();
    expect_no_change();
    // A device that has nothing to do with the answer.
    let stranger = Worker::new(&h, id, 9, (2, 3), 4, None);
    h.accuse(&h.person(), &stranger.claim(1)).unwrap();
    expect_no_change();
    // Too late. Otherwise a device could go on with this forever.
    h.wait(WINDOW);
    let last = h.accuse(&h.person(), &team[1].claim(5)).unwrap();
    h.show(last, team[1].slice.opening(5).unwrap()).unwrap();
    expect_no_change();
    assert_eq!(h.settle(id, true), Ok(false));
    assert_eq!(funds(&h, TEAM), PAID);
}

#[test]
fn a_question_that_nobody_answers_gives_the_reward_back() {
    let h = Harness::new();
    let id = h.ask(&story(5), 2, NEVER, None);
    assert_eq!(h.refund(id), refused(Error::NotStopped));
    h.env.set_auths(&[]);
    assert_eq!(outcome(h.swarm.try_stop(&id)), Err(Refusal::Network));
    h.env.mock_all_auths();
    h.swarm.stop(&id);
    h.wait(WINDOW - 1);
    assert_eq!(h.refund(id), refused(Error::TooEarly));
    h.wait(1);
    assert_eq!(h.refund(id), Ok(REWARD));
    assert_eq!(h.token.balance(&h.buyer), PURSE);

    // A fault that is found later brings some money back in. No new answer can earn that.
    stake(&h, TEAM);
    let cheat = Cheat::Skip { from: 1, layer: 0 };
    let (mut team, _) = work_out(&h, id, &[(4, LAYERS)], Some((0, cheat)));
    h.stake(&[(&team[0].signer, 80)]);
    h.prove(&catch(&mut team[0]).0).unwrap();
    let (_, draft) = work_out(&h, id, TEAM, None);
    assert_eq!(h.answer(id, &draft.bytes()), refused(Error::Stopped));
    assert_eq!(h.refund(id), Ok(20));
}

#[test]
fn a_question_can_be_answered_until_the_reward_may_go_back() {
    for (ledgers, expected) in [(WINDOW - 1, Ok(())), (WINDOW, refused(Error::Stopped))] {
        let h = Harness::new();
        let id = h.ask(&story(2), 1, NEVER, None);
        stake(&h, TEAM);
        h.swarm.stop(&id);
        h.wait(ledgers);
        let (_, draft) = work_out(&h, id, TEAM, None);
        assert_eq!(h.answer(id, &draft.bytes()), expected);
    }
}

#[test]
fn a_reward_that_devices_have_earned_cannot_be_taken_back() {
    let h = Harness::new();
    let id = h.ask(&story(5), 2, NEVER, None);
    stake(&h, TEAM);
    h.swarm.stop(&id);
    h.wait(WINDOW - 1);
    let cheat = Cheat::Skip { from: 1, layer: 2 };
    let (mut team, draft) = work_out(&h, id, TEAM, Some((1, cheat)));
    h.answer(id, &draft.bytes()).unwrap();
    h.wait(1);
    assert_eq!(h.refund(id), refused(Error::Answered));
    let loss = h.prove(&catch(&mut team[1]).0).unwrap();
    // That answer did not count, but somebody else can still bring a better one.
    h.wait(WINDOW - 1);
    assert_eq!(h.refund(id), refused(Error::TooEarly));
    h.wait(1);
    assert_eq!(h.refund(id), Ok(REWARD + loss.buyer));
}

#[test]
fn questions_must_make_sense() {
    let h = Harness::new();
    let model = h.hash(model().id);
    let ask = |prompt: &[u32], words: u32, stake: i128, reward: i128| {
        let prompt = Vec::from_slice(&h.env, prompt);
        let result = h.swarm.try_ask(
            &h.buyer, &model, &prompt, &words, &NEVER, &stake, &reward, &None,
        );
        outcome(result)
    };
    assert_eq!(ask(&[], 5, 10, 5), refused(Error::BadText));
    assert_eq!(ask(&[1], 0, 10, 5), refused(Error::BadText));
    assert_eq!(ask(&[1], 1_025, 10, 5), refused(Error::TooLong));
    assert_eq!(ask(&[1; 1_024], 2, 10, 5), refused(Error::TooLong));
    assert_eq!(ask(&[1], u32::MAX, 10, 5), refused(Error::TooLong));
    for (stake, reward) in [(9, 5), (0, 1), (-10, 5), (i128::MAX, i128::MAX)] {
        assert_eq!(ask(&[1], 5, stake, reward), refused(Error::LowStake));
    }
    for (stake, reward) in [(10, 0), (0, 0), (10, -5), (-10, -5), (0, i128::MIN)] {
        assert_eq!(ask(&[1], 5, stake, reward), refused(Error::BadAmount));
    }
    assert!(ask(&[1], 1_024, 10, 5).is_ok());
    assert!(ask(&[1; 1_024], 1, i128::MAX, 5).is_ok());
    h.env.set_auths(&[]);
    assert_eq!(ask(&[1], 5, 10, 5), Err(Refusal::Network));
}

#[test]
fn the_number_of_a_question_follows_from_what_is_asked() {
    let h = Harness::new();
    let (model, prompt) = (h.hash(model().id), Vec::from_array(&h.env, [1, 2]));
    let (words, stop, stake, reward) = (5u32, 9u32, 10i128, 5i128);
    let (buyer, to) = (h.buyer.clone(), Some(h.token.address.clone()));
    let asked = (
        buyer.clone(),
        model.clone(),
        prompt.clone(),
        words,
        stop,
        stake,
        reward,
        to.clone(),
    );
    let expected = h.number(asked) | 1 << 63;

    let ask = |from: &Address, reward: i128, to: &Option<Address>| {
        let ask = h
            .swarm
            .try_ask(from, &model, &prompt, &words, &stop, &stake, &reward, to);
        outcome(ask)
    };
    assert_eq!(ask(&buyer, reward, &to), Ok(expected));
    assert_eq!(ask(&buyer, reward, &to), refused(Error::Again));
    assert_eq!(h.token.balance(&buyer), PURSE - reward);
    for other in [
        ask(&h.person(), reward, &to),
        ask(&buyer, 4, &to),
        ask(&buyer, reward, &None),
    ] {
        assert!(other.is_ok_and(|id| id != expected && id >> 63 == 1));
    }
}

#[test]
fn a_question_is_not_paid_like_a_session() {
    let h = Harness::new();
    let id = h.ask(&story(5), 2, NEVER, None);
    let device = Signer::new(&[1; 32]);
    assert_eq!(h.pay(id, 1, &[(&device, 5)]), refused(Error::IsQuestion));
    let add = h.swarm.try_add(&id, &h.buyer, &5);
    assert_eq!(outcome(add), refused(Error::IsQuestion));
    let session = h.start(100);
    assert_eq!(h.answer(session, b""), refused(Error::Unknown));
    assert_eq!(h.settle(session, true), refused(Error::Unknown));
    let question = h.swarm.try_question(&session);
    assert_eq!(outcome(question), refused(Error::Unknown));
}

#[test]
fn an_answer_counts_only_as_it_was_signed() {
    let h = Harness::new();
    let prompt = story(3);
    let id = h.ask(&prompt, 3, NEVER, None);
    stake(&h, TEAM);
    let (_, good) = work_out(&h, id, TEAM, None);
    let bend = |bend: &dyn Fn(&mut Draft)| {
        let mut bent = good.clone();
        bend(&mut bent);
        h.answer(id, &bent.bytes())
    };
    let unsigned = Err(Refusal::Network);
    let other = good.tokens[2] ^ 1;
    assert_eq!(
        bend(&|d| d.tokens[2] = other),
        unsigned,
        "another last word"
    );
    assert_eq!(bend(&|d| d.tokens[0] ^= 1), unsigned, "another first word");
    for who in 0..3 {
        assert_eq!(bend(&|d| d.parts[who].until += 1), unsigned);
        assert_eq!(bend(&|d| d.parts[who].signature[5] ^= 1), unsigned);
        assert_eq!(bend(&|d| d.parts[who].hashes[4][1][0] ^= 1), unsigned);
    }
    assert_eq!(bend(&|d| d.parts[0].hashes[0][0][0] ^= 1), unsigned);
    assert_eq!(bend(&|d| d.parts[1].hashes[4][0][31] ^= 1), unsigned);
    assert_eq!(bend(&|d| d.parts[0].hi = 1), unsigned, "one layer less");
    assert_eq!(bend(&|d| d.model[40] ^= 1), refused(Error::OtherModel));
    let swap = |d: &mut Draft| {
        (d.parts[0].device, d.parts[1].device) = (d.parts[1].device, d.parts[0].device)
    };
    assert_eq!(bend(&swap), unsigned);

    let bytes = good.bytes();
    let longer = [&bytes[..], &[0]].concat();
    assert_eq!(h.answer(id, &longer), refused(Error::Malformed));
    for length in [0, 35, 36, 323, 324, 327, 330, 400, bytes.len() - 1] {
        let short = h.answer(id, &bytes[..length]);
        assert_eq!(short, refused(Error::Malformed), "{length}");
    }
    let next = h.ask_as(&h.person(), &prompt, 3, NEVER, None);
    assert_eq!(
        h.answer(next, &bytes),
        unsigned,
        "it is about another question"
    );
    assert_eq!(h.answer(99, &bytes), refused(Error::Unknown));
    assert_eq!(h.answer(id, &bytes), Ok(()));
}

const SMALL: Config = Config {
    d: 8,
    layers: 128,
    heads: 1,
    groups: 1,
    head: 2,
    ff: 8,
    vocab: 100,
    positions: 8,
    ms: 1 << 20,
};

/// Somebody asks for up to three words about a made-up model. 99 ends an answer. The reward is the
/// most that the stake allows.
fn ask_made_up(h: &Harness, c: &Config, prompt: &[u32], stake: i128) -> u64 {
    let (model, prompt) = (
        h.hash(made_up::model_id(c)),
        Vec::from_slice(&h.env, prompt),
    );
    h.swarm.ask(
        &h.person(),
        &model,
        &prompt,
        &3,
        &99,
        &stake,
        &(stake / 2),
        &None,
    )
}

#[test]
fn the_words_of_an_answer_end_where_they_must() {
    let h = Harness::new();
    let signer = Signer::new(&[1; 32]);
    h.stake(&[(&signer, 4)]);
    let prompt = [1, 2, 3, 99, 4];
    let id = ask_made_up(&h, &SMALL, &prompt, 2);
    let answer = |tokens: &[u32]| {
        let draft = made_up::draft(&h, id, &SMALL, &prompt, tokens, &[(&signer, 128)]);
        h.answer(id, &draft.bytes())
    };
    for wrong in [
        &[5, 6][..],
        &[5, 6, 7, 8],
        &[5, 99, 7],
        &[99, 6],
        &[5, 6, 100],
        &[5, 6, u32::MAX],
    ] {
        assert_eq!(answer(wrong), refused(Error::BadText), "{wrong:?}");
    }
    let mut empty = made_up::draft(&h, id, &SMALL, &prompt, &[99], &[(&signer, 128)]);
    empty.tokens.clear();
    assert_eq!(h.answer(id, &empty.bytes()), refused(Error::BadText));
    assert_eq!(answer(&[5, 6, 7]), Ok(()));

    let id = ask_made_up(&h, &SMALL, &prompt, 2);
    let draft = made_up::draft(&h, id, &SMALL, &prompt, &[99], &[(&signer, 128)]);
    assert_eq!(h.answer(id, &draft.bytes()), Ok(()), "one word is enough");
}

#[test]
fn a_text_cannot_be_longer_than_the_model_reads() {
    let h = Harness::new();
    let signer = Signer::new(&[1; 32]);
    h.stake(&[(&signer, 4)]);
    for (prompt, tokens, expected) in [
        (&[1; 6][..], &[5, 6, 7][..], Ok(())),
        (&[1; 7], &[5, 6, 7], refused(Error::BadText)),
        (&[1; 7], &[5, 99], Ok(())),
        (&[1, 100], &[99], refused(Error::BadText)),
    ] {
        let id = ask_made_up(&h, &SMALL, prompt, 2);
        let draft = made_up::draft(&h, id, &SMALL, prompt, tokens, &[(&signer, 128)]);
        assert_eq!(
            h.answer(id, &draft.bytes()),
            expected,
            "{prompt:?} {tokens:?}"
        );
    }
}

#[test]
fn slices_cover_every_layer_once() {
    let h = Harness::new();
    let signers: List<Signer> = (0..33).map(|seed| Signer::new(&[seed; 32])).collect();
    h.stake(&signers.iter().map(|s| (s, 2)).collect::<List<_>>());
    let id = ask_made_up(&h, &SMALL, &[1, 2], 2);
    let answer = |ends: &[u32]| {
        let slices: List<_> = signers.iter().zip(ends.iter().copied()).collect();
        let draft = made_up::draft(&h, id, &SMALL, &[1, 2], &[99], &slices);
        h.answer(id, &draft.bytes())
    };
    assert_eq!(answer(&[0, 128]), refused(Error::BadSlices));
    assert_eq!(answer(&[5, 5, 128]), refused(Error::BadSlices));
    assert_eq!(answer(&[5, 4, 128]), refused(Error::BadSlices));
    assert_eq!(answer(&[5, 129]), refused(Error::BadSlices));
    assert_eq!(answer(&[u32::MAX]), refused(Error::BadSlices));
    assert_eq!(
        answer(&[5, 127]),
        refused(Error::BadSlices),
        "the last layer is missing"
    );
    let even: List<u32> = (1..=32).map(|n| 4 * n).collect();
    let too_many: List<u32> = (1..=32).chain([128]).collect();
    assert_eq!(answer(&too_many), refused(Error::TooLong));
    assert_eq!(answer(&even), Ok(()));
    assert_eq!(h.swarm.answer_to(&id).unwrap().shares.len(), 32);
}

#[test]
fn nobody_answers_with_work_that_could_not_be_judged() {
    let h = Harness::new();
    let signer = Signer::new(&[1; 32]);
    h.stake(&[(&signer, 6)]);
    let c = Config {
        heads: 16,
        groups: 2,
        head: 128,
        ms: 1_000,
        ..SMALL
    };
    // A layer has 32 entries, so its list takes 1,024 bytes. A proof about a chain needs the lists
    // of two positions, and with 62 layers they do not fit into a transaction.
    for (most, expected) in [(62, refused(Error::TooLong)), (61, Ok(()))] {
        let id = ask_made_up(&h, &c, &[1], 2);
        for ends in [[most, 2 * most, 128], [128 - 2 * most, 128 - most, 128]] {
            let slices = ends.map(|hi| (&signer, hi));
            let draft = made_up::draft(&h, id, &c, &[1], &[99], &slices);
            let answer = h.answer(id, &draft.bytes());
            assert!(answer == expected || answer == refused(Error::Answered));
        }
        assert_eq!(h.swarm.answer_to(&id).is_some(), expected.is_ok());
    }
}

#[test]
fn every_device_behind_an_answer_must_be_liable() {
    let h = Harness::new();
    let signers = [1, 2].map(|seed| Signer::new(&[seed; 32]));
    let id = ask_made_up(&h, &SMALL, &[1, 2], 100);
    let slices = [(&signers[0], 60), (&signers[1], 128)];
    let draft = made_up::draft(&h, id, &SMALL, &[1, 2], &[99], &slices);
    let answer = || h.answer(id, &draft.bytes());

    h.stake(&[(&signers[0], 100), (&signers[1], 99)]);
    assert_eq!(answer(), refused(Error::LowStake));
    h.stake(&[(&signers[1], 1)]);
    h.wait_until(made_up::UNTIL - WINDOW + 1);
    assert_eq!(answer(), refused(Error::ShortUntil));
    h.wait_until(made_up::UNTIL - WINDOW);
    assert_eq!(answer(), Ok(()));
    // So an answer cannot hold the funds of a device for longer than the device signed.
    let bound = signers.map(|signer| h.device(&signer).bound_until);
    assert_eq!(bound, [made_up::UNTIL - 1; 2]);
}

/// Brings an answer of one device alone to a new question about a made-up model.
fn answer_made_up(h: &Harness, signer: &Signer, stake: i128) -> (u64, Outcome<()>) {
    let id = ask_made_up(h, &SMALL, &[1, 2], stake);
    let draft = made_up::draft(h, id, &SMALL, &[1, 2], &[99], &[(signer, 128)]);
    (id, h.answer(id, &draft.bytes()))
}

#[test]
fn every_open_answer_needs_a_stake_of_its_own() {
    let h = Harness::new();
    let signer = Signer::new(&[1; 32]);
    let behind = || h.device(&signer).behind;
    h.stake(&[(&signer, 150)]);
    let (first, answer) = answer_made_up(&h, &signer, 100);
    assert_eq!((answer, behind()), (Ok(()), 100));
    h.wait(10);
    let (_, answer) = answer_made_up(&h, &signer, 51);
    assert_eq!((answer, behind()), (refused(Error::LowStake), 100));
    let (_, answer) = answer_made_up(&h, &signer, 50);
    assert_eq!((answer, behind()), (Ok(()), 150));
    let (_, answer) = answer_made_up(&h, &signer, 2);
    assert_eq!(answer, refused(Error::LowStake));

    // The stake is free when its answer is paid, and only once.
    h.wait(WINDOW - 11);
    assert_eq!(h.settle(first, false), refused(Error::TooEarly));
    assert_eq!(behind(), 150);
    h.wait(1);
    for _ in 0..2 {
        h.settle(first, false).unwrap();
        assert_eq!((behind(), h.device(&signer).funds), (50, 200));
    }
    let (third, answer) = answer_made_up(&h, &signer, 150);
    assert_eq!((answer, behind()), (Ok(()), 200));

    // Whatever nobody settles is free when nothing binds the device any more.
    h.wait(WINDOW - 1);
    assert_eq!(behind(), 200);
    h.wait(1);
    assert_eq!(behind(), 0);
    let (_, answer) = answer_made_up(&h, &signer, 100);
    assert_eq!((answer, behind()), (Ok(()), 100));
    h.settle(third, false).unwrap();
    assert_eq!(behind(), 100, "this one does not count any more");
}

#[test]
fn a_replaced_answer_frees_the_stakes_behind_it() {
    let h = Harness::new();
    let signers = [1, 2, 3].map(|seed| Signer::new(&[seed; 32]));
    h.stake(&signers.iter().map(|s| (s, 100)).collect::<List<_>>());
    let id = ask_made_up(&h, &SMALL, &[1, 2], 100);
    let answer = |other: &Signer| {
        let slices = [(&signers[0], 60), (other, 128)];
        let draft = made_up::draft(&h, id, &SMALL, &[1, 2], &[99], &slices);
        h.answer(id, &draft.bytes())
    };
    answer(&signers[1]).unwrap();
    h.silence(&signers[1]);
    let (_, elsewhere) = answer_made_up(&h, &signers[0], 2);
    assert_eq!(elsewhere, refused(Error::LowStake), "it could still count");
    assert_eq!(answer(&signers[2]), Ok(()));
    assert_eq!(h.device(&signers[0]).behind, 100);
}

/// Whoever wants to accuse a device behind an answer gets everything from the contract. The bytes of
/// the answer could be hidden in a contract that brought it.
#[test]
fn the_contract_keeps_what_an_accuser_needs() {
    let h = Harness::new();
    let cheat = Cheat::Skip { from: 3, layer: 2 };
    let (id, mut team, _) = answered(&h, Some((1, cheat)));
    for (part, worker) in (0..).zip(&team) {
        let signed = h.swarm.signed(&id, &part).unwrap();
        let claim = worker.slice.claim(&worker.statement, 0, &worker.works(0));
        assert_eq!(signed, h.bytes(&claim));
    }
    assert_eq!(h.swarm.signed(&id, &3), None);

    // It is there until the last ledger that matters, also if a dispute moves that.
    h.wait(WINDOW - 1);
    let dispute = h.accuse(&h.person(), &team[1].claim(1)).unwrap();
    h.wait_until(end_of(&h, dispute));
    let mut claim = h.swarm.signed(&id, &1).unwrap();
    assert_eq!(h.swarm.signed(&id, &0), None, "this part is final");
    claim.append(&h.bytes(&model().to_bytes()));
    let dispute = outcome(h.swarm.try_accuse(&h.person(), &claim)).unwrap();
    let opening = team[1].slice.opening(0).unwrap();
    assert_eq!(h.show(dispute, opening), Ok(()), "position 0 was right");
    h.prove(&catch(&mut team[1]).0).unwrap();
    assert_eq!(h.settle(id, true), refused(Error::Caught));
}

/// How a contract behaves when it is told the answer.
#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mood {
    Polite,
    Refuses,
    Panics,
    CallsBack,
    Loops,
}

#[contracttype]
enum Slot {
    Swarm,
    Mood,
    Answer(u64),
}

/// A contract that asks something and pays for it out of its own tokens.
#[contract]
struct Asker;

#[contractimpl]
impl Asker {
    pub fn __constructor(env: Env, swarm: Address) {
        env.storage().instance().set(&Slot::Swarm, &swarm);
    }

    pub fn change(env: Env, mood: Mood) {
        env.storage().instance().set(&Slot::Mood, &mood);
    }

    pub fn ask(env: Env, model: BytesN<32>, prompt: Vec<u32>, words: u32, stop: u32) -> u64 {
        let swarm: Address = env.storage().instance().get(&Slot::Swarm).unwrap();
        let swarm = SwarmClient::new(&env, &swarm);
        let here = env.current_contract_address();
        // The swarm makes the token move the reward, so that transfer needs a word from us.
        let context = ContractContext {
            contract: swarm.setup().token,
            fn_name: symbol_short!("transfer"),
            args: (here.clone(), swarm.address.clone(), REWARD).into_val(&env),
        };
        env.authorize_as_current_contract(Vec::from_array(
            &env,
            [InvokerContractAuthEntry::Contract(SubContractInvocation {
                context,
                sub_invocations: Vec::new(&env),
            })],
        ));
        swarm.ask(
            &here,
            &model,
            &prompt,
            &words,
            &stop,
            &STAKE,
            &REWARD,
            &Some(here.clone()),
        )
    }

    pub fn on_answer(env: Env, question: u64, tokens: Vec<u32>) -> Result<bool, Error> {
        let swarm: Address = env.storage().instance().get(&Slot::Swarm).unwrap();
        swarm.require_auth();
        match env
            .storage()
            .instance()
            .get(&Slot::Mood)
            .unwrap_or(Mood::Polite)
        {
            Mood::Polite => env
                .storage()
                .persistent()
                .set(&Slot::Answer(question), &tokens),
            Mood::Refuses => return Err(Error::BadText),
            Mood::Panics => panic!("this contract does not like the answer"),
            Mood::CallsBack => drop(SwarmClient::new(&env, &swarm).settle(&question, &false)),
            Mood::Loops => loop {
                env.crypto()
                    .sha256(&soroban_sdk::Bytes::from_array(&env, &[0; 1_000]));
            },
        }
        Ok(true)
    }

    pub fn answer(env: Env, question: u64) -> Option<Vec<u32>> {
        env.storage().persistent().get(&Slot::Answer(question))
    }
}

/// A contract that has asked something and got an answer that is final now.
fn asked_by_contract(h: &Harness) -> (AskerClient<'static>, u64, Draft) {
    let asker = h.env.register(Asker, (h.swarm.address.clone(),));
    h.token.transfer(&h.person(), &asker, &REWARD);
    let asker = AskerClient::new(&h.env, &asker);
    stake(h, TEAM);
    h.env.set_auths(&[]);
    let id = ask_by_contract(h, &asker);
    let (_, draft) = work_out(h, id, TEAM, None);
    h.answer(id, &draft.bytes()).unwrap();
    h.wait(WINDOW);
    (asker, id, draft)
}

fn ask_by_contract(h: &Harness, asker: &AskerClient) -> u64 {
    let (model, prompt) = (h.hash(model().id), Vec::from_slice(&h.env, &story(4)));
    let id = asker.ask(&model, &prompt, &3, &NEVER);
    let stopped = Stopped {
        session: id,
        refund_from: h.now() + WINDOW,
    };
    assert_eq!(h.events().last(), Some(&h.event(&stopped)));
    assert_eq!(h.token.balance(&asker.address), 0);
    id
}

/// Makes sure that the last thing that happened was a call to the contract that asked.
fn expect_told(h: &Harness, question: u64, to: &Address, taken: bool) {
    let told = Told {
        question,
        to: to.clone(),
        taken,
    };
    assert_eq!(h.events().last(), Some(&h.event(&told)));
}

#[test]
fn a_contract_can_ask_and_is_told_the_answer() {
    let h = Harness::new();
    let (asker, id, draft) = asked_by_contract(&h);
    let tokens = Vec::from_slice(&h.env, &draft.tokens);
    let lie = asker.try_on_answer(&id, &tokens);
    assert!(lie.is_err(), "nobody else can tell it an answer");
    assert_eq!(asker.answer(&id), None);
    assert_eq!(h.settle(id, true), Ok(true));
    expect_told(&h, id, &asker.address, true);
    assert_eq!(asker.answer(&id), Some(tokens));
    assert_eq!(funds(&h, TEAM), PAID);

    // It is told only once.
    asker.change(&Mood::Panics);
    assert_eq!(h.settle(id, true), Ok(true));
}

/// A contract that waits for an answer must not wait forever, whoever would like it to.
#[test]
fn a_contract_hears_that_nobody_answered() {
    let h = Harness::new();
    let asker = h.env.register(Asker, (h.swarm.address.clone(),));
    h.token.transfer(&h.person(), &asker, &REWARD);
    let asker = AskerClient::new(&h.env, &asker);
    let id = ask_by_contract(&h, &asker);

    // An answer that falls gives others a new `window`.
    stake(&h, TEAM);
    let (_, draft) = work_out(&h, id, TEAM, None);
    h.answer(id, &draft.bytes()).unwrap();
    h.wait(WINDOW - 1);
    give_up(&h, 2);
    h.wait(WINDOW - 1);
    assert_eq!(h.settle(id, true), refused(Error::Caught));
    h.wait(1);
    assert_eq!(h.settle(id, false), Ok(false));
    assert_eq!(asker.answer(&id), None);

    // The contract gets no tokens, once it takes them, and the reward goes back.
    asker.change(&Mood::Refuses);
    assert_eq!(h.settle(id, true), Ok(false));
    assert_eq!(h.refund(id), Ok(REWARD));
    asker.change(&Mood::Polite);
    assert_eq!(h.settle(id, true), Ok(true));
    expect_told(&h, id, &asker.address, true);
    assert_eq!(asker.answer(&id), Some(Vec::new(&h.env)));
    asker.change(&Mood::Panics);
    assert_eq!(h.settle(id, true), Ok(true), "it is told only once");
    let answer = h.swarm.answer_to(&id).unwrap();
    assert!(answer.tokens.is_empty() && answer.shares.is_empty());
    assert_eq!(h.answer(id, &draft.bytes()), refused(Error::Answered));
    assert_eq!(funds(&h, TEAM), [STAKE, 0, STAKE], "nobody is paid");
}

#[test]
fn a_person_does_not_hear_that_nobody_answered() {
    let h = Harness::new();
    let id = h.ask(&story(2), 1, NEVER, None);
    h.swarm.stop(&id);
    h.wait(WINDOW);
    assert_eq!(h.settle(id, true), refused(Error::NotAnswered));
}

#[test]
fn a_contract_that_fails_does_not_stop_the_payment() {
    for mood in [Mood::Refuses, Mood::Panics, Mood::CallsBack] {
        let h = Harness::new();
        let (asker, id, draft) = asked_by_contract(&h);
        asker.change(&mood);
        assert_eq!(h.settle(id, true), Ok(false), "{mood:?}");
        expect_told(&h, id, &asker.address, false);
        assert_eq!(funds(&h, TEAM), PAID, "{mood:?}");
        assert_eq!(h.settle(id, true), Ok(false), "{mood:?}");

        asker.change(&Mood::Polite);
        assert_eq!(h.settle(id, true), Ok(true), "it can be tried again");
        let tokens = Vec::from_slice(&h.env, &draft.tokens);
        assert_eq!(asker.answer(&id), Some(tokens));
        assert_eq!(funds(&h, TEAM), PAID, "paid once");
    }
}

#[test]
fn a_contract_that_never_ends_can_be_left_out() {
    let h = Harness::new();
    let (asker, id, _) = asked_by_contract(&h);
    asker.change(&Mood::Loops);
    let call = catch_unwind(AssertUnwindSafe(|| h.settle(id, true)));
    h.env.cost_estimate().budget().reset_unlimited();
    assert!(call.is_err(), "no contract can recover from this");
    assert!(network_said(&h.env, "Budget"));
    assert_eq!(funds(&h, TEAM), [STAKE; 3]);
    assert_eq!(h.settle(id, false), Ok(false));
    assert_eq!(funds(&h, TEAM), PAID);
}

#[test]
fn only_a_contract_can_be_told_an_answer() {
    let h = Harness::new();
    let (model, prompt) = (h.hash(model().id), Vec::from_slice(&h.env, &story(2)));
    let nobody = Address::generate(&h.env);
    for to in [h.outsider(), nobody] {
        let ask = h.swarm.try_ask(
            &h.buyer,
            &model,
            &prompt,
            &1,
            &NEVER,
            &STAKE,
            &REWARD,
            &Some(to),
        );
        assert_eq!(outcome(ask), refused(Error::NotAContract));
    }

    // These are contracts, but they have no `on_answer`. The payment goes through all the same.
    stake(&h, TEAM);
    for (round, to) in (1..).zip([&h.token.address, &h.swarm.address]) {
        let id = h.ask(&story(2), 1, NEVER, Some(to.clone()));
        let (_, draft) = work_out(&h, id, TEAM, None);
        h.answer(id, &draft.bytes()).unwrap();
        h.wait(WINDOW);
        assert_eq!(h.settle(id, true), Ok(false));
        expect_told(&h, id, to, false);
        let paid = WAGES.map(|share| STAKE + round * share);
        assert_eq!(funds(&h, TEAM), paid);
    }
}

#[test]
fn a_contract_that_asked_gets_its_part_of_a_lost_stake() {
    let h = Harness::new();
    let (asker, id, _) = asked_by_contract(&h);
    h.settle(id, true).unwrap();
    let cheat = Cheat::Skip { from: 0, layer: 4 };
    let (mut team, _) = work_out(&h, id, &[(9, LAYERS)], Some((0, cheat)));
    h.env.mock_all_auths();
    h.stake(&[(&team[0].signer, 80)]);
    h.prove(&catch(&mut team[0]).0).unwrap();
    h.env.set_auths(&[]);
    assert_eq!(h.refund(id), Ok(20));
    assert_eq!(h.token.balance(&asker.address), 20);
}
