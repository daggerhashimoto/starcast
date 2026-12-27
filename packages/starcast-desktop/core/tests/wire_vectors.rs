//! Parity with the contracts. `v2_wire_vectors.json` is written by `crates/starcast-wire`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, clippy::indexing_slicing)]
#![allow(clippy::string_slice, clippy::arithmetic_side_effects)]

mod common;

use common::{b32, bytes, json};
use starcast_core::bytes::bytes_to_hex;
use starcast_core::keys::{Ed25519Signer, Signature};
use starcast_core::wire::{
    RESERVE_AUTH_LEN, ReserveAuth, SPENDING_AUTH_LEN, Signed, SpendingAuth, TOP_UP_AUTH_LEN, TopUpAuth, WireDomain,
    WireMessage, compute_channel_id, read_address,
};
use starcast_core::{Json, JsonObject};
use zeroize::Zeroizing;

const VECTORS: &str = include_str!("../../../starcast-protocol/testdata/v2_wire_vectors.json");

fn member<'a>(value: &'a Json, name: &str) -> &'a Json {
    value.as_object().unwrap().get(name).unwrap_or_else(|| panic!("no {name}"))
}

fn text<'a>(value: &'a Json, name: &str) -> &'a str {
    match member(value, name) {
        Json::String(text) => text.as_str().unwrap(),
        other => panic!("{name} is {other:?}"),
    }
}

fn check<T: WireMessage>(vector: &Json, message: T, domain: &WireDomain, signer: &Ed25519Signer, length: usize) {
    let preimage = message.preimage(domain).unwrap();
    assert_eq!(member(vector, "length"), &Json::from(length as u32));
    assert_eq!(preimage.len(), length);
    assert_eq!(bytes_to_hex(&preimage), text(vector, "preimage_hex"));
    let signed = Signed::sign(signer, domain, message).unwrap();
    assert_eq!(signed.signature().to_string(), text(vector, "signature_hex"));
    let signature = Signature(bytes(text(vector, "signature_hex")).try_into().unwrap());
    assert!(signer.public_key().verify(&preimage, &signature));
    assert!(signed.verify(&signer.public_key(), domain));
}

#[test]
fn every_message_matches_the_contracts_byte_for_byte() {
    let vectors = json(VECTORS);
    assert_eq!(text(&vectors, "schema"), "starcast-v2-wire-vectors/1");
    let domain = WireDomain::new(text(&vectors, "network_passphrase"), text(&vectors, "channels_contract_id")).unwrap();
    assert_eq!(bytes_to_hex(&domain.network_id), text(&vectors, "network_id_hex"));
    assert_eq!(bytes_to_hex(&domain.channels_contract), text(&vectors, "channels_contract_id_32_hex"));

    let key = member(&vectors, "buyer_signing_key");
    let signer = Ed25519Signer::from_seed(&Zeroizing::new(b32(text(key, "seed_hex")))).unwrap();
    assert_eq!(signer.public_key().to_string(), text(key, "public_key_hex"));
    let address = |value: &Json, name: &str| read_address(Some(member(value, name)), &name).unwrap();
    assert_eq!(bytes_to_hex(&address(&vectors, "buyer").xdr_hash()), text(&vectors, "buyer_xdr_hash_hex"));

    let cases = member(&vectors, "cases").as_object().unwrap();
    assert!(cases.iter().count() >= 2);
    for (_, case) in cases.iter() {
        let seller = address(case, "seller");
        assert_eq!(bytes_to_hex(&seller.xdr_hash()), text(case, "seller_xdr_hash_hex"));
        let salt = bytes(text(case, "salt_hex")).try_into().unwrap();
        let channel_id = compute_channel_id(&signer.public_key(), &seller, &salt);
        assert_eq!(bytes_to_hex(&channel_id), text(case, "channel_id_hex"));
        let kinds = case.as_object().unwrap().iter().filter(|(name, _)| name.to_string().starts_with("STARCAST_"));
        assert_eq!(kinds.count(), 3, "every message kind has a vector");

        // The JSON form has the same fields under slightly other names, so it reads the inputs as well.
        let fields = |kind: &str| -> JsonObject {
            let mut fields = JsonObject::new()
                .with("network_id", text(&vectors, "network_id_hex"))
                .with("channels_contract_id", text(&vectors, "channels_contract_id"))
                .with("channel_salt", text(case, "salt_hex"))
                .with("sig", "00".repeat(64));
            for (name, value) in member(member(case, kind), "inputs").as_object().unwrap().iter() {
                fields = fields.with(name.as_str().unwrap().trim_end_matches("_hex"), value.clone());
            }
            fields
        };
        let kind = "STARCAST_V2_RSV1";
        let read = Signed::<ReserveAuth>::from_json(&domain, Some(&fields(kind).into())).unwrap();
        assert!(read.has_own_channel_id(&signer.public_key()));
        check(member(case, kind), (*read).clone(), &domain, &signer, RESERVE_AUTH_LEN);
        let kind = "STARCAST_V2_TOP1";
        let read = Signed::<TopUpAuth>::from_json(&domain, Some(&fields(kind).into())).unwrap();
        check(member(case, kind), (*read).clone(), &domain, &signer, TOP_UP_AUTH_LEN);
        let kind = "STARCAST_V2_SPD1";
        let read = Signed::<SpendingAuth>::from_json(&domain, Some(&fields(kind).into())).unwrap();
        check(member(case, kind), (*read).clone(), &domain, &signer, SPENDING_AUTH_LEN);
    }
}
