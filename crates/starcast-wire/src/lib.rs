#![no_std]
#![cfg_attr(target_family = "wasm", forbid(unsafe_code))]
#![cfg_attr(not(target_family = "wasm"), deny(unsafe_code))]

//! Exact byte layouts a Starcast v2 buyer signs with Ed25519.
//!
//! Every preimage is big-endian and starts with the same 80-byte header, so a signature is valid
//! for one message type, on one network, at one `starcast-channels` contract:
//! `tag (16B) || network_id (32B) || channels_contract_id_32 (32B)`.

use soroban_sdk::{contracttype, xdr::ToXdr, Address, Bytes, BytesN, Env};

/// Domain tag of [`ReserveAuth`].
pub const RESERVE_DOMAIN_TAG: &[u8; 16] = b"STARCAST_V2_RSV1";
/// Fixed [`ReserveAuth`] preimage length.
pub const RESERVE_PREIMAGE_LEN: usize = 208;
/// Domain tag of [`TopUpAuth`].
pub const TOP_UP_DOMAIN_TAG: &[u8; 16] = b"STARCAST_V2_TOP1";
/// Fixed [`TopUpAuth`] preimage length.
pub const TOP_UP_PREIMAGE_LEN: usize = 164;
/// Domain tag of [`SpendingAuth`].
pub const SPENDING_DOMAIN_TAG: &[u8; 16] = b"STARCAST_V2_SPD1";
/// Fixed [`SpendingAuth`] preimage length.
pub const SPENDING_PREIMAGE_LEN: usize = 200;

/// Exact 8-byte XDR prefix of `ScVal::Address(ScAddress::Contract(Hash(32B)))`:
/// `SCV_ADDRESS (18)` || `SC_ADDRESS_TYPE_CONTRACT (1)`.
const SCVAL_CONTRACT_ADDR_XDR_PREFIX: [u8; 8] = [0, 0, 0, 18, 0, 0, 0, 1];
/// Exact XDR byte length of `ScVal::Address(ScAddress::Contract(Hash(32B)))`.
const SCVAL_CONTRACT_ADDR_XDR_LEN: usize = 40;

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum WireError {
    /// The address is an account, or its XDR is not the exact 40-byte contract layout.
    NotAContractAddress,
}

/// Buyer permission to lock up to `max_amount_stroops` for one seller.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveAuth {
    pub buyer: Address,
    pub seller: Address,
    // See `compute_channel_id`.
    pub channel_id: BytesN<32>,
    pub max_amount_stroops: i128,
    // Last ledger (inclusive) at which the channel may be opened.
    pub deadline_ledger: u32,
    // Channel lifetime, counted from the ledger that opens it.
    pub session_ttl_ledgers: u32,
    pub reserve_nonce: u64,
}

/// Buyer permission to raise a channel's lock to `new_reserved_stroops` in total.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TopUpAuth {
    pub channel_id: BytesN<32>,
    pub new_reserved_stroops: i128,
    // Last ledger (inclusive) at which the top-up may be submitted.
    pub deadline_ledger: u32,
    pub seller: Address,
}

/// Buyer voucher for everything spent on a channel so far.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SpendingAuth {
    pub channel_id: BytesN<32>,
    // Starts at 1 and rises with every voucher.
    pub seq: u64,
    pub cumulative_amount_stroops: i128,
    pub usage_hash: BytesN<32>,
    pub receipt_hash: BytesN<32>,
}

/// Network and contract binding shared by every preimage.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WireDomain {
    /// `SHA-256(network_passphrase)`.
    pub network_id: [u8; 32],
    /// Raw 32-byte `starcast-channels` contract hash.
    pub channels_contract_id_32: [u8; 32],
}

impl WireDomain {
    /// Domain of the executing contract on the current network.
    pub fn current(env: &Env) -> Result<Self, WireError> {
        Self::for_contract(env, &env.current_contract_address())
    }

    /// Domain of `channels_contract` on the current network.
    pub fn for_contract(env: &Env, channels_contract: &Address) -> Result<Self, WireError> {
        Ok(Self {
            network_id: env.ledger().network_id().to_array(),
            channels_contract_id_32: extract_contract_id_32(env, channels_contract)?,
        })
    }

    fn header(&self, env: &Env, tag: &[u8; 16]) -> Bytes {
        let mut out = Bytes::from_array(env, tag);
        out.extend_from_array(&self.network_id);
        out.extend_from_array(&self.channels_contract_id_32);
        out
    }
}

/// Extract the raw 32-byte contract hash from a contract `Address`, strictly asserting the exact
/// 40-byte `ScVal::Address(ScAddress::Contract(Hash(32B)))` XDR layout.
pub fn extract_contract_id_32(env: &Env, contract_addr: &Address) -> Result<[u8; 32], WireError> {
    let xdr = contract_addr.to_xdr(env);
    if xdr.len() as usize != SCVAL_CONTRACT_ADDR_XDR_LEN {
        return Err(WireError::NotAContractAddress);
    }
    let mut raw = [0u8; SCVAL_CONTRACT_ADDR_XDR_LEN];
    xdr.copy_into_slice(&mut raw);
    if raw[0..8] != SCVAL_CONTRACT_ADDR_XDR_PREFIX {
        return Err(WireError::NotAContractAddress);
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&raw[8..40]);
    Ok(out)
}

/// `SHA-256(addr.to_xdr())`, a fixed 32-byte binding for both `G...` and `C...` addresses.
pub fn addr_xdr_hash(env: &Env, addr: &Address) -> BytesN<32> {
    env.crypto().sha256(&addr.to_xdr(env)).to_bytes()
}

/// `SHA-256(buyer_ed25519_pk (32B) || seller_xdr_hash (32B) || salt (16B))`.
pub fn compute_channel_id(
    env: &Env,
    buyer_ed25519_pk: &BytesN<32>,
    seller: &Address,
    salt: &BytesN<16>,
) -> BytesN<32> {
    let mut raw = Bytes::from(buyer_ed25519_pk);
    raw.append(addr_xdr_hash(env, seller).as_ref());
    raw.append(salt.as_ref());
    env.crypto().sha256(&raw).to_bytes()
}

/// Build the 208-byte `STARCAST_V2_RSV1` preimage:
/// - `[0..80]`:    header (tag, `network_id`, `channels_contract_id_32`)
/// - `[80..112]`:  `addr_xdr_hash(buyer)`
/// - `[112..144]`: `addr_xdr_hash(seller)`
/// - `[144..176]`: `channel_id`
/// - `[176..192]`: `max_amount_stroops` (`i128`)
/// - `[192..196]`: `deadline_ledger` (`u32`)
/// - `[196..200]`: `session_ttl_ledgers` (`u32`)
/// - `[200..208]`: `reserve_nonce` (`u64`)
pub fn build_reserve_preimage(env: &Env, domain: &WireDomain, reserve: &ReserveAuth) -> Bytes {
    let mut out = domain.header(env, RESERVE_DOMAIN_TAG);
    out.append(addr_xdr_hash(env, &reserve.buyer).as_ref());
    out.append(addr_xdr_hash(env, &reserve.seller).as_ref());
    out.append(reserve.channel_id.as_ref());
    out.extend_from_array(&reserve.max_amount_stroops.to_be_bytes());
    out.extend_from_array(&reserve.deadline_ledger.to_be_bytes());
    out.extend_from_array(&reserve.session_ttl_ledgers.to_be_bytes());
    out.extend_from_array(&reserve.reserve_nonce.to_be_bytes());
    out
}

/// Build the 164-byte `STARCAST_V2_TOP1` preimage:
/// - `[0..80]`:    header (tag, `network_id`, `channels_contract_id_32`)
/// - `[80..112]`:  `channel_id`
/// - `[112..128]`: `new_reserved_stroops` (`i128`)
/// - `[128..132]`: `deadline_ledger` (`u32`)
/// - `[132..164]`: `addr_xdr_hash(seller)`
pub fn build_top_up_preimage(env: &Env, domain: &WireDomain, topup: &TopUpAuth) -> Bytes {
    let mut out = domain.header(env, TOP_UP_DOMAIN_TAG);
    out.append(topup.channel_id.as_ref());
    out.extend_from_array(&topup.new_reserved_stroops.to_be_bytes());
    out.extend_from_array(&topup.deadline_ledger.to_be_bytes());
    out.append(addr_xdr_hash(env, &topup.seller).as_ref());
    out
}

/// Build the 200-byte `STARCAST_V2_SPD1` preimage:
/// - `[0..80]`:    header (tag, `network_id`, `channels_contract_id_32`)
/// - `[80..112]`:  `channel_id`
/// - `[112..120]`: `seq` (`u64`)
/// - `[120..136]`: `cumulative_amount_stroops` (`i128`)
/// - `[136..168]`: `usage_hash`
/// - `[168..200]`: `receipt_hash`
pub fn build_spending_preimage(env: &Env, domain: &WireDomain, spending: &SpendingAuth) -> Bytes {
    let mut out = domain.header(env, SPENDING_DOMAIN_TAG);
    out.append(spending.channel_id.as_ref());
    out.extend_from_array(&spending.seq.to_be_bytes());
    out.extend_from_array(&spending.cumulative_amount_stroops.to_be_bytes());
    out.append(spending.usage_hash.as_ref());
    out.append(spending.receipt_hash.as_ref());
    out
}

#[cfg(test)]
mod test;
