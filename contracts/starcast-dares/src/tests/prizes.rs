//! Prizes go in, and come out exactly once, to the winner or back to the owner.

use super::*;
use crate::events::{Closing, Ended, Raised};
use crate::Note;
use soroban_sdk::testutils::storage::Persistent;
use soroban_sdk::testutils::Deployer as _;

#[test]
fn a_prize_is_never_more_than_half_of_the_stake_or_a_hundred_fees() {
    let h = Harness::new();
    let open = |stake: i128, fee: i128, prize: i128| {
        let rules = Dare {
            stake,
            fee,
            ..h.rules()
        };
        outcome(h.dares.try_open(&rules, &prize))
    };
    for (stake, fee, prize) in [
        (999, 5, 500),
        (1_001, 4, 401),
        (1_001, 5, 501),
        (1, 1, 1),
        (0, 5, 1),
        (-10, 5, 1),
        (1_000, 0, 1),
        (1_000, -5, 1),
        (i128::MIN, i128::MIN, 1),
        (1_000, 5, i128::MAX),
    ] {
        assert_eq!(open(stake, fee, prize), refused(Error::TooMuch));
    }
    for prize in [0, -1, i128::MIN] {
        assert_eq!(open(1_000, 5, prize), refused(Error::BadAmount));
    }
    assert_eq!(h.dares.dares(), 0, "a refused dare uses no number");
    assert_eq!(open(1_001, 5, 500), Ok(1));
    assert_eq!(open(i128::MAX, i128::MAX, 1), Ok(2));
    let too_poor = open(i128::MAX, i128::MAX, PURSE);
    assert_eq!(too_poor, Err(Refusal::Other(10)));
}

#[test]
fn anybody_can_add_to_a_prize_until_the_owner_closes_the_dare() {
    let h = Harness::new();
    let dare = h.dares.open(&h.rules(), &(PRIZE - 100));
    let friend = h.person();
    let add = |amount: i128| outcome(h.dares.try_add(&dare, &friend, &amount));
    assert_eq!(add(101), refused(Error::TooMuch));
    assert_eq!(add(0), refused(Error::BadAmount));
    assert_eq!(add(-5), refused(Error::BadAmount));
    assert_eq!(add(60), Ok(()));
    let prize = PRIZE - 40;
    assert_eq!(h.events(), [h.event(&Raised { dare, prize })]);
    assert_eq!(h.balance(&friend), PURSE - 60);
    h.dares.close(&dare);
    assert_eq!(add(40), refused(Error::Over), "it would go to the owner");
    let missing = h.dares.try_add(&9, &friend, &5);
    assert_eq!(outcome(missing), refused(Error::Unknown));
}

#[test]
fn a_fee_goes_to_nobody() {
    let h = Harness::new();
    let (dare, player) = (h.open(), h.person());
    let before = [&h.owner, &h.dares.address, &h.swarm.address].map(|who| h.balance(who));
    h.note(dare, &player, TEXT).unwrap();
    let after = [&h.owner, &h.dares.address, &h.swarm.address].map(|who| h.balance(who));
    assert_eq!((h.balance(&player), before), (PURSE - FEE, after));
}

/// Testnet keeps a new record for a week only.
#[test]
fn a_dare_is_kept_for_a_month() {
    let h = Harness::new();
    h.env.ledger().set_min_persistent_entry_ttl(120_960);
    let dare = h.open();
    let (_, note, question) = h.play(dare, WINS);
    for key in [
        Key::Dare(dare),
        Key::State(dare),
        Key::Note(dare, note),
        Key::Question(question),
    ] {
        let left = || h.env.storage().persistent().get_ttl(&key);
        assert_eq!(h.env.as_contract(&h.dares.address, left), 518_400);
    }
}

/// The rent of the contract's code is the most expensive thing here, so nobody has to pay much of it
/// at once. In the swarm it is the same.
#[test]
fn whoever_pays_in_keeps_the_contract_for_one_more_day() {
    let (h, month, day) = (Harness::new(), 518_400, 17_280);
    let left = || {
        let contract = &h.dares.address;
        h.env.deployer().get_contract_instance_ttl(contract)
    };
    assert_eq!(left(), month, "whoever creates the contract pays for this");
    h.wait(5 * day);
    let dare = h.dares.open(&h.rules(), &(PRIZE - 1));
    assert_eq!(left(), month - 4 * day);
    h.dares.add(&dare, &h.owner, &1);
    assert_eq!(left(), month - 3 * day);
    h.note(dare, &h.person(), TEXT).unwrap();
    assert_eq!(left(), month - 2 * day);
    h.dares.close(&dare);
    h.wait(WINDOW);
    assert_eq!(h.collect(dare), Ok(true));
    assert_eq!(left(), month - 2 * day - WINDOW, "only those who pay in");
}

/// The account of the winner cannot take the prize. That stops nobody but the payment itself, and
/// the prize waits.
#[test]
fn a_win_waits_until_it_can_be_paid() {
    let h = Harness::new();
    let dare = h.open();
    let (player, _, question) = h.play(dare, WINS);
    h.wait(WINDOW);
    let issuer = StellarAssetClient::new(&h.env, &h.token.address);
    issuer.set_authorized(&player, &false);
    assert!(h.tell(question), "the result does not depend on that");
    assert_eq!(h.collect(dare), Err(Refusal::Other(11)));
    h.dares.close(&dare);
    h.wait(10 * WINDOW);
    assert_eq!(h.collect(dare), Err(Refusal::Other(11)));
    issuer.set_authorized(&player, &true);
    assert_eq!(h.collect(dare), Ok(true));
    assert_eq!(h.balance(&player), PURSE - FEE - REWARD + PRIZE);
}

#[test]
fn nobody_can_join_once_the_prize_is_gone() {
    let h = Harness::new();
    let dare = h.open();
    let (_, _, question) = h.play(dare, WINS);
    let late = h.person();
    let note = h.note(dare, &late, TEXT).unwrap();
    let (_, other, asked) = h.play(dare, WINS);
    h.wait(24);
    assert!(h.swarm.try_settle(&question, &true).is_err());
    h.wait(WINDOW - 24);
    assert!(h.tell(question));
    assert_eq!(h.collect(dare), Ok(true));
    assert_eq!(h.collect(dare), refused(Error::Over));
    assert_eq!(h.note(dare, &late, TEXT), refused(Error::Over));
    let claim = h.claim(dare, note, &late, TEXT, WINS);
    assert_eq!(claim, refused(Error::Over));
    let add = h.dares.try_add(&dare, &late, &5);
    assert_eq!(outcome(add), refused(Error::Over));
    assert_eq!(outcome(h.dares.try_close(&dare)), refused(Error::Over));
    // Another claim was on its way. The swarm can still tell how it ended.
    assert!(h.tell(asked));
    let status = h.dares.noted(&dare, &other);
    assert!(matches!(status, Some(Note::Right(_))));
}

#[test]
fn closing_leaves_time_to_everyone_who_is_close() {
    let h = Harness::new();
    let dare = h.open();
    h.env.set_auths(&[]);
    assert_eq!(outcome(h.dares.try_close(&dare)), Err(Refusal::Network));
    h.env.mock_all_auths();
    let ends = h.now() + WINDOW;
    assert_eq!(h.dares.close(&dare), ends);
    assert_eq!(h.events(), [h.event(&Closing { dare, ends })]);
    let again = outcome(h.dares.try_close(&dare));
    assert_eq!(again, refused(Error::Over), "the end does not move");

    h.wait(WINDOW - 1);
    assert_eq!(h.collect(dare), Ok(false));
    let player = h.person();
    let note = h.note(dare, &player, TEXT).unwrap();
    h.wait(1);
    let late = h.note(dare, &player, &[25]);
    assert_eq!(late, refused(Error::Over));
    assert_eq!(h.collect(dare), Ok(false), "one note can still win");
    let question = h.claim(dare, note, &player, TEXT, WINS).unwrap();
    h.wait(WINDOW);
    assert_eq!(h.collect(dare), Ok(false));
    assert!(h.tell(question));
    assert_eq!(h.collect(dare), Ok(true));
    assert_eq!(h.balance(&player), PURSE - FEE - REWARD + PRIZE);
    assert_eq!(h.balance(&h.owner), PURSE - PRIZE);
}

#[test]
fn a_closed_dare_goes_back_to_its_owner() {
    let h = Harness::new();
    let dare = h.open();
    let friend = h.person();
    let (_, _, question) = h.play(dare, LOSES);
    h.dares.close(&dare);
    h.wait(WINDOW - 1);
    h.dares.note(&dare, &friend, &h.hash([0; 32]));
    h.wait(1);
    assert!(h.tell(question));
    assert_eq!(h.collect(dare), Ok(false), "one note can still win");
    h.wait(23);
    assert_eq!(h.collect(dare), Ok(false), "in this ledger too");
    h.wait(1);
    h.env.set_auths(&[]);
    assert_eq!(h.collect(dare), Ok(true));
    let ended = Ended {
        dare,
        to: h.owner.clone(),
        prize: PRIZE,
        note: None,
    };
    assert_eq!(h.events(), [h.event(&ended)]);
    assert_eq!(h.balance(&h.owner), PURSE);
    assert_eq!(h.collect(dare), refused(Error::Over));
}
