//! Who is first, and until when a text counts.

use super::*;
use crate::events::Ended;
use crate::{Note, TIME_TO_CLAIM};

#[test]
fn a_note_stands_for_one_text_of_one_player_in_one_dare() {
    let h = Harness::new();
    let (dare, other_dare) = (h.open(), h.open());
    let (player, thief) = (h.person(), h.person());
    let note = h.note(dare, &player, TEXT).unwrap();
    h.note(other_dare, &thief, &[29]).unwrap();
    let claim = |dare, who, text: &[u32]| h.claim(dare, note, who, text, WINS);
    assert_eq!(claim(dare, &player, &[20, 22]), refused(Error::OtherText));
    assert_eq!(claim(dare, &player, &[20]), refused(Error::OtherText));
    assert_eq!(claim(dare, &thief, TEXT), refused(Error::OtherText));
    assert_eq!(claim(other_dare, &player, TEXT), refused(Error::OtherText));
    let answer = h.reply(dare, &player, TEXT, WINS);
    let (text, salt) = (h.tokens(TEXT), h.hash([8; 32]));
    let claim = h
        .dares
        .try_claim(&dare, &note, &player, &text, &salt, &REWARD, &answer);
    assert_eq!(outcome(claim), refused(Error::OtherText), "another salt");
    assert!(h.claim_with(dare, note, &player, TEXT, &answer).is_ok());
}

#[test]
fn a_text_has_to_be_shown_in_time_and_only_once() {
    let h = Harness::new();
    let (dare, player) = (h.open(), h.person());
    for late in [false, true] {
        let note = h.note(dare, &player, &[20, 21 + u32::from(late)]).unwrap();
        h.wait(TIME_TO_CLAIM + u32::from(late));
        let claim = h.claim(dare, note, &player, &[20, 21 + u32::from(late)], WINS);
        if late {
            assert_eq!(claim, refused(Error::TooLate));
        } else {
            assert!(claim.is_ok());
        }
    }
    let again = h.claim(dare, 1, &player, TEXT, WINS);
    assert_eq!(again, refused(Error::NotSealed));
    let missing = h.claim(dare, 3, &player, TEXT, WINS);
    assert_eq!(missing, refused(Error::NotSealed));
    let nowhere = h.claim_with(9, 1, &player, TEXT, &h.bytes(&[]));
    assert_eq!(nowhere, refused(Error::Unknown));
}

#[test]
fn the_first_right_note_wins_whoever_is_done_first() {
    for (first_reply, winner) in [(WINS, 1), (LOSES, 2)] {
        let h = Harness::new();
        let (dare, first, second) = (h.open(), h.person(), h.person());
        assert_eq!(h.note(dare, &first, TEXT), Ok(1));
        assert_eq!(h.note(dare, &second, TEXT), Ok(2));
        let second_question = h.claim(dare, 2, &second, TEXT, WINS).unwrap();
        h.wait(TIME_TO_CLAIM);
        let first_question = h.claim(dare, 1, &first, TEXT, first_reply).unwrap();
        h.wait(WINDOW - TIME_TO_CLAIM);
        assert!(h.tell(second_question));
        assert_eq!(h.collect(dare), Ok(false), "the first is not done");
        h.wait(TIME_TO_CLAIM);
        assert_eq!(h.collect(dare), Ok(false), "nobody has told it");
        assert!(h.tell(first_question));
        assert_eq!(h.collect(dare), Ok(true));
        let ended = Ended {
            dare,
            to: if winner == 1 { &first } else { &second }.clone(),
            prize: PRIZE,
            note: Some(winner),
        };
        assert_eq!(h.events(), [h.event(&ended)]);
        let paid = [&first, &second].map(|who| h.balance(who) + FEE + REWARD - PURSE);
        let expected = [1, 2].map(|note| if note == winner { PRIZE } else { 0 });
        assert_eq!(paid, expected);
        assert_eq!(h.dares.state(&dare).next, winner);
    }
}

#[test]
fn a_note_that_nobody_shows_holds_up_others_only_for_a_moment() {
    let h = Harness::new();
    let dare = h.open();
    let blocker = h.person();
    for _ in 0..120 {
        h.dares.note(&dare, &blocker, &h.hash([0; 32]));
    }
    assert_eq!(h.balance(&blocker), PURSE - 120 * FEE);
    let (_, note, question) = h.play(dare, WINS);
    assert_eq!(note, 121);
    assert_eq!(h.collect(dare), Ok(false));
    assert_eq!(h.dares.state(&dare).next, 1, "these could still be shown");

    h.wait(WINDOW);
    assert!(h.tell(question));
    for next in [51, 101] {
        assert_eq!(h.collect(dare), Ok(false), "one call passes 50");
        assert_eq!(h.dares.state(&dare).next, next);
    }
    assert_eq!(h.collect(dare), Ok(true));
}

/// Whoever copies a text that somebody has just shown is behind them.
#[test]
fn a_copy_is_always_later() {
    let h = Harness::new();
    let dare = h.open();
    let (player, _, question) = h.play(dare, WINS);
    let (copier, _, copy) = h.play(dare, WINS);
    h.wait(WINDOW);
    assert!(h.tell(copy) && h.tell(question));
    assert_eq!(h.collect(dare), Ok(true));
    assert_eq!(h.balance(&player), PURSE - FEE - REWARD + PRIZE);
    assert_eq!(h.balance(&copier), PURSE - FEE - REWARD);

    // Somebody could send the same hash before the player does. It is of no use to them.
    let (dare, player) = (h.open(), h.person());
    let hash = h.sealed(dare, &player, TEXT);
    assert_eq!(h.dares.note(&dare, &copier, &hash), 1);
    let claim = h.claim(dare, 1, &copier, TEXT, WINS);
    assert_eq!(claim, refused(Error::OtherText));
    assert!(h.claim(dare, 1, &player, TEXT, WINS).is_ok());
}

/// The answer is there from the first moment, so nobody can be faster with a wrong one. If the
/// device behind it falls silent, others have a whole `window` to repair it.
#[test]
fn a_reply_that_fell_can_be_repaired() {
    let h = Harness::new();
    let dare = h.open();
    let (player, note, question) = h.play(dare, WINS);
    let mut stranger = h.reply(dare, &player, TEXT, LOSES);
    let early = h.swarm.try_answer(&question, &stranger);
    assert_eq!(early.unwrap_err().unwrap(), starcast_swarm::Error::Answered);

    h.bring_down(question);
    h.wait(WINDOW - 1);
    stranger = h.reply(dare, &player, TEXT, WINS);
    h.swarm.answer(&question, &stranger);
    h.wait(WINDOW);
    assert!(h.tell(question));
    let status = h.dares.noted(&dare, &note);
    assert_eq!(status, Some(Note::Right(player.clone())));
    assert_eq!(h.collect(dare), Ok(true));
    assert_eq!(h.balance(&player), PURSE - FEE - REWARD + PRIZE);
}

#[test]
fn a_reply_that_nobody_repairs_does_not_win() {
    let h = Harness::new();
    let dare = h.open();
    let (_, note, question) = h.play(dare, WINS);
    h.bring_down(question);
    h.wait(WINDOW - 1);
    let settle = h.swarm.try_settle(&question, &true);
    assert_eq!(settle.unwrap_err().unwrap(), starcast_swarm::Error::Caught);
    h.wait(1);
    assert!(h.tell(question));
    assert_eq!(h.dares.noted(&dare, &note), Some(Note::Wrong));
    assert_eq!(h.collect(dare), Ok(false));
    assert_eq!(h.dares.state(&dare).next, 2, "it holds up nobody");
}
