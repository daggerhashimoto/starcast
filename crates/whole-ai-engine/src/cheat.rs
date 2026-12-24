//! Ways to get an answer wrong on purpose, to show and to test that it is noticed.

use crate::rows::Rows;
use std::mem::discriminant;
use whole_ai::{Config, Entry};

/// What a dishonest device does from some position on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cheat {
    /// Changes one number of one row by one.
    Nudge {
        from: u32,
        layer: u32,
        entry: Entry,
        index: u32,
    },
    /// Leaves out a layer and passes its input on.
    Skip { from: u32, layer: u32 },
    /// Runs on weights rounded to 4 bits, which would need half the memory.
    Cheap,
    /// Does all the work, and then says another word than the one with the highest score.
    Say { after: u32, token: u32 },
}

impl Cheat {
    /// Changes a number right after the row that holds it was computed.
    pub(crate) fn nudge(
        self,
        c: &Config,
        position: u32,
        layer: u32,
        done: &[Entry],
        rows: &mut Rows,
    ) {
        let Self::Nudge {
            from,
            layer: at,
            entry,
            index,
        } = self
        else {
            return;
        };
        let is_done = done.iter().any(|e| discriminant(e) == discriminant(&entry));
        if position >= from && layer == at && is_done {
            rows.nudge(c, entry, index as usize);
        }
    }

    pub(crate) fn skips(self, position: u32, layer: u32) -> bool {
        matches!(self, Self::Skip { from, layer: at } if position >= from && layer == at)
    }

    /// The word that it says after a position, if it lies there.
    pub(crate) fn says(self, position: u32) -> Option<u32> {
        match self {
            Self::Say { after, token } if after == position => Some(token),
            _ => None,
        }
    }
}

/// A weight with only its 4 highest bits left.
pub(crate) fn coarse(w: u8) -> u8 {
    w & 0xf0
}
