//! Whole dares with the real tiny model, from opening one to paying the prize.

use super::team::{solve, Team};
use super::tiny::{honest, model, story, LAYERS};
use super::*;
use crate::events::{Claimed, Ended, Heard, Noted, Opened};
use crate::Note;
use whole_ai::judge::Sha256;
use whole_ai::layout::next_token;
use whole_ai_engine::{Cheat, Hasher, Statement};

/// A token that the tiny model does not say in these tests.
const NEVER: u32 = 511;
const TEAM: Team = &[(1, 2), (2, LAYERS)];

impl Harness {
    /// The tiny model reads the start of a story, of which the player sends the middle.
    fn tiny_dare(&self, goals: &[&[u32]]) -> Dare {
        let story = story(5);
        let goals = goals.iter().map(|goal| self.tokens(goal));
        Dare {
            model: self.hash(model().id),
            before: self.tokens(&story[..2]),
            after: self.tokens(&story[4..]),
            words: 4,
            stop: NEVER,
            allowed: Vec::from_array(&self.env, [(0, NEVER)]),
            goals: Vec::from_iter(&self.env, goals),
            ..self.rules()
        }
    }

    fn stake_team(&self) {
        for (seed, _) in TEAM {
            self.stake(&Signer::new(&[*seed; 32]), STAKE);
        }
    }
}

#[test]
fn a_dare_from_opening_to_paying() {
    open_and_win(&Harness::new());
}

#[test]
#[ignore = "needs both contracts from `stellar contract build`"]
fn the_built_contracts_do_the_same() {
    open_and_win(&Harness::wasm());
}

fn open_and_win(h: &Harness) {
    let story = story(5);
    let (text, player) = (&story[2..4], h.person());
    // The player finds out on their own devices what the AI says to this.
    let (id, asked) = h.question(&h.tiny_dare(&[]), &player, text);
    let (_, draft) = solve(h, id, &asked, TEAM, None);
    let said = &draft.tokens;

    let rules = h.tiny_dare(&[&[NEVER], &said[1..3]]);
    let dare = h.dares.open(&rules, &PRIZE);
    let opened = Opened {
        dare,
        model: rules.model.clone(),
        owner: h.owner.clone(),
        prize: PRIZE,
    };
    assert_eq!(h.events(), [h.event(&opened)]);
    assert_eq!(h.balance(&h.owner), PURSE - PRIZE);
    assert_eq!((h.dares.dares(), h.dares.dare(&dare)), (1, rules));

    let note = h.note(dare, &player, text).unwrap();
    let until = h.now() + 24;
    assert_eq!(h.events(), [h.event(&Noted { dare, note, until })]);
    assert_eq!(h.balance(&player), PURSE - FEE);

    h.stake_team();
    let answer = h.bytes(&draft.bytes());
    let question = h.claim_with(dare, note, &player, text, &answer);
    assert_eq!(question, Ok(id), "the devices signed the right number");
    let claimed = Claimed {
        dare,
        question: id,
        note,
        player: player.clone(),
    };
    assert_eq!(h.events(), [h.event(&claimed)]);
    assert_eq!(h.balance(&player), PURSE - FEE - REWARD);
    let asked_now = h.swarm.question(&id);
    assert_eq!(asked_now.prompt, h.tokens(&story));
    assert_eq!(asked_now, asked);
    let status = h.dares.noted(&dare, &note);
    assert_eq!(status, Some(Note::Asked(player.clone(), id)));

    h.wait(WINDOW);
    assert_eq!(h.collect(dare), Ok(false), "nobody has told it yet");
    h.env.set_auths(&[]);
    assert!(h.tell(id), "anyone may do this");
    let heard = Heard {
        dare,
        question: id,
        note,
        right: true,
    };
    assert_eq!(h.events(), [h.event(&heard)]);
    let status = h.dares.noted(&dare, &note);
    assert_eq!(status, Some(Note::Right(player.clone())));

    assert_eq!(h.collect(dare), Ok(true), "and this");
    let ended = Ended {
        dare,
        to: player.clone(),
        prize: PRIZE,
        note: Some(note),
    };
    assert_eq!(h.events(), [h.event(&ended)]);
    assert_eq!(h.balance(&player), PURSE - FEE - REWARD + PRIZE);
    assert_eq!(h.collect(dare), refused(Error::Over));
}

/// A player's own devices say the word, but the AI does not. Somebody who has the model finds out
/// with nothing but what the swarm tells everyone.
#[test]
fn a_false_win_costs_the_stake_and_brings_nothing() {
    let h = Harness::new();
    let (text, cheater) = (&story(5)[2..4], h.person());
    let dare = h.dares.open(&h.tiny_dare(&[&[NEVER]]), &PRIZE);
    let (id, asked) = h.question(&h.dares.dare(&dare), &cheater, text);
    let lie = Cheat::Say {
        after: 6,
        token: NEVER,
    };
    let (_, draft) = solve(&h, id, &asked, TEAM, Some((1, lie)));
    h.stake_team();
    let note = h.note(dare, &cheater, text).unwrap();
    let answer = h.bytes(&draft.bytes());
    h.claim_with(dare, note, &cheater, text, &answer).unwrap();

    // The watcher runs the same layers on the same text, and finds the first work that differs.
    let mut read = asked.prompt.clone();
    read.append(&h.swarm.answer_to(&id).unwrap().tokens);
    let read: std::vec::Vec<u32> = read.iter().take(8).collect();
    let mut checker = honest((2, LAYERS), &read, 4);
    let signed = h.swarm.signed(&id, &1).unwrap().to_alloc_vec();
    let number = |at: usize| u32::from_le_bytes(signed[at..at + 4].try_into().unwrap());
    let statement = Statement {
        session: h.place(id),
        t: number(16),
        until: number(20),
        device: signed[24..56].try_into().unwrap(),
        signature: signed[56..120].try_into().unwrap(),
    };
    let works = signed[156..].as_chunks::<32>().0;
    let work = |t: u32| checker.work(t, &statement.device).unwrap();
    let is_right = |t: &u32| Hasher.hash(&[work(*t).as_flattened()]) == works[*t as usize];
    let wrong = (0..=statement.t).find(|t| !is_right(t)).unwrap();
    assert_eq!(wrong, 6);

    // The device did all the work, and then said another word. So nobody has to ask it anything.
    let mut opening = checker.opening(wrong).unwrap().to_vec();
    opening[32..64].copy_from_slice(&next_token(Some(NEVER)));
    let works = &works[wrong as usize..];
    let case = checker.accuse(&statement, wrong, works, &opening, None);
    let finder = h.hash([77; 32]);
    let loss = h.swarm.prove(&finder, &h.bytes(&case.unwrap().0));
    assert_eq!((loss.burned, loss.finder), (STAKE / 2, STAKE / 4));

    h.wait(WINDOW);
    assert!(h.tell(id));
    assert_eq!(h.dares.noted(&dare, &note), Some(Note::Wrong));
    assert_eq!(h.collect(dare), Ok(false));
    assert_eq!(h.dares.state(&dare).prize, PRIZE);
}
