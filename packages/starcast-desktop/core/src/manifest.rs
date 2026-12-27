//! What a seller offers and at what price, signed with the seller's Ed25519 key.
//!
//! Signature: Ed25519 over `"STARCAST_V2_MAN1" || SHA-256(canonical JSON of the manifest without "sig")`.
//! The key must be the one inside `seller_address`, so a manifest proves who gets paid.

use std::collections::HashSet;
use std::fmt::Display;

use crate::bytes::{bytes_to_hex, sha256};
use crate::e2ee::read_x25519_public_key;
use crate::error::{Error, ErrorKind, Result};
use crate::json::{Json, JsonObject, MAX_SAFE_INTEGER, or_null};
use crate::keys::{Ed25519Signer, PublicKey, Signature};
use crate::metering::Pricing;
use crate::net_guard::read_base_url;
use crate::strkey;
use crate::text::Text;
use crate::validate::{
    is_integer, optional, read_boolean, read_hex, read_integer, read_list, read_record, read_string, read_word, words,
};

pub const MANIFEST_VERSION: u64 = 2;
pub const MANIFEST_TAG: &str = "STARCAST_V2_MAN1";
pub const MIN_MANIFEST_TTL_SEC: u32 = 30;
pub const MAX_MANIFEST_TTL_SEC: u32 = 900;
pub const MAX_CLOCK_SKEW_SEC: u64 = 60;
pub const MAX_OFFERINGS: usize = 64;

words!(VerificationTier { Community = "community", TeeE2ee = "tee_e2ee" });
words!(BuyerProtocol {
    OpenaiChat = "openai-chat",
    OpenaiResponses = "openai-responses",
    AnthropicMessages = "anthropic-messages",
});
words!(SettlementChain { Mainnet = "stellar-mainnet", Testnet = "stellar-testnet" });
words!(EndpointMode { Tunnel = "tunnel", Direct = "direct" });
words!(Modality { Text = "text" });

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HardwareHint {
    pub gpu: Text,
    pub vram_gb: u32,
    pub quantization: Option<Text>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OfferingSpec {
    pub service_id: String,
    pub aliases: Vec<String>,
    pub protocols: Vec<BuyerProtocol>,
    pub modality: Modality,
    pub verification_tier: VerificationTier,
    pub context_length: u32,
    pub max_output_tokens: u32,
    pub pricing_nusd: Pricing,
    /// Left out means tools work.
    pub supports_tools: Option<bool>,
    /// The model may bill reasoning tokens that the buyer never sees as text. Left out means it does not.
    pub supports_reasoning: Option<bool>,
    pub hardware_hint: Option<HardwareHint>,
    pub tee_attestation_url: Option<String>,
}

/// Where buyers reach the seller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Endpoint {
    /// Through the directory, under `tunnel_id_for` of the seller's key.
    Tunnel,
    /// The https base URL that serves `/v1/infer`.
    Direct(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OfferingManifest {
    /// `seller_address` in JSON is the same key as a Stellar account.
    pub seller: PublicKey,
    pub settlement_chains: Vec<SettlementChain>,
    pub endpoint: Endpoint,
    /// X25519 key that buyers encrypt requests to. It changes whenever the seller's process starts. Left
    /// out means the seller cannot decrypt.
    pub encryption_x25519_pk: Option<[u8; 32]>,
    pub offerings: Vec<OfferingSpec>,
    pub issued_at_unix: u64,
    pub ttl_sec: u32,
}

/// A manifest whose signature was checked, or made here.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedOfferingManifest {
    manifest: OfferingManifest,
    signature: Signature,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ManifestRejection {
    Invalid,
    BadSignature,
    Expired,
    FromTheFuture,
}

pub fn tunnel_id_for(seller: &PublicKey) -> String {
    let hex = seller.to_string();
    format!("node_{}", hex.get(..16).unwrap_or(&hex))
}

fn read_service_id(value: Option<&Json>, label: &dyn Display) -> Result<String> {
    let is_allowed = |id: &str| {
        let is_other = |b: u8| matches!(b, b'.' | b'_' | b':' | b'/' | b'@' | b'+' | b'-');
        id.starts_with(|c: char| c.is_ascii_alphanumeric())
            && id.bytes().all(|b| b.is_ascii_alphanumeric() || is_other(b))
    };
    let id = read_string(value, label, 128)?.as_str().filter(|id| is_allowed(id));
    id.map(str::to_owned)
        .ok_or_else(|| Error::validation(format!("{label} has characters that are not allowed")))
}

impl HardwareHint {
    fn read(value: Option<&Json>, label: &dyn Display) -> Result<Self> {
        let raw = read_record(value, label)?;
        let quantization = optional(raw.get("quantization"), |value| {
            read_string(value, &format_args!("{label}.quantization"), 32).cloned()
        })?;
        Ok(Self {
            gpu: read_string(raw.get("gpu"), &format_args!("{label}.gpu"), 64)?.clone(),
            vram_gb: read_integer(raw.get("vram_gb"), &format_args!("{label}.vram_gb"), 0, 1_000_000)?,
            quantization,
        })
    }

    fn to_json(&self) -> JsonObject {
        JsonObject::new()
            .with("gpu", &self.gpu)
            .with("vram_gb", self.vram_gb)
            .with_some("quantization", self.quantization.as_ref())
    }
}

impl OfferingSpec {
    pub fn read(value: Option<&Json>, label: &dyn Display) -> Result<Self> {
        let raw = read_record(value, label)?;
        let verification_tier =
            read_word(raw.get("verification_tier"), &format_args!("{label}.verification_tier"))?;
        let tee_attestation_url = optional(raw.get("tee_attestation_url"), |value| {
            let label = format!("{label}.tee_attestation_url");
            read_base_url(&read_string(value, &label, 512)?.to_string_lossy(), &label, false)
        })?;
        if verification_tier == VerificationTier::TeeE2ee && tee_attestation_url.is_none() {
            return Err(Error::validation(format!("{label} is tee_e2ee and so needs a tee_attestation_url")));
        }
        let flag = |name: &str| {
            optional(raw.get(name), |value| read_boolean(value, &format_args!("{label}.{name}")))
        };
        let supports_tools = flag("supports_tools")?;
        let supports_reasoning = flag("supports_reasoning")?;
        let hardware_hint = optional(raw.get("hardware_hint"), |value| {
            HardwareHint::read(value, &format_args!("{label}.hardware_hint"))
        })?;
        Ok(Self {
            service_id: read_service_id(raw.get("service_id"), &format_args!("{label}.service_id"))?,
            aliases: read_list(raw.get("aliases"), &format_args!("{label}.aliases"), 16, read_service_id)?,
            protocols: read_list(raw.get("protocols"), &format_args!("{label}.protocols"), 8, read_word)?,
            modality: read_word(raw.get("modality"), &format_args!("{label}.modality"))?,
            verification_tier,
            context_length: read_integer(
                raw.get("context_length"),
                &format_args!("{label}.context_length"),
                1,
                100_000_000,
            )?,
            max_output_tokens: read_integer(
                raw.get("max_output_tokens"),
                &format_args!("{label}.max_output_tokens"),
                1,
                10_000_000,
            )?,
            pricing_nusd: Pricing::read(raw.get("pricing_nusd"), &format_args!("{label}.pricing_nusd"))?,
            supports_tools,
            supports_reasoning,
            hardware_hint,
            tee_attestation_url,
        })
    }

    pub fn to_json(&self) -> JsonObject {
        JsonObject::new()
            .with("service_id", self.service_id.as_str())
            .with("aliases", self.aliases.clone())
            .with("protocols", self.protocols.clone())
            .with("modality", self.modality)
            .with("verification_tier", self.verification_tier)
            .with("context_length", self.context_length)
            .with("max_output_tokens", self.max_output_tokens)
            .with("pricing_nusd", self.pricing_nusd.to_json())
            .with_some("supports_tools", self.supports_tools)
            .with_some("supports_reasoning", self.supports_reasoning)
            .with_some("hardware_hint", self.hardware_hint.as_ref().map(HardwareHint::to_json))
            .with("tee_attestation_url", or_null(self.tee_attestation_url.clone()))
    }
}

fn signing_bytes(manifest: &JsonObject) -> Result<Vec<u8>> {
    let canonical = manifest.canonical_without(Some("sig"))?;
    Ok([MANIFEST_TAG.as_bytes(), &sha256(&[canonical.as_bytes()])].concat())
}

impl OfferingManifest {
    pub fn to_json(&self) -> JsonObject {
        let (mode, tunnel_id, url) = match &self.endpoint {
            Endpoint::Tunnel => (EndpointMode::Tunnel, Some(tunnel_id_for(&self.seller)), None),
            Endpoint::Direct(url) => (EndpointMode::Direct, None, Some(url.as_str())),
        };
        let offerings: Vec<_> = self.offerings.iter().map(OfferingSpec::to_json).collect();
        JsonObject::new()
            .with("manifest_version", MANIFEST_VERSION)
            .with("seller_address", self.seller.stellar_address())
            .with("seller_ed25519_pk", self.seller)
            .with("settlement_chains", self.settlement_chains.clone())
            .with("endpoint_mode", mode)
            .with("tunnel_id", or_null(tunnel_id))
            .with("endpoint_url", or_null(url))
            .with_some("encryption_x25519_pk", self.encryption_x25519_pk.map(|key| bytes_to_hex(&key)))
            .with("offerings", offerings)
            .with("issued_at_unix", self.issued_at_unix)
            .with("ttl_sec", self.ttl_sec)
    }

    pub fn expires_at(&self) -> u64 {
        self.issued_at_unix.saturating_add(self.ttl_sec.into())
    }

    /// Fails for a manifest that no buyer would accept because it names another seller.
    pub fn sign(self, signer: &Ed25519Signer) -> Result<SignedOfferingManifest> {
        if signer.public_key() != self.seller {
            return Err(Error::validation("A manifest must be signed with its seller's key"));
        }
        let signature = signer.sign(&signing_bytes(&self.to_json())?)?;
        Ok(SignedOfferingManifest { manifest: self, signature })
    }

    fn read(raw: &JsonObject, allow_local: bool) -> Result<(Self, Signature)> {
        if !is_integer(raw.get("manifest_version"), MANIFEST_VERSION) {
            return Err(Error::validation(format!("manifest_version must be {MANIFEST_VERSION}")));
        }
        let seller = PublicKey(read_hex(raw.get("seller_ed25519_pk"), &"seller_ed25519_pk")?);
        let address = read_string(raw.get("seller_address"), &"seller_address", 64)?;
        if address.as_str().and_then(strkey::decode_account) != Some(seller.0) {
            return Err(Error::validation("seller_address must be the Stellar account (G...) of seller_ed25519_pk"));
        }
        let mode = read_word(raw.get("endpoint_mode"), &"endpoint_mode")?;
        let tunnel_id = tunnel_id_for(&seller);
        let has_tunnel_id = matches!(raw.get("tunnel_id"), Some(Json::String(id)) if *id == tunnel_id.as_str());
        if mode == EndpointMode::Tunnel && !has_tunnel_id {
            return Err(Error::validation(format!("tunnel_id must be {tunnel_id}")));
        }
        let offerings = read_list(raw.get("offerings"), &"offerings", MAX_OFFERINGS, OfferingSpec::read)?;
        if offerings.is_empty() {
            return Err(Error::validation("offerings must not be empty"));
        }
        // Not `optional`: a null here would be signed, and yet read as a seller without encryption.
        let encryption_x25519_pk = match raw.get("encryption_x25519_pk") {
            None => None,
            present => Some(read_x25519_public_key(present, &"encryption_x25519_pk")?),
        };
        let service_ids: HashSet<_> = offerings.iter().map(|offering| &offering.service_id).collect();
        if service_ids.len() != offerings.len() {
            return Err(Error::validation("offerings must not repeat a service_id"));
        }
        let manifest = Self {
            seller,
            settlement_chains: read_list(raw.get("settlement_chains"), &"settlement_chains", 8, read_word)?,
            endpoint: match mode {
                EndpointMode::Tunnel => Endpoint::Tunnel,
                EndpointMode::Direct => {
                    let url = read_string(raw.get("endpoint_url"), &"endpoint_url", 512)?;
                    Endpoint::Direct(read_base_url(&url.to_string_lossy(), &"endpoint_url", allow_local)?)
                }
            },
            encryption_x25519_pk,
            offerings,
            issued_at_unix: read_integer(raw.get("issued_at_unix"), &"issued_at_unix", 0, MAX_SAFE_INTEGER)?,
            ttl_sec: read_integer(
                raw.get("ttl_sec"),
                &"ttl_sec",
                MIN_MANIFEST_TTL_SEC.into(),
                MAX_MANIFEST_TTL_SEC.into(),
            )?,
        };
        Ok((manifest, Signature(read_hex(raw.get("sig"), &"sig")?)))
    }
}

impl SignedOfferingManifest {
    /// Checks shape, key binding, signature and age. Fields this version does not know stay in the signed
    /// bytes, so a newer seller's manifest still verifies, but they are left out of the result.
    ///
    /// `allow_local_endpoints` accepts `direct` endpoints on local hosts. For development only.
    pub fn verify(value: &Json, now_unix: u64, allow_local_endpoints: bool) -> Result<Self> {
        let reject = |reason, message: &str| Error::new(ErrorKind::Manifest(reason), message);
        let read = || {
            let raw = read_record(Some(value), &"manifest")?;
            let (manifest, signature) = OfferingManifest::read(raw, allow_local_endpoints)?;
            Ok((manifest, signature, signing_bytes(raw)?))
        };
        let (manifest, signature, signing_bytes) =
            read().map_err(|err: Error| reject(ManifestRejection::Invalid, err.message()))?;
        if !manifest.seller.verify(&signing_bytes, &signature) {
            let message = "The manifest signature does not match its seller key";
            return Err(reject(ManifestRejection::BadSignature, message));
        }
        if manifest.issued_at_unix > now_unix.saturating_add(MAX_CLOCK_SKEW_SEC) {
            let message = "The manifest was issued in the future; check the clock";
            return Err(reject(ManifestRejection::FromTheFuture, message));
        }
        if manifest.expires_at() <= now_unix {
            return Err(reject(ManifestRejection::Expired, "The manifest has expired"));
        }
        Ok(Self { manifest, signature })
    }

    pub fn manifest(&self) -> &OfferingManifest {
        &self.manifest
    }

    pub fn to_json(&self) -> JsonObject {
        self.manifest.to_json().with("sig", self.signature)
    }
}
