use soroban_sdk::contracterror;

/// Why a call was refused. The swarm and the token pass their own reasons through this contract. Those
/// are smaller numbers: 101 to 129 for the swarm, and below 100 for the token.
#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    /// There is no such dare, or no such question was asked for one.
    Unknown = 201,
    /// Nobody could win a dare with these rules.
    BadDare = 202,
    /// The prize would be more than half of the stake, or more than a hundred fees.
    TooMuch = 203,
    /// An amount is not above zero.
    BadAmount = 204,
    /// The token did not move the amount it was told to.
    BadTransfer = 205,
    /// The dare takes no more notes, or its prize is gone.
    Over = 206,
    /// There is no such note, or its text has been shown before.
    NotSealed = 207,
    /// The time to show the text behind the note has passed.
    TooLate = 208,
    /// The note was made for another text, salt or player.
    OtherText = 209,
    /// The text is too long, or has a token that players may not use.
    NotAllowed = 210,
}
