use std::sync::Mutex as StdMutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::rules::{Domain, TESTNET, check_message, check_transaction};
use super::*;

/// The public seed of the vectors.
const SEED: [u8; 32] = [0x22; 32];
const PUBLIC: &str = "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0";
/// A payment of 1 XLM that this key makes to itself on Testnet, from the Stellar SDK: what is hashed, and
/// the SDK's signature.
const BASE: &str = "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd4720000000200000000a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f000000064000000000000002a0000000100000000000000000000000070dbd8800000000000000001000000000000000100000000a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f000000000000000000098968000000000";
const BASE_SIGNATURE: &str = "fb9eb30891685c37cf1f3cd99b16afbcba72b6711d2140dcfc09245628aeea994bdcc2c079bccf069103c61eea6fc7e6ebfd3de2a44775eccca6e4771724e304";

/// A keychain in memory, with the moods of a real one.
#[derive(Clone, Default)]
struct Fake(Arc<Moods>);

#[derive(Default)]
struct Moods {
    kept: StdMutex<Option<Vec<u8>>>,
    /// The user says no, or it is locked.
    is_shut: AtomicBool,
    /// It says "added" or "removed" and does nothing.
    is_lying: AtomicBool,
    /// Another app makes a key between our look and our write.
    rival: StdMutex<Option<Vec<u8>>>,
    /// How long each call waits, as for a user who is asked.
    delay: StdMutex<Duration>,
    reads: AtomicUsize,
    adds: AtomicUsize,
}

impl Fake {
    fn with(secret: &[u8]) -> Self {
        let fake = Self::default();
        *fake.0.kept.lock().unwrap() = Some(secret.to_vec());
        fake
    }

    fn seeded() -> Self {
        Self::with(&strkey::encode(&Zeroizing::new(SEED))[..])
    }

    fn kept(&self) -> Option<Vec<u8>> {
        self.0.kept.lock().unwrap().clone()
    }
}

impl Store for Fake {
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        std::thread::sleep(*self.0.delay.lock().unwrap());
        self.0.reads.fetch_add(1, Ordering::Relaxed);
        if self.0.is_shut.load(Ordering::Relaxed) {
            return Err(StoreError::DoesNotOpen);
        }
        Ok(self.kept().map(Zeroizing::new))
    }

    fn add(&self, secret: &[u8]) -> Result<bool, StoreError> {
        self.0.adds.fetch_add(1, Ordering::Relaxed);
        if self.0.is_lying.load(Ordering::Relaxed) {
            return Ok(true);
        }
        let mut kept = self.0.kept.lock().unwrap();
        if let Some(rival) = self.0.rival.lock().unwrap().take() {
            *kept = Some(rival);
        }
        if kept.is_some() {
            return Ok(false);
        }
        *kept = Some(secret.to_vec());
        Ok(true)
    }

    fn remove(&self) -> Result<(), StoreError> {
        if !self.0.is_lying.load(Ordering::Relaxed) {
            *self.0.kept.lock().unwrap() = None;
        }
        Ok(())
    }
}

fn bytes(hex: &str) -> Vec<u8> {
    let digit = |at: usize| u8::from_str_radix(&hex[at..at + 2], 16).unwrap();
    (0..hex.len()).step_by(2).map(digit).collect()
}

fn vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../../starcast-protocol/testdata/v2_wire_vectors.json"
    ))
    .unwrap()
}

fn array(value: &Value) -> [u8; 32] {
    bytes(value.as_str().unwrap()).try_into().unwrap()
}

/// Each payment message of the vectors with its signature, and the domain they were made for.
fn payments() -> (Domain, Vec<(Vec<u8>, String)>) {
    let vectors = vectors();
    let domain = Domain {
        network: array(&vectors["network_id_hex"]),
        channels: array(&vectors["channels_contract_id_32_hex"]),
    };
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let mut found = Vec::new();
    for case in vectors["cases"].as_object().unwrap().values() {
        for (name, message) in case.as_object().unwrap() {
            if name.starts_with("STARCAST_V2_") {
                found.push((bytes(&text(&message["preimage_hex"])), text(&message["signature_hex"])));
            }
        }
    }
    assert_eq!(found.len(), 6);
    (domain, found)
}

/// The same message, for the contract that is in use.
fn ours(message: &[u8]) -> Vec<u8> {
    [&message[..48], &TESTNET.channels, &message[80..]].concat()
}

#[tokio::test]
async fn signs_as_the_vectors_and_the_stellar_sdk_do() {
    let keys = Keys::with(Fake::seeded());
    assert_eq!(keys.public_key().await.unwrap().unwrap(), PUBLIC);
    assert_eq!(vectors()["buyer_signing_key"]["public_key_hex"], PUBLIC);
    let (domain, payments) = payments();
    for (message, signature) in payments {
        assert_eq!(check_message(&message, &domain), Ok(()));
        assert_eq!(keys.sign(message.clone()).await.unwrap(), signature);
        let message = ours(&message);
        let key = Ed25519KeyPair::from_seed_unchecked(&SEED).unwrap();
        assert_eq!(
            keys.sign_message(message.clone()).await.unwrap(),
            hex(key.sign(&message))
        );
    }
    assert_eq!(keys.sign_transaction(bytes(BASE)).await.unwrap(), BASE_SIGNATURE);
}

#[test]
fn signs_for_the_network_and_the_contract_of_the_website() {
    let vectors = vectors();
    assert_eq!(array(&vectors["network_id_hex"]), TESTNET.network);
    let passphrase = vectors["network_passphrase"].as_str().unwrap();
    assert_eq!(digest(&SHA256, passphrase.as_bytes()).as_ref(), TESTNET.network);
    let config = include_str!("../../../../starcast-web/src/lib/config.ts");
    assert!(config.contains(&format!("networkPassphrase: \"{passphrase}\"")));
    let (_, rest) = config.split_once("  channelsContract: \"").unwrap();
    assert_eq!(contract_hash(rest.split_once('"').unwrap().0), TESTNET.channels);
}

/// The hash in a `C...` address, whose letters are those of a secret key.
fn contract_hash(address: &str) -> [u8; 32] {
    let mut bits = Vec::new();
    for letter in address.bytes() {
        let value = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
            .iter()
            .position(|known| *known == letter);
        bits.extend((0..5).rev().map(|bit| value.unwrap() >> bit & 1));
    }
    let raw: Vec<u8> = bits
        .chunks(8)
        .map(|byte| byte.iter().fold(0, |byte, bit| byte << 1 | *bit as u8))
        .collect();
    assert_eq!((address.len(), raw[0]), (56, 2 << 3));
    raw[1..33].try_into().unwrap()
}

#[tokio::test]
async fn refuses_every_other_message() {
    let keys = Keys::with(Fake::seeded());
    let refuses = async |message: Vec<u8>, why: &str| {
        assert_eq!(
            keys.sign_message(message).await,
            Err(KeyError(match why {
                "network" => "This payment is not for Testnet",
                "contract" => "This payment is for another contract",
                _ => "This is not a message that Starcast signs",
            }))
        );
    };
    for (message, _) in payments().1 {
        // The vectors are for a contract of their own.
        refuses(message.clone(), "contract").await;
        let good = ours(&message);
        for at in [16, 47] {
            let mut other = good.clone();
            other[at] ^= 1;
            refuses(other, "network").await;
        }
        for at in [48, 79] {
            let mut other = good.clone();
            other[at] ^= 1;
            refuses(other, "contract").await;
        }
        for at in 0..16 {
            let mut other = good.clone();
            other[at] ^= 1;
            refuses(other, "message").await;
        }
        refuses(good[..good.len() - 1].to_vec(), "message").await;
        refuses([&good[..], &[0]].concat(), "message").await;
        refuses(good[..16].to_vec(), "message").await;
        refuses([&b"STARCAST_V2_REQ1"[..], &good[16..]].concat(), "message").await;
        refuses([&b" "[..], &good].concat(), "message").await;
    }
    // The name of one payment with the length of another.
    let mut mixed = vec![0; 164];
    mixed[..16].copy_from_slice(b"STARCAST_V2_RSV1");
    refuses(mixed, "message").await;
    for len in [0, 15, 16, 47, 49, 80] {
        let mut request = b"STARCAST_V2_REQ1".to_vec();
        request.resize(len, 7);
        refuses(request, "message").await;
    }
    // The hash of a transaction, and a transaction itself.
    refuses(digest(&SHA256, &bytes(BASE)).as_ref().to_vec(), "message").await;
    refuses(bytes(BASE), "message").await;
    refuses(b"Stellar Signed Message:\nhello".to_vec(), "message").await;

    let request = [&b"STARCAST_V2_REQ1"[..], &[7; 32]].concat();
    assert!(keys.sign_message(request).await.is_ok());
}

#[tokio::test]
async fn refuses_every_other_transaction() {
    let keys = Keys::with(Fake::seeded());
    let base = bytes(BASE);
    let refused = async |base: Vec<u8>| keys.sign_transaction(base).await.unwrap_err().0;
    let mainnet = digest(&SHA256, b"Public Global Stellar Network ; September 2015");
    assert_eq!(
        refused([mainnet.as_ref(), &base[32..]].concat()).await,
        "This transaction is not for Testnet"
    );
    for at in [0, 31] {
        let mut other = base.clone();
        other[at] ^= 1;
        assert_eq!(refused(other).await, "This transaction is not for Testnet");
    }
    for len in [0, 31] {
        assert_eq!(
            refused(base[..len].to_vec()).await,
            "This transaction is not for Testnet"
        );
    }
    for len in [32, 35, 36] {
        assert_eq!(refused(base[..len].to_vec()).await, "This is not a transaction");
    }
    // A fee bump, the authorization of a contract call, and types that do not exist.
    for kind in [0u32, 1, 3, 5, 8, 9, 10, 0x0200_0000, 0x0100_0002] {
        let other = [&base[..32], &kind.to_be_bytes(), &base[36..]].concat();
        assert_eq!(refused(other).await, "This is not a transaction", "{kind}");
    }
    let endless = [&base[..36], &vec![0; 132 * 1024 + 1]].concat();
    assert_eq!(refused(endless).await, "This is not a transaction");
    assert!(check_transaction(&base, &TESTNET).is_ok());
    for (message, _) in payments().1 {
        assert_eq!(refused(ours(&message)).await, "This transaction is not for Testnet");
    }
}

#[tokio::test]
async fn makes_a_key_once_and_keeps_it() {
    let store = Fake::default();
    let keys = Keys::with(store.clone());
    assert_eq!(keys.public_key().await, Ok(None));
    assert_eq!(keys.sign_transaction(bytes(BASE)).await, Err(NO_WALLET));
    let made = keys.create().await.unwrap();
    let kept = store.kept();
    assert_eq!(keys.create().await.unwrap(), made);
    assert_eq!(store.kept(), kept);
    // The same after a restart, and different from the next user's.
    let again = Keys::with(store.clone());
    assert_eq!(again.public_key().await.unwrap().unwrap(), made);
    assert_ne!(Keys::with(Fake::default()).create().await.unwrap(), made);
    assert_eq!(keys.secret().await.unwrap()[..], kept.unwrap()[..]);
}

#[tokio::test]
async fn two_calls_at_once_make_one_key() {
    let store = Fake::default();
    *store.0.delay.lock().unwrap() = Duration::from_millis(20);
    let keys = Keys::with(store.clone());
    let (a, b, c, public) = tokio::join!(keys.create(), keys.create(), keys.create(), keys.public_key());
    let a = a.unwrap();
    assert_eq!(
        (b.unwrap(), c.unwrap(), public.unwrap().unwrap()),
        (a.clone(), a.clone(), a.clone())
    );
    assert_eq!(store.0.adds.load(Ordering::Relaxed), 1);

    // Also if the other call comes from elsewhere, right after we have looked.
    let store = Fake::default();
    *store.0.rival.lock().unwrap() = Some(strkey::encode(&Zeroizing::new(SEED)).to_vec());
    assert_eq!(Keys::with(store.clone()).create().await.unwrap(), PUBLIC);
    assert_eq!(store.kept().unwrap()[..], strkey::encode(&Zeroizing::new(SEED))[..]);
}

#[tokio::test]
async fn a_key_that_does_not_open_is_not_taken_for_none() {
    let store = Fake::seeded();
    store.0.is_shut.store(true, Ordering::Relaxed);
    let keys = Keys::with(store.clone());
    assert_eq!(keys.public_key().await, Err(DOES_NOT_OPEN));
    assert_eq!(keys.create().await, Err(DOES_NOT_OPEN));
    assert_eq!(keys.sign_transaction(bytes(BASE)).await, Err(DOES_NOT_OPEN));
    assert_eq!(keys.secret().await.unwrap_err(), DOES_NOT_OPEN);
    assert_eq!(keys.remove().await, Err(DOES_NOT_OPEN));
    assert_eq!(store.0.adds.load(Ordering::Relaxed), 0);
    // The user says yes the next time.
    store.0.is_shut.store(false, Ordering::Relaxed);
    assert_eq!(keys.public_key().await.unwrap().unwrap(), PUBLIC);

    for damaged in [&b""[..], b"not a key", &[0; 56]] {
        let store = Fake::with(damaged);
        let keys = Keys::with(store.clone());
        assert_eq!(keys.public_key().await, Err(IS_DAMAGED));
        assert_eq!(keys.create().await, Err(IS_DAMAGED));
        assert_eq!(store.kept().unwrap(), damaged);
    }
}

#[tokio::test]
async fn trusts_only_what_can_be_read_back() {
    let store = Fake::default();
    store.0.is_lying.store(true, Ordering::Relaxed);
    assert_eq!(Keys::with(store).create().await, Err(NOT_WRITTEN));
    let store = Fake::seeded();
    store.0.is_lying.store(true, Ordering::Relaxed);
    assert_eq!(Keys::with(store).remove().await, Err(NOT_WRITTEN));
}

#[tokio::test]
async fn asks_the_keychain_once_until_the_key_is_closed() {
    let store = Fake::seeded();
    let keys = Keys::with(store.clone());
    let reads = || store.0.reads.load(Ordering::Relaxed);
    for _ in 0..3 {
        keys.sign_transaction(bytes(BASE)).await.unwrap();
    }
    assert_eq!(reads(), 1);
    keys.close().await;
    keys.public_key().await.unwrap();
    assert_eq!(reads(), 2);
    keys.remove().await.unwrap();
    assert_eq!(keys.public_key().await, Ok(None));
    assert_eq!(store.kept(), None);
}

#[tokio::test]
async fn a_user_who_does_not_answer_blocks_nobody_else() {
    let store = Fake::seeded();
    *store.0.delay.lock().unwrap() = Duration::from_millis(300);
    let keys = Keys::with(store);
    let start = Instant::now();
    let mut slowest = Duration::ZERO;
    let ticking = async {
        while start.elapsed() < Duration::from_millis(250) {
            let before = Instant::now();
            tokio::time::sleep(Duration::from_millis(5)).await;
            slowest = slowest.max(before.elapsed());
        }
    };
    let (key, ()) = tokio::join!(keys.public_key(), ticking);
    assert_eq!(key.unwrap().unwrap(), PUBLIC);
    assert!(slowest < Duration::from_millis(100), "{slowest:?}");
}

#[test]
fn says_what_is_at_stake() {
    let text = at_stake(Some("0.15 USDC"), true);
    assert!(text.starts_with("Its balance is 0.15 USDC. Sellers still hold a part of its money"));
    assert!(at_stake(None, false).starts_with("Without its secret key, everything in this wallet is lost for good"));
}
