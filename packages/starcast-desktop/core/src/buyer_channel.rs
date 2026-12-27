//! The buyer's side of one channel: opens it with a ReserveAuth, signs each request, checks each receipt
//! against its own numbers, and pays only what adds up.
//!
//! It does no I/O. A turn goes like this:
//!
//! 1. `prepare_infer`, and send the result to the seller's `infer`.
//! 2. On status 200, `begin_reply`, then feed the body to `Reply` and act on each `ReplyStep`.
//! 3. On any other status, `SellerRefusal::read` and then `settle_refusal`. If that says so, send
//!    `voucher_body` to the seller's `voucher` and prepare the same request once more, with the same ID.
//!    Never more than once: a second refusal is final.
//!
//! Whatever a refusal says, the turn may have run and its receipt may still come, so nothing here forgets
//! it. A buyer who had forgotten it could not pay it, nor anything after it.
//!
//! After `encryption_key_rotated`, get the seller's new manifest and pass its key. Nobody signs that
//! refusal, so the seller may have taken the request all the same: ask again with a new request ID.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::Arc;

use crate::bytes::{bytes_to_hex, sha256};
use crate::e2ee::{
    E2EE_HEADER, E2EE_REPLY, E2eeContext, E2eeHeader, E2eeKeys, E2eeResponseDecryptor, E2eeTurn, X25519KeyPair,
    encrypt_infer_request,
};
use crate::error::{Error, ErrorKind, Result};
use crate::json::{Json, JsonObject};
use crate::keys::{Ed25519Signer, PublicKey, Random, SystemRandom};
use crate::messages::{
    AUTH_HEADER, AuthOp, InferRequest, PluginEvent, RESERVE_HEADER, RequestAuth, RequestId, ResponseHasher,
    StreamEvent, encode_header_json, pricing_hash,
};
use crate::metering::{Pricing, max_billable_input_tokens, nanodollars_to_stroops_ceil, turn_nanodollars};
use crate::receipt::{SignedReceipt, usage_hash};
use crate::seller_reply::SellerRefusal;
use crate::sse::{JsonStream, SSE_CONTENT_TYPE};
use crate::text::Text;
use crate::validate::read_array;
use crate::wire::{
    Address, CHANNEL_SALT_LEN, ReserveAuth, SignedReserveAuth, SignedSpendingAuth, SignedTopUpAuth, SpendingAuth,
    TopUpAuth, WireDomain, compute_channel_id,
};

fn refuse<T>(message: &str) -> Result<T> {
    Err(Error::new(ErrorKind::Receipt, message))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChannelSeller {
    pub address: Address,
    pub public_key: PublicKey,
    /// `encryption_x25519_pk` of the seller's signed manifest. With it, every request is encrypted, and so
    /// is what the seller refuses it for.
    pub encryption_x25519_pk: Option<[u8; 32]>,
}

#[derive(Clone, Debug)]
pub struct BuyerChannelOptions {
    pub signer: Arc<Ed25519Signer>,
    /// The buyer's address in `starcast-deposits`.
    pub buyer: Address,
    pub seller: ChannelSeller,
    pub domain: WireDomain,
    pub max_amount_stroops: u128,
    /// The seller must open the channel by this ledger.
    pub deadline_ledger: u32,
    pub session_ttl_ledgers: u32,
    pub reserve_nonce: u64,
}

#[derive(Debug)]
struct PendingTurn {
    /// Hash of the request as it is before encryption.
    plaintext_hash: [u8; 32],
    /// Hash of each body the request went out as. A request that is sent again is encrypted anew, and the
    /// receipt may be for any of them.
    request_hashes: Vec<[u8; 32]>,
    /// Before encryption, since that is what the model reads and the seller bills.
    body_bytes: u64,
    service_id: Text,
    max_output_tokens: u32,
    pricing: Pricing,
}

/// An `infer` or a `close`, ready to be sent.
pub struct BuyerRequest {
    pub headers: Vec<(&'static str, String)>,
    pub body: String,
    request_id: RequestId,
    e2ee: Option<E2eeTurn>,
}

impl BuyerRequest {
    /// Reads the seller's answer. It is not for sending.
    pub fn e2ee(&self) -> Option<&E2eeTurn> {
        self.e2ee.as_ref()
    }
}

impl fmt::Debug for BuyerRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "BuyerRequest({})", self.request_id)
    }
}

/// A signed top-up that the seller has not confirmed yet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TopUp {
    /// For the seller's `voucher` operation.
    pub body: String,
    new_reserved_stroops: u128,
}

/// The head of an answer with status 200.
#[derive(Clone, Copy, Debug, Default)]
pub struct ReplyHead<'a> {
    pub content_type: Option<&'a str>,
    /// Value of `E2EE_HEADER`.
    pub e2ee: Option<&'a str>,
}

/// What `accept_receipt` did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[must_use]
pub enum Accepted {
    /// It was checked in full. It is paid, or waits for an earlier receipt.
    Counted,
    /// A receipt with this number came before, so nothing about this one was checked.
    SeenBefore,
}

pub struct BuyerChannel {
    options: BuyerChannelOptions,
    random: Box<dyn Random>,
    channel_id: [u8; 32],
    reserve: SignedReserveAuth,
    turns: HashMap<RequestId, PendingTurn>,
    /// Checked receipts that wait for an earlier one, by sequence number.
    waiting: BTreeMap<u64, SignedReceipt>,
    is_opened: bool,
    reserved_stroops: u128,
    cumulative_nusd: u128,
    seq: u64,
    voucher: Option<SignedSpendingAuth>,
}

impl fmt::Debug for BuyerChannel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "BuyerChannel({})", bytes_to_hex(&self.channel_id))
    }
}

impl BuyerChannel {
    pub fn new(options: BuyerChannelOptions) -> Result<Self> {
        Self::with_random(options, Box::new(SystemRandom))
    }

    /// For tests that need the same salt and keys each time.
    pub fn with_random(options: BuyerChannelOptions, mut random: Box<dyn Random>) -> Result<Self> {
        let mut channel_salt = [0; CHANNEL_SALT_LEN];
        random.fill(&mut channel_salt)?;
        let channel_id = compute_channel_id(&options.signer.public_key(), &options.seller.address, &channel_salt);
        let reserve = ReserveAuth {
            buyer: options.buyer,
            seller: options.seller.address,
            channel_id,
            channel_salt,
            max_amount_stroops: options.max_amount_stroops,
            deadline_ledger: options.deadline_ledger,
            session_ttl_ledgers: options.session_ttl_ledgers,
            reserve_nonce: options.reserve_nonce,
        };
        Ok(Self {
            random,
            channel_id,
            reserve: SignedReserveAuth::sign(&options.signer, &options.domain, reserve)?,
            turns: HashMap::new(),
            waiting: BTreeMap::new(),
            is_opened: false,
            reserved_stroops: options.max_amount_stroops,
            cumulative_nusd: 0,
            seq: 0,
            voucher: None,
            options,
        })
    }

    pub fn channel_id(&self) -> &[u8; 32] {
        &self.channel_id
    }

    pub fn cumulative_nusd(&self) -> u128 {
        self.cumulative_nusd
    }

    pub fn reserved_stroops(&self) -> u128 {
        self.reserved_stroops
    }

    /// The highest voucher signed so far. It pays every receipt up to its `seq`.
    pub fn voucher(&self) -> Option<&SignedSpendingAuth> {
        self.voucher.as_ref()
    }

    /// `encryption_x25519_pk` takes the place of the seller's key in the options, which a restart changes.
    pub fn prepare_infer(
        &mut self,
        request: &InferRequest,
        pricing: &Pricing,
        encryption_x25519_pk: Option<&[u8; 32]>,
        now_unix: u64,
    ) -> Result<BuyerRequest> {
        let plaintext_body = request.to_body();
        let encryption = self.start_encryption(&request.request_id, encryption_x25519_pk)?;
        let plaintext_hash = sha256(&[plaintext_body.as_bytes()]);
        let body_bytes = u64::try_from(plaintext_body.len()).unwrap_or(u64::MAX);
        let body = match &encryption {
            Some((_, turn)) => encrypt_infer_request(&turn.keys.req_key, &turn.context, &plaintext_body)?,
            None => plaintext_body,
        };
        let request_hash = sha256(&[body.as_bytes()]);
        let earlier = self.turns.remove(&request.request_id);
        let mut request_hashes = earlier
            .filter(|earlier| earlier.plaintext_hash == plaintext_hash)
            .map(|earlier| earlier.request_hashes)
            .unwrap_or_default();
        request_hashes.push(request_hash);
        let turn = PendingTurn {
            plaintext_hash,
            request_hashes,
            body_bytes,
            service_id: request.service_id.clone(),
            max_output_tokens: request.max_output_tokens,
            pricing: *pricing,
        };
        self.turns.insert(request.request_id.clone(), turn);

        let hash_key = encryption.as_ref().map(|(_, turn)| &*turn.keys.hash_key);
        let pricing_hash = pricing_hash(pricing, hash_key)?;
        let (e2ee_header, e2ee) = encryption.unzip();
        let mut headers =
            self.signed_headers(AuthOp::Infer, &request.request_id, request_hash, e2ee_header, Some(pricing_hash), now_unix)?;
        if !self.is_opened {
            headers.push((RESERVE_HEADER, encode_header_json(self.reserve.to_json(&self.options.domain))));
        }
        Ok(BuyerRequest { headers, body, request_id: request.request_id.clone(), e2ee })
    }

    /// Makes a new key every time, also when the same request is sent again.
    fn start_encryption(
        &mut self,
        request_id: &RequestId,
        seller_x25519_pk: Option<&[u8; 32]>,
    ) -> Result<Option<(String, E2eeTurn)>> {
        let Some(seller_x25519_pk) = seller_x25519_pk.copied().or(self.options.seller.encryption_x25519_pk) else {
            return Ok(None);
        };
        let ephemeral = X25519KeyPair::random(self.random.as_mut())?;
        let buyer_x25519_pk = *ephemeral.public_key();
        let shared_secret = ephemeral.derive_shared_secret(&seller_x25519_pk)?;
        let keys =
            E2eeKeys::derive(&shared_secret, &buyer_x25519_pk, &seller_x25519_pk, &self.channel_id, request_id)?;
        let context = E2eeContext {
            channel_id: self.channel_id,
            request_id: request_id.clone(),
            seller: self.options.seller.public_key,
        };
        let header = E2eeHeader { buyer_x25519_pk, seller_x25519_pk }.encode();
        Ok(Some((header, E2eeTurn { keys, context })))
    }

    /// The buyer's signature and, for an encrypted request, the `E2EE_HEADER` that it covers.
    fn signed_headers(
        &self,
        op: AuthOp,
        request_id: &RequestId,
        request_hash: [u8; 32],
        e2ee_header: Option<String>,
        pricing_hash: Option<[u8; 32]>,
        now_unix: u64,
    ) -> Result<Vec<(&'static str, String)>> {
        let auth = RequestAuth {
            op,
            channel_id: self.channel_id,
            request_id: request_id.clone(),
            request_hash,
            pricing_hash,
            e2ee_hash: e2ee_header.as_ref().map(|header| sha256(&[header.as_bytes()])),
            issued_at_unix: now_unix,
        };
        let auth = encode_header_json(auth.sign(&self.options.signer)?.to_json());
        Ok([(AUTH_HEADER, auth)].into_iter().chain(e2ee_header.map(|header| (E2EE_HEADER, header))).collect())
    }

    /// The seller answered `infer` with status 200, which on a new channel means that it opened it. The
    /// reply to an encrypted request must be encrypted as well.
    pub fn begin_reply(&mut self, request: BuyerRequest, head: ReplyHead<'_>) -> Result<Reply> {
        if request.e2ee.is_some() && head.e2ee != Some(E2EE_REPLY) {
            return Err(Error::new(ErrorKind::E2ee, "The reply to an encrypted request is not encrypted"));
        }
        let decryptor = request.e2ee.as_ref().map(E2eeResponseDecryptor::new).transpose()?;
        self.is_opened = true;
        Ok(Reply {
            request_id: request.request_id,
            hasher: ResponseHasher::new(request.e2ee.as_ref().map(|turn| &*turn.keys.hash_key)),
            decryptor,
            stream: JsonStream::new(head.content_type.unwrap_or(SSE_CONTENT_TYPE)),
            is_over: false,
            state: ReplyState::Open,
        })
    }

    /// Whether to pay with `voucher_body` and then send the same request again. If not, the refusal stands.
    pub fn settle_refusal(&mut self, refusal: &SellerRefusal) -> Result<bool> {
        if refusal.code != "voucher_required" {
            return Ok(false);
        }
        // Left out if they are for encrypted requests, and this was a plain one.
        let Some(receipts) = refusal.details.get("receipts") else { return Ok(false) };
        for receipt in read_array(Some(receipts), &"receipts", 1_000)? {
            let _ = self.accept_receipt(&SignedReceipt::read(Some(receipt))?, None)?;
        }
        Ok(true)
    }

    /// Checks a receipt and signs for it once every earlier one is in. `response_hash` is left out for a
    /// turn the buyer did not read to its end.
    pub fn accept_receipt(
        &mut self,
        signed: &SignedReceipt,
        response_hash: Option<&[u8; 32]>,
    ) -> Result<Accepted> {
        let receipt = &signed.receipt;
        if receipt.seq <= self.seq || self.waiting.contains_key(&receipt.seq) {
            return Ok(Accepted::SeenBefore);
        }
        let Some(turn) = self.turns.get(&receipt.request_id) else {
            return refuse("The receipt is for a request that was never sent");
        };
        self.check_receipt(signed, turn, response_hash)?;
        self.turns.remove(&receipt.request_id);
        self.waiting.insert(receipt.seq, signed.clone());

        while let Some(next) = self.seq.checked_add(1).and_then(|seq| self.waiting.get(&seq)).cloned() {
            self.sign(&next)?;
            self.waiting.remove(&self.seq);
        }
        Ok(Accepted::Counted)
    }

    /// That this seller billed this very reply on this channel.
    fn check_origin(&self, signed: &SignedReceipt) -> Result<()> {
        if signed.receipt.seller != self.options.seller.public_key || !signed.verify() {
            return refuse("The receipt is not signed by this seller");
        }
        if signed.receipt.channel_id != self.channel_id {
            return refuse("The receipt is for another channel");
        }
        Ok(())
    }

    fn check_receipt(
        &self,
        signed: &SignedReceipt,
        turn: &PendingTurn,
        response_hash: Option<&[u8; 32]>,
    ) -> Result<()> {
        let receipt = &signed.receipt;
        self.check_origin(signed)?;
        if receipt.service_id != turn.service_id {
            return refuse("The receipt is for another model");
        }
        if !turn.request_hashes.contains(&receipt.request_hash) {
            return refuse("The receipt is for another request body");
        }
        check_response_hash(signed, response_hash)?;
        if receipt.pricing_nusd != turn.pricing {
            return refuse("The receipt uses other prices than the seller's manifest");
        }
        if receipt.turn_nusd != turn_nanodollars(&receipt.usage, &turn.pricing) {
            return refuse("The receipt's cost does not match its token counts");
        }
        if receipt.usage.total_output_tokens() > turn.max_output_tokens.into() {
            return refuse("The receipt bills more output than was asked for");
        }
        if receipt.usage.total_input_tokens() > max_billable_input_tokens(turn.body_bytes) {
            return refuse("The receipt bills more input than was sent");
        }
        Ok(())
    }

    fn sign(&mut self, signed: &SignedReceipt) -> Result<()> {
        let receipt = &signed.receipt;
        let cumulative_nusd = self.cumulative_nusd.checked_add(receipt.turn_nusd);
        let Some(cumulative_nusd) = cumulative_nusd.filter(|total| *total == receipt.cumulative_nusd) else {
            return refuse("The receipt's running total does not match this channel");
        };
        let amount = nanodollars_to_stroops_ceil(cumulative_nusd);
        if receipt.cumulative_amount_stroops != amount {
            return refuse("The receipt's running total does not match this channel");
        }
        if amount > self.reserved_stroops {
            return refuse("The receipt is above the channel's reserve");
        }
        let voucher = SpendingAuth {
            channel_id: self.channel_id,
            seq: receipt.seq,
            cumulative_amount_stroops: amount,
            usage_hash: usage_hash(&receipt.usage)?,
            receipt_hash: receipt.hash()?,
        };
        self.voucher = Some(SignedSpendingAuth::sign(&self.options.signer, &self.options.domain, voucher)?);
        self.cumulative_nusd = cumulative_nusd;
        self.seq = receipt.seq;
        Ok(())
    }

    /// The highest voucher, for the seller's `voucher` operation. Sending it again is harmless. `None` as
    /// long as there is nothing to pay.
    pub fn voucher_body(&self) -> Option<String> {
        let voucher = self.voucher.as_ref()?.to_json(&self.options.domain);
        Some(Json::from(JsonObject::new().with("voucher", voucher)).stringify())
    }

    /// Signs for a higher reserve. It counts only once `confirm_top_up` says that the seller took it.
    pub fn sign_top_up(&self, new_reserved_stroops: u128, deadline_ledger: u32) -> Result<TopUp> {
        let message = TopUpAuth {
            channel_id: self.channel_id,
            new_reserved_stroops,
            deadline_ledger,
            seller: self.options.seller.address,
        };
        let signed = SignedTopUpAuth::sign(&self.options.signer, &self.options.domain, message)?;
        let body = JsonObject::new().with("topup", signed.to_json(&self.options.domain));
        Ok(TopUp { body: Json::from(body).stringify(), new_reserved_stroops })
    }

    pub fn confirm_top_up(&mut self, top_up: &TopUp) {
        self.reserved_stroops = top_up.new_reserved_stroops;
    }

    /// Asks the seller to settle now instead of when the channel has been idle for a while. The body is not
    /// encrypted, but a refusal is, because it may list unpaid receipts. The key is as for `prepare_infer`.
    pub fn prepare_close(
        &mut self,
        encryption_x25519_pk: Option<&[u8; 32]>,
        now_unix: u64,
    ) -> Result<BuyerRequest> {
        let body = JsonObject::new().with("channel_id", bytes_to_hex(&self.channel_id));
        let body = Json::from(body).stringify();
        let request_id = RequestId::random(self.random.as_mut())?;
        let (e2ee_header, e2ee) = self.start_encryption(&request_id, encryption_x25519_pk)?.unzip();
        let request_hash = sha256(&[body.as_bytes()]);
        let headers = self.signed_headers(AuthOp::Close, &request_id, request_hash, e2ee_header, None, now_unix)?;
        Ok(BuyerRequest { headers, body, request_id, e2ee })
    }
}

fn check_response_hash(signed: &SignedReceipt, response_hash: Option<&[u8; 32]>) -> Result<()> {
    if response_hash.is_some_and(|hash| *hash != signed.receipt.response_hash) {
        return refuse("The reply was changed on its way here");
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum ReplyState {
    Open,
    /// The seller said why there will be no receipt.
    Failed,
    Billed,
    /// Something was wrong. Nothing more comes out of this reply.
    Refused(Error),
}

/// One reply on its way in.
pub struct Reply {
    request_id: RequestId,
    hasher: ResponseHasher,
    decryptor: Option<E2eeResponseDecryptor>,
    stream: JsonStream,
    is_over: bool,
    state: ReplyState,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReplyStep {
    Event(StreamEvent),
    /// The bill for what was read. Send `voucher`, the channel's highest, to the seller's `voucher`
    /// operation. It does not cover this turn yet while an earlier receipt of the channel is missing.
    Receipt { receipt: Box<SignedReceipt>, voucher: Option<String> },
    /// Push the next chunk, or call `end`.
    NeedMore,
    /// The reply is whole.
    Ended,
}

impl Reply {
    pub fn push(&mut self, chunk: &[u8]) {
        self.stream.push(chunk);
    }

    /// The body has ended, for whatever reason.
    pub fn end(&mut self) {
        self.stream.finish();
        self.is_over = true;
    }

    /// The next thing in the reply. Once it has failed, it only repeats the error. `channel` must be the one
    /// that the reply came from.
    pub fn next_step(&mut self, channel: &mut BuyerChannel) -> Result<ReplyStep> {
        if let ReplyState::Refused(err) = &self.state {
            return Err(err.clone());
        }
        let step = self.read_step(channel);
        if let Err(err) = &step {
            self.state = ReplyState::Refused(err.clone());
        }
        step
    }

    fn read_step(&mut self, channel: &mut BuyerChannel) -> Result<ReplyStep> {
        let Some(value) = self.stream.next_value()? else {
            return match self.state {
                _ if !self.is_over => Ok(ReplyStep::NeedMore),
                ReplyState::Open => {
                    Err(Error::new(ErrorKind::Stream, "The reply ended before a receipt arrived"))
                }
                _ => Ok(ReplyStep::Ended),
            };
        };
        let value = match &mut self.decryptor {
            Some(decryptor) => decryptor.decrypt(&value)?,
            None => value,
        };
        let event = StreamEvent::read(&value)?;
        // The TypeScript buyer passes these on, although no signature covers them.
        if self.state == ReplyState::Billed {
            return refuse("The reply went on after its receipt");
        }
        match event {
            StreamEvent::Receipt(receipt) => self.take_receipt(receipt, channel),
            StreamEvent::Error(_) => {
                self.state = ReplyState::Failed;
                // Only an encrypted one is certain to be the seller's, who does not bill for such a turn.
                if self.decryptor.is_some() {
                    channel.turns.remove(&self.request_id);
                }
                Ok(ReplyStep::Event(event))
            }
            StreamEvent::Plugin(ref plugin_event) => {
                if let PluginEvent::Delta(delta) = plugin_event {
                    self.hasher.add(delta)?;
                }
                Ok(ReplyStep::Event(event))
            }
        }
    }

    fn take_receipt(&mut self, receipt: Box<SignedReceipt>, channel: &mut BuyerChannel) -> Result<ReplyStep> {
        if receipt.receipt.request_id != self.request_id {
            return refuse("The receipt is for another request");
        }
        let response_hash = self.hasher.digest();
        if channel.accept_receipt(&receipt, Some(&response_hash))? == Accepted::SeenBefore {
            // It is counted already if another turn had to pay it first. It still has to be the bill for what
            // was read here, or anyone could end a changed reply with an old number. The TypeScript buyer
            // does not check that.
            channel.check_origin(&receipt)?;
            check_response_hash(&receipt, Some(&response_hash))?;
        }
        self.state = ReplyState::Billed;
        Ok(ReplyStep::Receipt { receipt, voucher: channel.voucher_body() })
    }
}

impl fmt::Debug for Reply {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Reply({}, {:?})", self.request_id, self.state)
    }
}
