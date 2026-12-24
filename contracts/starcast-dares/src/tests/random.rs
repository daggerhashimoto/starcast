//! Random people play at random dares. This test keeps its own books about every note, and knows from
//! them who has to get each prize.

use super::tiny::random;
use super::*;
use crate::TIME_TO_CLAIM;
use std::collections::BTreeMap;
use std::vec::Vec as List;

const RUNS: u64 = 16;
const CALLS: u32 = 200;
/// Every call, named as often as it should be tried.
const KINDS: [&str; 24] = [
    "open", "add", "note", "note", "note", "note", "claim", "claim", "claim", "claim", "claim",
    "claim", "fall", "fall", "fall", "fall", "tell", "tell", "tell", "tell", "tell", "collect",
    "collect", "close",
];

/// A note, as this test remembers it.
struct Entry {
    player: Address,
    text: [u32; 2],
    until: u32,
    /// The question of its claim, and whether the reply holds a goal.
    claim: Option<(u64, bool)>,
    told: bool,
}

/// A dare, as this test remembers it.
struct Game {
    owner: Address,
    prize: i128,
    ends: Option<u32>,
    notes: List<Entry>,
}

impl Game {
    /// Whoever the rules give the prize to at this moment.
    fn heir(&self, now: u32) -> Option<Address> {
        for note in &self.notes {
            match note.claim {
                None if now > note.until => (),
                Some((_, false)) if note.told => (),
                Some((_, true)) if note.told => return Some(note.player.clone()),
                _ => return None,
            }
        }
        let has_ended = self.ends.is_some_and(|ends| now >= ends);
        has_ended.then(|| self.owner.clone())
    }
}

struct World {
    h: Harness,
    people: List<Address>,
    games: BTreeMap<u64, Game>,
}

impl World {
    fn new() -> Self {
        let h = Harness::new();
        let people = (0..4).map(|_| h.person()).collect();
        Self {
            h,
            people,
            games: BTreeMap::new(),
        }
    }

    /// Makes a call with random arguments. Whatever the contract does has to be what the books say.
    fn call(&mut self, kind: &str, dice: &mut impl FnMut(u32) -> u32) -> Outcome<()> {
        let (h, now) = (&self.h, self.h.now());
        let who = dice(4) as usize;
        let person = self.people[who].clone();
        // Most calls are about the last dares. The others are often over.
        let count = self.games.len() as u32;
        let dare = u64::from(count + 1 - dice(count.min(3) + 1));
        if kind == "open" {
            let rules = Dare {
                owner: person.clone(),
                ..h.rules()
            };
            let prize = i128::from(dice(PRIZE as u32 * 5 / 4));
            let dare = outcome(h.dares.try_open(&rules, &prize))?;
            let game = Game {
                owner: person,
                prize,
                ends: None,
                notes: List::new(),
            };
            assert!(self.games.insert(dare, game).is_none());
            return Ok(());
        }
        let Some(game) = self.games.get_mut(&dare) else {
            let missing = outcome(h.dares.try_collect(&dare));
            assert_eq!(missing, refused(Error::Unknown));
            return refused(Error::Unknown);
        };
        let can_fall = |question| {
            let share = h.swarm.answer_to(&question).unwrap().shares.get(0);
            let share = share.unwrap();
            now < share.final_from && !h.swarm.device(&share.device).caught
        };
        // One that has to do with this call, if there is any. Seldom one that it comes too late for.
        let also_late = dice(8) == 0;
        let fits = |note: &&mut Entry| match (kind, note.claim) {
            ("claim", claim) => claim.is_none() && (also_late || now <= note.until),
            ("fall", Some((question, _))) => !note.told && can_fall(question),
            (_, claim) => claim.is_some() && !note.told,
        };
        let mut notes: List<_> = (1..).zip(&mut game.notes).collect();
        notes.retain(|(_, note)| fits(note));
        let pick = dice(notes.len().max(1) as u32) as usize;
        let note = notes.into_iter().nth(pick);
        match kind {
            "add" => {
                let amount = i128::from(dice(PRIZE as u32 / 2));
                outcome(h.dares.try_add(&dare, &person, &amount))?;
                game.prize += amount;
            }
            "note" => {
                let text = [20 + dice(10), 20 + dice(12)];
                let number = h.note(dare, &person, &text)?;
                assert!(game.ends.is_none_or(|ends| now < ends));
                game.notes.push(Entry {
                    player: person,
                    text,
                    until: now + TIME_TO_CLAIM,
                    claim: None,
                    told: false,
                });
                assert_eq!(number, game.notes.len() as u32);
            }
            "claim" => {
                let (number, note) = note.ok_or(Refusal::Dares(Error::NotSealed))?;
                let wins = dice(3) == 0;
                let reply = if wins { WINS } else { LOSES };
                // Sometimes somebody else tries.
                let player = if dice(8) == 0 { &person } else { &note.player };
                let question = h.claim(dare, number, player, &note.text, reply)?;
                assert!(*player == note.player && now <= note.until);
                assert!(note.text[1] < 30);
                note.claim = Some((question, wins));
            }
            "fall" => {
                let (_, note) = note.ok_or(Refusal::Dares(Error::NotSealed))?;
                let (question, wins) = note.claim.as_mut().unwrap();
                h.bring_down(*question);
                *wins = false;
            }
            "tell" => {
                let (_, note) = note.ok_or(Refusal::Dares(Error::NotSealed))?;
                let (question, _) = note.claim.unwrap();
                match h.swarm.try_settle(&question, &true) {
                    Ok(told) => assert!(told.unwrap()),
                    Err(_) => return Err(Refusal::Network),
                }
                note.told = true;
            }
            "collect" => {
                let heir = game.heir(now);
                let before = heir.as_ref().map(|heir| h.balance(heir));
                let paid = h.collect(dare)?;
                assert_eq!(paid, heir.is_some());
                if let (Some(heir), Some(before)) = (heir, before) {
                    assert_eq!(h.balance(&heir) - before, game.prize);
                    game.prize = 0;
                }
            }
            "close" => {
                let ends = outcome(h.dares.try_close(&dare))?;
                assert!(game.ends.is_none());
                game.ends = Some(ends);
            }
            _ => unreachable!(),
        }
        Ok(())
    }
}

#[test]
fn whoever_was_first_gets_the_prize() {
    let mut done = BTreeMap::from(KINDS.map(|kind| (kind, 0)));
    for run in 1..=RUNS {
        let (mut world, mut dice) = (World::new(), random(run));
        for _ in 0..CALLS {
            let kind = KINDS[dice(KINDS.len() as u32) as usize];
            let result = world.call(kind, &mut dice);
            if result.is_ok() {
                *done.get_mut(kind).unwrap() += 1;
                for (dare, game) in &world.games {
                    assert_eq!(world.h.dares.state(dare).prize, game.prize, "{kind}");
                }
                world.h.count_money();
            }
            world.h.wait(if dice(25) == 0 { WINDOW } else { dice(3) });
        }
    }
    // Without this, the test could pass because nothing ever happened.
    assert!(done.values().all(|times| *times >= 20), "{done:?}");
}
