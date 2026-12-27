//! The seller's signed bill for one turn.
//!
//! ```text
//! receipt_bytes = canonical JSON of the receipt without "sig"
//! receipt_hash  = SHA-256(receipt_bytes)                -> SpendingAuth.receipt_hash
//! usage_hash    = SHA-256(canonical JSON of its usage)  -> SpendingAuth.usage_hash
//! sig           = Ed25519("STARCAST_V2_RCP1" || receipt_hash)
//! ```

use crate::bytes::{MAX_I128, bytes_to_hex, sha256};
use crate::error::{Error, Result};
use crate::json::{Json, JsonObject, MAX_SAFE_INTEGER};
use crate::keys::{Ed25519Signer, PublicKey, Signature};
use crate::messages::{FinishReason, RequestId};
use crate::metering::{Pricing, Usage};
use crate::text::Text;
use crate::validate::{
    is_integer, read_decimal, read_hex, read_integer, read_record, read_string, read_u64_decimal, read_word,
};

pub const RECEIPT_VERSION: u64 = 1;
pub const RECEIPT_TAG: &str = "STARCAST_V2_RCP1";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResponseReceipt {
    pub request_id: RequestId,
    pub channel_id: [u8; 32],
    pub seller: PublicKey,
    pub service_id: Text,
    /// Counts a channel's receipts from 1. The voucher that pays this receipt carries the same `seq`.
    pub seq: u64,
    pub usage: Usage,
    /// Rates that were applied.
    pub pricing_nusd: Pricing,
    pub turn_nusd: u128,
    /// Total of the channel, this turn included.
    pub cumulative_nusd: u128,
    /// `ceil(cumulative_nusd / 100)`: the amount the voucher must carry.
    pub cumulative_amount_stroops: u128,
    pub request_hash: [u8; 32],
    pub response_hash: [u8; 32],
    pub finish_reason: FinishReason,
    pub issued_at_unix: u64,
}

/// `read` does not check the signature, so call `verify` as well.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedReceipt {
    pub receipt: ResponseReceipt,
    pub signature: Signature,
}

pub fn usage_hash(usage: &Usage) -> Result<[u8; 32]> {
    Ok(sha256(&[Json::from(usage.to_json()).canonical()?.as_bytes()]))
}

impl ResponseReceipt {
    pub fn to_json(&self) -> JsonObject {
        JsonObject::new()
            .with("receipt_version", RECEIPT_VERSION)
            .with("request_id", &self.request_id)
            .with("channel_id", bytes_to_hex(&self.channel_id))
            .with("seller_ed25519_pk", self.seller)
            .with("service_id", &self.service_id)
            .with("seq", self.seq.to_string())
            .with("usage", self.usage.to_json())
            .with("pricing_nusd", self.pricing_nusd.to_json())
            .with("turn_nusd", self.turn_nusd.to_string())
            .with("cumulative_nusd", self.cumulative_nusd.to_string())
            .with("cumulative_amount_stroops", self.cumulative_amount_stroops.to_string())
            .with("request_hash", bytes_to_hex(&self.request_hash))
            .with("response_hash", bytes_to_hex(&self.response_hash))
            .with("finish_reason", self.finish_reason)
            .with("issued_at_unix", self.issued_at_unix)
    }

    pub fn hash(&self) -> Result<[u8; 32]> {
        Ok(sha256(&[Json::from(self.to_json()).canonical()?.as_bytes()]))
    }

    fn signing_bytes(&self) -> Result<Vec<u8>> {
        Ok([RECEIPT_TAG.as_bytes(), &self.hash()?].concat())
    }

    pub fn sign(self, signer: &Ed25519Signer) -> Result<SignedReceipt> {
        let signature = signer.sign(&self.signing_bytes()?)?;
        Ok(SignedReceipt { receipt: self, signature })
    }
}

impl SignedReceipt {
    pub fn verify(&self) -> bool {
        let bytes = self.receipt.signing_bytes();
        bytes.is_ok_and(|bytes| self.receipt.seller.verify(&bytes, &self.signature))
    }

    pub fn to_json(&self) -> JsonObject {
        self.receipt.to_json().with("sig", self.signature)
    }

    pub fn read(value: Option<&Json>) -> Result<Self> {
        let raw = read_record(value, &"receipt")?;
        if !is_integer(raw.get("receipt_version"), RECEIPT_VERSION) {
            return Err(Error::validation(format!("receipt_version must be {RECEIPT_VERSION}")));
        }
        let amount = |name: &str| read_decimal(raw.get(name), &format_args!("receipt.{name}"), MAX_I128);
        let receipt = ResponseReceipt {
            request_id: RequestId::read(raw.get("request_id"), &"receipt.request_id")?,
            channel_id: read_hex(raw.get("channel_id"), &"receipt.channel_id")?,
            seller: PublicKey(read_hex(raw.get("seller_ed25519_pk"), &"receipt.seller_ed25519_pk")?),
            service_id: read_string(raw.get("service_id"), &"receipt.service_id", 128)?.clone(),
            seq: read_u64_decimal(raw.get("seq"), &"receipt.seq")?,
            usage: Usage::read(raw.get("usage"), &"receipt.usage")?,
            pricing_nusd: Pricing::read(raw.get("pricing_nusd"), &"receipt.pricing_nusd")?,
            turn_nusd: amount("turn_nusd")?,
            cumulative_nusd: amount("cumulative_nusd")?,
            cumulative_amount_stroops: amount("cumulative_amount_stroops")?,
            request_hash: read_hex(raw.get("request_hash"), &"receipt.request_hash")?,
            response_hash: read_hex(raw.get("response_hash"), &"receipt.response_hash")?,
            finish_reason: read_word(raw.get("finish_reason"), &"receipt.finish_reason")?,
            issued_at_unix: read_integer(
                raw.get("issued_at_unix"),
                &"receipt.issued_at_unix",
                0,
                MAX_SAFE_INTEGER,
            )?,
        };
        Ok(Self { receipt, signature: Signature(read_hex(raw.get("sig"), &"receipt.sig")?) })
    }
}
