extern crate alloc;
extern crate std;

use super::*;
use alloc::{format, string::String, vec::Vec};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use soroban_sdk::{testutils::Ledger as _, String as SorobanString};
use std::{env as host_env, fs};

const TESTNET_PASSPHRASE: &str = "Test SDF Network ; September 2015";
const SIGNING_SEED: [u8; 32] = [0x22; 32];

// Golden values computed outside this crate, from the layout tables in the v2 specification.
const NETWORK_ID: &str = "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472";
const CHANNELS_CONTRACT: &str = "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA";
const CHANNELS_CONTRACT_32: &str =
    "f0dff34b4381485bf5c4264fc932e92d305be6a2593d31f4123f5b771dab605e";
const SIGNING_PK: &str = "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0";
const BUYER: &str = "GAL4W6P3FNASB4VR5RS6IGMNNYELFDUBH7VQDZFEACBZXBPBQCAM5QIF";
const BUYER_XDR_HASH: &str = "6ed8b8d0a8f6ac0adf1c452b240955e6dcd205f82cfe13b37f8e8cbe5c167391";

struct Golden {
    seller: &'static str,
    seller_xdr_hash: &'static str,
    salt: &'static str,
    channel_id: &'static str,
    // (preimage, signature)
    reserve: (&'static str, &'static str),
    top_up: (&'static str, &'static str),
    spending: (&'static str, &'static str),
}

const GOLDEN: [Golden; 2] = [
    Golden {
        seller: "GDLVS6J3XQJ2FAM2QJ6HNLNW7OUKJGXOAB7UT4WQTEWZTOBFVUWERBG7",
        seller_xdr_hash: "5479b2ff7e1bab8927271a6c52a474172c0ae3e7bf1323c55a5d1ce7f576be0c",
        salt: "a0a1a2a3a4a5a6a7a8a9aaabacadaeaf",
        channel_id: "a0c9dd60cf9450af52acde4c5b32d136c25e35aa3f99dc7e1797d287788d761c",
        reserve: (
            "53544152434153545f56325f52535631cee0302d59844d32bdca915c8203dd44b33fbb7edc19\
            051ea37abedf28ecd472f0dff34b4381485bf5c4264fc932e92d305be6a2593d31f4123f5b77\
            1dab605e6ed8b8d0a8f6ac0adf1c452b240955e6dcd205f82cfe13b37f8e8cbe5c1673915479\
            b2ff7e1bab8927271a6c52a474172c0ae3e7bf1323c55a5d1ce7f576be0ca0c9dd60cf9450af\
            52acde4c5b32d136c25e35aa3f99dc7e1797d287788d761c000000000000000000000000004c\
            4b4000124ff8000043800000000000000007",
            "80d3c98e1bb13b13c521dc77dd566c50f27bb4b7db51caf49f5fbd06a76f316eb28b3085b0e6\
            20b96a414dc24f63002d409ccf1ae96dc4acc033c0d79f93f708",
        ),
        top_up: (
            "53544152434153545f56325f544f5031cee0302d59844d32bdca915c8203dd44b33fbb7edc19\
            051ea37abedf28ecd472f0dff34b4381485bf5c4264fc932e92d305be6a2593d31f4123f5b77\
            1dab605ea0c9dd60cf9450af52acde4c5b32d136c25e35aa3f99dc7e1797d287788d761c0000\
            0000000000000000000000bebc20001251605479b2ff7e1bab8927271a6c52a474172c0ae3e7\
            bf1323c55a5d1ce7f576be0c",
            "88cb5ead2ec6b92748b863c2b2c19616832564f37caff35b0b09e6bcf37a119a4d9e2071138a\
            5737098105a115e5c28a5da443ba328039c14340f27f951cbe03",
        ),
        spending: (
            "53544152434153545f56325f53504431cee0302d59844d32bdca915c8203dd44b33fbb7edc19\
            051ea37abedf28ecd472f0dff34b4381485bf5c4264fc932e92d305be6a2593d31f4123f5b77\
            1dab605ea0c9dd60cf9450af52acde4c5b32d136c25e35aa3f99dc7e1797d287788d761c0000\
            00000000000c0000000000000000000000000012d68760e4733a82464d4dfb8693fbe3eafed5\
            ccf7076c13500cae1c5f719c0432c7e4fea5396a7f4325c408b1b65b33a4d77ba5486ceba941\
            804d8889a8546cfbab96",
            "2775da73c8ae4a250ea8bc439518187f1c3e8b837a1b7f06fcbe9a8f097c513ec73511cddee8\
            d3ca268aa4fa9348885d372694e2454c15c1f2034f317548bd0e",
        ),
    },
    Golden {
        seller: "CAXSNO6SM3CR6XNITIPCH7IVMYK7PKXQRLYCKXCWXBWM4WTDZYZOGJNA",
        seller_xdr_hash: "a3e3d2fbb3c1f9755a4a056bbf685a0c0659013bf27622a89f006cf026eea9e3",
        salt: "b0b1b2b3b4b5b6b7b8b9babbbcbdbebf",
        channel_id: "a177277fc3313cfd90019fe8c022f9536aeefad1ab9478d69d4f09a150b5b5b6",
        reserve: (
            "53544152434153545f56325f52535631cee0302d59844d32bdca915c8203dd44b33fbb7edc19\
            051ea37abedf28ecd472f0dff34b4381485bf5c4264fc932e92d305be6a2593d31f4123f5b77\
            1dab605e6ed8b8d0a8f6ac0adf1c452b240955e6dcd205f82cfe13b37f8e8cbe5c167391a3e3\
            d2fbb3c1f9755a4a056bbf685a0c0659013bf27622a89f006cf026eea9e3a177277fc3313cfd\
            90019fe8c022f9536aeefad1ab9478d69d4f09a150b5b5b60000000000000001000000000000\
            000bee6b2801000023290020000000000001",
            "f485c75e0b68f14602f805ed60092c64658d0590a0f00be7fc0ebd8d1a696977e5ba626aeb46\
            5ddbcde6cab18ca7757ed7f21cada118f89b7570de642cdda007",
        ),
        top_up: (
            "53544152434153545f56325f544f5031cee0302d59844d32bdca915c8203dd44b33fbb7edc19\
            051ea37abedf28ecd472f0dff34b4381485bf5c4264fc932e92d305be6a2593d31f4123f5b77\
            1dab605ea177277fc3313cfd90019fe8c022f9536aeefad1ab9478d69d4f09a150b5b5b60000\
            000000000002000000000000000dee6b2807a3e3d2fbb3c1f9755a4a056bbf685a0c0659013b\
            f27622a89f006cf026eea9e3",
            "644b9c4aa61ceef6990a8194711c4945307e38d0972a1c63756acb9c5b1c23b3d71082be9361\
            96724ad1751a9263fd99c8d0dcc3ea1b19516cc2d5bf1e486d0b",
        ),
        spending: (
            "53544152434153545f56325f53504431cee0302d59844d32bdca915c8203dd44b33fbb7edc19\
            051ea37abedf28ecd472f0dff34b4381485bf5c4264fc932e92d305be6a2593d31f4123f5b77\
            1dab605ea177277fc3313cfd90019fe8c022f9536aeefad1ab9478d69d4f09a150b5b5b60020\
            000000000003000000000000000100000000000000058072e20006c10e9357fb1396083a3c3e\
            fe76ba448c3122914c6e90b5b9545d76774ad7ab1a3d41b114b5f4a34e2d8fc19c2ee8d83dfc\
            133f1d80068ed205597f",
            "674a73c10d28d944cf4b73364d6e7860bbf98ec45d71bb72c52c32800455ab32e942cba648e0\
            8a6eebf5ab8f0ff7d0dd29bfc705f9c94cd7c40f4b40f7a1150a",
        ),
    },
];

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256(env: &Env, text: &str) -> BytesN<32> {
    env.crypto()
        .sha256(&Bytes::from_slice(env, text.as_bytes()))
        .to_bytes()
}

fn address(env: &Env, strkey: &str) -> Address {
    Address::from_string(&SorobanString::from_str(env, strkey))
}

fn testnet() -> Env {
    let env = Env::default();
    env.ledger()
        .set_network_id(sha256(&env, TESTNET_PASSPHRASE).to_array());
    env
}

struct Case {
    name: &'static str,
    salt: BytesN<16>,
    reserve: ReserveAuth,
    top_up: TopUpAuth,
    spending: SpendingAuth,
}

/// Every number differs, so swapped fields cannot reproduce the golden bytes by accident. The
/// second case also overflows a JavaScript `Number` and the low 64 bits of an `i128`.
fn cases(env: &Env) -> [Case; 2] {
    let signing_pk = BytesN::from_array(
        env,
        &SigningKey::from_bytes(&SIGNING_SEED)
            .verifying_key()
            .to_bytes(),
    );
    let case = |i: usize, name, max, deadline, ttl, nonce, raised, raise_by, seq, spent| {
        let seller = address(env, GOLDEN[i].seller);
        let salt = BytesN::from_array(
            env,
            &core::array::from_fn(|b| 0xA0 + 0x10 * i as u8 + b as u8),
        );
        let channel_id = compute_channel_id(env, &signing_pk, &seller, &salt);
        Case {
            name,
            salt,
            reserve: ReserveAuth {
                buyer: address(env, BUYER),
                seller: seller.clone(),
                channel_id: channel_id.clone(),
                max_amount_stroops: max,
                deadline_ledger: deadline,
                session_ttl_ledgers: ttl,
                reserve_nonce: nonce,
            },
            top_up: TopUpAuth {
                channel_id: channel_id.clone(),
                new_reserved_stroops: raised,
                deadline_ledger: raise_by,
                seller,
            },
            spending: SpendingAuth {
                channel_id,
                seq,
                cumulative_amount_stroops: spent,
                usage_hash: sha256(env, &format!("usage-{}", i + 1)),
                receipt_hash: sha256(env, &format!("receipt-{}", i + 1)),
            },
        }
    };
    [
        case(
            0,
            "account_seller",
            5_000_000,
            1_200_120,
            17_280,
            7,
            12_500_000,
            1_200_480,
            12,
            1_234_567,
        ),
        case(
            1,
            "contract_seller_wide_integers",
            (1 << 64) + 11,
            4_000_000_001,
            9_001,
            (1 << 53) + 1,
            (1 << 65) + 13,
            4_000_000_007,
            (1 << 53) + 3,
            (1 << 64) + 5,
        ),
    ]
}

/// Sign `preimage`, check both against the golden pair, and render the published vector.
fn signed_vector(
    env: &Env,
    preimage: &Bytes,
    golden: (&str, &str),
    len: usize,
    inputs: Value,
    argument: Bytes,
) -> Value {
    let sk = SigningKey::from_bytes(&SIGNING_SEED);
    let raw: Vec<u8> = preimage.iter().collect();
    let sig = sk.sign(&raw).to_bytes();
    assert_eq!(raw.len(), len);
    assert_eq!((hex(&raw).as_str(), hex(&sig).as_str()), golden);
    // The host aborts the test on a bad signature.
    env.crypto().ed25519_verify(
        &BytesN::from_array(env, &sk.verifying_key().to_bytes()),
        preimage,
        &BytesN::from_array(env, &sig),
    );
    json!({
        "length": len,
        "inputs": inputs,
        "preimage_hex": hex(&raw),
        "signature_hex": hex(&sig),
        "argument_scval_xdr_hex": hex(&argument.iter().collect::<Vec<u8>>()),
    })
}

/// Pins the wire format to the golden values. Set `STARCAST_V2_WIRE_VECTORS_OUT` to also write
/// the vectors as JSON for clients in other languages.
#[test]
fn golden_wire_vectors() {
    let env = testnet();
    let domain = WireDomain::for_contract(&env, &address(&env, CHANNELS_CONTRACT)).unwrap();
    let signing_pk = SigningKey::from_bytes(&SIGNING_SEED).verifying_key();
    let buyer_hash = hex(&addr_xdr_hash(&env, &address(&env, BUYER)).to_array());
    assert_eq!(hex(&domain.network_id), NETWORK_ID);
    assert_eq!(hex(&domain.channels_contract_id_32), CHANNELS_CONTRACT_32);
    assert_eq!(hex(&signing_pk.to_bytes()), SIGNING_PK);
    assert_eq!(buyer_hash, BUYER_XDR_HASH);

    let mut rendered = serde_json::Map::new();
    for (case, golden) in cases(&env).iter().zip(&GOLDEN) {
        let Case {
            name,
            salt,
            reserve,
            top_up,
            spending,
        } = case;
        let seller_hash = hex(&addr_xdr_hash(&env, &reserve.seller).to_array());
        let channel_id = hex(&reserve.channel_id.to_array());
        assert_eq!(seller_hash, golden.seller_xdr_hash);
        assert_eq!(hex(&salt.to_array()), golden.salt);
        assert_eq!(channel_id, golden.channel_id);

        rendered.insert(
            (*name).into(),
            json!({
                "seller": golden.seller,
                "seller_xdr_hash_hex": seller_hash,
                "salt_hex": golden.salt,
                "channel_id_hex": channel_id,
                "STARCAST_V2_RSV1": signed_vector(
                    &env,
                    &build_reserve_preimage(&env, &domain, reserve),
                    golden.reserve,
                    RESERVE_PREIMAGE_LEN,
                    json!({
                        "buyer": BUYER,
                        "seller": golden.seller,
                        "channel_id_hex": channel_id,
                        "max_amount_stroops": format!("{}", reserve.max_amount_stroops),
                        "deadline_ledger": reserve.deadline_ledger,
                        "session_ttl_ledgers": reserve.session_ttl_ledgers,
                        "reserve_nonce": format!("{}", reserve.reserve_nonce),
                    }),
                    reserve.to_xdr(&env),
                ),
                "STARCAST_V2_TOP1": signed_vector(
                    &env,
                    &build_top_up_preimage(&env, &domain, top_up),
                    golden.top_up,
                    TOP_UP_PREIMAGE_LEN,
                    json!({
                        "channel_id_hex": channel_id,
                        "new_reserved_stroops": format!("{}", top_up.new_reserved_stroops),
                        "deadline_ledger": top_up.deadline_ledger,
                        "seller": golden.seller,
                    }),
                    top_up.to_xdr(&env),
                ),
                "STARCAST_V2_SPD1": signed_vector(
                    &env,
                    &build_spending_preimage(&env, &domain, spending),
                    golden.spending,
                    SPENDING_PREIMAGE_LEN,
                    json!({
                        "channel_id_hex": channel_id,
                        "seq": format!("{}", spending.seq),
                        "cumulative_amount_stroops":
                            format!("{}", spending.cumulative_amount_stroops),
                        "usage_hash_hex": hex(&spending.usage_hash.to_array()),
                        "receipt_hash_hex": hex(&spending.receipt_hash.to_array()),
                    }),
                    spending.to_xdr(&env),
                ),
            }),
        );
    }

    let Some(path) = host_env::var_os("STARCAST_V2_WIRE_VECTORS_OUT") else {
        return;
    };
    let vectors = json!({
        "schema": "starcast-v2-wire-vectors/1",
        "encoding": "u64 and i128 values are decimal strings; u32 values are JSON numbers. All preimage integers are big-endian. addr_xdr_hash = SHA-256(ScVal::Address XDR). channel_id = SHA-256(buyer_ed25519_pk || seller_xdr_hash || salt_16b). argument_scval_xdr_hex is the ScVal XDR of the struct passed to starcast-channels.",
        "network_passphrase": TESTNET_PASSPHRASE,
        "network_id_hex": NETWORK_ID,
        "channels_contract_id": CHANNELS_CONTRACT,
        "channels_contract_id_32_hex": CHANNELS_CONTRACT_32,
        "buyer": BUYER,
        "buyer_xdr_hash_hex": BUYER_XDR_HASH,
        "buyer_signing_key": {
            "note": "Public test-only Ed25519 seed. Signs every vector; it is not the key of the buyer account.",
            "seed_hex": hex(&SIGNING_SEED),
            "public_key_hex": SIGNING_PK,
        },
        "cases": rendered,
    });
    fs::write(path, serde_json::to_string_pretty(&vectors).unwrap() + "\n").unwrap();
}

#[test]
fn preimages_follow_the_documented_byte_offsets() {
    let env = testnet();
    let domain = WireDomain {
        network_id: [0xE1; 32],
        channels_contract_id_32: [0xE2; 32],
    };
    for case in cases(&env) {
        let Case {
            reserve,
            top_up,
            spending,
            ..
        } = case;
        let channel_id = reserve.channel_id.to_array();
        let buyer_hash = addr_xdr_hash(&env, &reserve.buyer).to_array();
        let seller_hash = addr_xdr_hash(&env, &reserve.seller).to_array();
        let check_header = |raw: &[u8], tag: &[u8; 16]| {
            assert_eq!(&raw[0..16], tag);
            assert_eq!(raw[16..48], [0xE1; 32]);
            assert_eq!(raw[48..80], [0xE2; 32]);
        };

        let rsv: Vec<u8> = build_reserve_preimage(&env, &domain, &reserve)
            .iter()
            .collect();
        assert_eq!(rsv.len(), 208);
        check_header(&rsv, b"STARCAST_V2_RSV1");
        assert_eq!(rsv[80..112], buyer_hash);
        assert_eq!(rsv[112..144], seller_hash);
        assert_eq!(rsv[144..176], channel_id);
        assert_eq!(rsv[176..192], reserve.max_amount_stroops.to_be_bytes());
        assert_eq!(rsv[192..196], reserve.deadline_ledger.to_be_bytes());
        assert_eq!(rsv[196..200], reserve.session_ttl_ledgers.to_be_bytes());
        assert_eq!(rsv[200..208], reserve.reserve_nonce.to_be_bytes());

        let top: Vec<u8> = build_top_up_preimage(&env, &domain, &top_up)
            .iter()
            .collect();
        assert_eq!(top.len(), 164);
        check_header(&top, b"STARCAST_V2_TOP1");
        assert_eq!(top[80..112], channel_id);
        assert_eq!(top[112..128], top_up.new_reserved_stroops.to_be_bytes());
        assert_eq!(top[128..132], top_up.deadline_ledger.to_be_bytes());
        assert_eq!(top[132..164], seller_hash);

        let spd: Vec<u8> = build_spending_preimage(&env, &domain, &spending)
            .iter()
            .collect();
        assert_eq!(spd.len(), 200);
        check_header(&spd, b"STARCAST_V2_SPD1");
        assert_eq!(spd[80..112], channel_id);
        assert_eq!(spd[112..120], spending.seq.to_be_bytes());
        assert_eq!(
            spd[120..136],
            spending.cumulative_amount_stroops.to_be_bytes()
        );
        assert_eq!(spd[136..168], spending.usage_hash.to_array());
        assert_eq!(spd[168..200], spending.receipt_hash.to_array());
    }
}

#[test]
fn contract_ids_are_extracted_only_from_contract_addresses() {
    let env = Env::default();
    let id = extract_contract_id_32(&env, &address(&env, CHANNELS_CONTRACT)).unwrap();
    assert_eq!(hex(&id), CHANNELS_CONTRACT_32);
    assert_eq!(
        extract_contract_id_32(&env, &address(&env, BUYER)),
        Err(WireError::NotAContractAddress)
    );
}

#[test]
fn channel_ids_depend_on_the_key_the_seller_and_the_salt() {
    let env = Env::default();
    let id = |pk: u8, seller: &str, salt: u8| {
        compute_channel_id(
            &env,
            &BytesN::from_array(&env, &[pk; 32]),
            &address(&env, seller),
            &BytesN::from_array(&env, &[salt; 16]),
        )
    };
    let base = id(1, GOLDEN[0].seller, 2);
    assert_eq!(base, id(1, GOLDEN[0].seller, 2));
    for other in [
        id(3, GOLDEN[0].seller, 2),
        id(1, GOLDEN[1].seller, 2),
        id(1, GOLDEN[0].seller, 3),
    ] {
        assert_ne!(base, other);
    }
}
