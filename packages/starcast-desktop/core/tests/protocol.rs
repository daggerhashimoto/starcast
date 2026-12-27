//! The cases of `starcast-protocol/test/protocol.test.ts` that this crate covers, and what only Rust can get wrong.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, clippy::indexing_slicing)]
#![allow(clippy::string_slice, clippy::arithmetic_side_effects)]

mod common;

use common::{CONTRACT, NOW, PRICING, domain, json, refused, signer, usage};
use starcast_core::keys::{Ed25519Signer, PublicKey, Signature};
use starcast_core::manifest::{ManifestRejection, SignedOfferingManifest, tunnel_id_for};
use starcast_core::messages::{InferRequest, PluginEvent, ResponseHasher, StreamEvent, decode_header_json};
use starcast_core::metering::{
    BillingLimits, ChannelMeter, Pricing, TokenRates, Usage, limit_usage, nanodollars_to_stroops_ceil,
    turn_nanodollars,
};
use starcast_core::net_guard::{HostKind, classify_host, read_base_url};
use starcast_core::sse::JsonStream;
use starcast_core::wire::{
    Address, ReserveAuth, Signed, SignedReserveAuth, SpendingAuth, WireDomain, WireMessage, compute_channel_id,
    read_address,
};
use starcast_core::{ErrorKind, Json, JsonObject, Text};

// --- Metering ----------------------------------------------------------------------------------------------

#[test]
fn a_turn_costs_each_kind_of_token_at_its_own_rate() {
    let usage = Usage {
        input_tokens: 10,
        cache_read_tokens: 1_000,
        cache_write_tokens: 7,
        output_tokens: 3,
        reasoning_tokens: 2,
    };
    assert_eq!(turn_nanodollars(&usage, &PRICING), 10 * 80 + 1_000 * 5 + 7 * 100 + 5 * 320);
}

#[test]
fn tokens_above_what_the_buyer_agreed_to_are_waived_output_first() {
    let counts = Usage { cache_read_tokens: 10, reasoning_tokens: 20, ..usage(50, 30) };
    let limits = BillingLimits { input_tokens: 100, output_tokens: 100, nusd: 1_000_000 };
    assert_eq!(limit_usage(&counts, &PRICING, &limits), counts);
    let fewer = limit_usage(&counts, &PRICING, &BillingLimits { output_tokens: 15, ..limits });
    assert_eq!(fewer, Usage { output_tokens: 0, reasoning_tokens: 15, ..counts });
    assert_eq!(limit_usage(&counts, &PRICING, &BillingLimits { input_tokens: 40, ..limits }).input_tokens, 30);
    for nusd in [0, 1, 79, 4_051, 12_345, 20_049] {
        let billed = limit_usage(&counts, &PRICING, &BillingLimits { nusd, ..limits });
        let cost = turn_nanodollars(&billed, &PRICING);
        assert!(cost <= nusd && nusd - cost < 320, "{cost} is within {nusd}, and not a token less than need be");
    }
}

#[test]
fn nanodollars_round_up_to_whole_stroops() {
    for (nusd, stroops) in [(0, 0), (1, 1), (99, 1), (100, 1), (101, 2), ((1 << 80) + 1, (1 << 80) / 100 + 1)] {
        assert_eq!(nanodollars_to_stroops_ceil(nusd), stroops);
    }
    assert_eq!(nanodollars_to_stroops_ceil(u128::MAX), u128::MAX / 100 + 1);
}

#[test]
fn a_channel_rounds_its_running_total_not_each_turn() {
    let cheap = Pricing { rates: TokenRates { input: 3, ..PRICING.rates }, ..PRICING };
    let mut meter = ChannelMeter::new(0);
    for _ in 0..1_000 {
        meter.add_turn(&usage(1, 0), &cheap).unwrap();
    }
    assert_eq!((meter.cumulative_nusd(), meter.cumulative_stroops()), (3_000, 30));
    assert!(ChannelMeter::new(u128::MAX).add_turn(&usage(1, 0), &cheap).is_err());
}

#[test]
fn the_dearest_turn_there_can_be_is_exact() {
    let rates = TokenRates { input: 999_999_999, ..PRICING.rates };
    let cost = turn_nanodollars(&usage(999_999_999, 0), &Pricing { rates, ..PRICING });
    assert_eq!(cost, 999_999_998_000_000_001);
    let max = u32::MAX;
    let rates = TokenRates { input: max, cache_read: max, cache_write: max, output: max };
    let all = Usage {
        input_tokens: max,
        cache_read_tokens: max,
        cache_write_tokens: max,
        output_tokens: max,
        reasoning_tokens: max,
    };
    assert_eq!(turn_nanodollars(&all, &Pricing { rates, ..PRICING }), 5 * u128::from(max) * u128::from(max));
}

#[test]
fn long_context_rates_apply_above_the_threshold_to_the_whole_turn() {
    let with = |change: &str| {
        let text = format!(r#"{{"input":80,"cache_read":5,"cache_write":100,"output":320{change}}}"#);
        Pricing::read(Some(&json(&text)), &"pricing_nusd")
    };
    let long = r#","long_context":{"input":160,"cache_read":10,"cache_write":200,"output":480}"#;
    let long = with(&format!(r#","long_context_threshold":1000{long}"#)).unwrap();
    assert_eq!(turn_nanodollars(&usage(1_000, 0), &long), 80_000);
    assert_eq!(turn_nanodollars(&Usage { cache_read_tokens: 101, ..usage(900, 0) }, &long), 145_010);
    refused(with(r#","long_context_threshold":1000"#), ErrorKind::Validation, "long_context");
    refused(with(r#","input":0.5"#), ErrorKind::Validation, "integer");
}

/// `float_arithmetic` is a lint of this crate, but it would let a comparison or a conversion pass.
#[test]
fn no_float_is_near_money() {
    for (name, source) in [
        ("metering", include_str!("../src/metering.rs")),
        ("receipt", include_str!("../src/receipt.rs")),
        ("wire", include_str!("../src/wire.rs")),
        ("buyer_channel", include_str!("../src/buyer_channel.rs")),
    ] {
        for word in ["f32", "f64", "read_finite", " as u", " as i"] {
            let code = source.lines().filter(|line| !line.trim_start().starts_with("//") && !line.contains("use "));
            assert_eq!(code.filter(|line| line.contains(word)).count(), 0, "{name} has {word}");
        }
    }
}

// --- JSON --------------------------------------------------------------------------------------------------

#[test]
fn canonical_json_sorts_keys_and_refuses_fractions() {
    let canonical = |text: &str| json(text).canonical();
    let sorted = canonical(r#"{"b":[1,null,"é\n"],"a":{"d":true}}"#).unwrap();
    assert_eq!(sorted, r#"{"a":{"d":true},"b":[1,null,"é\n"]}"#);
    // By UTF-16 unit, U+1F600 comes before U+FFFD. By code point or UTF-8 byte it does not.
    assert_eq!(canonical("{\"\u{fffd}\":1,\"😀\":2}").unwrap(), "{\"😀\":2,\"\u{fffd}\":1}");
    assert_eq!(canonical(r#"{"a":1.0,"b":-0,"a":2e0}"#).unwrap(), r#"{"a":2,"b":0}"#);
    assert_eq!(canonical(r#""\ud83d""#).unwrap(), r#""\ud83d""#, "half an emoji stays an escape");
    for text in ["1.5", "9007199254740992", "1e400"] {
        refused(canonical(text), ErrorKind::Type, "safe integers");
    }
}

#[test]
fn json_from_outside_cannot_exhaust_the_stack() {
    let nested = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
    assert!(Json::parse(&nested(500)).is_ok());
    for depth in [600, 1_000_000] {
        for text in [nested(depth), "[".repeat(depth), r#"{"a":"#.repeat(depth)] {
            assert_eq!(Json::parse(&text).map_err(|err| err.kind()), Err(ErrorKind::Syntax));
        }
    }
}

#[test]
fn a_header_has_a_largest_size() {
    refused(decode_header_json(&"A".repeat(1 << 20), "x"), ErrorKind::Validation, "at most");
}

// --- Keys and wire messages --------------------------------------------------------------------------------

#[test]
fn keys_of_small_order_never_verify() {
    // With the identity as key and R, this signature satisfies the plain equation for any message.
    let mut identity = [0; 32];
    identity[0] = 1;
    let mut forged = [0; 64];
    forged[0] = 1;
    assert!(!PublicKey(identity).verify(b"any message", &Signature(forged)));
}

#[test]
fn secrets_do_not_show() {
    let seed = [0x11; 32];
    let shown = format!("{:?}", signer(0x11));
    assert!(!shown.contains(&"11".repeat(8)) && !shown.contains(&format!("{:?}", &seed[..4])), "{shown}");
    let wrong = "SNOTASECRETBUTSOMEBODYMAYHAVEMISTYPEDONE";
    let err = Ed25519Signer::from_stellar_secret(wrong).unwrap_err();
    assert!(!format!("{err} {err:?}").contains(&wrong[1..]), "{err}");
}

#[test]
fn only_contracts_have_a_contract_id() {
    refused(WireDomain::new("x", &signer(1).public_key().stellar_address()), ErrorKind::Range, "not a contract");
}

fn reserve() -> SignedReserveAuth {
    let (buyer, seller) = (signer(0x11), Address::from(signer(0x33).public_key()));
    let channel_salt = [0x5a; 16];
    let auth = ReserveAuth {
        buyer: buyer.public_key().into(),
        seller,
        channel_id: compute_channel_id(&buyer.public_key(), &seller, &channel_salt),
        channel_salt,
        max_amount_stroops: 5_000_000,
        deadline_ledger: 1_060,
        session_ttl_ledgers: 17_280,
        reserve_nonce: 0,
    };
    Signed::sign(&buyer, &domain(), auth).unwrap()
}

#[test]
fn a_reserve_survives_json_and_is_refused_for_another_network_or_contract() {
    let signed = reserve();
    let written = signed.to_json(&domain());
    let read = |raw: JsonObject| SignedReserveAuth::from_json(&domain(), Some(&json(&Json::from(raw).stringify())));
    let back = read(written.clone()).unwrap();
    assert_eq!(back, signed);
    assert!(back.verify(&signer(0x11).public_key(), &domain()) && back.has_own_channel_id(&signer(0x11).public_key()));
    assert!(!back.has_own_channel_id(&signer(0x33).public_key()));

    let with = |name: &str, value: Json| read(written.clone().with(name, value));
    refused(read(written.clone().without("channel_salt")), ErrorKind::Validation, "reserve.channel_salt");
    for salt in ["5a".repeat(15), "5A".repeat(16)] {
        refused(with("channel_salt", salt.into()), ErrorKind::Validation, "reserve.channel_salt");
    }
    refused(with("max_amount_stroops", "-1".into()), ErrorKind::Validation, "decimal");
    refused(with("deadline_ledger", (1_u64 << 32).into()), ErrorKind::Validation, "integer");
    let mainnet = WireDomain::new("Public Global Stellar Network ; September 2015", CONTRACT).unwrap();
    let elsewhere = SignedReserveAuth::from_json(&mainnet, Some(&written.into()));
    refused(elsewhere, ErrorKind::WrongDomain, "another Stellar network");
}

#[test]
fn only_accounts_and_contracts_are_addresses_of_buyers_and_sellers() {
    let account = PublicKey([9; 32]).stellar_address();
    for good in [account.as_str(), CONTRACT] {
        assert_eq!(read_address(Some(&good.into()), &"buyer").unwrap().to_string(), good);
    }
    let changed = format!("{}B", &CONTRACT[..CONTRACT.len() - 1]);
    for bad in [changed.clone(), format!("{changed}="), account.to_lowercase(), format!(" {account}"), String::new()] {
        refused(read_address(Some(&bad.as_str().into()), &"buyer"), ErrorKind::Validation, "buyer");
        assert!(Address::parse(&bad).is_none());
    }
}

#[test]
fn changing_any_field_of_a_voucher_breaks_its_signature() {
    let key = signer(0x11).public_key();
    let auth = SpendingAuth {
        channel_id: [0xab; 32],
        seq: 1,
        cumulative_amount_stroops: 10,
        usage_hash: [1; 32],
        receipt_hash: [2; 32],
    };
    let signed = Signed::sign(&signer(0x11), &domain(), auth.clone()).unwrap();
    assert!(signed.verify(&key, &domain()));
    for change in [
        SpendingAuth { seq: 2, ..auth.clone() },
        SpendingAuth { cumulative_amount_stroops: 11, ..auth.clone() },
        SpendingAuth { channel_id: [0xac; 32], ..auth.clone() },
        SpendingAuth { usage_hash: [3; 32], ..auth.clone() },
        SpendingAuth { receipt_hash: [3; 32], ..auth.clone() },
    ] {
        assert!(!Signed::from_parts(change, *signed.signature()).verify(&key, &domain()));
    }
    let too_much = SpendingAuth { cumulative_amount_stroops: 1 << 127, ..auth };
    assert!(too_much.preimage(&domain()).is_err(), "an i128 cannot hold it");
    assert!(!Signed::from_parts(too_much, *signed.signature()).verify(&key, &domain()));
}

// --- Manifest ----------------------------------------------------------------------------------------------

fn manifest() -> JsonObject {
    let seller = signer(0x33).public_key();
    let offering = json(
        r#"{"service_id":"deepseek/deepseek-v4.1-flash","aliases":["deepseek-v4.1-flash"],
        "protocols":["openai-chat","anthropic-messages"],"modality":"text","verification_tier":"community",
        "context_length":262144,"max_output_tokens":16384,
        "pricing_nusd":{"input":80,"cache_read":5,"cache_write":100,"output":320,"long_context_threshold":0},
        "hardware_hint":{"gpu":"RTX PRO 6000","vram_gb":96,"quantization":"fp8"},"tee_attestation_url":null}"#,
    );
    JsonObject::new()
        .with("manifest_version", 2_u32)
        .with("seller_address", seller.stellar_address())
        .with("seller_ed25519_pk", seller)
        .with("settlement_chains", Json::Array(vec!["stellar-testnet".into()]))
        .with("endpoint_mode", "tunnel")
        .with("tunnel_id", tunnel_id_for(&seller))
        .with("endpoint_url", Json::Null)
        .with("offerings", Json::Array(vec![offering]))
        .with("issued_at_unix", NOW)
        .with("ttl_sec", 300_u32)
}

/// Signs whatever is in there, as a seller with its own software could.
fn sign_raw(raw: &JsonObject, key: &Ed25519Signer) -> Json {
    let canonical = Json::from(raw.clone()).canonical().unwrap();
    let digest = starcast_core::bytes::sha256(&[canonical.as_bytes()]);
    let signature = key.sign(&[b"STARCAST_V2_MAN1".as_slice(), &digest].concat()).unwrap();
    raw.clone().with("sig", signature).into()
}

#[track_caller]
fn rejects(value: &Json, reason: ManifestRejection, now: u64) {
    refused(SignedOfferingManifest::verify(value, now, false), ErrorKind::Manifest(reason), "");
}

#[test]
fn a_manifest_verifies_until_it_expires() {
    let signed = sign_raw(&manifest(), &signer(0x33));
    let read = SignedOfferingManifest::verify(&signed, NOW + 299, false).unwrap();
    assert_eq!(read.manifest().offerings[0].pricing_nusd, PRICING);
    assert_eq!(read.manifest().offerings[0].supports_reasoning, None);
    rejects(&signed, ManifestRejection::Expired, NOW + 300);
    rejects(&signed, ManifestRejection::FromTheFuture, NOW - 61);
    assert_eq!(Json::from(read.to_json()).canonical(), signed.canonical());

    let again = read.manifest().clone().sign(&signer(0x33)).unwrap();
    assert_eq!(again, read, "the same bytes are signed when this crate makes the manifest");
    assert!(read.manifest().clone().sign(&signer(0x11)).is_err(), "nobody else can sign for the seller");
}

#[test]
fn a_manifest_cannot_be_changed_or_signed_by_someone_else() {
    let signed = sign_raw(&manifest(), &signer(0x33));
    let cheaper = json(&signed.stringify().replace(r#""output":320"#, r#""output":1"#));
    rejects(&cheaper, ManifestRejection::BadSignature, NOW);
    let raw = signed.as_object().unwrap().clone();
    rejects(&raw.with("extra", "added on the way").into(), ManifestRejection::BadSignature, NOW);
    rejects(&sign_raw(&manifest(), &signer(0x11)), ManifestRejection::BadSignature, NOW);
    let other = signer(0x11).public_key().stellar_address();
    let foreign = manifest().with("seller_address", other);
    rejects(&sign_raw(&foreign, &signer(0x33)), ManifestRejection::Invalid, NOW);
}

#[test]
fn a_newer_manifest_with_unknown_fields_still_verifies() {
    let newer = sign_raw(&manifest().with("region", "eu"), &signer(0x33));
    let read = SignedOfferingManifest::verify(&newer, NOW, false).unwrap();
    assert_eq!(read.to_json().get("region"), None);
}

#[test]
fn a_direct_seller_needs_a_public_https_address() {
    let direct = |url: &str| {
        let raw = manifest().with("endpoint_mode", "direct").with("tunnel_id", Json::Null).with("endpoint_url", url);
        sign_raw(&raw, &signer(0x33))
    };
    assert!(SignedOfferingManifest::verify(&direct("https://gpu.example.com"), NOW, false).is_ok());
    for url in [
        "http://gpu.example.com",
        "https://127.0.0.1",
        "https://10.1.2.3",
        "https://2130706433",
        "https://[::ffff:7f00:1]",
        "https://169.254.169.254",
        "https://user:pw@gpu.example.com",
    ] {
        rejects(&direct(url), ManifestRejection::Invalid, NOW);
    }
}

#[test]
fn metadata_hosts_stay_blocked_where_local_hosts_are_allowed() {
    assert_eq!(read_base_url("http://127.0.0.1:8000/v1/", &"url", true).unwrap(), "http://127.0.0.1:8000/v1");
    for host in ["169.254.169.254", "metadata.google.internal", "[fd00:ec2::254]"] {
        assert_eq!(classify_host(host), HostKind::Forbidden);
        refused(read_base_url(&format!("http://{host}/"), &"url", true), ErrorKind::Validation, "metadata");
    }
}

// --- Requests and streams ----------------------------------------------------------------------------------

#[test]
fn requests_are_checked_and_unknown_fields_dropped() {
    let with = |change: &str| {
        let messages = r#"[{"role":"user","content":[{"type":"text","text":"Hello"}]}]"#;
        let plain = format!(r#""request_id":"request-1","service_id":"m","messages":{messages},"max_output_tokens":100"#);
        (InferRequest::read(&json(&format!("{{{plain}{change}}}"))), format!("{{{plain}}}"))
    };
    let (read, plain) = with(r#","user":"x""#);
    assert_eq!(read.unwrap().to_body(), plain);
    let image = r#","messages":[{"role":"user","content":[{"type":"image","url":"http://169.254.169.254/latest"}]}]"#;
    refused(with(image).0, ErrorKind::Validation, "media_type");
    refused(with(r#","max_output_tokens":0"#).0, ErrorKind::Validation, "integer");
}

/// Everything in `text`, which comes in pieces of `size` bytes.
fn collect(text: &[u8], content_type: &str, size: usize) -> Vec<Json> {
    let mut stream = JsonStream::new(content_type);
    let mut values = Vec::new();
    for chunk in text.chunks(size) {
        stream.push(chunk);
        while let Some(value) = stream.next_value().unwrap() {
            values.push(value);
        }
    }
    stream.finish();
    while let Some(value) = stream.next_value().unwrap() {
        values.push(value);
    }
    values
}

#[test]
fn both_stream_formats_parse_however_the_bytes_are_cut() {
    let sse = "event: a\r\ndata: {\"n\":\"é😀\"}\r\n\r\n: keep-alive\n\ndata: {\"n\":\ndata: 2}\n\ndata: {\"n\":3}";
    let expected = [r#"{"n":"é😀"}"#, r#"{"n":2}"#, r#"{"n":3}"#].map(json);
    for size in [1, 2, 3, 7, 1_000] {
        assert_eq!(collect(sse.as_bytes(), "text/event-stream; charset=utf-8", size), expected);
        assert_eq!(collect(b"{\"n\":1}\n\n{\"n\":2}", "application/x-ndjson", size), ["{\"n\":1}", "{\"n\":2}"].map(json));
    }
}

#[test]
fn a_line_or_an_event_without_an_end_is_refused_before_it_fills_the_memory() {
    let half = vec![b'x'; 5 * 1024 * 1024];
    let mut stream = JsonStream::new("text/event-stream");
    stream.push(&half);
    assert_eq!(stream.next_value().unwrap(), None);
    stream.push(&half);
    refused(stream.next_value(), ErrorKind::Stream, "A line in the stream is too long");
    assert_eq!(stream.next_value().unwrap(), None, "it is over");

    let mut stream = JsonStream::new("text/event-stream");
    for _ in 0..2 {
        stream.push(b"data: ");
        stream.push(&half);
        stream.push(b"\n");
    }
    refused(stream.next_value(), ErrorKind::Stream, "An event in the stream is too long");
}

#[test]
fn half_an_emoji_counts_in_the_hash_of_a_reply() {
    let digest = |text: &str| {
        let mut hasher = ResponseHasher::new(None);
        let event = json(&format!(r#"{{"type":"delta","text":"{text}"}}"#));
        let StreamEvent::Plugin(PluginEvent::Delta(delta)) = StreamEvent::read(&event).unwrap() else { panic!() };
        hasher.add(&delta).unwrap();
        hasher.digest()
    };
    assert_ne!(digest(r"\ud83d"), digest(r"\ufffd"));
    assert_ne!(digest(r"\ud83d"), digest(r"\ud83e"));
    assert_eq!(digest(r"\ud83d\ude00"), digest("😀"));
    assert_eq!(Text::from_units(vec![0xd83d, 0xde00]), Text::from("😀"));
}
