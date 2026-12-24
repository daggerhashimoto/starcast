//! What JavaScript calls.
//!
//! JavaScript makes room with [`input`], writes its bytes there and calls a function. The function
//! returns the length of its answer, which starts at [`output`], or a negative number: a [`Refusal`].
//! Sections of a model are large and arrive piece by piece, so they have their own place, [`room`].
//! Numbers are little-endian. `web/src/swarm/engine.ts` is the other side.

use crate::accuse::{Difference, Statement, Unproven};
use crate::cheat::Cheat;
use crate::kernels::exercise_sum;
use crate::model::{BadModel, Checker, Model};
use crate::sign::{is_signed, pay_message, Device, Session};
use crate::slice::{BadInput, Input, Slice};
use crate::{hash, Hasher};
use bytemuck::{cast_slice, pod_collect_to_vec};
use std::cell::RefCell;
use whole_ai::judge::{entry_hash, is_opening as fits, Hash};
use whole_ai::layout::Work;
use whole_ai::{examine, Config, Reject, Verdict};

/// Why nothing came back.
#[repr(i32)]
enum Refusal {
    Input = -1,
    Config = -2,
    Length = -3,
    Fingerprint = -4,
    Limits = -5,
    Slice = -6,
    NoDevice = -7,
    BadSignature = -8,
    Same = -9,
    Hidden = -10,
    Rejected = -11,
    Missing = -12,
}

impl From<BadInput> for Refusal {
    fn from(_: BadInput) -> Self {
        Self::Input
    }
}

impl From<BadModel> for Refusal {
    fn from(why: BadModel) -> Self {
        match why {
            BadModel::Config => Self::Config,
            BadModel::Length => Self::Length,
            BadModel::Fingerprint => Self::Fingerprint,
            BadModel::Limits => Self::Limits,
            BadModel::Slice => Self::Slice,
        }
    }
}

impl From<Unproven> for Refusal {
    fn from(why: Unproven) -> Self {
        match why {
            Unproven::Same => Self::Same,
            Unproven::Hidden => Self::Hidden,
            Unproven::NotSigned => Self::BadSignature,
            Unproven::Missing => Self::Missing,
            Unproven::Rejected(_) => Self::Rejected,
        }
    }
}

impl From<Reject> for Refusal {
    fn from(_: Reject) -> Self {
        Self::Rejected
    }
}

type Answer = Result<Vec<u8>, Refusal>;

#[derive(Default)]
struct State {
    input: Vec<u8>,
    output: Vec<u8>,
    section: Vec<u8>,
    checker: Option<Checker>,
    device: Option<Device>,
    slices: Vec<Option<Slice>>,
}

impl State {
    /// A slice with all its hashes in place.
    fn slice(&mut self, slice: u32) -> Result<&mut Slice, Refusal> {
        let slice = self.fresh(slice)?;
        slice.settle();
        Ok(slice)
    }

    /// A slice that may still have hashes to do.
    fn fresh(&mut self, slice: u32) -> Result<&mut Slice, Refusal> {
        let slot = self.slices.get_mut(slice as usize);
        slot.and_then(Option::as_mut).ok_or(Refusal::Slice)
    }
}

thread_local!(static STATE: RefCell<State> = RefCell::default());

fn answer(work: impl FnOnce(&mut State, &[u8]) -> Answer) -> i32 {
    STATE.with_borrow_mut(|state| {
        let input = std::mem::take(&mut state.input);
        match work(state, &input) {
            Ok(output) => {
                state.output = output;
                state.output.len() as i32
            }
            Err(refusal) => refusal as i32,
        }
    })
}

/// Lets [`crate::wasm_convert`] work in the room for sections.
pub(crate) fn in_room(work: impl FnOnce(&mut [u8], &[u8]) -> Result<Vec<u8>, BadModel>) -> i32 {
    answer(|state, input| Ok(work(&mut state.section, input)?))
}

/// Reads the parts of an input.
struct Parts<'a>(&'a [u8]);

impl<'a> Parts<'a> {
    fn take(&mut self, bytes: usize) -> Result<&'a [u8], Refusal> {
        let (head, rest) = self.0.split_at_checked(bytes).ok_or(Refusal::Input)?;
        self.0 = rest;
        Ok(head)
    }

    fn array<const N: usize>(&mut self) -> Result<[u8; N], Refusal> {
        self.take(N)?.try_into().map_err(|_| Refusal::Input)
    }

    fn u32(&mut self) -> Result<u32, Refusal> {
        self.array().map(u32::from_le_bytes)
    }

    fn u64(&mut self) -> Result<u64, Refusal> {
        self.array().map(u64::from_le_bytes)
    }

    fn config(&mut self) -> Result<Config, Refusal> {
        let config = Config::from_bytes(&self.array()?);
        if config.is_valid() {
            Ok(config)
        } else {
            Err(Refusal::Config)
        }
    }

    fn session(&mut self) -> Result<Session, Refusal> {
        let (network, contract, id) = (self.array()?, self.array()?, self.u64()?);
        Ok(Session {
            network,
            contract,
            id,
        })
    }

    fn statement(&mut self) -> Result<Statement, Refusal> {
        let session = self.session()?;
        let (t, until) = (self.u32()?, self.u32()?);
        let (device, signature) = (self.array()?, self.array()?);
        Ok(Statement {
            session,
            t,
            until,
            device,
            signature,
        })
    }

    /// A length and that many bytes.
    fn sized(&mut self) -> Result<&'a [u8], Refusal> {
        let bytes = self.u32()?;
        self.take(bytes as usize)
    }

    /// The rest: what [`works`] returned for some positions. Only `in`, `out` and the body are signed.
    fn works(&mut self) -> Result<impl Iterator<Item = &'a [u8]>, Refusal> {
        match self.0.as_chunks::<128>() {
            (works, []) => Ok(works.iter().map(|work| &work[..96])),
            _ => Err(Refusal::Input),
        }
    }

    fn hashes(&mut self) -> Result<&'a [Hash], Refusal> {
        let (hashes, rest) = self.sized()?.as_chunks();
        if rest.is_empty() {
            Ok(hashes)
        } else {
            Err(Refusal::Input)
        }
    }
}

/// Device, position, fault (4 numbers), guilty, what was said, what is right, and the case itself.
fn judged(case: &[u8], verdict: &Verdict) -> Vec<u8> {
    [
        &verdict.device[..],
        &verdict.position.to_le_bytes(),
        &verdict.fault.to_bytes(),
        &u32::from(verdict.guilty).to_le_bytes(),
        &verdict.said.to_le_bytes(),
        &verdict.right.to_le_bytes(),
        case,
    ]
    .concat()
}

/// Makes room for the next input.
#[no_mangle]
pub extern "C" fn input(bytes: usize) -> *mut u8 {
    STATE.with_borrow_mut(|state| {
        state.input = vec![0; bytes];
        state.input.as_mut_ptr()
    })
}

/// Makes room for a section of a model. It stays until [`add`] takes it.
#[no_mangle]
pub extern "C" fn room(bytes: usize) -> *mut u8 {
    STATE.with_borrow_mut(|state| {
        state.section = Vec::new();
        state.section = vec![0; bytes];
        state.section.as_mut_ptr()
    })
}

/// Where the last answer starts.
#[no_mangle]
pub extern "C" fn output() -> *const u8 {
    STATE.with_borrow(|state| state.output.as_ptr())
}

/// Multiplies made-up numbers, `2^24` of them, so that JavaScript can see how fast this device is.
#[no_mangle]
pub extern "C" fn exercise() -> i32 {
    answer(|_, _| Ok(exercise_sum().to_le_bytes().to_vec()))
}

/// The same in the quick way.
#[cfg(quick)]
#[no_mangle]
pub extern "C" fn exercise_quick() -> i32 {
    answer(|_, _| Ok(crate::quick::exercise_sum().to_le_bytes().to_vec()))
}

/// Multiplies a row of so many numbers with the rows of weights behind it in the input.
#[cfg(quick)]
#[no_mangle]
pub extern "C" fn products(columns: u32) -> i32 {
    answer(|_, input| {
        let (x, rows) = input
            .split_at_checked(2 * columns as usize)
            .ok_or(Refusal::Input)?;
        Ok(cast_slice(&crate::quick::products(x, rows)).to_vec())
    })
}

/// SHA-256 of the input.
#[no_mangle]
pub extern "C" fn digest() -> i32 {
    answer(|_, input| Ok(hash(&[input]).to_vec()))
}

/// Takes the 32 secret bytes of this device and returns its public key.
#[no_mangle]
pub extern "C" fn become_device() -> i32 {
    answer(|state, input| {
        let device = Device::new(input.try_into().map_err(|_| Refusal::Input)?);
        let key = device.key().to_vec();
        state.device = Some(device);
        Ok(key)
    })
}

/// Signs the input with the key of this device.
#[no_mangle]
pub extern "C" fn sign() -> i32 {
    answer(|state, input| {
        let device = state.device.as_ref().ok_or(Refusal::NoDevice)?;
        Ok(device.sign(input).to_vec())
    })
}

/// Input: key, signature, message. Returns nothing, or refuses.
#[no_mangle]
pub extern "C" fn verify() -> i32 {
    answer(|_, input| {
        let mut parts = Parts(input);
        let (key, signature) = (parts.array()?, parts.array()?);
        if is_signed(&key, parts.0, &signature) {
            Ok(Vec::new())
        } else {
            Err(Refusal::BadSignature)
        }
    })
}

/// Input: session, number, then a key and a total (i128) per device. Returns the message to sign.
#[no_mangle]
pub extern "C" fn payment() -> i32 {
    answer(|_, input| {
        let mut parts = Parts(input);
        let (session, number) = (parts.session()?, parts.u64()?);
        let mut totals = Vec::new();
        while !parts.0.is_empty() {
            totals.push((parts.array()?, i128::from_le_bytes(parts.array()?)));
        }
        Ok(pay_message(&session, number, &totals))
    })
}

/// Input: config and roots. Returns the fingerprint of the model.
#[no_mangle]
pub extern "C" fn fingerprint() -> i32 {
    answer(|_, input| Ok(Model::from_bytes(input)?.id.to_vec()))
}

/// Input: config and roots. Returns the number of the new slice, 4 bytes.
#[no_mangle]
pub extern "C" fn open(lo: u32, hi: u32) -> i32 {
    answer(|state, input| {
        let slice = Slice::new(Model::from_bytes(input)?, lo, hi)?;
        let free = state.slices.iter().position(Option::is_none);
        let number = free.unwrap_or(state.slices.len());
        if number == state.slices.len() {
            state.slices.push(None);
        }
        state.slices[number] = Some(slice);
        Ok((number as u32).to_le_bytes().to_vec())
    })
}

#[no_mangle]
pub extern "C" fn close(slice: u32) {
    STATE.with_borrow_mut(|state| {
        if let Some(slot) = state.slices.get_mut(slice as usize) {
            *slot = None;
        }
    });
}

/// Shares what other slices of the model have by now, and returns the numbers of the sections that are
/// still missing.
#[no_mangle]
pub extern "C" fn missing(slice: u32) -> i32 {
    answer(|state, _| {
        let slot = state.slices.get_mut(slice as usize);
        let mut own = slot.and_then(Option::take).ok_or(Refusal::Slice)?;
        state.slices.iter().flatten().for_each(|s| own.share(s));
        let missing = own.missing();
        state.slices[slice as usize] = Some(own);
        Ok(cast_slice(&missing).to_vec())
    })
}

/// Input: config and roots. Returns the number of bytes of a section, 4 bytes.
#[no_mangle]
pub extern "C" fn size(section: u32) -> i32 {
    answer(|_, input| {
        let bytes = Model::from_bytes(input)?.section_bytes(section)?;
        Ok((bytes as u32).to_le_bytes().to_vec())
    })
}

/// Takes the bytes in [`room`] as a section of the model.
#[no_mangle]
pub extern "C" fn add(slice: u32, section: u32) -> i32 {
    answer(|state, _| {
        let bytes = std::mem::take(&mut state.section);
        state.slice(slice)?.add(section, bytes)?;
        Ok(Vec::new())
    })
}

/// Starts to check a section that is kept somewhere else. Input: config and roots.
#[no_mangle]
pub extern "C" fn check(section: u32) -> i32 {
    answer(|state, input| {
        state.checker = Some(Checker::new(&Model::from_bytes(input)?, section)?);
        Ok(Vec::new())
    })
}

/// Input: the next bytes of the section that is being checked.
#[no_mangle]
pub extern "C" fn check_piece() -> i32 {
    answer(|state, input| {
        state.checker.as_mut().ok_or(Refusal::Input)?.take(input)?;
        Ok(Vec::new())
    })
}

/// Returns nothing if all of the section came and belongs to the model, or refuses.
#[no_mangle]
pub extern "C" fn check_end() -> i32 {
    answer(|state, _| {
        state.checker.take().ok_or(Refusal::Input)?.finish()?;
        Ok(Vec::new())
    })
}

/// Makes the slice dishonest. `kind`: 0 changes one number, 1 skips a layer, 2 uses coarse weights,
/// 3 says the token `index` after the position `from`.
#[no_mangle]
pub extern "C" fn cheat(
    slice: u32,
    kind: u32,
    from: u32,
    layer: u32,
    place: u32,
    index: u32,
) -> i32 {
    answer(|state, _| {
        let slice = state.slice(slice)?;
        let entry = slice.model().config.entry(place).ok_or(Refusal::Input)?;
        slice.cheat(match kind {
            0 => Cheat::Nudge {
                from,
                layer,
                entry,
                index,
            },
            1 => Cheat::Skip { from, layer },
            2 => Cheat::Cheap,
            3 => Cheat::Say {
                after: from,
                token: index,
            },
            _ => return Err(Refusal::Input),
        });
        Ok(Vec::new())
    })
}

/// Input: tokens for a slice that starts at layer 0, rows otherwise. Returns the rows to pass on, or
/// the next tokens from position `asked` on if the slice ends with the last layer. The hashes are
/// done later, when something needs them.
#[no_mangle]
pub extern "C" fn run(slice: u32, from: u32, asked: u32) -> i32 {
    answer(|state, input| {
        let slice = state.fresh(slice)?;
        if !input.len().is_multiple_of(4) || !slice.missing().is_empty() {
            return Err(Refusal::Input);
        }
        let passed = entering(slice, input, |slice, input| {
            slice.run_ahead(from, input, asked)
        })?;
        Ok([cast_slice(&passed.rows), cast_slice(&passed.picked)].concat())
    })
}

/// Takes over positions that somebody else has worked on. Input: what [`run`] takes, the bytes behind
/// the work hashes, and what [`memory_of`] returns, the first two with their length in front.
#[no_mangle]
pub extern "C" fn recall(slice: u32, from: u32) -> i32 {
    answer(|state, input| {
        let slice = state.slice(slice)?;
        let mut parts = Parts(input);
        let (input, openings) = (parts.sized()?, parts.sized()?);
        if !input.len().is_multiple_of(4) || !parts.0.len().is_multiple_of(2) {
            return Err(Refusal::Input);
        }
        let memory: Vec<i16> = pod_collect_to_vec(parts.0);
        entering(slice, input, |slice, input| {
            slice.recall(from, input, openings, &memory)
        })?;
        Ok(Vec::new())
    })
}

/// Returns the keys and values of a position.
#[no_mangle]
pub extern "C" fn memory_of(slice: u32, position: u32) -> i32 {
    answer(|state, _| {
        let memory = state.slice(slice)?.memory(position);
        Ok(pod_collect_to_vec(&memory.ok_or(Refusal::Input)?))
    })
}

/// Input: the row that enters a layer at a position. See `Slice::start_at`.
#[no_mangle]
pub extern "C" fn start_at(slice: u32, position: u32, layer: u32) -> i32 {
    answer(|state, input| {
        if !input.len().is_multiple_of(4) {
            return Err(Refusal::Input);
        }
        let row = pod_collect_to_vec(input);
        state.slice(slice)?.start_at(position, layer, row)?;
        Ok(Vec::new())
    })
}

/// Reads what enters a slice.
fn entering<T>(
    slice: &mut Slice,
    input: &[u8],
    work: impl FnOnce(&mut Slice, Input) -> Result<T, BadInput>,
) -> Result<T, BadInput> {
    if slice.starts() {
        work(slice, Input::Tokens(&pod_collect_to_vec(input)))
    } else {
        work(slice, Input::Rows(&pod_collect_to_vec(input)))
    }
}

/// Input: the key of a device. Returns `in`, `out`, the body and the sum for all positions from `from`
/// on, the way this device signs them.
#[no_mangle]
pub extern "C" fn works(slice: u32, from: u32) -> i32 {
    answer(|state, input| {
        let device = Parts(input).array()?;
        let slice = state.slice(slice)?;
        let works =
            (from..).map_while(|t| Some([&slice.work(t, &device)?[..], &[slice.sum(t)?]].concat()));
        Ok(works.flatten().flatten().collect())
    })
}

/// Signs new work. Input: session, model fingerprint, the chain before the first new position, and
/// what [`works`] returned for every new position up to `t`. Returns the signature and then the chain
/// after every new position.
#[no_mangle]
pub extern "C" fn sign_work(lo: u32, hi: u32, t: u32, until: u32) -> i32 {
    answer(|state, input| {
        let device = state.device.as_ref().ok_or(Refusal::NoDevice)?;
        let mut parts = Parts(input);
        let session = parts.session()?;
        let (model, mut chain): (Hash, Hash) = (parts.array()?, parts.array()?);
        let mut chains = Vec::new();
        for work in parts.works()? {
            chain = hash(&[&chain, &hash(&[work])]);
            chains.extend(chain);
        }
        let message = Work {
            network: &session.network,
            contract: &session.contract,
            session: session.id,
            model: &model,
            lo,
            hi,
            t,
            until,
            chain: &chain,
        }
        .message();
        Ok([&device.sign(&message)[..], &chains].concat())
    })
}

/// Checks what a device signed. Input: statement, model fingerprint, the chain before the first new
/// position, and what the device sent for every new position. Returns the work hash of every new
/// position and the chain after it.
#[no_mangle]
pub extern "C" fn follow(lo: u32, hi: u32) -> i32 {
    answer(|_, input| {
        let mut parts = Parts(input);
        let statement = parts.statement()?;
        let (model, mut chain): (Hash, Hash) = (parts.array()?, parts.array()?);
        let mut out = Vec::new();
        for work in parts.works()? {
            let work = hash(&[work]);
            chain = hash(&[&chain, &work]);
            out.extend([work, chain].as_flattened());
        }
        let message = Work {
            network: &statement.session.network,
            contract: &statement.session.contract,
            session: statement.session.id,
            model: &model,
            lo,
            hi,
            t: statement.t,
            until: statement.until,
            chain: &chain,
        }
        .message();
        if is_signed(&statement.device, &message, &statement.signature) {
            Ok(out)
        } else {
            Err(Refusal::BadSignature)
        }
    })
}

/// Returns the bytes behind the work hash of a position.
#[no_mangle]
pub extern "C" fn opening(slice: u32, position: u32) -> i32 {
    answer(|state, _| {
        let opening = state.slice(slice)?.opening(position);
        Ok(opening.ok_or(Refusal::Input)?.to_vec())
    })
}

/// Returns the bytes behind an entry of a layer.
#[no_mangle]
pub extern "C" fn shown(slice: u32, position: u32, layer: u32, place: u32) -> i32 {
    answer(|state, _| {
        let slice = state.slice(slice)?;
        if !slice.has_row(position, layer, place) {
            return Err(Refusal::Input);
        }
        let shown = slice.shown(position, layer, place);
        shown.ok_or(Refusal::Missing)
    })
}

/// Input: the bytes behind another device's work hash. Returns what differs first: a kind (0 nothing,
/// 1 the input, 2 a link, 3 the first row, 4 an entry, 5 the next token), a layer and a place.
#[no_mangle]
pub extern "C" fn difference(slice: u32, position: u32) -> i32 {
    answer(|state, input| {
        let slice = state.slice(slice)?;
        let entries = slice.model.config.entries();
        let found = match slice.difference(position, input) {
            None => [0, 0, 0],
            Some(Difference::Input) => [1, 0, 0],
            Some(Difference::Link) => [2, 0, 0],
            Some(Difference::Word) => [3, 0, entries],
            Some(Difference::Entry { layer, place }) => [4, layer, place],
            Some(Difference::Next) => [5, 0, 0],
        };
        Ok(cast_slice(&found).to_vec())
    })
}

/// Input: statement, work hashes from `position` on, opening, shown bytes (empty if not needed), the
/// last three with their length in front. Returns the verdict and the case.
#[no_mangle]
pub extern "C" fn accuse(slice: u32, position: u32) -> i32 {
    answer(|state, input| {
        let mut parts = Parts(input);
        let statement = parts.statement()?;
        let (works, opening, shown) = (parts.hashes()?, parts.sized()?, parts.sized()?);
        let shown = Some(shown).filter(|shown| !shown.is_empty());
        let slice = state.slice(slice)?;
        let (case, verdict) = slice.accuse(&statement, position, works, opening, shown)?;
        Ok(judged(&case, &verdict))
    })
}

/// Input: statement and work hashes from `position` on. Returns the start of a case, which is what
/// the contract needs to make a silent device show its work.
#[no_mangle]
pub extern "C" fn claim(slice: u32, position: u32) -> i32 {
    answer(|state, input| {
        let mut parts = Parts(input);
        let (statement, works) = (parts.statement()?, parts.hashes()?);
        let slice = state.slice(slice)?;
        slice.opening(position).ok_or(Refusal::Input)?;
        Ok(slice.claim(&statement, position, works))
    })
}

/// Input: statement and work hashes from `position` on. Returns the verdict and a case about one
/// number that is right, to have it confirmed.
#[no_mangle]
pub extern "C" fn ask_about(slice: u32, position: u32, layer: u32, place: u32, index: u32) -> i32 {
    answer(|state, input| {
        let mut parts = Parts(input);
        let (statement, works) = (parts.statement()?, parts.hashes()?);
        let slice = state.slice(slice)?;
        let (case, verdict) =
            slice.ask_about(&statement, position, works, (layer, place, index))?;
        Ok(judged(&case, &verdict))
    })
}

/// Checks that a device shows the bytes behind its work hash. Input: config, the key of the device,
/// work hash, the bytes.
#[no_mangle]
pub extern "C" fn is_opening(lo: u32, hi: u32) -> i32 {
    answer(|_, input| {
        let mut parts = Parts(input);
        let config = parts.config()?;
        let (device, work): (Hash, Hash) = (parts.array()?, parts.array()?);
        let layers = hi.checked_sub(lo).ok_or(Refusal::Slice)?;
        if hi <= config.layers && fits(&Hasher, &config, layers, &device, parts.0, &work) {
            Ok(Vec::new())
        } else {
            Err(Refusal::Fingerprint)
        }
    })
}

/// The hash behind an entry of a layer. Input: config, and what a device shows for the entry.
#[no_mangle]
pub extern "C" fn entry(place: u32) -> i32 {
    answer(|_, input| {
        let mut parts = Parts(input);
        let entry = parts.config()?.entry(place).ok_or(Refusal::Input)?;
        let hash = entry_hash(&Hasher, entry, parts.0).ok_or(Refusal::Input)?;
        Ok(hash.to_vec())
    })
}

/// Looks at a case like the contract does. Input: network, contract, case. Returns the verdict.
#[no_mangle]
pub extern "C" fn look() -> i32 {
    answer(|_, input| {
        let mut parts = Parts(input);
        let (network, contract) = (parts.array()?, parts.array()?);
        let verdict = examine(&Hasher, &network, &contract, parts.0)?;
        if is_signed(&verdict.device, &verdict.message, &verdict.signature) {
            Ok(judged(&[], &verdict))
        } else {
            Err(Refusal::BadSignature)
        }
    })
}
