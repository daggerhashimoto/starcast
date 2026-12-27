//! Frames of the seller's outbound WebSocket to a directory (`/v1/tunnel`), one JSON object each.
//!
//! ```text
//! directory -> node   challenge, welcome, request, cancel
//! node -> directory   hello, response_head, response_chunk, response_end, response_error
//! ```
//!
//! The directory opens with `challenge`. The node answers with a signed `hello` within 10 seconds, and
//! requests may flow once `welcome` arrives. Many requests share the socket, told apart by `id`.

use std::fmt::Display;

use crate::bytes::{bytes_to_hex, sha256};
use crate::error::{Error, Result};
use crate::json::{Json, JsonObject, MAX_SAFE_INTEGER};
use crate::keys::{Ed25519Signer, PublicKey, Signature};
use crate::messages::SellerOp;
use crate::text::Text;
use crate::validate::{read_hex, read_integer, read_record, read_string, read_text, read_word};

pub const TUNNEL_TAG: &str = "STARCAST_V2_TUN1";
pub const TUNNEL_PATH: &str = "/v1/tunnel";

/// Largest frames. A WebSocket closes on a larger one, which would cut off every other request in the
/// tunnel, so the sender must check. JSON can make a body of control characters six times longer.
pub const MAX_DIRECTORY_FRAME_BYTES: usize = 40 * 1024 * 1024;
pub const MAX_NODE_FRAME_BYTES: usize = 9 * 1024 * 1024;

/// Close codes. After `CLOSE_REPLACED` or `CLOSE_UNAUTHORIZED` a node must not reconnect by itself.
pub const CLOSE_UNAUTHORIZED: u16 = 4401;
pub const CLOSE_REPLACED: u16 = 4409;
pub const CLOSE_PROTOCOL_ERROR: u16 = 4400;

/// Header names in lowercase, each once.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Headers(JsonObject);

impl Headers {
    /// Of two headers with one name, the later one counts.
    pub fn new(headers: impl IntoIterator<Item = (Text, Text)>) -> Self {
        let pairs = headers.into_iter().map(|(name, value)| (name.to_lowercase(), Json::from(value)));
        Self(JsonObject::from_pairs(pairs.collect()))
    }

    pub fn get(&self, name: &str) -> Option<&Text> {
        match self.0.get(name) {
            Some(Json::String(value)) => Some(value),
            _ => None,
        }
    }

    fn read(value: Option<&Json>, label: &str) -> Result<Self> {
        let raw = read_record(value, &label)?;
        let read = |(name, value): (&Text, &Json)| {
            Ok((name.clone(), read_text(Some(value), &format_args!("{label}.{name}"))?.clone()))
        };
        Ok(Self::new(raw.iter().map(read).collect::<Result<Vec<_>>>()?))
    }
}

/// Signature: Ed25519 over `"STARCAST_V2_TUN1" || SHA-256(canonical JSON of the hello without "sig")`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hello {
    pub seller: PublicKey,
    /// The nonce of this socket's challenge.
    pub nonce: [u8; 32],
    /// Host and port the node dialled. The directory refuses any other name, so a hostile directory
    /// cannot pass a node's hello on to a real one.
    pub audience: Text,
    pub issued_at_unix: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedHello {
    pub hello: Hello,
    pub signature: Signature,
}

#[derive(Clone, Debug, PartialEq)]
pub enum DirectoryFrame {
    Challenge { nonce: [u8; 32] },
    Welcome { tunnel_id: Text, max_streams: u64, ping_interval_ms: u64 },
    Request { id: u64, op: SellerOp, headers: Headers, body: Text },
    Cancel { id: u64 },
}

#[derive(Clone, Debug, PartialEq)]
pub enum NodeFrame {
    Hello(SignedHello),
    ResponseHead { id: u64, status: u16, headers: Headers },
    ResponseChunk { id: u64, data: Text },
    ResponseEnd { id: u64 },
    /// The node could not finish a response it had started.
    ResponseError { id: u64, message: Text },
}

impl Hello {
    fn to_json(&self) -> JsonObject {
        frame("hello")
            .with("seller_ed25519_pk", self.seller)
            .with("nonce", bytes_to_hex(&self.nonce))
            .with("audience", &self.audience)
            .with("issued_at_unix", self.issued_at_unix)
    }

    fn signing_bytes(&self) -> Result<Vec<u8>> {
        let canonical = Json::from(self.to_json()).canonical()?;
        Ok([TUNNEL_TAG.as_bytes(), &sha256(&[canonical.as_bytes()])].concat())
    }

    pub fn sign(self, signer: &Ed25519Signer) -> Result<SignedHello> {
        let signature = signer.sign(&self.signing_bytes()?)?;
        Ok(SignedHello { hello: self, signature })
    }
}

impl SignedHello {
    pub fn verify(&self) -> bool {
        self.hello.signing_bytes().is_ok_and(|bytes| self.hello.seller.verify(&bytes, &self.signature))
    }
}

fn frame(kind: &str) -> JsonObject {
    JsonObject::new().with("type", kind)
}

fn parse_frame(text: &str) -> Result<JsonObject> {
    let parsed = Json::parse(text).map_err(|_| Error::validation("A tunnel frame must be JSON"))?;
    read_record(Some(&parsed), &"frame").cloned()
}

fn kind_of(raw: &JsonObject) -> &str {
    match raw.get("type") {
        Some(Json::String(kind)) => kind.as_str().unwrap_or_default(),
        _ => "",
    }
}

fn read_count(raw: &JsonObject, name: &str, label: &dyn Display, min: u64) -> Result<u64> {
    read_integer(raw.get(name), label, min, MAX_SAFE_INTEGER)
}

fn read_id(raw: &JsonObject) -> Result<u64> {
    read_count(raw, "id", &"frame.id", 1)
}

impl NodeFrame {
    pub fn parse(text: &str) -> Result<Self> {
        let raw = &parse_frame(text)?;
        match kind_of(raw) {
            "hello" => Ok(Self::Hello(SignedHello {
                hello: Hello {
                    seller: PublicKey(read_hex(raw.get("seller_ed25519_pk"), &"hello.seller_ed25519_pk")?),
                    nonce: read_hex(raw.get("nonce"), &"hello.nonce")?,
                    audience: read_string(raw.get("audience"), &"hello.audience", 256)?.clone(),
                    issued_at_unix: read_count(raw, "issued_at_unix", &"hello.issued_at_unix", 0)?,
                },
                signature: Signature(read_hex(raw.get("sig"), &"hello.sig")?),
            })),
            "response_head" => Ok(Self::ResponseHead {
                id: read_id(raw)?,
                status: read_integer(raw.get("status"), &"response_head.status", 200, 599)?,
                headers: Headers::read(raw.get("headers"), "response_head.headers")?,
            }),
            "response_chunk" => Ok(Self::ResponseChunk {
                id: read_id(raw)?,
                data: read_text(raw.get("data"), &"response_chunk.data")?.clone(),
            }),
            "response_end" => Ok(Self::ResponseEnd { id: read_id(raw)? }),
            "response_error" => Ok(Self::ResponseError {
                id: read_id(raw)?,
                message: read_text(raw.get("message"), &"response_error.message")?.clone(),
            }),
            _ => Err(Error::validation("Unknown tunnel frame from the node")),
        }
    }

    /// The text to send. It may be above `MAX_NODE_FRAME_BYTES`, which the sender must check.
    pub fn to_text(&self) -> String {
        let json = match self {
            Self::Hello(signed) => signed.hello.to_json().with("sig", signed.signature),
            Self::ResponseHead { id, status, headers } => frame("response_head")
                .with("id", *id)
                .with("status", u32::from(*status))
                .with("headers", headers.0.clone()),
            Self::ResponseChunk { id, data } => frame("response_chunk").with("id", *id).with("data", data),
            Self::ResponseEnd { id } => frame("response_end").with("id", *id),
            Self::ResponseError { id, message } => {
                frame("response_error").with("id", *id).with("message", message)
            }
        };
        Json::from(json).stringify()
    }
}

impl DirectoryFrame {
    pub fn parse(text: &str) -> Result<Self> {
        let raw = &parse_frame(text)?;
        match kind_of(raw) {
            "challenge" => Ok(Self::Challenge { nonce: read_hex(raw.get("nonce"), &"challenge.nonce")? }),
            "welcome" => Ok(Self::Welcome {
                tunnel_id: read_string(raw.get("tunnel_id"), &"welcome.tunnel_id", 256)?.clone(),
                max_streams: read_count(raw, "max_streams", &"welcome.max_streams", 1)?,
                ping_interval_ms: read_count(raw, "ping_interval_ms", &"welcome.ping_interval_ms", 1)?,
            }),
            "request" => Ok(Self::Request {
                id: read_id(raw)?,
                op: read_word(raw.get("op"), &"request.op")?,
                headers: Headers::read(raw.get("headers"), "request.headers")?,
                body: read_text(raw.get("body"), &"request.body")?.clone(),
            }),
            "cancel" => Ok(Self::Cancel { id: read_id(raw)? }),
            _ => Err(Error::validation("Unknown tunnel frame from the directory")),
        }
    }

    pub fn to_text(&self) -> String {
        let json = match self {
            Self::Challenge { nonce } => frame("challenge").with("nonce", bytes_to_hex(nonce)),
            Self::Welcome { tunnel_id, max_streams, ping_interval_ms } => frame("welcome")
                .with("tunnel_id", tunnel_id)
                .with("max_streams", *max_streams)
                .with("ping_interval_ms", *ping_interval_ms),
            Self::Request { id, op, headers, body } => frame("request")
                .with("id", *id)
                .with("op", *op)
                .with("headers", headers.0.clone())
                .with("body", body),
            Self::Cancel { id } => frame("cancel").with("id", *id),
        };
        Json::from(json).stringify()
    }
}
