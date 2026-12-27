//! The three buyer-signed payment messages, byte for byte as `contracts/starcast-wire` checks them.
//! All integers are big-endian, and Ed25519 signs these buffers directly.
//!
//! ```text
//! ReserveAuth (208 bytes)            TopUpAuth (164 bytes)             SpendingAuth (200 bytes)
//! 0    "STARCAST_V2_RSV1"            0    "STARCAST_V2_TOP1"           0    "STARCAST_V2_SPD1"
//! 16   network_id                    16   network_id                   16   network_id
//! 48   channels_contract_id_32       48   channels_contract_id_32      48   channels_contract_id_32
//! 80   buyer_xdr_hash                80   channel_id                   80   channel_id
//! 112  seller_xdr_hash               112  new_reserved_stroops i128    112  seq u64
//! 144  channel_id                    128  deadline_ledger u32          120  cumulative_amount i128
//! 176  max_amount_stroops i128       132  seller_xdr_hash              136  usage_hash
//! 192  deadline_ledger u32                                             168  receipt_hash
//! 196  session_ttl_ledgers u32
//! 200  reserve_nonce u64
//! ```

use std::fmt;
use std::ops::Deref;

use crate::bytes::{MAX_I128, bytes_to_hex, sha256};
use crate::error::{Error, ErrorKind, Result};
use crate::json::{Json, JsonObject};
use crate::keys::{Ed25519Signer, PublicKey, Signature};
use crate::strkey;
use crate::validate::{read_decimal, read_hex, read_integer, read_record, read_string, read_u64_decimal};

pub const RESERVE_AUTH_TAG: &str = "STARCAST_V2_RSV1";
pub const RESERVE_AUTH_LEN: usize = 208;
pub const TOP_UP_AUTH_TAG: &str = "STARCAST_V2_TOP1";
pub const TOP_UP_AUTH_LEN: usize = 164;
pub const SPENDING_AUTH_TAG: &str = "STARCAST_V2_SPD1";
pub const SPENDING_AUTH_LEN: usize = 200;
pub const CHANNEL_SALT_LEN: usize = 16;

const MAX_U32: u64 = u32::MAX as u64;

/// An account (`G...`) or a contract (`C...`). Nothing else can hold a deposit or be paid.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum Address {
    Account([u8; 32]),
    Contract([u8; 32]),
}

impl Address {
    pub fn parse(text: &str) -> Option<Self> {
        let account = strkey::decode_account(text).map(Self::Account);
        account.or_else(|| strkey::decode_contract(text).map(Self::Contract))
    }

    /// `SHA-256(address.to_xdr())`, where the XDR is `ScVal::Address`: its discriminants, then the key
    /// or the contract's hash.
    pub fn xdr_hash(&self) -> [u8; 32] {
        match self {
            Self::Account(key) => sha256(&[&[0, 0, 0, 18, 0, 0, 0, 0, 0, 0, 0, 0], key]),
            Self::Contract(id) => sha256(&[&[0, 0, 0, 18, 0, 0, 0, 1], id]),
        }
    }
}

impl From<PublicKey> for Address {
    fn from(key: PublicKey) -> Self {
        Self::Account(key.0)
    }
}

impl fmt::Display for Address {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&match self {
            Self::Account(key) => strkey::encode_account(key),
            Self::Contract(id) => strkey::encode_contract(id),
        })
    }
}

impl fmt::Debug for Address {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

impl From<Address> for Json {
    fn from(address: Address) -> Self {
        Self::from(address.to_string())
    }
}

pub fn read_address(value: Option<&Json>, label: &dyn fmt::Display) -> Result<Address> {
    let text = read_string(value, label, 64)?;
    text.as_str().and_then(Address::parse).ok_or_else(|| {
        Error::validation(format!("{label} is not a valid Stellar account (G...) or contract (C...)"))
    })
}

/// The network and `starcast-channels` contract that a signature is good for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WireDomain {
    pub network_id: [u8; 32],
    pub channels_contract: [u8; 32],
}

impl WireDomain {
    pub fn new(network_passphrase: &str, channels_contract_id: &str) -> Result<Self> {
        let channels_contract = strkey::decode_contract(channels_contract_id).ok_or_else(|| {
            Error::new(ErrorKind::Range, format!("{channels_contract_id} is not a contract address (C...)"))
        })?;
        Ok(Self { network_id: sha256(&[network_passphrase.as_bytes()]), channels_contract })
    }

    fn network_id_hex(&self) -> String {
        bytes_to_hex(&self.network_id)
    }

    fn contract_id(&self) -> String {
        strkey::encode_contract(&self.channels_contract)
    }

    fn json(&self) -> JsonObject {
        JsonObject::new()
            .with("network_id", self.network_id_hex())
            .with("channels_contract_id", self.contract_id())
    }

    fn check(&self, raw: &JsonObject) -> Result<()> {
        let is = |name: &str, expected: &str| matches!(raw.get(name), Some(Json::String(text)) if *text == expected);
        if !is("network_id", &self.network_id_hex()) {
            return Err(Error::new(ErrorKind::WrongDomain, "This was signed for another Stellar network"));
        }
        let contract_id = self.contract_id();
        if !is("channels_contract_id", &contract_id) {
            let message = format!("This was not signed for channels contract {contract_id}");
            return Err(Error::new(ErrorKind::WrongDomain, message));
        }
        Ok(())
    }

    fn start_preimage(&self, tag: &str, length: usize) -> Vec<u8> {
        let mut out = Vec::with_capacity(length);
        out.extend_from_slice(tag.as_bytes());
        out.extend_from_slice(&self.network_id);
        out.extend_from_slice(&self.channels_contract);
        out
    }
}

/// `SHA-256(buyer_pk || seller_xdr_hash || salt)`.
pub fn compute_channel_id(buyer: &PublicKey, seller: &Address, salt: &[u8; CHANNEL_SALT_LEN]) -> [u8; 32] {
    sha256(&[&buyer.0, &seller.xdr_hash(), salt])
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReserveAuth {
    pub buyer: Address,
    pub seller: Address,
    pub channel_id: [u8; 32],
    /// The bytes that `channel_id` was made from. They are not signed themselves: the contract gets them
    /// beside the reserve and computes the signed ID from them.
    pub channel_salt: [u8; CHANNEL_SALT_LEN],
    pub max_amount_stroops: u128,
    pub deadline_ledger: u32,
    pub session_ttl_ledgers: u32,
    pub reserve_nonce: u64,
}

impl ReserveAuth {
    /// Whether the channel ID was made from its own salt, for its seller, by the owner of this key.
    pub fn has_own_channel_id(&self, buyer: &PublicKey) -> bool {
        compute_channel_id(buyer, &self.seller, &self.channel_salt) == self.channel_id
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TopUpAuth {
    pub channel_id: [u8; 32],
    pub new_reserved_stroops: u128,
    pub deadline_ledger: u32,
    pub seller: Address,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpendingAuth {
    pub channel_id: [u8; 32],
    pub seq: u64,
    pub cumulative_amount_stroops: u128,
    pub usage_hash: [u8; 32],
    pub receipt_hash: [u8; 32],
}

/// One of the three messages.
pub trait WireMessage: Sized {
    /// The bytes that are signed. Fails for an amount that no `i128` holds.
    fn preimage(&self, domain: &WireDomain) -> Result<Vec<u8>>;
    /// Every member but the domain and `sig`.
    fn add_json(&self, json: JsonObject) -> JsonObject;
    /// Its name in errors.
    const LABEL: &'static str;
    fn read_fields(raw: &JsonObject) -> Result<Self>;
}

fn i128_bytes(amount: u128, label: &str) -> Result<[u8; 16]> {
    if amount > MAX_I128 {
        return Err(Error::new(ErrorKind::Range, format!("{label} is out of i128 range: {amount}")));
    }
    Ok(amount.to_be_bytes())
}

impl WireMessage for ReserveAuth {
    const LABEL: &'static str = "reserve";

    fn preimage(&self, domain: &WireDomain) -> Result<Vec<u8>> {
        let mut out = domain.start_preimage(RESERVE_AUTH_TAG, RESERVE_AUTH_LEN);
        out.extend_from_slice(&self.buyer.xdr_hash());
        out.extend_from_slice(&self.seller.xdr_hash());
        out.extend_from_slice(&self.channel_id);
        out.extend_from_slice(&i128_bytes(self.max_amount_stroops, "max_amount_stroops")?);
        out.extend_from_slice(&self.deadline_ledger.to_be_bytes());
        out.extend_from_slice(&self.session_ttl_ledgers.to_be_bytes());
        out.extend_from_slice(&self.reserve_nonce.to_be_bytes());
        Ok(out)
    }

    fn add_json(&self, json: JsonObject) -> JsonObject {
        json.with("buyer", self.buyer)
            .with("seller", self.seller)
            .with("channel_id", bytes_to_hex(&self.channel_id))
            .with("channel_salt", bytes_to_hex(&self.channel_salt))
            .with("max_amount_stroops", self.max_amount_stroops.to_string())
            .with("deadline_ledger", self.deadline_ledger)
            .with("session_ttl_ledgers", self.session_ttl_ledgers)
            .with("reserve_nonce", self.reserve_nonce.to_string())
    }

    fn read_fields(raw: &JsonObject) -> Result<Self> {
        Ok(Self {
            buyer: read_address(raw.get("buyer"), &"reserve.buyer")?,
            seller: read_address(raw.get("seller"), &"reserve.seller")?,
            channel_id: read_hex(raw.get("channel_id"), &"reserve.channel_id")?,
            channel_salt: read_hex(raw.get("channel_salt"), &"reserve.channel_salt")?,
            max_amount_stroops: read_decimal(raw.get("max_amount_stroops"), &"reserve.max_amount_stroops", MAX_I128)?,
            deadline_ledger: read_integer(raw.get("deadline_ledger"), &"reserve.deadline_ledger", 0, MAX_U32)?,
            session_ttl_ledgers: read_integer(
                raw.get("session_ttl_ledgers"),
                &"reserve.session_ttl_ledgers",
                0,
                MAX_U32,
            )?,
            reserve_nonce: read_u64_decimal(raw.get("reserve_nonce"), &"reserve.reserve_nonce")?,
        })
    }
}

impl WireMessage for TopUpAuth {
    const LABEL: &'static str = "topup";

    fn preimage(&self, domain: &WireDomain) -> Result<Vec<u8>> {
        let mut out = domain.start_preimage(TOP_UP_AUTH_TAG, TOP_UP_AUTH_LEN);
        out.extend_from_slice(&self.channel_id);
        out.extend_from_slice(&i128_bytes(self.new_reserved_stroops, "new_reserved_stroops")?);
        out.extend_from_slice(&self.deadline_ledger.to_be_bytes());
        out.extend_from_slice(&self.seller.xdr_hash());
        Ok(out)
    }

    fn add_json(&self, json: JsonObject) -> JsonObject {
        json.with("channel_id", bytes_to_hex(&self.channel_id))
            .with("new_reserved_stroops", self.new_reserved_stroops.to_string())
            .with("deadline_ledger", self.deadline_ledger)
            .with("seller", self.seller)
    }

    fn read_fields(raw: &JsonObject) -> Result<Self> {
        Ok(Self {
            channel_id: read_hex(raw.get("channel_id"), &"topup.channel_id")?,
            new_reserved_stroops: read_decimal(
                raw.get("new_reserved_stroops"),
                &"topup.new_reserved_stroops",
                MAX_I128,
            )?,
            deadline_ledger: read_integer(raw.get("deadline_ledger"), &"topup.deadline_ledger", 0, MAX_U32)?,
            seller: read_address(raw.get("seller"), &"topup.seller")?,
        })
    }
}

impl WireMessage for SpendingAuth {
    const LABEL: &'static str = "voucher";

    fn preimage(&self, domain: &WireDomain) -> Result<Vec<u8>> {
        let mut out = domain.start_preimage(SPENDING_AUTH_TAG, SPENDING_AUTH_LEN);
        out.extend_from_slice(&self.channel_id);
        out.extend_from_slice(&self.seq.to_be_bytes());
        out.extend_from_slice(&i128_bytes(self.cumulative_amount_stroops, "cumulative_amount_stroops")?);
        out.extend_from_slice(&self.usage_hash);
        out.extend_from_slice(&self.receipt_hash);
        Ok(out)
    }

    fn add_json(&self, json: JsonObject) -> JsonObject {
        json.with("channel_id", bytes_to_hex(&self.channel_id))
            .with("seq", self.seq.to_string())
            .with("cumulative_amount_stroops", self.cumulative_amount_stroops.to_string())
            .with("usage_hash", bytes_to_hex(&self.usage_hash))
            .with("receipt_hash", bytes_to_hex(&self.receipt_hash))
    }

    fn read_fields(raw: &JsonObject) -> Result<Self> {
        Ok(Self {
            channel_id: read_hex(raw.get("channel_id"), &"voucher.channel_id")?,
            seq: read_u64_decimal(raw.get("seq"), &"voucher.seq")?,
            cumulative_amount_stroops: read_decimal(
                raw.get("cumulative_amount_stroops"),
                &"voucher.cumulative_amount_stroops",
                MAX_I128,
            )?,
            usage_hash: read_hex(raw.get("usage_hash"), &"voucher.usage_hash")?,
            receipt_hash: read_hex(raw.get("receipt_hash"), &"voucher.receipt_hash")?,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Signed<T> {
    message: T,
    signature: Signature,
}

pub type SignedReserveAuth = Signed<ReserveAuth>;
pub type SignedTopUpAuth = Signed<TopUpAuth>;
pub type SignedSpendingAuth = Signed<SpendingAuth>;

impl<T> Deref for Signed<T> {
    type Target = T;

    fn deref(&self) -> &T {
        &self.message
    }
}

impl<T: WireMessage> Signed<T> {
    pub fn sign(signer: &Ed25519Signer, domain: &WireDomain, message: T) -> Result<Self> {
        let signature = signer.sign(&message.preimage(domain)?)?;
        Ok(Self { message, signature })
    }

    /// Puts together a message and a signature that came apart. It says nothing about the two fitting.
    pub fn from_parts(message: T, signature: Signature) -> Self {
        Self { message, signature }
    }

    pub fn signature(&self) -> &Signature {
        &self.signature
    }

    pub fn verify(&self, buyer: &PublicKey, domain: &WireDomain) -> bool {
        self.message.preimage(domain).is_ok_and(|preimage| buyer.verify(&preimage, &self.signature))
    }

    /// The form that is sent in headers and bodies. u64 and i128 are decimal strings.
    pub fn to_json(&self, domain: &WireDomain) -> JsonObject {
        self.message.add_json(domain.json()).with("sig", self.signature)
    }

    /// Checks the shape and the domain, but not the signature.
    pub fn from_json(domain: &WireDomain, value: Option<&Json>) -> Result<Self> {
        let raw = read_record(value, &T::LABEL)?;
        domain.check(raw)?;
        let message = T::read_fields(raw)?;
        let signature = Signature(read_hex(raw.get("sig"), &format_args!("{}.sig", T::LABEL))?);
        Ok(Self { message, signature })
    }
}
