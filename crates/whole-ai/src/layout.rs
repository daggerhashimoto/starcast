//! Where everything sits: the model's sections and leaves, the lists a device hashes, and the
//! messages it signs. Sections 3 to 5 of `docs/SWARM.md`.

/// The shape of a model.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Config {
    pub d: u32,
    pub layers: u32,
    pub heads: u32,
    pub groups: u32,
    pub head: u32,
    pub ff: u32,
    pub vocab: u32,
    pub positions: u32,
    pub ms: u32,
}

/// The seven matrices of a layer, in the order of their leaves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Matrix {
    Query,
    Key,
    Value,
    Mix,
    Gate,
    Up,
    Down,
}

impl Matrix {
    pub const ALL: [Self; 7] = [
        Self::Query,
        Self::Key,
        Self::Value,
        Self::Mix,
        Self::Gate,
        Self::Up,
        Self::Down,
    ];
}

/// One hash in a layer's list, in the order in which the rows are computed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Entry {
    /// Chain over the keys of a group (`KC`).
    Keys(u32),
    /// Chain over one part of the values of a group (`VC`).
    Values(u32, u32),
    /// `Q`
    Queries,
    /// The scores of one head (`S`).
    Scores(u32),
    /// `Z`
    Mixed,
    /// `XM`, the state after attention.
    Middle,
    /// `G`
    Gate,
    /// `U`
    Up,
    /// `XO`, the state after the layer.
    Out,
}

impl Entry {
    /// Whether the entry also covers the position before it.
    pub const fn is_chain(self) -> bool {
        matches!(self, Self::Keys(_) | Self::Values(..))
    }
}

/// Section of the table for reading words.
pub const WORDS_IN: u32 = 0;
/// Section of the table for writing words.
pub const WORDS_OUT: u32 = 1;
/// Section of the turning table.
pub const TURNS: u32 = 2;
/// Section of the last norm.
pub const LAST_NORM: u32 = 3;
/// Section of the first layer.
pub const LAYERS: u32 = 4;
/// Bytes in front of the weights in a weight row: `m`, `shift`.
pub const ROW_HEAD: usize = 8;
/// Bytes in front of the gains in a norm: `Y`.
pub const NORM_HEAD: usize = 4;
/// Numbers in one part of a group's values.
pub const PART: u32 = 32;

impl Config {
    pub const BYTES: usize = 36;

    pub fn from_bytes(bytes: &[u8; Self::BYTES]) -> Self {
        let at = |i: usize| {
            u32::from_le_bytes([
                bytes[4 * i],
                bytes[4 * i + 1],
                bytes[4 * i + 2],
                bytes[4 * i + 3],
            ])
        };
        Self {
            d: at(0),
            layers: at(1),
            heads: at(2),
            groups: at(3),
            head: at(4),
            ff: at(5),
            vocab: at(6),
            positions: at(7),
            ms: at(8),
        }
    }

    pub fn to_bytes(&self) -> [u8; Self::BYTES] {
        let all = [
            self.d,
            self.layers,
            self.heads,
            self.groups,
            self.head,
            self.ff,
            self.vocab,
            self.positions,
            self.ms,
        ];
        let mut out = [0; Self::BYTES];
        for (place, value) in out.as_chunks_mut::<4>().0.iter_mut().zip(all) {
            *place = value.to_le_bytes();
        }
        out
    }

    /// Whether every sum in the rules stays inside 64 bits and every size makes sense.
    pub const fn is_valid(&self) -> bool {
        const fn within(x: u32, most: u32) -> bool {
            x >= 1 && x <= most
        }
        within(self.d, 16384)
            && within(self.layers, 128)
            && within(self.heads, 256)
            && within(self.groups, self.heads)
            && self.heads.is_multiple_of(self.groups)
            && within(self.head, 512)
            && self.head.is_multiple_of(2)
            && self.heads * self.head <= 16384
            && within(self.ff, 24575)
            && within(self.vocab, 1 << 20)
            && within(self.positions, 4096)
            && within(self.ms, 1 << 20)
            && self.head * self.ms <= 1 << 27
    }

    /// Numbers in a row of queries or mixed values.
    pub const fn inner(&self) -> u32 {
        self.heads * self.head
    }

    /// Numbers in a row of keys or values.
    pub const fn grouped(&self) -> u32 {
        self.groups * self.head
    }

    /// The group whose keys and values a head uses.
    pub const fn group_of(&self, head: u32) -> u32 {
        head * self.groups / self.heads
    }

    /// Parts in which the values of a group are hashed.
    pub const fn parts(&self) -> u32 {
        self.head.div_ceil(PART)
    }

    /// Numbers in one of those parts.
    pub const fn part_len(&self, part: u32) -> u32 {
        let rest = self.head - part * PART;
        if rest < PART {
            rest
        } else {
            PART
        }
    }

    pub const fn sections(&self) -> u32 {
        LAYERS + self.layers
    }

    /// Rows and columns of a matrix.
    pub const fn shape(&self, matrix: Matrix) -> (u32, u32) {
        match matrix {
            Matrix::Query => (self.inner(), self.d),
            Matrix::Key | Matrix::Value => (self.grouped(), self.d),
            Matrix::Mix => (self.d, self.inner()),
            Matrix::Gate | Matrix::Up => (self.ff, self.d),
            Matrix::Down => (self.d, self.ff),
        }
    }

    /// Number of leaves in a section.
    pub const fn leaves(&self, section: u32) -> u32 {
        match section {
            WORDS_IN | WORDS_OUT => self.vocab,
            TURNS => self.positions,
            LAST_NORM => 1,
            _ => self.leaf(Matrix::Down, self.d),
        }
    }

    /// Place of a layer's norm in its section: 0 before attention, 1 before the feed-forward part.
    pub const fn norm_leaf(&self, second: bool) -> u32 {
        second as u32
    }

    /// Place of a weight row in its layer's section.
    pub const fn leaf(&self, matrix: Matrix, row: u32) -> u32 {
        let mut place = 2;
        let mut i = 0;
        while i < Matrix::ALL.len() && i != matrix as usize {
            place += self.shape(Matrix::ALL[i]).0;
            i += 1;
        }
        place + row
    }

    /// Number of hashes in a layer's list.
    pub const fn entries(&self) -> u32 {
        self.groups * (1 + self.parts()) + self.heads + 6
    }

    /// Place of an entry in a layer's list.
    pub const fn place(&self, entry: Entry) -> u32 {
        let queries = self.groups * (1 + self.parts());
        let mixed = queries + 1 + self.heads;
        match entry {
            Entry::Keys(group) => group,
            Entry::Values(group, part) => self.groups + group * self.parts() + part,
            Entry::Queries => queries,
            Entry::Scores(head) => queries + 1 + head,
            Entry::Mixed => mixed,
            Entry::Middle => mixed + 1,
            Entry::Gate => mixed + 2,
            Entry::Up => mixed + 3,
            Entry::Out => mixed + 4,
        }
    }

    /// The entry at a place in a layer's list.
    pub const fn entry(&self, place: u32) -> Option<Entry> {
        let queries = self.groups * (1 + self.parts());
        let mixed = queries + 1 + self.heads;
        if place < self.groups {
            Some(Entry::Keys(place))
        } else if place < queries {
            let place = place - self.groups;
            Some(Entry::Values(place / self.parts(), place % self.parts()))
        } else if place == queries {
            Some(Entry::Queries)
        } else if place < mixed {
            Some(Entry::Scores(place - queries - 1))
        } else {
            match place - mixed {
                0 => Some(Entry::Mixed),
                1 => Some(Entry::Middle),
                2 => Some(Entry::Gate),
                3 => Some(Entry::Up),
                4 => Some(Entry::Out),
                _ => None,
            }
        }
    }

    /// Bytes of the row behind an entry at position `t`, without the chain hash in front of it.
    pub const fn row_bytes(&self, entry: Entry, t: u32) -> u32 {
        match entry {
            Entry::Keys(_) => 2 * self.head,
            Entry::Values(_, part) => 2 * self.part_len(part),
            Entry::Queries | Entry::Mixed => 2 * self.inner(),
            Entry::Scores(_) => 4 * (t + 1),
            Entry::Middle | Entry::Out => 4 * self.d,
            Entry::Gate | Entry::Up => 2 * self.ff,
        }
    }
}

/// Depth of a tree with this many leaves.
pub const fn depth(leaves: u32) -> u32 {
    if leaves <= 1 {
        0
    } else {
        32 - (leaves - 1).leading_zeros()
    }
}

/// First bytes of the hash behind a model id.
pub const MODEL_TAG: &[u8; 16] = b"starcast-model-1";
/// First bytes of the message a device signs for its work.
pub const WORK_TAG: &[u8; 16] = b"starcast-swarm-1";
/// First bytes of the message that pays the devices.
pub const PAY_TAG: &[u8; 16] = b"starcast-swarm-p";

/// Appends to a fixed-size message.
struct Writer<const N: usize> {
    out: [u8; N],
    at: usize,
}

impl<const N: usize> Writer<N> {
    fn add(&mut self, bytes: &[u8]) {
        self.out[self.at..self.at + bytes.len()].copy_from_slice(bytes);
        self.at += bytes.len();
    }
}

/// What a device states about its work up to position `t`. Section 4.
#[derive(Clone, Copy, Debug)]
pub struct Work<'a> {
    pub network: &'a [u8; 32],
    pub contract: &'a [u8; 32],
    pub session: u64,
    pub model: &'a [u8; 32],
    /// First layer of the slice, and the one after its last.
    pub lo: u32,
    pub hi: u32,
    pub t: u32,
    /// Last ledger at which the device can be made to explain this work.
    pub until: u32,
    /// `C_t`
    pub chain: &'a [u8; 32],
}

/// Bytes of the message a device signs for its work.
pub const WORK_BYTES: usize = 16 + 32 + 32 + 8 + 32 + 4 + 4 + 4 + 4 + 32;

impl Work<'_> {
    /// The bytes the device signs.
    pub fn message(&self) -> [u8; WORK_BYTES] {
        let mut w = Writer {
            out: [0; WORK_BYTES],
            at: 0,
        };
        w.add(WORK_TAG);
        w.add(self.network);
        w.add(self.contract);
        w.add(&self.session.to_le_bytes());
        w.add(self.model);
        w.add(&self.lo.to_le_bytes());
        w.add(&self.hi.to_le_bytes());
        w.add(&self.t.to_le_bytes());
        w.add(&self.until.to_le_bytes());
        w.add(self.chain);
        w.out
    }
}

/// Bytes in front of the list in the message that pays the devices. Section 5.
pub const PAY_HEAD: usize = 16 + 32 + 32 + 8 + 8 + 4;
/// Bytes of one device in that list: its key and the total it is owed.
pub const PAY_ITEM: usize = 32 + 16;

/// The first part of the message that pays `count` devices.
pub fn pay_head(
    network: &[u8; 32],
    contract: &[u8; 32],
    session: u64,
    number: u64,
    count: u32,
) -> [u8; PAY_HEAD] {
    let mut w = Writer {
        out: [0; PAY_HEAD],
        at: 0,
    };
    w.add(PAY_TAG);
    w.add(network);
    w.add(contract);
    w.add(&session.to_le_bytes());
    w.add(&number.to_le_bytes());
    w.add(&count.to_le_bytes());
    w.out
}

/// One device in the message that pays them all.
pub fn pay_item(device: &[u8; 32], total: i128) -> [u8; PAY_ITEM] {
    let mut w = Writer {
        out: [0; PAY_ITEM],
        at: 0,
    };
    w.add(device);
    w.add(&total.to_le_bytes());
    w.out
}

/// What the slice with the last layer puts in place of `out`: the next token, if one was asked for.
pub fn next_token(next: Option<u32>) -> [u8; 32] {
    let mut out = [0; 32];
    if let Some(token) = next {
        out[0] = 1;
        out[28..].copy_from_slice(&token.to_le_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SMALL: Config = Config {
        d: 576,
        layers: 30,
        heads: 9,
        groups: 3,
        head: 64,
        ff: 1536,
        vocab: 49152,
        positions: 1024,
        ms: 131072,
    };

    #[test]
    fn config_survives_the_round_trip() {
        assert!(SMALL.is_valid());
        assert_eq!(Config::from_bytes(&SMALL.to_bytes()), SMALL);
        for broken in [
            Config { d: 0, ..SMALL },
            Config { groups: 2, ..SMALL },
            Config { groups: 0, ..SMALL },
            Config { head: 63, ..SMALL },
            Config { ff: 24576, ..SMALL },
            Config {
                ms: 1 << 20,
                head: 256,
                ..SMALL
            },
            Config {
                positions: 5000,
                ..SMALL
            },
        ] {
            assert!(!broken.is_valid(), "{broken:?}");
        }
    }

    #[test]
    fn every_entry_has_its_own_place() {
        for place in 0..SMALL.entries() {
            assert_eq!(SMALL.place(SMALL.entry(place).unwrap()), place);
        }
        assert_eq!(SMALL.entry(SMALL.entries()), None);
        assert_eq!(
            (SMALL.entries(), SMALL.parts(), SMALL.part_len(1)),
            (24, 2, 32)
        );
        let odd = Config {
            head: 72,
            heads: 8,
            groups: 2,
            ..SMALL
        };
        assert_eq!(
            (odd.parts(), odd.part_len(2), odd.entry(7)),
            (3, 8, Some(Entry::Values(1, 2)))
        );
    }

    #[test]
    fn leaves_follow_each_other() {
        let mut place = 2;
        for matrix in Matrix::ALL {
            assert_eq!(SMALL.leaf(matrix, 0), place);
            place += SMALL.shape(matrix).0;
        }
        assert_eq!(SMALL.leaves(LAYERS), place);
        assert_eq!(
            (SMALL.leaves(LAYERS), depth(SMALL.leaves(LAYERS))),
            (5186, 13)
        );
        assert_eq!((depth(1), depth(2), depth(3), depth(49152)), (0, 1, 2, 16));
    }

    #[test]
    fn heads_share_groups_evenly() {
        let groups: [u32; 9] = core::array::from_fn(|h| SMALL.group_of(h as u32));
        assert_eq!(groups, [0, 0, 0, 1, 1, 1, 2, 2, 2]);
    }

    #[test]
    fn messages_fill_their_space() {
        let (a, b) = ([7; 32], [9; 32]);
        let work = Work {
            network: &a,
            contract: &a,
            session: 1,
            model: &a,
            lo: 0,
            hi: 6,
            t: 3,
            until: 9,
            chain: &b,
        };
        let message = work.message();
        assert_eq!(
            (WORK_BYTES, &message[..16], &message[136..]),
            (168, &WORK_TAG[..], &[9; 32][..])
        );
        assert_eq!(pay_head(&a, &a, 1, 2, 3)[PAY_HEAD - 4..], [3, 0, 0, 0]);
        assert_eq!(pay_item(&a, 1)[32], 1);
        assert_eq!(
            (
                next_token(None),
                next_token(Some(258))[0],
                &next_token(Some(258))[28..]
            ),
            ([0; 32], 1, &[2, 1, 0, 0][..])
        );
    }
}
