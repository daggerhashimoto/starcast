//! The Rust half of `compare/run.mjs`: does what each line of its input says and answers with one line.
//! A line is a JSON array of an operation and its arguments, all of them strings.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, clippy::indexing_slicing, clippy::string_slice)]
#![allow(clippy::arithmetic_side_effects)]

use std::collections::VecDeque;
use std::io::{BufRead, Write, stdin, stdout};
use std::sync::Arc;

use starcast_core::buyer_channel::{
    BuyerChannel, BuyerChannelOptions, BuyerRequest, ChannelSeller, ReplyHead, ReplyStep,
};
use starcast_core::bytes::{bytes_to_hex, hex_to_bytes, sha256_hex};
use starcast_core::discovery::{DirectoryRefusal, OfferingFilter, read_offerings};
use starcast_core::e2ee::{
    E2eeContext, E2eeHeader, E2eeKeys, E2eeResponseDecryptor, E2eeResponseEncryptor, E2eeTurn, X25519KeyPair,
    decrypt_error_details, decrypt_infer_request, encrypt_error_details, encrypt_infer_request,
};
use starcast_core::keys::{Ed25519Signer, PublicKey, Random, Signature};
use starcast_core::manifest::{OfferingSpec, SignedOfferingManifest};
use starcast_core::messages::{
    InferRequest, PluginEvent, RequestId, ResponseHasher, SignedRequestAuth, StreamEvent, decode_header_json,
    encode_header_json, pricing_hash,
};
use starcast_core::metering::{
    BillingLimits, Pricing, Usage, limit_usage, nanodollars_to_stroops_ceil, turn_ceiling_nanodollars,
    turn_nanodollars,
};
use starcast_core::net_guard::{classify_host, read_base_url};
use starcast_core::receipt::{SignedReceipt, usage_hash};
use starcast_core::seller_reply::{SellerRefusal, read_ack};
use starcast_core::sse::{JsonStream, format_stream_event};
use starcast_core::tunnel::{DirectoryFrame, NodeFrame};
use starcast_core::validate::{read_decimal, read_finite, read_hex, read_integer, read_string, read_word};
use starcast_core::wire::{
    ReserveAuth, Signed, SpendingAuth, TopUpAuth, WireDomain, WireMessage, compute_channel_id, read_address,
};
use starcast_core::{Error, ErrorKind, Json, JsonObject, Result, Text};
use zeroize::Zeroizing;

fn hex_vec(hex: &str) -> Vec<u8> {
    (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
}

fn h32(hex: &str) -> [u8; 32] {
    hex_to_bytes(hex).unwrap()
}

fn array(items: Vec<Json>) -> Json {
    Json::Array(items)
}

fn hex(bytes: &[u8]) -> Json {
    Json::from(bytes_to_hex(bytes))
}

fn object(members: Vec<(&str, Json)>) -> Json {
    Json::Object(JsonObject::from_pairs(members.into_iter().map(|(k, v)| (Text::from(k), v)).collect()))
}

/// Random bytes that the script brings.
struct Given(VecDeque<u8>);

impl Random for Given {
    fn fill(&mut self, out: &mut [u8]) -> Result<()> {
        for byte in out {
            *byte = self.0.pop_front().expect("the script has too few random bytes");
        }
        Ok(())
    }
}

fn error_json(err: &Error) -> Json {
    let kind = match err.kind() {
        ErrorKind::Manifest(reason) => format!("Manifest{reason:?}"),
        kind => format!("{kind:?}"),
    };
    // Where JavaScript's own parser speaks, the wording is not part of the protocol.
    let message = if err.kind() == ErrorKind::Syntax { "" } else { err.message() };
    array(vec![Json::from(kind), Json::from(message)])
}

fn refusal_json(refusal: &SellerRefusal) -> Json {
    object(vec![
        ("status", Json::from(u32::from(refusal.status))),
        ("code", Json::from(&refusal.code)),
        ("message", Json::from(&refusal.message)),
        ("retryable", Json::from(refusal.retryable)),
        ("details", Json::from(refusal.details.clone())),
    ])
}

struct Args(Vec<Text>);

impl Args {
    fn str(&self, i: usize) -> &str {
        self.0[i].as_str().unwrap()
    }
    fn json(&self, i: usize) -> Result<Json> {
        Json::parse(self.str(i))
    }
    fn num<T: std::str::FromStr>(&self, i: usize) -> T {
        self.str(i).parse().ok().unwrap()
    }
    fn turn(&self, i: usize) -> E2eeTurn {
        let key = |n: usize| Zeroizing::new(h32(self.str(i + n)));
        E2eeTurn {
            keys: E2eeKeys { req_key: key(0), res_key: key(1), hash_key: key(2), err_key: key(3) },
            context: E2eeContext {
                channel_id: h32(self.str(i + 4)),
                request_id: RequestId::new(self.str(i + 5)).unwrap(),
                seller: PublicKey(h32(self.str(i + 6))),
            },
        }
    }
}

fn wire<T: WireMessage>(a: &Args) -> Result<Json> {
    let domain = WireDomain::new(a.str(1), a.str(2))?;
    let signed = Signed::<T>::from_json(&domain, Some(&a.json(3)?))?;
    let preimage = signed.preimage(&domain)?;
    let verified = signed.verify(&PublicKey(h32(a.str(4))), &domain);
    Ok(array(vec![Json::from(signed.to_json(&domain)), hex(&preimage), Json::from(verified)]))
}

fn run(a: &Args) -> Result<Json> {
    Ok(match a.str(0) {
        "parse" => a.json(1)?,
        "resign" => {
            let signer = Ed25519Signer::from_seed(&Zeroizing::new(h32(a.str(2))))?;
            let value = a.json(3)?;
            Json::from(match a.str(1) {
                "manifest" => {
                    let now = number(&value, "issued_at_unix");
                    SignedOfferingManifest::verify(&value, now, false)?.manifest().clone().sign(&signer)?.to_json()
                }
                "receipt" => SignedReceipt::read(Some(&value))?.receipt.sign(&signer)?.to_json(),
                "auth" => SignedRequestAuth::read(&value)?.auth.sign(&signer)?.to_json(),
                "hello" => {
                    let NodeFrame::Hello(hello) = NodeFrame::parse(&value.stringify())? else { panic!("not a hello") };
                    return Json::parse(&NodeFrame::Hello(hello.hello.sign(&signer)?).to_text());
                }
                other => panic!("nothing signs a {other}"),
            })
        }
        "canonical" => Json::from(a.json(1)?.canonical()?),
        "sha256" => Json::from(sha256_hex(&[a.str(1).as_bytes()])),
        "string" => Json::from(read_string(Some(&a.json(1)?), &"x", a.num(2))?),
        "hex" => hex(&read_hex::<32>(Some(&a.json(1)?), &"x")?),
        "decimal" => Json::from(read_decimal(Some(&a.json(1)?), &"x", a.num(2))?.to_string()),
        "integer" => Json::from(read_integer::<u64>(Some(&a.json(1)?), &"x", a.num(2), a.num(3))?),
        "finite" => Json::from(read_finite(Some(&a.json(1)?), &"x", a.num(2))?),
        "header" => decode_header_json(a.str(1), "x")?,
        "to_header" => Json::from(encode_header_json(a.json(1)?)),
        "base_url" => Json::from(read_base_url(a.str(1), &"x", a.str(2) == "true")?),
        "classify" => Json::from(format!("{:?}", classify_host(a.str(1))).to_lowercase()),
        "address" => {
            let address = read_address(Some(&a.json(1)?), &"x")?;
            array(vec![Json::from(address), hex(&address.xdr_hash())])
        }
        "secret" => Ed25519Signer::from_stellar_secret(a.str(1)).map_or(Json::Null, |s| Json::from(s.public_key())),
        "sign" => {
            let signer = Ed25519Signer::from_seed(&Zeroizing::new(h32(a.str(1))))?;
            array(vec![Json::from(signer.public_key()), Json::from(signer.sign(&hex_vec(a.str(2)))?)])
        }
        "verify" => {
            let signature = Signature(hex_to_bytes(a.str(3)).unwrap());
            Json::from(PublicKey(h32(a.str(1))).verify(&hex_vec(a.str(2)), &signature))
        }
        "channel_id" => {
            let seller = read_address(Some(&Json::from(a.str(2))), &"x")?;
            hex(&compute_channel_id(&PublicKey(h32(a.str(1))), &seller, &hex_to_bytes(a.str(3)).unwrap()))
        }
        "reserve" => wire::<ReserveAuth>(a)?,
        "topup" => wire::<TopUpAuth>(a)?,
        "voucher" => wire::<SpendingAuth>(a)?,
        "pricing" => {
            let pricing = Pricing::read(Some(&a.json(1)?), &"pricing_nusd")?;
            array(vec![Json::from(pricing.to_json()), hex(&pricing_hash(&pricing, None)?)])
        }
        "usage" => {
            let usage = Usage::read(Some(&a.json(1)?), &"usage")?;
            array(vec![Json::from(usage.to_json()), hex(&usage_hash(&usage)?)])
        }
        "cost" => {
            let usage = Usage::read(Some(&a.json(1)?), &"usage")?;
            let pricing = Pricing::read(Some(&a.json(2)?), &"pricing_nusd")?;
            let limits = BillingLimits { input_tokens: a.num(3), output_tokens: a.num(4), nusd: a.num(5) };
            let billed = limit_usage(&usage, &pricing, &limits);
            let cost = turn_nanodollars(&usage, &pricing);
            let ceiling = turn_ceiling_nanodollars(a.num(6), a.num(7), &pricing);
            array(vec![
                Json::from(cost.to_string()),
                Json::from(nanodollars_to_stroops_ceil(cost).to_string()),
                Json::from(billed.to_json()),
                Json::from(ceiling.to_string()),
            ])
        }
        "manifest" => {
            Json::from(SignedOfferingManifest::verify(&a.json(1)?, a.num(2), a.str(3) == "true")?.to_json())
        }
        "offering" => Json::from(OfferingSpec::read(Some(&a.json(1)?), &"offering")?.to_json()),
        "offerings" => {
            let found = read_offerings(&a.json(1)?, a.num(2), a.str(3) == "true")?;
            array(found.iter().map(|c| array(vec![Json::from(c.to_json()), Json::from(c.base_url("https://d.example//"))])).collect())
        }
        "filter" => {
            let given = |i: usize| (!a.str(i).is_empty()).then(|| a.str(i).to_owned());
            let filter = OfferingFilter {
                model: given(1),
                tier: given(2).map(|tier| read_word(Some(&Json::from(tier.as_str())), &"tier").unwrap()),
                max_output_nusd: given(3).map(|n| n.parse().unwrap()),
                min_quality: given(4).map(|n| n.parse().unwrap()),
                sort: given(5).map(|sort| read_word(Some(&Json::from(sort.as_str())), &"sort").unwrap()),
                limit: given(6).map(|n| n.parse().unwrap()),
            };
            Json::from(filter.path())
        }
        "directory_refusal" => {
            let refusal = DirectoryRefusal::read(a.num(1), a.json(2).ok().as_ref());
            array(vec![Json::from(&refusal.code), Json::from(&refusal.message)])
        }
        "request" => Json::from(InferRequest::read(&a.json(1)?)?.to_json()),
        "event" => Json::from(StreamEvent::read(&a.json(1)?)?.to_json()),
        "hash" => {
            let key = (!a.str(1).is_empty()).then(|| h32(a.str(1)));
            let mut hasher = ResponseHasher::new(key.as_ref());
            for i in 2..a.0.len() {
                if let PluginEvent::Delta(delta) = PluginEvent::read(&a.json(i)?)? {
                    hasher.add(&delta)?;
                }
            }
            hex(&hasher.digest())
        }
        "auth" => {
            let auth = SignedRequestAuth::read(&a.json(1)?)?;
            let verified = auth.verify(&PublicKey(h32(a.str(2))));
            array(vec![Json::from(auth.to_json()), Json::from(verified)])
        }
        "receipt" => {
            let signed = SignedReceipt::read(Some(&a.json(1)?))?;
            array(vec![Json::from(signed.to_json()), hex(&signed.receipt.hash()?), Json::from(signed.verify())])
        }
        "e2ee_header" => Json::from(E2eeHeader::read(a.str(1))?.to_json()),
        "x25519" => {
            let pair = X25519KeyPair::from_private(&Zeroizing::new(h32(a.str(1))))?;
            let shared = pair.derive_shared_secret(&h32(a.str(2)));
            array(vec![hex(pair.public_key()), shared.map_or_else(|e| error_json(&e), |s| hex(s.as_slice()))])
        }
        "derive" => {
            let request_id = RequestId::new(a.str(5)).unwrap();
            let shared = Zeroizing::new(h32(a.str(1)));
            let keys = E2eeKeys::derive(&shared, &h32(a.str(2)), &h32(a.str(3)), &h32(a.str(4)), &request_id)?;
            array([&keys.req_key, &keys.res_key, &keys.hash_key, &keys.err_key].map(|k| hex(k.as_slice())).to_vec())
        }
        "encrypt_request" => {
            let turn = a.turn(1);
            Json::from(encrypt_infer_request(&turn.keys.req_key, &turn.context, a.str(8))?)
        }
        "decrypt_request" => {
            let turn = a.turn(1);
            Json::from(decrypt_infer_request(&turn.keys.req_key, &turn.context, a.str(8))?)
        }
        "encrypt_events" => {
            let mut encryptor = E2eeResponseEncryptor::new(&a.turn(1))?;
            let events = (8..a.0.len()).map(|i| Ok(encryptor.encrypt(a.json(i)?.as_object().unwrap())?.into()));
            array(events.collect::<Result<_>>()?)
        }
        "decrypt_events" => {
            let mut decryptor = E2eeResponseDecryptor::new(&a.turn(1))?;
            let events = (8..a.0.len()).map(|i| decryptor.decrypt(&a.json(i)?));
            array(events.map(|event| event.unwrap_or_else(|err| error_json(&err))).collect())
        }
        "encrypt_error" => {
            let mut nonce = Given(hex_vec(a.str(9)).into());
            let details = a.json(10)?.as_object().unwrap().clone();
            Json::from(encrypt_error_details(&a.turn(1), a.str(8), details, a.num(11), &mut nonce)?)
        }
        "decrypt_error" => Json::from(decrypt_error_details(&a.turn(1), a.str(8), &a.json(9)?)?),
        "refusal" => {
            let turn = (!a.str(3).is_empty()).then(|| a.turn(3));
            refusal_json(&SellerRefusal::read(a.num(1), &hex_vec(a.str(2)), turn.as_ref())?)
        }
        "stream" => {
            let mut stream = JsonStream::new(a.str(1));
            if a.str(2) == "[DONE]" {
                stream = stream.with_end_marker("[DONE]");
            }
            let mut values = Vec::new();
            for i in 3..=a.0.len() {
                if i == a.0.len() { stream.finish() } else { stream.push(&hex_vec(a.str(i))) }
                loop {
                    match stream.next_value() {
                        Ok(Some(value)) => values.push(value),
                        Ok(None) => break,
                        Err(err) => values.push(error_json(&err)),
                    }
                }
            }
            array(values)
        }
        "format" => Json::from(format_stream_event(a.json(1)?.as_object().unwrap().clone(), a.str(2))),
        "node_frame" => match NodeFrame::parse(a.str(1))? {
            NodeFrame::Hello(hello) => {
                array(vec![Json::from(NodeFrame::Hello(hello.clone()).to_text()), Json::from(hello.verify())])
            }
            frame => array(vec![Json::from(frame.to_text())]),
        },
        "directory_frame" => Json::from(DirectoryFrame::parse(a.str(1))?.to_text()),
        "channel" => channel(&a.json(1)?)?,
        other => panic!("unknown operation {other}"),
    })
}

// ---------------------------------------------------------------------------
// A whole life of a buyer's channel, with the answers of a seller that the script recorded
// ---------------------------------------------------------------------------

fn get<'a>(value: &'a Json, name: &str) -> &'a Json {
    value.as_object().unwrap().get(name).unwrap_or(&Json::Null)
}

fn text<'a>(value: &'a Json, name: &str) -> Option<&'a str> {
    match get(value, name) {
        Json::String(text) => text.as_str(),
        _ => None,
    }
}

fn number(value: &Json, name: &str) -> u64 {
    read_integer(Some(get(value, name)), &name, 0, u64::MAX >> 11).unwrap()
}

enum Stop {
    Error(Error),
    Refusal(Box<SellerRefusal>),
}

impl From<Error> for Stop {
    fn from(err: Error) -> Self {
        Self::Error(err)
    }
}

/// Plays the seller's recorded answers and notes everything that the buyer sends or passes on.
struct Seller {
    answers: VecDeque<Json>,
    trace: Vec<Json>,
}

impl Seller {
    fn send(&mut self, op: &str, headers: &[(&'static str, String)], body: &str) -> Json {
        let headers = headers.iter().map(|(name, value)| (*name, Json::from(value.as_str()))).collect();
        self.trace.push(object(vec![("op", Json::from(op)), ("headers", object(headers)), ("body", Json::from(body))]));
        self.answers.pop_front().expect("the recording has too few answers")
    }

    fn ack(&mut self, op: &str, headers: &[(&'static str, String)], body: &str, turn: Option<&E2eeTurn>) -> std::result::Result<(), Stop> {
        let answer = self.send(op, headers, body);
        let bytes: Vec<u8> = chunks(&answer).concat();
        let status = number(&answer, "status") as u16;
        if status != 200 {
            return Err(Stop::Refusal(Box::new(SellerRefusal::read(status, &bytes, turn)?)));
        }
        read_ack(&bytes)?;
        Ok(())
    }

    fn pay(&mut self, channel: &BuyerChannel) -> std::result::Result<(), Stop> {
        match channel.voucher_body() {
            Some(body) => self.ack("voucher", &[], &body, None),
            None => Ok(()),
        }
    }

    fn infer(&mut self, channel: &mut BuyerChannel, step: &Json) -> std::result::Result<(), Stop> {
        let request = InferRequest::read(get(step, "request"))?;
        let pricing = Pricing::read(Some(get(step, "pricing")), &"pricing")?;
        let key = text(step, "key").map(h32);
        let now = number(step, "now");
        let mut is_retry = false;
        loop {
            let prepared = channel.prepare_infer(&request, &pricing, key.as_ref(), now)?;
            let answer = self.send("infer", &prepared.headers, &prepared.body);
            let status = number(&answer, "status") as u16;
            if status == 200 {
                return self.follow(channel, prepared, &answer);
            }
            let refusal = SellerRefusal::read(status, &chunks(&answer).concat(), prepared.e2ee())?;
            if is_retry || !channel.settle_refusal(&refusal)? {
                return Err(Stop::Refusal(Box::new(refusal)));
            }
            self.pay(channel)?;
            is_retry = true;
        }
    }

    fn follow(&mut self, channel: &mut BuyerChannel, request: BuyerRequest, answer: &Json) -> std::result::Result<(), Stop> {
        let head = ReplyHead { content_type: text(answer, "content_type"), e2ee: text(answer, "e2ee") };
        let mut reply = channel.begin_reply(request, head)?;
        let mut chunks = chunks(answer).into_iter();
        loop {
            match reply.next_step(channel)? {
                ReplyStep::Event(event) => self.trace.push(Json::from(event.to_json())),
                ReplyStep::Receipt { receipt, voucher } => {
                    if let Some(body) = voucher {
                        self.ack("voucher", &[], &body, None)?;
                    }
                    self.trace.push(Json::from(StreamEvent::Receipt(receipt).to_json()));
                }
                ReplyStep::NeedMore => match chunks.next() {
                    Some(chunk) => reply.push(&chunk),
                    None => reply.end(),
                },
                ReplyStep::Ended => return Ok(()),
            }
        }
    }
}

fn chunks(answer: &Json) -> Vec<Vec<u8>> {
    let Json::Array(chunks) = get(answer, "chunks") else { panic!("an answer needs chunks") };
    chunks.iter().map(|chunk| hex_vec(&chunk.stringify().replace('"', ""))).collect()
}

fn channel(script: &Json) -> Result<Json> {
    let options = get(script, "options");
    let address = |name: &str| read_address(Some(get(options, name)), &name);
    let mut channel = BuyerChannel::with_random(
        BuyerChannelOptions {
            signer: Arc::new(Ed25519Signer::from_seed(&Zeroizing::new(h32(text(options, "seed").unwrap())))?),
            buyer: address("buyer")?,
            seller: ChannelSeller {
                address: address("seller")?,
                public_key: PublicKey(h32(text(options, "seller_pk").unwrap())),
                encryption_x25519_pk: text(options, "encryption_pk").map(h32),
            },
            domain: WireDomain::new(text(options, "passphrase").unwrap(), text(options, "contract").unwrap())?,
            max_amount_stroops: text(options, "max_amount").unwrap().parse().unwrap(),
            deadline_ledger: 1_060,
            session_ttl_ledgers: 17_280,
            reserve_nonce: 9_007_199_254_740_993,
        },
        Box::new(Given(hex_vec(text(script, "random").unwrap()).into())),
    )?;
    let Json::Array(steps) = get(script, "steps") else { panic!("a script needs steps") };
    let mut results = Vec::new();
    for step in steps {
        let Json::Array(answers) = get(step, "answers") else { panic!("a step needs answers") };
        let mut seller = Seller { answers: answers.clone().into(), trace: Vec::new() };
        let result = match text(step, "do").unwrap() {
            "infer" => seller.infer(&mut channel, step),
            "accept" => {
                let hash = text(step, "response_hash").map(h32);
                SignedReceipt::read(Some(get(step, "receipt")))
                    .and_then(|receipt| channel.accept_receipt(&receipt, hash.as_ref()))
                    .map(|_| ())
                    .map_err(Stop::from)
            }
            "pay" => seller.pay(&channel),
            "top_up" => {
                let amount = text(step, "amount").unwrap().parse().unwrap();
                let top_up = channel.sign_top_up(amount, number(step, "deadline") as u32)?;
                let taken = seller.ack("voucher", &[], &top_up.body, None);
                if taken.is_ok() {
                    channel.confirm_top_up(&top_up);
                }
                taken
            }
            "close" => {
                let key = text(step, "key").map(h32);
                channel.prepare_close(key.as_ref(), number(step, "now")).map_err(Stop::from).and_then(|request| {
                    seller.ack("close", &request.headers, &request.body, request.e2ee())
                })
            }
            other => panic!("unknown step {other}"),
        };
        let outcome = match result {
            Ok(()) => Json::Null,
            Err(Stop::Error(err)) => error_json(&err),
            Err(Stop::Refusal(refusal)) => refusal_json(&refusal),
        };
        let voucher = channel.voucher().map(|voucher| hex(&voucher.signature().0));
        results.push(object(vec![
            ("trace", array(seller.trace)),
            ("outcome", outcome),
            ("cumulative_nusd", Json::from(channel.cumulative_nusd().to_string())),
            ("reserved", Json::from(channel.reserved_stroops().to_string())),
            ("voucher", voucher.unwrap_or(Json::Null)),
        ]));
    }
    Ok(array(results))
}

fn main() {
    let mut out = stdout().lock();
    for line in stdin().lock().lines() {
        let Json::Array(args) = Json::parse(&line.unwrap()).unwrap() else { panic!("each line is an array") };
        let args = args.into_iter().map(|arg| match arg {
            Json::String(text) => text,
            other => panic!("not a string: {other:?}"),
        });
        let answer = match run(&Args(args.collect())) {
            Ok(value) => object(vec![("ok", value)]),
            Err(err) => object(vec![("err", error_json(&err))]),
        };
        writeln!(out, "{}", answer.stringify()).unwrap();
    }
}
