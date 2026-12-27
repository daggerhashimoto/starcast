//! `STARCAST_E2EE_V1` as in `starcast-protocol/test/e2ee.test.ts`: the exact bytes, and what must be refused.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, clippy::indexing_slicing)]
#![allow(clippy::string_slice, clippy::arithmetic_side_effects)]

mod common;

use common::{b32, bytes, json, refused};
use starcast_core::bytes::{bytes_to_hex, sha256};
use starcast_core::e2ee::{
    E2eeContext, E2eeHeader, E2eeKeys, E2eeResponseDecryptor, E2eeResponseEncryptor, E2eeTurn, MAX_E2EE_REQUEST_BYTES,
    X25519KeyPair, decrypt_error_details, decrypt_infer_request, encrypt_error_details, encrypt_infer_request,
};
use starcast_core::keys::{PublicKey, Random, SystemRandom};
use starcast_core::messages::{
    Delta, MAX_BODY_BYTES, PluginEvent, RequestId, ResponseHasher, encode_header_json, pricing_hash,
};
use starcast_core::metering::Pricing;
use starcast_core::{ErrorKind, Json, JsonObject, Result};
use zeroize::Zeroizing;

const BUYER_PK: &str = "7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13";
const SELLER_PK: &str = "0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20";
const SHARED: &str = "9e004098efc091d4ec2663b4e9f5cfd4d7064571690b4bea97ab146ab9f35056";
const REQ_KEY: &str = "65ce1bc8a9b0272f809a570d2892556783b96c08cc45c846055d80f2094962d0";
const RES_KEY: &str = "5f75abbc0b8fbd849bc1156b97f1e892ef08b695550b90135442bde9f6f353dc";
const HASH_KEY: &str = "2563429dbddc217ac44cb7a37f27bad2aa4d8659791977845a3e472d74156cad";
const ERR_KEY: &str = "053ed4437e69c642527db98028ad7a84cd67bdaf0dec8b89682504a532087ee4";
const REQ_PLAIN: &str = r#"{"request_id":"req_e2ee_vector_1","service_id":"Qwen/Qwen3-8B","messages":[{"role":"user","content":[{"type":"text","text":"secret prompt"}]}],"max_output_tokens":32}"#;
const REQ_CT: &str = "2X1hbD08h2CeqhbRVuFP5zhWOYYTvudsxKDiRLox0ZxX9qkDW+wWt4mNHa0GG18WDvGT4Yl9eAZgfCJHdEFOWR2gXs8p185M5obIu/h/P0ZC4Mt5XN1g3sAuwZxDSBoQX6xmzKvatjdxAzj5B+uJmCnkTwO2fGoAwJ/wfL4HXQ1+Hf9J4E6PMSwzDE5H2j9sOMorooCDiKe5HhY0k806W52r/RcTYrRPfwW8/+nm9cvBnytSqtk=";
const RES: [(&str, &str); 2] = [
    (
        r#"{"type":"delta","text":"secret reply"}"#,
        "Cf/f2mbmMsTaUWUlGKJEDLVUYCeaBQ6i0MUyK+pUZwEIzWVzf8xU0Dx5wM87El1WYAU4vGm4qSvQiQ5uP2NXv2nvmuP5q66dE0mOKb2qwgk=",
    ),
    (
        r#"{"type":"done","finish_reason":"stop"}"#,
        "Lb1aKPDnEdyYbCHmeIr58gXP18kR+5wug2AET6kMBvefoZE7fS7vpMAcLSpX12s4edZpbtgxfho5VS29+dFG9Noe/KrYJL3b2riB9pB+nJc=",
    ),
];
const ERR_PLAIN: &str = r#"{"receipts":[{"seq":"1"}]}"#;
const ERR_CT: &str = "IXV+/BTtFiGm7HO8KBQ/D5mO1RwUo4kriirdVqY7ujdS4V8PT3SZgl0e";
const PRICES: &str = r#"{"cache_read":10,"cache_write":80,"input":80,"long_context_threshold":0,"output":240}"#;
const KEYED_PRICING_HASH: &str = "e28a97719322666fac554ffb7261dffa62810ecbe99c0a57e52e3ea257864f17";

fn key(hex: &str) -> Zeroizing<[u8; 32]> {
    Zeroizing::new(b32(hex))
}

fn context() -> E2eeContext {
    E2eeContext {
        channel_id: [0xbb; 32],
        request_id: RequestId::new("req_e2ee_vector_1").unwrap(),
        seller: PublicKey([0xaa; 32]),
    }
}

fn other_contexts() -> [E2eeContext; 3] {
    [
        E2eeContext { channel_id: [0xbc; 32], ..context() },
        E2eeContext { request_id: RequestId::new("req_e2ee_vector_2").unwrap(), ..context() },
        E2eeContext { seller: PublicKey([0xab; 32]), ..context() },
    ]
}

fn turn(context: E2eeContext) -> E2eeTurn {
    let keys = E2eeKeys { req_key: key(REQ_KEY), res_key: key(RES_KEY), hash_key: key(HASH_KEY), err_key: key(ERR_KEY) };
    E2eeTurn { keys, context }
}

fn body(ct: &str) -> String {
    format!(r#"{{"v":1,"ct":"{ct}"}}"#)
}

/// Another base64 character at `at`, and so other bytes.
fn flip(ct: &str, at: usize) -> String {
    let other = if ct.as_bytes()[at] == b'A' { "B" } else { "A" };
    format!("{}{other}{}", &ct[..at], &ct[at + 1..])
}

struct Fixed(Vec<u8>);

impl Random for Fixed {
    fn fill(&mut self, out: &mut [u8]) -> Result<()> {
        out.copy_from_slice(&self.0);
        Ok(())
    }
}

#[test]
fn the_canonical_vector_matches_bit_for_bit_in_both_directions() {
    let buyer = X25519KeyPair::from_private(&Zeroizing::new([0x11; 32])).unwrap();
    let seller = X25519KeyPair::from_private(&Zeroizing::new([0x22; 32])).unwrap();
    assert_eq!((buyer.public_key(), seller.public_key()), (&b32(BUYER_PK), &b32(SELLER_PK)));
    for shared in [buyer.derive_shared_secret(seller.public_key()), seller.derive_shared_secret(buyer.public_key())] {
        let shared = shared.unwrap();
        assert_eq!(bytes_to_hex(shared.as_slice()), SHARED);
        let id = context().request_id;
        let keys = E2eeKeys::derive(&shared, buyer.public_key(), seller.public_key(), &[0xbb; 32], &id).unwrap();
        for (derived, expected) in
            [(&keys.req_key, REQ_KEY), (&keys.res_key, RES_KEY), (&keys.hash_key, HASH_KEY), (&keys.err_key, ERR_KEY)]
        {
            assert_eq!(bytes_to_hex(derived.as_slice()), expected);
        }
    }

    assert_eq!(encrypt_infer_request(&key(REQ_KEY), &context(), REQ_PLAIN).unwrap(), body(REQ_CT));
    assert_eq!(decrypt_infer_request(&key(REQ_KEY), &context(), &body(REQ_CT)).unwrap(), REQ_PLAIN);

    let turn = turn(context());
    let mut encryptor = E2eeResponseEncryptor::new(&turn).unwrap();
    let mut decryptor = E2eeResponseDecryptor::new(&turn).unwrap();
    for (seq, (plain, ct)) in RES.into_iter().enumerate() {
        let sealed = Json::from(encryptor.encrypt(json(plain).as_object().unwrap()).unwrap());
        assert_eq!(sealed.stringify(), format!(r#"{{"type":"e2ee","seq":{seq},"ct":"{ct}"}}"#));
        assert_eq!(decryptor.decrypt(&sealed).unwrap(), json(plain));
    }

    let details = json(ERR_PLAIN).as_object().unwrap().clone();
    let sealed = encrypt_error_details(&turn, "voucher_required", details.clone(), 1, &mut Fixed(vec![0x33; 12])).unwrap();
    let expected = format!(r#"{{"v":1,"nonce":"MzMzMzMzMzMzMzMz","ct":"{ERR_CT}"}}"#);
    assert_eq!(Json::from(sealed).stringify(), expected);
    assert_eq!(decrypt_error_details(&turn, "voucher_required", &json(&expected)).unwrap(), details);

    let prices = Pricing::read(Some(&json(PRICES)), &"prices").unwrap();
    assert_eq!(bytes_to_hex(&pricing_hash(&prices, Some(&b32(HASH_KEY))).unwrap()), KEYED_PRICING_HASH);
    assert_eq!(pricing_hash(&prices, None).unwrap(), sha256(&[PRICES.as_bytes()]), "a plain request has the plain hash");
}

#[test]
fn the_hash_of_a_reply_can_be_read_halfway() {
    let mut keyed = ResponseHasher::new(Some(&b32(HASH_KEY)));
    let mut plain = ResponseHasher::new(None);
    let mut lines = String::new();
    for text in ["7391", "é👋", ""] {
        let event = json(&format!(r#"{{"text":"{text}","type":"delta"}}"#));
        lines += &format!("{}\n", event.canonical().unwrap());
        let PluginEvent::Delta(delta) = PluginEvent::read(&event).unwrap() else { panic!("not a delta") };
        assert!(matches!(delta, Delta::Text(_)));
        keyed.add(&delta).unwrap();
        plain.add(&delta).unwrap();
        assert_eq!(plain.digest(), sha256(&[lines.as_bytes()]));
        assert_eq!(keyed.digest(), keyed.digest());
        assert_ne!(keyed.digest(), plain.digest());
    }
}

#[test]
fn public_keys_that_would_make_the_secret_known_to_everybody_are_refused() {
    let pair = X25519KeyPair::random(&mut SystemRandom).unwrap();
    let ff = "ff".repeat(30);
    for low in [
        "00".repeat(32),
        format!("01{}", "00".repeat(31)),
        "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800".to_owned(),
        "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157".to_owned(),
        format!("ec{ff}7f"),
        format!("ed{ff}7f"),
        format!("ee{ff}7f"),
    ] {
        // X25519 ignores the highest bit, so each of them has a second spelling.
        for high in [0, 0x80] {
            let mut peer = b32(&low);
            peer[31] |= high;
            let err = pair.derive_shared_secret(&peer).unwrap_err();
            assert!(err.message().contains("not safe to use") || err.message().contains("all zeros"), "{low}: {err}");
        }
    }
}

#[test]
fn private_keys_do_not_show() {
    let pair = X25519KeyPair::from_private(&Zeroizing::new([0x22; 32])).unwrap();
    assert_eq!(format!("{pair:?}"), format!("X25519KeyPair({SELLER_PK})"));
    let turn = format!("{:?} {:?}", turn(context()), E2eeResponseDecryptor::new(&turn(context())).unwrap());
    for secret in [REQ_KEY, RES_KEY, HASH_KEY, ERR_KEY] {
        assert!(!turn.contains(&secret[..16]) && !turn.contains(&format!("{:?}", &bytes(secret)[..4])[1..]));
    }
}

#[test]
fn the_request_header_names_both_keys_and_the_version() {
    let header = E2eeHeader { buyer_x25519_pk: b32(BUYER_PK), seller_x25519_pk: b32(SELLER_PK) };
    assert_eq!(E2eeHeader::read(&header.encode()).unwrap(), header);
    let with = |name: &str, value: Json| E2eeHeader::read(&encode_header_json(header.to_json().with(name, value)));
    for (name, value) in [
        ("v", Json::from(2_u32)),
        ("v", "1".into()),
        ("buyer_x25519_pk", "00".repeat(32).into()),
        ("seller_x25519_pk", SELLER_PK.to_uppercase().into()),
        ("seller_x25519_pk", Json::Null),
    ] {
        refused(with(name, value), ErrorKind::Validation, name);
    }
    for value in ["", "1", "{}"] {
        refused(E2eeHeader::read(value), ErrorKind::Validation, "x-starcast-e2ee");
    }
}

#[test]
fn a_request_that_was_changed_or_was_meant_for_another_turn_does_not_decrypt() {
    for at in [0, 40, REQ_CT.len() - 22, REQ_CT.len() - 3] {
        let changed = decrypt_infer_request(&key(REQ_KEY), &context(), &body(&flip(REQ_CT, at)));
        refused(changed, ErrorKind::E2ee, "was changed");
    }
    for other in other_contexts() {
        refused(decrypt_infer_request(&key(REQ_KEY), &other, &body(REQ_CT)), ErrorKind::E2ee, "was changed");
    }
    refused(decrypt_infer_request(&key(RES_KEY), &context(), &body(REQ_CT)), ErrorKind::E2ee, "was changed");
    // The keys depend on the channel and the request too, not just what the tag covers.
    for other in &other_contexts()[..2] {
        let (buyer, seller) = (b32(BUYER_PK), b32(SELLER_PK));
        let keys = E2eeKeys::derive(&key(SHARED), &buyer, &seller, &other.channel_id, &other.request_id).unwrap();
        refused(decrypt_infer_request(&keys.req_key, &context(), &body(REQ_CT)), ErrorKind::E2ee, "was changed");
    }
}

#[test]
fn only_strict_base64_of_a_whole_tag_is_a_ciphertext() {
    let bad = [
        String::new(),
        "AAAA".to_owned(),
        "A".repeat(20),
        REQ_CT[..REQ_CT.len() - 1].to_owned(),
        format!("{REQ_CT}="),
        format!("{REQ_CT}\\n"),
        format!(" {REQ_CT}"),
        REQ_CT.replace('+', "-").replace('/', "_"),
        // The same bytes, but with bits set that belong to no byte.
        REQ_CT.replace("k=", "l="),
    ];
    for ct in bad {
        refused(decrypt_infer_request(&key(REQ_KEY), &context(), &body(&ct)), ErrorKind::E2ee, "not valid base64");
    }
    for wire in ["", "[]", "null", REQ_PLAIN, r#"{"ct":""}"#, r#"{"v":2,"ct":""}"#, r#"{"v":1}"#, r#"{"v":1,"ct":7}"#] {
        assert!(decrypt_infer_request(&key(REQ_KEY), &context(), wire).is_err(), "{wire}");
    }
}

#[test]
fn a_request_that_would_be_too_long_once_it_is_encrypted_is_refused_before_that() {
    let longest = "x".repeat(MAX_E2EE_REQUEST_BYTES);
    let wire = encrypt_infer_request(&key(REQ_KEY), &context(), &longest).unwrap();
    assert!(wire.len() <= MAX_BODY_BYTES && wire.len() > MAX_BODY_BYTES - 4);
    assert!(decrypt_infer_request(&key(REQ_KEY), &context(), &wire).unwrap() == longest);
    for too_long in [format!("{longest}x"), "é".repeat(MAX_E2EE_REQUEST_BYTES / 2 + 1)] {
        let refusal = encrypt_infer_request(&key(REQ_KEY), &context(), &too_long);
        refused(refusal, ErrorKind::Validation, "above 12582884 bytes");
    }
    let too_long = " ".repeat(MAX_BODY_BYTES + 1);
    let refusal = decrypt_infer_request(&key(REQ_KEY), &context(), &too_long);
    refused(refusal, ErrorKind::Validation, "The encrypted request is above");
}

fn reply() -> Vec<Json> {
    ["one ", "two ", "three"].map(|text| json(&format!(r#"{{"type":"delta","text":"{text}"}}"#))).to_vec()
}

fn encrypt_all(events: &[Json]) -> Vec<Json> {
    let mut encryptor = E2eeResponseEncryptor::new(&turn(context())).unwrap();
    events.iter().map(|event| encryptor.encrypt(event.as_object().unwrap()).unwrap().into()).collect()
}

fn decrypt_all(events: &[Json], context: E2eeContext) -> Result<Vec<Json>> {
    let mut decryptor = E2eeResponseDecryptor::new(&turn(context)).unwrap();
    events.iter().map(|event| decryptor.decrypt(event)).collect()
}

#[test]
fn events_must_come_from_the_seller_unchanged_and_in_order_each_of_them_once() {
    let sealed = encrypt_all(&reply());
    assert_eq!(decrypt_all(&sealed, context()).unwrap(), reply());
    let [a, b, c] = [0, 1, 2].map(|i| sealed[i].clone());
    let with = |event: &Json, name: &str, value: Json| Json::from(event.as_object().unwrap().clone().with(name, value));
    let ct = |event: &Json| event.as_object().unwrap().get("ct").unwrap().stringify().replace('"', "");
    let last = ct(&b).trim_end_matches('=').len() - 2;
    for (what, events, message) in [
        ("reordered", vec![b.clone(), a.clone(), c.clone()], "out of order"),
        ("dropped at the start", vec![b.clone(), c.clone()], "missing"),
        ("dropped in the middle", vec![a.clone(), c.clone()], "missing"),
        ("repeated", vec![a.clone(), a.clone(), b.clone()], "out of order"),
        ("renumbered after a drop", vec![a.clone(), with(&c, "seq", 1_u32.into())], "changed"),
        ("renumbered after a repeat", vec![a.clone(), with(&a, "seq", 1_u32.into())], "changed"),
        ("without a number", vec![a.as_object().unwrap().clone().without("seq").into()], "missing"),
        ("with a number as text", vec![with(&a, "seq", "0".into())], "missing"),
        ("changed", vec![a.clone(), with(&b, "ct", flip(&ct(&b), 3).into())], "changed"),
        ("with a changed tag", vec![a.clone(), with(&b, "ct", flip(&ct(&b), last).into())], "changed"),
        ("not base64", vec![with(&a, "ct", format!("{} ", ct(&a)).into())], "base64"),
        ("without a ciphertext", vec![a.as_object().unwrap().clone().without("ct").into()], "base64"),
        ("not encrypted", vec![a.clone(), reply()[1].clone()], "not encrypted"),
        ("not an event", vec![a.clone(), Json::Null], "not encrypted"),
    ] {
        let err = refused(decrypt_all(&events, context()), ErrorKind::E2ee, message);
        assert!(!err.message().is_empty(), "{what}");
    }
    for other in other_contexts() {
        refused(decrypt_all(&sealed[..1], other), ErrorKind::E2ee, "changed");
    }
}

#[test]
fn a_refused_event_cannot_be_sent_again_in_the_right_form() {
    let sealed = encrypt_all(&reply());
    let mut decryptor = E2eeResponseDecryptor::new(&turn(context())).unwrap();
    refused(decryptor.decrypt(&reply()[0]), ErrorKind::E2ee, "not encrypted");
    refused(decryptor.decrypt(&sealed[0]), ErrorKind::E2ee, "out of order");
}

#[test]
fn the_size_of_an_encrypted_event_does_not_tell_short_tokens_apart() {
    let size = |text: &str| {
        let event = json(&format!(r#"{{"type":"delta","text":"{text}"}}"#));
        let sealed = encrypt_all(std::slice::from_ref(&event)).remove(0);
        assert_eq!(decrypt_all(std::slice::from_ref(&sealed), context()).unwrap(), [event]);
        let ct = sealed.as_object().unwrap().get("ct").unwrap().stringify().replace('"', "");
        ct.len() / 4 * 3 - ct.matches('=').count() - 16
    };
    assert_eq!(["x", "xxxx", "xxxxxxxxxx"].map(size), [64; 3]);
    // JSON of 63, 64 and 65 bytes, the last two in fewer characters than bytes.
    assert_eq!(size(&"x".repeat(37)), 64);
    assert_eq!(size(&format!("{}é", "x".repeat(36))), 64, "nothing is added to a full block");
    assert_eq!(size(&format!("{}é", "x".repeat(37))), 128);
}

#[test]
fn the_details_of_an_error_are_for_one_request_and_one_code_only() {
    let details = json(r#"{"receipts":[{"service_id":"secret/model"}],"n":7}"#).as_object().unwrap().clone();
    let seal = |pad| encrypt_error_details(&turn(context()), "price_changed", details.clone(), pad, &mut SystemRandom).unwrap();
    let sealed = seal(256);
    assert_eq!(decrypt_error_details(&turn(context()), "price_changed", &sealed.clone().into()).unwrap(), details);
    assert_ne!(seal(1).get("nonce"), seal(1).get("nonce"), "a new nonce each time");

    let refuse = |value: JsonObject, turn: &E2eeTurn, code: &str| {
        refused(decrypt_error_details(turn, code, &value.into()), ErrorKind::E2ee, "");
    };
    for other in other_contexts() {
        refuse(sealed.clone(), &turn(other), "price_changed");
    }
    refuse(sealed.clone(), &turn(context()), "voucher_required");
    let mut other_key = turn(context());
    other_key.keys.err_key = key(REQ_KEY);
    refuse(sealed.clone(), &other_key, "price_changed");
    for (name, value) in [
        ("v", Json::from(2_u32)),
        ("nonce", "AAAA".into()),
        ("nonce", "AAAAAAAAAAAAAAAA".into()),
        ("nonce", 7_u32.into()),
        ("ct", "AAAAAAAAAAAAAAAAAAAAAAAAAAAA".into()),
        ("ct", Json::Null),
    ] {
        refuse(sealed.clone().with(name, value), &turn(context()), "price_changed");
    }
}
