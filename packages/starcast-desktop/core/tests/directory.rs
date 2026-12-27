//! What a node says to a directory through its tunnel, and what a buyer believes of a directory.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, clippy::indexing_slicing)]
#![allow(clippy::string_slice, clippy::arithmetic_side_effects)]

mod common;

use common::{NOW, json, manifest, refused, sign_raw, signer};
use starcast_core::discovery::{DirectoryRefusal, OfferingFilter, OfferingSort, SellerCandidate, read_offerings};
use starcast_core::manifest::VerificationTier;
use starcast_core::tunnel::{DirectoryFrame, Headers, Hello, NodeFrame};
use starcast_core::{ErrorKind, Json, JsonObject, Text};

#[test]
fn a_hello_is_good_for_one_seller_one_challenge_and_one_directory() {
    let hello = Hello {
        seller: signer(0x33).public_key(),
        nonce: [7; 32],
        audience: Text::from("directory.example:443"),
        issued_at_unix: NOW,
    };
    let signed = hello.sign(&signer(0x33)).unwrap();
    assert!(signed.verify());
    assert_eq!(NodeFrame::parse(&NodeFrame::Hello(signed.clone()).to_text()), Ok(NodeFrame::Hello(signed.clone())));

    let changes: [fn(&mut Hello); 4] = [
        |hello| hello.seller = signer(0x11).public_key(),
        |hello| hello.nonce[0] ^= 1,
        |hello| hello.audience = Text::from("elsewhere.example:443"),
        |hello| hello.issued_at_unix += 1,
    ];
    for change in changes {
        let mut changed = signed.clone();
        change(&mut changed.hello);
        assert!(!changed.verify(), "{changed:?}");
    }
}

#[test]
fn frames_survive_the_socket_and_each_side_only_reads_the_others() {
    let headers = || Headers::new([(Text::from("Content-Type"), Text::from("application/json"))]);
    assert_eq!(headers().get("content-type"), Some(&Text::from("application/json")));
    let node = [
        NodeFrame::ResponseHead { id: 1, status: 200, headers: headers() },
        NodeFrame::ResponseChunk { id: 1, data: Text::from("é\n") },
        NodeFrame::ResponseEnd { id: 1 },
        NodeFrame::ResponseError { id: 2, message: Text::from("gone") },
    ];
    for frame in node {
        assert_eq!(NodeFrame::parse(&frame.to_text()), Ok(frame.clone()));
        refused(DirectoryFrame::parse(&frame.to_text()), ErrorKind::Validation, "Unknown tunnel frame");
    }
    for text in [
        r#"{"type":"challenge","nonce":"0707070707070707070707070707070707070707070707070707070707070707"}"#,
        r#"{"type":"welcome","tunnel_id":"t","max_streams":4,"ping_interval_ms":15000}"#,
        r#"{"type":"request","id":1,"op":"infer","headers":{"a":"b"},"body":"{}"}"#,
        r#"{"type":"cancel","id":1}"#,
    ] {
        assert_eq!(DirectoryFrame::parse(text).unwrap().to_text(), text);
        refused(NodeFrame::parse(text), ErrorKind::Validation, "Unknown tunnel frame");
    }
    for text in ["", "[]", r#"{"type":"cancel","id":0}"#, r#"{"type":"request","id":1,"op":"pay","headers":{},"body":""}"#] {
        assert_eq!(DirectoryFrame::parse(text).unwrap_err().kind(), ErrorKind::Validation, "{text}");
    }
}

fn entry() -> JsonObject {
    let raw = manifest();
    let Some(Json::Array(offerings)) = raw.get("offerings") else { panic!() };
    JsonObject::new()
        .with("seller_id", signer(0x33).public_key())
        .with("offering", offerings[0].clone())
        .with("quality_score", 0.5)
        .with("manifest", sign_raw(&raw, &signer(0x33)))
}

fn listed(entry: JsonObject) -> Vec<SellerCandidate> {
    let reply = JsonObject::new().with("offerings", Json::Array(vec![entry.into()]));
    read_offerings(&reply.into(), NOW, false).unwrap()
}

#[test]
fn a_buyer_believes_only_what_the_seller_signed() {
    // The directory shows a lower price than the seller asks for.
    let cheaper = json(r#"{"service_id":"deepseek/deepseek-v4.1-flash","pricing_nusd":{"input":1,"output":1}}"#);
    let found = listed(entry().with("offering", cheaper));
    assert_eq!(found, listed(entry()));
    assert_eq!(found[0].offering.pricing_nusd, common::PRICING);
    assert_eq!(found[0].quality_score, Some(0.5));
    let seller = signer(0x33).public_key();
    assert_eq!(found[0].base_url("https://directory.example/"), format!("https://directory.example/v1/route/{seller}"));

    for wrong in [
        entry().with("seller_id", signer(0x11).public_key()),
        entry().with("offering", json(r#"{"service_id":"another"}"#)),
        entry().with("quality_score", 1.5),
        entry().with("manifest", sign_raw(&manifest(), &signer(0x11))),
        entry().with("manifest", sign_raw(&manifest().with("issued_at_unix", NOW - 300), &signer(0x33))),
        entry().without("manifest"),
    ] {
        assert_eq!(listed(wrong.clone()), [], "{wrong:?}");
    }
    refused(read_offerings(&json("{}"), NOW, false), ErrorKind::Validation, "offerings");
}

#[test]
fn a_directory_is_asked_and_refuses_in_plain_terms() {
    assert_eq!(OfferingFilter::default().path(), "/v1/offerings?");
    let filter = OfferingFilter {
        model: Some("a/b c&d".into()),
        tier: Some(VerificationTier::Community),
        min_quality: Some(0.25),
        sort: Some(OfferingSort::Price),
        limit: Some(5),
        ..OfferingFilter::default()
    };
    assert_eq!(filter.path(), "/v1/offerings?model=a%2Fb+c%26d&tier=community&min_quality=0.25&sort=price&limit=5");

    let refusal = DirectoryRefusal::read(429, Some(&json(r#"{"error":{"code":"slow_down","message":"Later"}}"#)));
    assert_eq!((refusal.code, refusal.message), (Text::from("slow_down"), Text::from("Later")));
    let refusal = DirectoryRefusal::read(502, None);
    assert_eq!((refusal.code, refusal.message), (Text::from("unknown"), Text::from("The directory answered with HTTP 502")));
}
