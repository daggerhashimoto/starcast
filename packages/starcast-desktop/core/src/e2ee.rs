//! `STARCAST_E2EE_V1`: encrypts an `infer` request and its reply between buyer and seller, so that the
//! directory and any proxy on the way see only ciphertext.
//!
//! Both sides derive four keys from X25519 keys: a new one of the buyer for every request, and the one in
//! the seller's signed manifest, which lasts as long as the seller's process.
//!
//! ```text
//! req_key    {"v":1,"ct":"..."}                 the request, nonce 0
//! res_key    {"type":"e2ee","seq":n,"ct":"..."} each event of the reply, nonce n = 0, 1, 2, ...
//! err_key    {"v":1,"nonce":"...","ct":"..."}   `error.e2ee` of a refusal, with a random nonce
//! hash_key   HMAC-SHA256 of the reply and of the prices, which vouchers and headers would otherwise let
//!            anyone guess
//! ```
//!
//! `ct` is base64(ciphertext || 16-byte tag). The tag also covers the channel, the request ID, the seller
//! and `seq`, so nothing can be moved, repeated or left out in the middle. A cut at the end of a reply
//! shows only by the missing receipt, which `Reply` checks.

use std::fmt::{self, Display};

use aws_lc_rs::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use aws_lc_rs::agreement::{PrivateKey, UnparsedPublicKey, X25519, agree};
use aws_lc_rs::hkdf;
use zeroize::Zeroizing;

use crate::bytes::{bytes_to_hex, from_base64, sha256, to_base64};
use crate::error::{Error, ErrorKind, Result};
use crate::json::{Json, JsonObject};
use crate::keys::{PublicKey, Random};
use crate::messages::{MAX_BODY_BYTES, RequestId, decode_header_json, encode_header_json};
use crate::validate::{is_integer, read_hex, read_record};

pub const E2EE_HEADER: &str = "x-starcast-e2ee";
pub const E2EE_VERSION: u64 = 1;
/// Value of `E2EE_HEADER` on a reply that is encrypted.
pub const E2EE_REPLY: &str = "1";
/// Events are padded to a multiple of this many bytes, so that their sizes do not show each token's.
pub const E2EE_EVENT_PAD_BLOCK: usize = 64;

const TAG: &str = "STARCAST_E2EE_V1";
const AUTH_TAG_LEN: usize = 16;
const NONCE_LEN: usize = 12;

fn e2ee_error(message: impl Into<String>) -> Error {
    Error::new(ErrorKind::E2ee, message)
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/// 64 lowercase hex characters, not all zero.
pub fn read_x25519_public_key(value: Option<&Json>, label: &dyn Display) -> Result<[u8; 32]> {
    let key = read_hex(value, label)?;
    check_not_zero(&key, label)?;
    Ok(key)
}

fn check_not_zero(key: &[u8; 32], label: &dyn Display) -> Result<()> {
    if *key == [0; 32] {
        return Err(Error::validation(format!("{label} must not be all zeros")));
    }
    Ok(())
}

/// The private key stays in the library's memory, which wipes it.
pub struct X25519KeyPair {
    private_key: PrivateKey,
    public_key: [u8; 32],
}

impl X25519KeyPair {
    pub fn from_private(private_key: &Zeroizing<[u8; 32]>) -> Result<Self> {
        let failed = || Error::new(ErrorKind::Crypto, "The X25519 private key cannot be used");
        let private_key = PrivateKey::from_private_key(&X25519, private_key.as_slice()).map_err(|_| failed())?;
        let public_key = private_key.compute_public_key().map_err(Error::crypto)?;
        let public_key = public_key.as_ref().try_into().map_err(|_| failed())?;
        Ok(Self { private_key, public_key })
    }

    pub fn random(random: &mut dyn Random) -> Result<Self> {
        let mut private_key = Zeroizing::new([0; 32]);
        random.fill(private_key.as_mut_slice())?;
        Self::from_private(&private_key)
    }

    pub fn public_key(&self) -> &[u8; 32] {
        &self.public_key
    }

    /// Fails for a public key that would make the secret known to everybody.
    pub fn derive_shared_secret(&self, peer: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>> {
        check_not_zero(peer, &"The X25519 public key")?;
        let unsafe_key = || e2ee_error("The X25519 public key is not safe to use");
        let mut secret = Zeroizing::new([0; 32]);
        agree(&self.private_key, UnparsedPublicKey::new(&X25519, peer), unsafe_key(), |shared| {
            let shared: &[u8; 32] = shared.try_into().map_err(|_| unsafe_key())?;
            secret.copy_from_slice(shared);
            Ok(())
        })?;
        if *secret == [0; 32] {
            return Err(unsafe_key());
        }
        Ok(secret)
    }
}

impl fmt::Debug for X25519KeyPair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "X25519KeyPair({})", bytes_to_hex(&self.public_key))
    }
}

/// Wiped when dropped, and never shown.
pub struct E2eeKeys {
    pub req_key: Zeroizing<[u8; 32]>,
    pub res_key: Zeroizing<[u8; 32]>,
    /// For `ResponseHasher` and `pricing_hash`.
    pub hash_key: Zeroizing<[u8; 32]>,
    pub err_key: Zeroizing<[u8; 32]>,
}

impl fmt::Debug for E2eeKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("E2eeKeys(..)")
    }
}

struct Length(usize);

impl hkdf::KeyType for Length {
    fn len(&self) -> usize {
        self.0
    }
}

impl E2eeKeys {
    pub fn derive(
        shared_secret: &Zeroizing<[u8; 32]>,
        buyer_x25519_pk: &[u8; 32],
        seller_x25519_pk: &[u8; 32],
        channel_id: &[u8; 32],
        request_id: &RequestId,
    ) -> Result<Self> {
        let salt = sha256(&[buyer_x25519_pk, seller_x25519_pk]);
        let extracted = hkdf::Salt::new(hkdf::HKDF_SHA256, &salt).extract(shared_secret.as_slice());
        let turn = format!("{}|{request_id}", bytes_to_hex(channel_id));
        let expand = |purpose: &str, out: &mut [u8]| {
            let info = [TAG.as_bytes(), b"|", purpose.as_bytes(), turn.as_bytes()];
            let okm = extracted.expand(&info, Length(out.len())).map_err(Error::crypto)?;
            okm.fill(out).map_err(Error::crypto)
        };
        let mut both = Zeroizing::new([[0; 32]; 2]);
        expand("", both.as_flattened_mut())?;
        let [req_key, res_key] = &*both;
        let mut keys = Self {
            req_key: Zeroizing::new(*req_key),
            res_key: Zeroizing::new(*res_key),
            hash_key: Zeroizing::new([0; 32]),
            err_key: Zeroizing::new([0; 32]),
        };
        expand("hash|", keys.hash_key.as_mut_slice())?;
        expand("err|", keys.err_key.as_mut_slice())?;
        Ok(keys)
    }
}

// ---------------------------------------------------------------------------
// Sealing
// ---------------------------------------------------------------------------

/// The turn that a ciphertext belongs to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct E2eeContext {
    pub channel_id: [u8; 32],
    pub request_id: RequestId,
    /// The seller's signing key, as in its manifest.
    pub seller: PublicKey,
}

impl E2eeContext {
    fn aad(&self, kind: &str) -> String {
        format!("{TAG}:{kind}:{}:{}:{}", bytes_to_hex(&self.channel_id), self.request_id, self.seller)
    }

    fn reply_aad(&self, seq: u64) -> String {
        format!("{}:{seq}", self.aad("res"))
    }

    fn error_aad(&self, code: &str) -> String {
        format!("{}:{code}", self.aad("err"))
    }
}

/// All that one side needs for one encrypted request and its answer. It never leaves that side.
#[derive(Debug)]
pub struct E2eeTurn {
    pub keys: E2eeKeys,
    pub context: E2eeContext,
}

fn nonce_for(seq: u64) -> [u8; NONCE_LEN] {
    let mut nonce = [0; NONCE_LEN];
    if let Some(end) = nonce.last_chunk_mut::<8>() {
        *end = seq.to_be_bytes();
    }
    nonce
}

/// Spaces at the end mean nothing in JSON, so whoever decrypts it need not know about them.
fn pad_json(mut json: String, block: usize) -> String {
    let padded = json.len().checked_next_multiple_of(block).unwrap_or(json.len());
    json.extend(std::iter::repeat_n(' ', padded.saturating_sub(json.len())));
    json
}

fn aead_key(key: &[u8; 32]) -> Result<LessSafeKey> {
    UnboundKey::new(&AES_256_GCM, key).map(LessSafeKey::new).map_err(Error::crypto)
}

fn seal(key: &LessSafeKey, nonce: [u8; NONCE_LEN], aad: &str, text: &str) -> Result<String> {
    let mut sealed = Vec::with_capacity(text.len().saturating_add(AUTH_TAG_LEN));
    sealed.extend_from_slice(text.as_bytes());
    let nonce = Nonce::assume_unique_for_key(nonce);
    key.seal_in_place_append_tag(nonce, Aad::from(aad), &mut sealed).map_err(Error::crypto)?;
    Ok(to_base64(&sealed))
}

fn open(key: &LessSafeKey, nonce: [u8; NONCE_LEN], aad: &str, ct: Option<&Json>) -> Result<String> {
    let mut raw = read_base64(ct)
        .filter(|raw| raw.len() >= AUTH_TAG_LEN)
        .ok_or_else(|| e2ee_error("The ciphertext is not valid base64"))?;
    let nonce = Nonce::assume_unique_for_key(nonce);
    let length = key.open_in_place(nonce, Aad::from(aad), &mut raw).map(|plain| plain.len());
    length
        .ok()
        .and_then(|length| {
            raw.truncate(length);
            String::from_utf8(raw).ok()
        })
        .ok_or_else(|| e2ee_error("The ciphertext was changed, or is for another key, request or place"))
}

fn read_base64(value: Option<&Json>) -> Option<Vec<u8>> {
    match value {
        Some(Json::String(text)) => text.as_str().and_then(from_base64),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/// Tells the seller which keys the request is encrypted with. The buyer signs it as `e2ee_hash`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct E2eeHeader {
    pub buyer_x25519_pk: [u8; 32],
    pub seller_x25519_pk: [u8; 32],
}

fn check_version(raw: &JsonObject, label: &str) -> Result<()> {
    if is_integer(raw.get("v"), E2EE_VERSION) {
        return Ok(());
    }
    Err(Error::validation(format!("{label}.v must be {E2EE_VERSION}")))
}

impl E2eeHeader {
    pub fn to_json(&self) -> JsonObject {
        JsonObject::new()
            .with("v", E2EE_VERSION)
            .with("buyer_x25519_pk", bytes_to_hex(&self.buyer_x25519_pk))
            .with("seller_x25519_pk", bytes_to_hex(&self.seller_x25519_pk))
    }

    pub fn encode(&self) -> String {
        encode_header_json(self.to_json())
    }

    pub fn read(value: &str) -> Result<Self> {
        let decoded = decode_header_json(value, E2EE_HEADER)?;
        let raw = read_record(Some(&decoded), &E2EE_HEADER)?;
        check_version(raw, E2EE_HEADER)?;
        let key = |name: &str| read_x25519_public_key(raw.get(name), &format_args!("{E2EE_HEADER}.{name}"));
        Ok(Self { buyer_x25519_pk: key("buyer_x25519_pk")?, seller_x25519_pk: key("seller_x25519_pk")? })
    }
}

fn wire_body(ct: &str) -> String {
    format!("{{\"v\":{E2EE_VERSION},\"ct\":\"{ct}\"}}")
}

/// Longest request that still fits into `MAX_BODY_BYTES` once it is encrypted.
pub const MAX_E2EE_REQUEST_BYTES: usize = 12_582_884;

/// Returns the body to send. Base64 makes it a third longer than `plaintext_body`.
pub fn encrypt_infer_request(req_key: &[u8; 32], context: &E2eeContext, plaintext_body: &str) -> Result<String> {
    if plaintext_body.len() > MAX_E2EE_REQUEST_BYTES {
        let message = format!("The request is above {MAX_E2EE_REQUEST_BYTES} bytes, too long to be encrypted");
        return Err(Error::validation(message));
    }
    Ok(wire_body(&seal(&aead_key(req_key)?, nonce_for(0), &context.aad("req"), plaintext_body)?))
}

pub fn decrypt_infer_request(req_key: &[u8; 32], context: &E2eeContext, wire_body: &str) -> Result<String> {
    if wire_body.len() > MAX_BODY_BYTES {
        return Err(Error::validation(format!("The encrypted request is above {MAX_BODY_BYTES} bytes")));
    }
    let body = parse_json(wire_body)?;
    let raw = read_record(Some(&body), &"body")?;
    check_version(raw, "body")?;
    open(&aead_key(req_key)?, nonce_for(0), &context.aad("req"), raw.get("ct"))
}

fn parse_json(text: &str) -> Result<Json> {
    Json::parse(text).map_err(|_| e2ee_error("The message is not valid JSON"))
}

// ---------------------------------------------------------------------------
// Reply
// ---------------------------------------------------------------------------

/// The seller's end of one reply. Every event must be sent, in the order it was encrypted.
#[derive(Debug)]
pub struct E2eeResponseEncryptor {
    key: LessSafeKey,
    context: E2eeContext,
    seq: u64,
}

fn next_seq(seq: &mut u64) -> Result<u64> {
    let current = *seq;
    *seq = current.checked_add(1).ok_or_else(|| e2ee_error("The reply is too long"))?;
    Ok(current)
}

impl E2eeResponseEncryptor {
    pub fn new(turn: &E2eeTurn) -> Result<Self> {
        Ok(Self { key: aead_key(&turn.keys.res_key)?, context: turn.context.clone(), seq: 0 })
    }

    pub fn encrypt(&mut self, event: &JsonObject) -> Result<JsonObject> {
        let seq = next_seq(&mut self.seq)?;
        let json = pad_json(Json::from(event.clone()).stringify(), E2EE_EVENT_PAD_BLOCK);
        let ct = seal(&self.key, nonce_for(seq), &self.context.reply_aad(seq), &json)?;
        Ok(JsonObject::new().with("type", "e2ee").with("seq", seq).with("ct", ct))
    }
}

/// The buyer's end of one reply. It fails at the first event that is not the next one of the seller.
#[derive(Debug)]
pub struct E2eeResponseDecryptor {
    key: LessSafeKey,
    context: E2eeContext,
    seq: u64,
}

impl E2eeResponseDecryptor {
    pub fn new(turn: &E2eeTurn) -> Result<Self> {
        Ok(Self { key: aead_key(&turn.keys.res_key)?, context: turn.context.clone(), seq: 0 })
    }

    /// Returns the event's JSON value, which is still to be checked like any other event.
    pub fn decrypt(&mut self, value: &Json) -> Result<Json> {
        // Counted before the checks, so that no second event can take the place of a refused one.
        let seq = next_seq(&mut self.seq)?;
        let event = value.as_object().filter(|event| event.get("type") == Some(&Json::from("e2ee")));
        let event = event.ok_or_else(|| e2ee_error("The reply holds an event that is not encrypted"))?;
        if !is_integer(event.get("seq"), seq) {
            return Err(e2ee_error(format!("Event {seq} of the reply is missing or out of order")));
        }
        parse_json(&open(&self.key, nonce_for(seq), &self.context.reply_aad(seq), event.get("ct"))?)
    }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/// Makes `error.e2ee`, what only the buyer may read of a refusal.
///
/// The nonce has to be random. The same request can be sent again and refused for another reason, and a
/// counter would then start over with the same key.
///
/// `pad_block` hides how long the details are, as spaces at the end of their JSON.
pub fn encrypt_error_details(
    turn: &E2eeTurn,
    code: &str,
    details: JsonObject,
    pad_block: usize,
    random: &mut dyn Random,
) -> Result<JsonObject> {
    let mut nonce = [0; NONCE_LEN];
    random.fill(&mut nonce)?;
    let json = pad_json(Json::from(details).stringify(), pad_block);
    let ct = seal(&aead_key(&turn.keys.err_key)?, nonce, &turn.context.error_aad(code), &json)?;
    Ok(JsonObject::new().with("v", E2EE_VERSION).with("nonce", to_base64(&nonce)).with("ct", ct))
}

/// Fails unless the seller made `value` for this very request, and for an error with this `code`.
pub fn decrypt_error_details(turn: &E2eeTurn, code: &str, value: &Json) -> Result<JsonObject> {
    let malformed = || e2ee_error("The encrypted part of the error is malformed");
    let raw = value.as_object().filter(|raw| is_integer(raw.get("v"), E2EE_VERSION)).ok_or_else(malformed)?;
    let nonce = read_base64(raw.get("nonce")).and_then(|nonce| nonce.try_into().ok()).ok_or_else(malformed)?;
    let key = aead_key(&turn.keys.err_key)?;
    let details = parse_json(&open(&key, nonce, &turn.context.error_aad(code), raw.get("ct"))?)?;
    read_record(Some(&details), &"error.e2ee").cloned()
}
