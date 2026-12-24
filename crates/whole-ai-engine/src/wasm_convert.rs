//! What JavaScript calls to convert a section of a published model. `web/src/swarm/models/convert.ts`
//! is the other side.
//!
//! The section is converted right in the engine's room, which has to be there and have its size.
//! [`crate::wasm::add`] then takes it from there. Only one section can be converted at a time.

use crate::convert::{Conversion, Kind};
use crate::model::BadModel;
use crate::wasm::in_room;
use std::cell::RefCell;
use whole_ai::layout::WORDS_IN;
use whole_ai::Config;

thread_local!(static CONVERSION: RefCell<Option<Conversion>> = const { RefCell::new(None) });

fn go_on(work: impl FnOnce(&mut Conversion, &mut [u8], &[u8]) -> Result<(), BadModel>) -> i32 {
    in_room(|room, input| {
        CONVERSION.with_borrow_mut(|conversion| {
            let conversion = conversion.as_mut().ok_or(BadModel::Slice)?;
            work(conversion, room, input).map(|()| Vec::new())
        })
    })
}

/// Starts to convert a section. Input: the config.
#[no_mangle]
pub extern "C" fn convert(section: u32, theta: f64) -> i32 {
    in_room(|room, input| {
        let config = Config::from_bytes(input.try_into().map_err(|_| BadModel::Config)?);
        let conversion = Conversion::new(config, theta, section)?;
        if room.len() != conversion.bytes() {
            return Err(BadModel::Length);
        }
        CONVERSION.set(Some(conversion));
        Ok(Vec::new())
    })
}

/// Input: whole rows of a part, from row `first` of the file on. `kind`: 0 is BF16, 1 is F16, 2 is F32,
/// 3 is packed.
#[no_mangle]
pub extern "C" fn convert_rows(part: u32, first: u32, kind: u32) -> i32 {
    go_on(|conversion, room, input| {
        let kinds = [Kind::BF16, Kind::F16, Kind::F32, Kind::Packed];
        let kind = *kinds.get(kind as usize).ok_or(BadModel::Config)?;
        conversion.take(room, part as usize, first as usize, kind, input)
    })
}

/// Completes the section, once all its rows came.
#[no_mangle]
pub extern "C" fn convert_end() -> i32 {
    go_on(|conversion, room, _| conversion.finish(room))
}

/// Completes section 1 as section 0, for models that have the same table at both ends. This can come
/// before `convert_end`, or after it.
#[no_mangle]
pub extern "C" fn convert_end_as_words() -> i32 {
    go_on(|conversion, room, _| conversion.finish_as(WORDS_IN, room))
}

/// Returns a piece of the room.
#[no_mangle]
pub extern "C" fn room_piece(at: usize, bytes: usize) -> i32 {
    in_room(|room, _| {
        let piece = room.get(at..).and_then(|rest| rest.get(..bytes));
        Ok(piece.ok_or(BadModel::Length)?.to_vec())
    })
}
