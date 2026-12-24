use soroban_sdk::contracterror;
use whole_ai::Reject;

/// Why a call was refused. The payment token passes its own reasons through this contract. Those
/// are smaller numbers: 10 if somebody has too little of it, 13 if an account cannot hold it.
#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    /// The bytes have the wrong length or name something that does not exist.
    Malformed = 101,
    /// These are not the lists or the row that the device signed.
    NotSigned = 102,
    /// A weight is not part of the model.
    NotTheModel = 103,
    /// The device was right.
    NoFault = 104,
    /// The contract cannot be set up with these numbers.
    BadSetup = 105,
    /// An amount is not above zero, or the amounts add up to more than exists.
    BadAmount = 106,
    /// The token did not move the amount it was told to.
    BadTransfer = 107,
    /// This, or a proof about it, is too long for a transaction or for an entry of the ledger.
    TooLong = 108,
    /// There is no such session, question or dispute.
    Unknown = 109,
    /// The question is about another model.
    OtherModel = 110,
    /// The device was caught, so its key is worth nothing any more.
    Caught = 111,
    /// The ledger from which on this is possible has not come yet.
    TooEarly = 112,
    /// The last ledger at which this was possible has passed.
    TooLate = 113,
    /// The device did not ask to leave.
    NotLeaving = 114,
    /// A dispute against the device can still go on, or an answer can still fall because of it.
    Bound = 115,
    /// The session or question is over.
    Stopped = 116,
    /// `stop` has to come first.
    NotStopped = 117,
    /// There is no money to pay out, or no post to pass on.
    Empty = 118,
    /// The reward of a question does not change, and `settle` pays it.
    IsQuestion = 119,
    /// The dispute waits for something else.
    OtherStep = 120,
    /// The question has an answer that still stands.
    Answered = 121,
    /// The question has no answer.
    NotAnswered = 122,
    /// The question is empty, or the words of the answer do not end where they must.
    BadText = 123,
    /// The slices do not follow each other from the first layer to the last.
    BadSlices = 124,
    /// The stake is less than twice the reward, or a device has less than that for this answer besides
    /// what stands behind its other ones.
    LowStake = 125,
    /// A device behind the answer stops explaining it before the answer can be final.
    ShortUntil = 126,
    /// The answer cannot be told to this address, because no contract is there.
    NotAContract = 127,
    /// The finder is the accused device, or was caught itself.
    BadFinder = 128,
    /// The same person has asked or started exactly this before, or this very dispute is still open.
    /// With another reward or deposit it is a new question or session.
    Again = 129,
}

impl From<Reject> for Error {
    fn from(reject: Reject) -> Self {
        match reject {
            Reject::Malformed => Self::Malformed,
            Reject::NotSigned => Self::NotSigned,
            Reject::NotTheModel => Self::NotTheModel,
            Reject::NoFault => Self::NoFault,
        }
    }
}
