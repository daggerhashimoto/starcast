//! A buyer's channel against a seller of this test: what it pays, and what it must never pay.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, clippy::indexing_slicing)]
#![allow(clippy::string_slice, clippy::arithmetic_side_effects)]

mod common;

use std::sync::Arc;

use common::{NOW, PRICING, domain, json, refused, signer, usage};
use starcast_core::buyer_channel::{
    Accepted, BuyerChannel, BuyerChannelOptions, BuyerRequest, ChannelSeller, ReplyHead, ReplyStep,
};
use starcast_core::bytes::sha256;
use starcast_core::e2ee::{
    E2EE_HEADER, E2eeContext, E2eeHeader, E2eeKeys, E2eeResponseEncryptor, E2eeTurn, X25519KeyPair,
    decrypt_infer_request, encrypt_error_details,
};
use starcast_core::keys::SystemRandom;
use starcast_core::messages::{
    AUTH_HEADER, FinishReason, InferRequest, PluginEvent, RESERVE_HEADER, ResponseHasher, SignedRequestAuth,
    StreamEvent, decode_header_json, pricing_hash,
};
use starcast_core::metering::{Usage, max_billable_input_tokens, nanodollars_to_stroops_ceil, turn_nanodollars};
use starcast_core::receipt::{ResponseReceipt, SignedReceipt, usage_hash};
use starcast_core::seller_reply::SellerRefusal;
use starcast_core::sse::{SSE_CONTENT_TYPE, format_stream_event};
use starcast_core::wire::SignedReserveAuth;
use starcast_core::{ErrorKind, Json, JsonObject, Result};
use zeroize::Zeroizing;

const BUYER: u8 = 0x11;
const SELLER: u8 = 0x33;

fn seller_x25519() -> X25519KeyPair {
    X25519KeyPair::from_private(&Zeroizing::new([0x22; 32])).unwrap()
}

fn open(is_encrypted: bool, max_amount_stroops: u128) -> BuyerChannel {
    let seller = signer(SELLER).public_key();
    BuyerChannel::new(BuyerChannelOptions {
        signer: Arc::new(signer(BUYER)),
        buyer: signer(BUYER).public_key().into(),
        seller: ChannelSeller {
            address: seller.into(),
            public_key: seller,
            encryption_x25519_pk: is_encrypted.then(|| *seller_x25519().public_key()),
        },
        domain: domain(),
        max_amount_stroops,
        deadline_ledger: 1_060,
        session_ttl_ledgers: 17_280,
        reserve_nonce: 0,
    })
    .unwrap()
}

fn ask(id: &str, text: &str) -> InferRequest {
    let messages = format!(r#"[{{"role":"user","content":[{{"type":"text","text":"{text}"}}]}}]"#);
    let request =
        format!(r#"{{"request_id":"{id}","service_id":"secret/model","messages":{messages},"max_output_tokens":100}}"#);
    InferRequest::read(&json(&request)).unwrap()
}

fn prepare(channel: &mut BuyerChannel, id: &str) -> BuyerRequest {
    channel.prepare_infer(&ask(id, "a secret prompt"), &PRICING, None, NOW).unwrap()
}

fn header<'a>(request: &'a BuyerRequest, name: &str) -> Option<&'a str> {
    request.headers.iter().find(|(header, _)| *header == name).map(|(_, value)| value.as_str())
}

fn auth_of(request: &BuyerRequest) -> SignedRequestAuth {
    SignedRequestAuth::read(&decode_header_json(header(request, AUTH_HEADER).unwrap(), "auth").unwrap()).unwrap()
}

/// The keys as the seller derives them.
fn seller_turn(request: &BuyerRequest) -> E2eeTurn {
    let names = E2eeHeader::read(header(request, E2EE_HEADER).unwrap()).unwrap();
    let auth = auth_of(request).auth;
    let shared = seller_x25519().derive_shared_secret(&names.buyer_x25519_pk).unwrap();
    let (buyer, seller) = (&names.buyer_x25519_pk, &names.seller_x25519_pk);
    let keys = E2eeKeys::derive(&shared, buyer, seller, &auth.channel_id, &auth.request_id).unwrap();
    let context =
        E2eeContext { channel_id: auth.channel_id, request_id: auth.request_id, seller: signer(SELLER).public_key() };
    E2eeTurn { keys, context }
}

/// The honest bill for a turn, before it is signed.
fn bill(request: &BuyerRequest, seq: u64, before: u128, usage: Usage, response_hash: [u8; 32]) -> ResponseReceipt {
    let auth = auth_of(request).auth;
    let turn_nusd = turn_nanodollars(&usage, &PRICING);
    ResponseReceipt {
        request_id: auth.request_id,
        channel_id: auth.channel_id,
        seller: signer(SELLER).public_key(),
        service_id: "secret/model".into(),
        seq,
        usage,
        pricing_nusd: PRICING,
        turn_nusd,
        cumulative_nusd: before + turn_nusd,
        cumulative_amount_stroops: nanodollars_to_stroops_ceil(before + turn_nusd),
        request_hash: auth.request_hash,
        response_hash,
        finish_reason: FinishReason::Stop,
        issued_at_unix: NOW,
    }
}

const EMPTY: fn() -> [u8; 32] = || ResponseHasher::new(None).digest();

fn signed(receipt: ResponseReceipt) -> SignedReceipt {
    receipt.sign(&signer(SELLER)).unwrap()
}

fn deltas() -> Vec<JsonObject> {
    ["one ", "two ", "three"].map(|text| JsonObject::new().with("type", "delta").with("text", text)).to_vec()
}

fn receipt_event(receipt: SignedReceipt) -> JsonObject {
    StreamEvent::Receipt(Box::new(receipt)).to_json()
}

/// A whole reply as the seller sends it, encrypted if the request was.
fn answer(request: &BuyerRequest, seq: u64, before: u128) -> Vec<JsonObject> {
    let turn = request.e2ee().map(|_| seller_turn(request));
    let mut hasher = ResponseHasher::new(turn.as_ref().map(|turn| &*turn.keys.hash_key));
    let mut events = deltas();
    for event in &events {
        let PluginEvent::Delta(delta) = PluginEvent::read(&event.clone().into()).unwrap() else { panic!() };
        hasher.add(&delta).unwrap();
    }
    events.push(JsonObject::new().with("type", "done").with("finish_reason", "stop"));
    events.push(receipt_event(signed(bill(request, seq, before, usage(20, 1), hasher.digest()))));
    let Some(turn) = turn else { return events };
    let mut encryptor = E2eeResponseEncryptor::new(&turn).unwrap();
    events.iter().map(|event| encryptor.encrypt(event).unwrap()).collect()
}

/// Feeds a reply to the buyer. Returns what came out, the last voucher to send and how it ended.
fn read(
    channel: &mut BuyerChannel,
    request: BuyerRequest,
    events: &[JsonObject],
    is_marked: bool,
) -> (Vec<Json>, Option<String>, Result<()>) {
    let head = ReplyHead { content_type: None, e2ee: is_marked.then_some("1") };
    let (mut seen, mut to_pay) = (Vec::new(), None);
    let mut reply = match channel.begin_reply(request, head) {
        Ok(reply) => reply,
        Err(err) => return (seen, to_pay, Err(err)),
    };
    let body: String = events.iter().map(|event| format_stream_event(event.clone(), SSE_CONTENT_TYPE)).collect();
    let mut chunks = body.as_bytes().chunks(100);
    loop {
        match reply.next_step(channel) {
            Ok(ReplyStep::NeedMore) => match chunks.next() {
                Some(chunk) => reply.push(chunk),
                None => reply.end(),
            },
            Ok(ReplyStep::Event(event)) => seen.push(event.to_json().into()),
            Ok(ReplyStep::Receipt { voucher, .. }) => to_pay = voucher,
            Ok(ReplyStep::Ended) => return (seen, to_pay, Ok(())),
            Err(err) => {
                assert_eq!(reply.next_step(channel).unwrap_err(), err, "it stays refused");
                return (seen, to_pay, Err(err));
            }
        }
    }
}

#[test]
fn a_whole_turn_is_checked_and_paid_encrypted_or_not() {
    for is_encrypted in [false, true] {
        let mut channel = open(is_encrypted, 5_000_000);
        let request = prepare(&mut channel, "request-1");
        let auth = auth_of(&request);
        assert!(auth.verify(&signer(BUYER).public_key()));
        assert_eq!(auth.auth.request_hash, sha256(&[request.body.as_bytes()]));
        assert_eq!(auth.auth.e2ee_hash, header(&request, E2EE_HEADER).map(|value| sha256(&[value.as_bytes()])));
        assert_eq!(request.body.contains("secret prompt"), !is_encrypted);
        let mut prices = pricing_hash(&PRICING, None).unwrap();
        if is_encrypted {
            let turn = seller_turn(&request);
            let plain = decrypt_infer_request(&turn.keys.req_key, &turn.context, &request.body).unwrap();
            assert_eq!(plain, ask("request-1", "a secret prompt").to_body());
            prices = pricing_hash(&PRICING, Some(&turn.keys.hash_key)).unwrap();
        }
        assert_eq!(auth.auth.pricing_hash, Some(prices));

        let events = answer(&request, 1, 0);
        let (seen, to_pay, end) = read(&mut channel, request, &events, is_encrypted);
        assert_eq!(end, Ok(()));
        assert_eq!(seen[..3], deltas().into_iter().map(Json::from).collect::<Vec<_>>());
        let voucher = channel.voucher().unwrap();
        assert!(voucher.verify(&signer(BUYER).public_key(), &domain()));
        assert_eq!((voucher.seq, voucher.cumulative_amount_stroops), (1, 20), "20 * 80 + 320 nanodollars");
        assert_eq!(voucher.usage_hash, usage_hash(&usage(20, 1)).unwrap());
        assert_eq!(to_pay, channel.voucher_body());
    }
}

#[test]
fn the_reserve_goes_with_every_request_until_the_seller_took_one() {
    let mut channel = open(false, 5_000_000);
    let first = prepare(&mut channel, "request-1");
    let raw = decode_header_json(header(&first, RESERVE_HEADER).unwrap(), "reserve").unwrap();
    let reserve = SignedReserveAuth::from_json(&domain(), Some(&raw)).unwrap();
    assert!(reserve.has_own_channel_id(&signer(BUYER).public_key()));
    assert_eq!(&reserve.channel_id, channel.channel_id());
    let second = prepare(&mut channel, "request-2");
    assert_eq!(header(&second, RESERVE_HEADER), header(&first, RESERVE_HEADER));
    let events = answer(&second, 1, 0);
    read(&mut channel, second, &events, false).2.unwrap();
    assert_eq!(header(&prepare(&mut channel, "request-3"), RESERVE_HEADER), None);
}

#[test]
fn receipts_that_arrive_out_of_order_are_paid_in_order() {
    let mut channel = open(false, 5_000_000);
    let requests = ["request-1", "request-2"].map(|id| prepare(&mut channel, id));
    let second = signed(bill(&requests[1], 2, 1_920, usage(20, 1), EMPTY()));
    assert_eq!(channel.accept_receipt(&second, None), Ok(Accepted::Counted));
    assert_eq!(channel.voucher_body(), None);
    let first = signed(bill(&requests[0], 1, 0, usage(20, 1), EMPTY()));
    assert_eq!(channel.accept_receipt(&first, None), Ok(Accepted::Counted));
    let voucher = channel.voucher().unwrap();
    assert_eq!((voucher.seq, voucher.cumulative_amount_stroops, channel.cumulative_nusd()), (2, 39, 3_840));
    assert_eq!(channel.accept_receipt(&first, None), Ok(Accepted::SeenBefore));
}

#[test]
fn the_buyer_refuses_every_kind_of_wrong_receipt() {
    type Change = fn(&mut ResponseReceipt);
    let changes: [(&str, Change); 11] = [
        ("cost", |r| r.turn_nusd += 1),
        ("prices", |r| r.pricing_nusd.rates.output = 321),
        ("running total", |r| r.cumulative_nusd += 1),
        ("running total", |r| r.cumulative_amount_stroops += 1),
        ("running total", |r| r.cumulative_nusd = u128::MAX >> 1),
        ("changed", |r| r.response_hash = [0; 32]),
        ("another request body", |r| r.request_hash = [0; 32]),
        ("another model", |r| r.service_id = "a-smaller-model".into()),
        ("another channel", |r| r.channel_id = [0; 32]),
        ("never sent", |r| r.request_id = ask("request-9", "").request_id),
        ("not signed by this seller", |r| r.seller = signer(BUYER).public_key()),
    ];
    for (part, change) in changes {
        let mut channel = open(false, 5_000_000);
        let request = prepare(&mut channel, "request-1");
        let mut receipt = bill(&request, 1, 0, usage(20, 10), EMPTY());
        change(&mut receipt);
        let key = if part.contains("signed") { BUYER } else { SELLER };
        let receipt = receipt.sign(&signer(key)).unwrap();
        refused(channel.accept_receipt(&receipt, Some(&EMPTY())), ErrorKind::Receipt, part);
        assert_eq!((channel.voucher_body(), channel.cumulative_nusd()), (None, 0), "{part}");
    }

    let mut channel = open(false, 5_000_000);
    let request = prepare(&mut channel, "request-1");
    let too_much = signed(bill(&request, 1, 0, usage(20, 101), EMPTY()));
    refused(channel.accept_receipt(&too_much, None), ErrorKind::Receipt, "more output");
    let mut unsigned = signed(bill(&request, 1, 0, usage(20, 1), EMPTY()));
    unsigned.receipt.issued_at_unix += 1;
    refused(channel.accept_receipt(&unsigned, None), ErrorKind::Receipt, "not signed by this seller");
    let mut small = open(false, 10);
    let request = prepare(&mut small, "request-1");
    let above = signed(bill(&request, 1, 0, usage(20, 1), EMPTY()));
    refused(small.accept_receipt(&above, None), ErrorKind::Receipt, "above the channel's reserve");
    assert_eq!(small.voucher_body(), None);
}

#[test]
fn billed_input_is_limited_by_the_plain_request_not_the_longer_encrypted_one() {
    let request = ask("request-1", &"é".repeat(500));
    let most = u32::try_from(max_billable_input_tokens(request.to_body().len() as u64)).unwrap();
    for (input, is_fine) in [(most, true), (most + 1, false)] {
        let mut channel = open(true, 5_000_000);
        let sent = channel.prepare_infer(&request, &PRICING, None, NOW).unwrap();
        let receipt = signed(bill(&sent, 1, 0, usage(input, 1), EMPTY()));
        assert_eq!(channel.accept_receipt(&receipt, None).is_ok(), is_fine);
    }
}

#[test]
fn a_receipt_is_for_the_encrypted_body_whichever_time_it_was_sent() {
    for nth in [0, 1] {
        let mut channel = open(true, 5_000_000);
        let sent = [prepare(&mut channel, "request-1"), prepare(&mut channel, "request-1")];
        assert_ne!(sent[0].body, sent[1].body, "a new key each time");
        let receipt = signed(bill(&sent[nth], 1, 0, usage(20, 1), EMPTY()));
        assert_eq!(channel.accept_receipt(&receipt, None), Ok(Accepted::Counted));
    }
    let mut channel = open(true, 5_000_000);
    let first = prepare(&mut channel, "request-1");
    channel.prepare_infer(&ask("request-1", "something else"), &PRICING, None, NOW).unwrap();
    let receipt = signed(bill(&first, 1, 0, usage(20, 1), EMPTY()));
    refused(channel.accept_receipt(&receipt, None), ErrorKind::Receipt, "another request body");
}

#[test]
fn nothing_is_paid_for_a_reply_that_was_touched_on_its_way() {
    type Change = fn(&mut Vec<JsonObject>);
    let cases: [(&str, Change, bool); 7] = [
        ("header stripped", |_| {}, false),
        ("replaced by plain text", |events| *events = deltas(), true),
        ("changed", |events| events[1] = events[1].clone().with("ct", "A".repeat(108)), true),
        ("dropped", |events| drop(events.remove(1)), true),
        ("reordered", |events| events.swap(0, 1), true),
        ("repeated", |events| events.insert(0, events[0].clone()), true),
        ("plain event injected", |events| events.insert(1, deltas()[0].clone()), true),
    ];
    for (what, change, is_marked) in cases {
        let mut channel = open(true, 5_000_000);
        let request = prepare(&mut channel, "request-1");
        let mut events = answer(&request, 1, 0);
        change(&mut events);
        let (_, to_pay, end) = read(&mut channel, request, &events, is_marked);
        assert_eq!(end.expect_err(what).kind(), ErrorKind::E2ee, "{what}");
        assert_eq!((to_pay, channel.voucher_body()), (None, None), "{what}");
    }
}

#[test]
fn a_reply_that_is_cut_off_after_any_event_is_not_taken_for_a_whole_one() {
    for is_encrypted in [false, true] {
        for kept in 0..5 {
            let mut channel = open(is_encrypted, 5_000_000);
            let request = prepare(&mut channel, "request-1");
            let events = answer(&request, 1, 0);
            let (seen, to_pay, end) = read(&mut channel, request, &events[..kept], is_encrypted);
            refused(end, ErrorKind::Stream, "The reply ended before a receipt arrived");
            assert_eq!((seen.len(), to_pay), (kept, None));
        }
    }
}

#[test]
fn a_changed_plain_reply_cannot_hide_behind_an_old_receipt() {
    let forge: [fn(&BuyerRequest) -> SignedReceipt; 2] = [
        // Nobody signed this one, and its number says that it was counted long ago.
        |request| {
            let receipt = bill(request, 0, 0, usage(0, 0), [7; 32]);
            SignedReceipt { receipt, signature: starcast_core::keys::Signature([7; 64]) }
        },
        |request| signed(bill(request, 0, 0, usage(0, 0), EMPTY())),
    ];
    for (forge, part) in forge.into_iter().zip(["not signed by this seller", "changed on its way"]) {
        let mut channel = open(false, 5_000_000);
        let request = prepare(&mut channel, "request-1");
        let events = [deltas().remove(0), receipt_event(forge(&request))];
        let (_, to_pay, end) = read(&mut channel, request, &events, false);
        refused(end, ErrorKind::Receipt, part);
        assert_eq!(to_pay, None);
    }
}

#[test]
fn nothing_may_follow_the_receipt() {
    let mut channel = open(false, 5_000_000);
    let request = prepare(&mut channel, "request-1");
    let mut events = answer(&request, 1, 0);
    events.push(deltas().remove(0));
    let (seen, to_pay, end) = read(&mut channel, request, &events, false);
    refused(end, ErrorKind::Receipt, "went on after its receipt");
    assert_eq!(seen.len(), 4);
    assert!(to_pay.is_some(), "what was read and billed is paid all the same");
}

#[test]
fn a_reply_without_a_receipt_is_whole_if_the_seller_says_why() {
    let mut channel = open(true, 5_000_000);
    let request = prepare(&mut channel, "request-1");
    let failure = json(r#"{"type":"error","error":{"code":"upstream_error","message":"Out of memory","retryable":true}}"#);
    let mut encryptor = E2eeResponseEncryptor::new(&seller_turn(&request)).unwrap();
    let events = [encryptor.encrypt(failure.as_object().unwrap()).unwrap()];
    assert_eq!(read(&mut channel, request, &events, true), (vec![failure], None, Ok(())));
}

fn refusal_of(request: &BuyerRequest, code: &str, details: JsonObject) -> SellerRefusal {
    let mut error = details.clone().with("code", code).with("retryable", false);
    if request.e2ee().is_some() {
        let sealed = encrypt_error_details(&seller_turn(request), code, details, 256, &mut SystemRandom).unwrap();
        error = JsonObject::new().with("code", code).with("message", "Refused").with("e2ee", sealed);
    }
    let body = Json::from(JsonObject::new().with("error", error)).stringify();
    SellerRefusal::read(402, body.as_bytes(), request.e2ee()).unwrap()
}

#[test]
fn a_demand_for_payment_is_met_from_the_buyers_own_numbers() {
    for is_encrypted in [false, true] {
        let mut channel = open(is_encrypted, 5_000_000);
        // The reply to the first request was lost, and so was its receipt.
        let first = prepare(&mut channel, "request-1");
        let lost = signed(bill(&first, 1, 0, usage(20, 1), [5; 32]));
        let second = prepare(&mut channel, "request-2");
        let unpaid = JsonObject::new().with("receipts", Json::Array(vec![lost.to_json().into()]));
        assert_eq!(channel.settle_refusal(&refusal_of(&second, "voucher_required", unpaid)), Ok(true));
        assert_eq!(channel.voucher().unwrap().cumulative_amount_stroops, 20);

        let again = prepare(&mut channel, "request-2");
        let events = answer(&again, 2, 1_920);
        assert_eq!(read(&mut channel, again, &events, is_encrypted).2, Ok(()));
        assert_eq!(channel.voucher().unwrap().seq, 2);

        let mut dearer = bill(&first, 3, 3_840, usage(20, 1), [5; 32]);
        dearer.request_id = ask("request-9", "").request_id;
        let forged = JsonObject::new().with("receipts", Json::Array(vec![signed(dearer).to_json().into()]));
        let refusal = refusal_of(&second, "voucher_required", forged);
        refused(channel.settle_refusal(&refusal), ErrorKind::Receipt, "never sent");
    }
}

#[test]
fn other_refusals_and_those_without_receipts_stand() {
    let mut channel = open(true, 5_000_000);
    let request = prepare(&mut channel, "request-1");
    for (code, details) in [("price_changed", JsonObject::new().with("receipts", Json::Array(vec![]))), ("voucher_required", JsonObject::new())] {
        let refusal = refusal_of(&request, code, details);
        assert_eq!((refusal.code.as_str(), channel.settle_refusal(&refusal)), (Some(code), Ok(false)));
    }
    // The turn may have run whatever a refusal says, so its receipt is still good.
    let receipt = signed(bill(&request, 1, 0, usage(20, 1), EMPTY()));
    assert_eq!(channel.accept_receipt(&receipt, None), Ok(Accepted::Counted));
}

#[test]
fn a_top_up_counts_only_once_the_seller_took_it() {
    let mut channel = open(false, 10);
    let request = prepare(&mut channel, "request-1");
    let top_up = channel.sign_top_up(5_000_000, 2_000).unwrap();
    assert_eq!(channel.reserved_stroops(), 10);
    channel.confirm_top_up(&top_up);
    assert_eq!(channel.reserved_stroops(), 5_000_000);
    let receipt = signed(bill(&request, 1, 0, usage(20, 1), EMPTY()));
    assert_eq!(channel.accept_receipt(&receipt, None), Ok(Accepted::Counted));
}

#[test]
fn close_names_a_new_key_of_the_buyer_and_the_sellers_current_one() {
    let mut channel = open(true, 5_000_000);
    let id = starcast_core::bytes::bytes_to_hex(channel.channel_id());
    let close = channel.prepare_close(None, NOW).unwrap();
    assert_eq!(close.body, format!(r#"{{"channel_id":"{id}"}}"#));
    let auth = auth_of(&close).auth;
    assert_eq!((auth.request_hash, auth.pricing_hash), (sha256(&[close.body.as_bytes()]), None));
    assert!(auth.e2ee_hash.is_some());
    let details = JsonObject::new().with("receipts", Json::Array(vec!["one of an encrypted turn".into()]));
    let refusal = refusal_of(&close, "voucher_required", details.clone());
    assert_eq!(refusal.details, details);

    let rotated = [9; 32];
    let close = channel.prepare_close(Some(&rotated), NOW).unwrap();
    assert_eq!(E2eeHeader::read(header(&close, E2EE_HEADER).unwrap()).unwrap().seller_x25519_pk, rotated);
}
