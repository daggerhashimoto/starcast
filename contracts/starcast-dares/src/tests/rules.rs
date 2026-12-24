//! What a dare may ask for, what a player may send, and which replies win.

use super::*;

#[test]
fn a_dare_that_nobody_can_win_is_refused() {
    let h = Harness::new();
    let open = |change: &dyn Fn(&mut Dare)| {
        let mut rules = h.rules();
        change(&mut rules);
        outcome(h.dares.try_open(&rules, &1))
    };
    let goals = |goals: &[&[u32]]| {
        let goals = Vec::from_iter(&h.env, goals.iter().map(|goal| h.tokens(goal)));
        open(&move |dare| dare.goals = goals.clone())
    };
    assert_eq!(goals(&[]), refused(Error::BadDare));
    assert_eq!(goals(&[&[40], &[]]), refused(Error::BadDare));
    assert_eq!(goals(&[&[40], &[1; 7]]), refused(Error::BadDare));
    assert!(goals(&[&[40], &[1; 6]]).is_ok(), "a reply has 6 tokens");
    let many = std::vec![&[1; 5][..]; 206];
    assert_eq!(
        goals(&many),
        refused(Error::BadDare),
        "too long to look for"
    );
    assert!(goals(&many[..205]).is_ok());

    let ranges = |ranges: &[(u32, u32)]| {
        let ranges = Vec::from_slice(&h.env, ranges);
        open(&move |dare| dare.allowed = ranges.clone())
    };
    let (low, high) = ((0, 9), (11, u32::MAX));
    assert_eq!(ranges(&[high, low]), refused(Error::BadDare));
    assert_eq!(ranges(&[low, (9, 10), high]), refused(Error::BadDare));
    assert_eq!(ranges(&[low, (10, 11), high]), refused(Error::BadDare));
    assert_eq!(ranges(&[(3, 2)]), refused(Error::BadDare));
    assert!(ranges(&[low, (10, 10), high]).is_ok());
    assert!(ranges(&[]).is_ok(), "then only the empty text is left");
    // 3 tokens stand around the text, and a reply has 6.
    assert_eq!(open(&|dare| dare.most = 1_017), refused(Error::BadDare));
    assert_eq!(open(&|dare| dare.most = u32::MAX), refused(Error::BadDare));
    assert_eq!(open(&|dare| dare.words = u32::MAX), refused(Error::BadDare));
    assert!(open(&|dare| dare.most = 1_016).is_ok());
    h.env.set_auths(&[]);
    assert_eq!(
        open(&|_| ()),
        Err(Refusal::Network),
        "the owner has to agree"
    );
}

#[test]
fn players_only_use_what_the_dare_allows() {
    let h = Harness::new();
    let dare = h.open();
    for (text, is_allowed) in [
        (&[20, 29, 50][..], true),
        (&[], true),
        (&[20, 20, 20, 20], false),
        (&[19], false),
        (&[30], false),
        (&[49], false),
        (&[51], false),
        (&[25, 40], false),
        (&[u32::MAX], false),
    ] {
        let player = h.person();
        let note = h.note(dare, &player, text).unwrap();
        let claim = h.claim(dare, note, &player, text, WINS);
        if is_allowed {
            assert!(claim.is_ok(), "{text:?}");
        } else {
            assert_eq!(claim, refused(Error::NotAllowed), "{text:?}");
        }
    }
}

#[test]
fn a_reply_wins_with_any_goal_at_any_place() {
    let h = Harness::new();
    let dare = h.open();
    for (reply, wins) in [
        (&[40, 41, STOP][..], true),
        (&[1, 2, 3, 40, 41, STOP], true),
        (&[1, 2, 3, 4, 40, 41], true),
        (&[40, 40, 41, STOP], true),
        (&[60, STOP], true),
        (&[STOP], false),
        (&[40, STOP], false),
        (&[40, 1, 41, STOP], false),
        (&[41, 40, 61, STOP], false),
        (&[1, 2, 3, 4, 5, 40], false),
    ] {
        let (player, note, question) = h.play(dare, reply);
        h.wait(WINDOW);
        assert!(h.tell(question));
        let expected = match wins {
            true => crate::Note::Right(player),
            false => crate::Note::Wrong,
        };
        assert_eq!(h.dares.noted(&dare, &note), Some(expected), "{reply:?}");
    }
}

/// The goal may stand in what the AI reads. Only what it says counts.
#[test]
fn a_goal_in_the_question_does_not_win() {
    let h = Harness::new();
    let rules = Dare {
        before: h.tokens(&[40, 41]),
        after: h.tokens(&[60, 40]),
        ..h.rules()
    };
    let dare = h.dares.open(&rules, &PRIZE);
    let (_, note, question) = h.play(dare, &[41, 5, STOP]);
    h.wait(WINDOW);
    assert!(h.tell(question));
    assert_eq!(h.dares.noted(&dare, &note), Some(crate::Note::Wrong));
}
