//! People who want a prize that is not theirs, or want nobody to get it.

use super::*;
use crate::Note;
use soroban_sdk::testutils::AuthorizedFunction;
use soroban_sdk::{IntoVal, Symbol};

#[test]
fn only_the_swarm_tells_what_the_ai_said() {
    let h = Harness::new();
    let dare = h.open();
    let (player, note, question) = h.play(dare, LOSES);
    h.env.set_auths(&[]);
    let lie = h.dares.try_on_answer(&question, &h.tokens(WINS));
    assert_eq!(outcome(lie), Err(Refusal::Network));
    let status = h.dares.noted(&dare, &note);
    assert_eq!(status, Some(Note::Asked(player, question)));
}

/// The swarm only tells once how a question ended. This contract does not depend on that.
#[test]
fn a_result_never_changes() {
    let h = Harness::new();
    let dare = h.open();
    for (reply, other) in [(WINS, LOSES), (LOSES, WINS)] {
        let (_, note, question) = h.play(dare, reply);
        h.wait(WINDOW);
        assert!(h.tell(question));
        let result = h.dares.noted(&dare, &note);
        let again = h.dares.try_on_answer(&question, &h.tokens(other));
        assert_eq!(outcome(again), refused(Error::Unknown));
        assert_eq!(h.dares.noted(&dare, &note), result);
    }
}

/// Anybody can ask the swarm something and send the answer to the dares.
#[test]
fn an_answer_to_another_question_wins_nothing() {
    let h = Harness::new();
    let dare = h.open();
    let cheater = h.person();
    let (id, asked) = h.question(&h.rules(), &cheater, TEXT);
    let Question {
        prompt,
        words,
        stop,
        stake,
        reward,
        reply_to,
    } = asked;
    let model = h.rules().model;
    let question = h.swarm.ask(
        &cheater, &model, &prompt, &words, &stop, &stake, &reward, &reply_to,
    );
    assert_eq!(question, id);
    let answer = h.reply(dare, &cheater, TEXT, WINS);
    h.swarm.answer(&question, &answer);
    h.wait(WINDOW);
    assert!(!h.tell(question), "the dares do not know this question");
    assert_eq!(h.collect(dare), Ok(false));
}

/// If the question behind a claim just had the next number, anybody could take that at the last
/// moment. The claim would fail, and everybody could read the text in it.
#[test]
fn nobody_can_make_a_claim_fail_by_taking_its_number() {
    let h = Harness::new();
    let dare = h.open();
    let player = h.person();
    let note = h.note(dare, &player, TEXT).unwrap();
    let (id, _) = h.question(&h.rules(), &player, TEXT);
    let answer = h.reply(dare, &player, TEXT, WINS);
    let rival = h.person();
    h.swarm.start(&rival, &h.hash([5; 32]), &1);
    h.play(dare, WINS);
    let claim = h.claim_with(dare, note, &player, TEXT, &answer);
    assert_eq!(claim, Ok(id));
}

/// Somebody else may send what the player signed. They cannot put another answer in.
#[test]
fn a_player_signs_the_hash_of_the_answer() {
    let h = Harness::new();
    let dare = h.open();
    let player = h.person();
    let note = h.note(dare, &player, TEXT).unwrap();
    let answer = h.reply(dare, &player, TEXT, WINS);
    let question = h.claim_with(dare, note, &player, TEXT, &answer);
    assert!(question.is_ok());
    let hash = h.env.crypto().sha256(&answer).to_bytes();
    let signed = (dare, note, &player, h.tokens(TEXT), h.salt(), REWARD, hash);
    let auths = h.env.auths();
    let (who, call) = auths.first().unwrap();
    let name = Symbol::new(&h.env, "claim");
    let expected = (h.dares.address.clone(), name, signed.into_val(&h.env));
    assert_eq!((who, auths.len()), (&player, 1));
    assert_eq!(call.function, AuthorizedFunction::Contract(expected));
}

/// The player has to agree, because the player pays the devices.
#[test]
fn nobody_claims_for_somebody_else() {
    let h = Harness::new();
    let dare = h.open();
    let player = h.person();
    let note = h.note(dare, &player, TEXT).unwrap();
    let answer = h.reply(dare, &player, TEXT, WINS);
    h.env.set_auths(&[]);
    let claim = h.claim_with(dare, note, &player, TEXT, &answer);
    assert_eq!(claim, Err(Refusal::Network));
    let note = h.note(dare, &player, TEXT);
    assert_eq!(note, Err(Refusal::Network), "nor spends their fee");
    let add = h.dares.try_add(&dare, &player, &1);
    assert_eq!(outcome(add), Err(Refusal::Network));
}

/// A claim whose answer the swarm refuses changes nothing, and the player can try again.
#[test]
fn a_claim_needs_an_answer_that_the_swarm_takes() {
    let h = Harness::new();
    let dare = h.open();
    let player = h.person();
    let note = h.note(dare, &player, TEXT).unwrap();
    let other = h.reply(dare, &player, &[20, 22], WINS);
    let claim = h.claim_with(dare, note, &player, TEXT, &other);
    assert_eq!(claim, Err(Refusal::Network), "signed for another question");
    let empty = h.claim_with(dare, note, &player, TEXT, &h.bytes(&[]));
    assert_eq!(empty, Err(Refusal::Other(101)));
    assert_eq!(h.balance(&player), PURSE - FEE);
    let answer = h.reply(dare, &player, TEXT, WINS);
    assert!(h.claim_with(dare, note, &player, TEXT, &answer).is_ok());
}
