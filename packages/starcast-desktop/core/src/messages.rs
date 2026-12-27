//! What buyers and sellers say to each other: one inference request, its event stream, and the payment
//! headers. The same three operations (`infer`, `voucher`, `close`) run over a direct connection and
//! through a directory tunnel.

use std::fmt::{self, Display};

use aws_lc_rs::digest::{Context, SHA256};
use aws_lc_rs::hmac;

use crate::bytes::{
    bytes_to_hex, digest_bytes, from_base64url_loose, sha256, to_base64url,
};
use crate::error::{Error, Result};
use crate::json::{Json, JsonObject, MAX_SAFE_INTEGER, or_null};
use crate::keys::{Ed25519Signer, PublicKey, Random, Signature};
use crate::metering::{Pricing, Usage};
use crate::receipt::SignedReceipt;
use crate::text::Text;
use crate::validate::{
    optional, read_boolean, read_finite, read_hex, read_integer, read_list, read_record, read_string, read_text,
    read_word, words,
};

words!(SellerOp { Infer = "infer", Voucher = "voucher", Close = "close" });

/// Largest request body that a seller or a directory reads.
pub const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Inference request
// ---------------------------------------------------------------------------

/// 8 to 64 letters, digits, "-" or "_". Unique per channel: a repeated ID is refused, so a request
/// cannot be replayed.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct RequestId(String);

fn is_name(text: &str) -> bool {
    text.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

impl RequestId {
    pub fn new(id: &str) -> Option<Self> {
        ((8..=64).contains(&id.len()) && is_name(id)).then(|| Self(id.to_owned()))
    }

    pub fn random(random: &mut dyn Random) -> Result<Self> {
        let mut bytes = [0; 12];
        random.fill(&mut bytes)?;
        Ok(Self(bytes_to_hex(&bytes)))
    }

    pub fn read(value: Option<&Json>, label: &dyn Display) -> Result<Self> {
        let id = match value {
            Some(Json::String(text)) => text.as_str().and_then(Self::new),
            _ => None,
        };
        id.ok_or_else(|| Error::validation(format!("{label} must be 8 to 64 letters, digits, \"-\" or \"_\"")))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Display for RequestId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<&RequestId> for Json {
    fn from(id: &RequestId) -> Self {
        Self::from(id.as_str())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum ContentBlock {
    Text { text: Text, cache_breakpoint: bool },
    /// Base64 only. A URL would make the seller's server fetch an address the buyer picked.
    Image { media_type: String, data: String, cache_breakpoint: bool },
    Reasoning { text: Text, signature: Option<Text> },
    /// `arguments` is JSON text.
    ToolCall { id: Text, name: String, arguments: Text, cache_breakpoint: bool },
    ToolResult { tool_call_id: Text, content: Text, is_error: Option<bool>, cache_breakpoint: bool },
}

words!(Role { System = "system", User = "user", Assistant = "assistant", Tool = "tool" });

#[derive(Clone, Debug, PartialEq)]
pub struct Message {
    pub role: Role,
    pub content: Vec<ContentBlock>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ToolSpec {
    pub name: String,
    pub description: Option<Text>,
    /// JSON Schema of the arguments.
    pub parameters: JsonObject,
    pub strict: Option<bool>,
    pub cache_breakpoint: bool,
}

words!(ToolChoiceMode { Auto = "auto", None = "none", Required = "required" });

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ToolChoice {
    Mode(ToolChoiceMode),
    /// This tool and no other.
    Name(String),
}

words!(ResponseFormatType { Text = "text", JsonObject = "json_object", JsonSchema = "json_schema" });

#[derive(Clone, Debug, PartialEq)]
pub enum ResponseFormat {
    Text,
    JsonObject,
    JsonSchema { name: String, schema: JsonObject, strict: Option<bool> },
}

words!(ReasoningEffort { Low = "low", Medium = "medium", High = "high", Max = "max" });

#[derive(Clone, Debug, PartialEq)]
pub struct InferRequest {
    pub request_id: RequestId,
    pub service_id: Text,
    pub messages: Vec<Message>,
    pub max_output_tokens: u32,
    pub tools: Option<Vec<ToolSpec>>,
    pub tool_choice: Option<ToolChoice>,
    pub parallel_tool_calls: Option<bool>,
    pub response_format: Option<ResponseFormat>,
    pub reasoning_effort: Option<ReasoningEffort>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub seed: Option<u64>,
    pub stop: Option<Vec<Text>>,
}

fn read_tool_name(value: Option<&Json>, label: &dyn Display) -> Result<String> {
    let name = match value {
        Some(Json::String(text)) => text.as_str().filter(|n| (1..=128).contains(&n.len()) && is_name(n)),
        _ => None,
    };
    name.map(str::to_owned)
        .ok_or_else(|| Error::validation(format!("{label} must be 1 to 128 letters, digits, \"-\" or \"_\"")))
}

fn is_image_type(media_type: &str) -> bool {
    let is_allowed = |b: u8| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'+' | b'-');
    media_type.strip_prefix("image/").is_some_and(|name| !name.is_empty() && name.bytes().all(is_allowed))
}

fn looks_like_base64(data: &str) -> bool {
    let body = data.strip_suffix('=').unwrap_or(data);
    let body = body.strip_suffix('=').unwrap_or(body);
    !body.is_empty() && body.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
}

fn is_true(value: Option<&Json>) -> bool {
    value == Some(&Json::Bool(true))
}

/// `true`, or nothing at all.
fn true_or_left_out(value: bool) -> Option<bool> {
    value.then_some(true)
}

impl ContentBlock {
    fn read(value: Option<&Json>, label: &dyn Display) -> Result<Self> {
        let raw = read_record(value, label)?;
        let cache_breakpoint = is_true(raw.get("cache_breakpoint"));
        let text = |name: &str| read_text(raw.get(name), &format_args!("{label}.{name}")).cloned();
        let id = |name: &str| read_string(raw.get(name), &format_args!("{label}.{name}"), 256).cloned();
        let kind = match raw.get("type") {
            Some(Json::String(kind)) => kind.as_str(),
            _ => None,
        };
        match kind {
            Some("text") => Ok(Self::Text { text: text("text")?, cache_breakpoint }),
            Some("image") => {
                let media_type = read_string(raw.get("media_type"), &format_args!("{label}.media_type"), 64)?;
                let media_type = media_type.as_str().filter(|media_type| is_image_type(media_type));
                let media_type = media_type
                    .ok_or_else(|| Error::validation(format!("{label}.media_type must be an image type")))?;
                let data = read_string(raw.get("data"), &format_args!("{label}.data"), MAX_BODY_BYTES)?;
                let data = data.as_str().filter(|data| looks_like_base64(data));
                let data = data.ok_or_else(|| Error::validation(format!("{label}.data must be base64")))?;
                Ok(Self::Image { media_type: media_type.to_owned(), data: data.to_owned(), cache_breakpoint })
            }
            Some("reasoning") => {
                let signature = optional(raw.get("signature"), |_| text("signature"))?;
                Ok(Self::Reasoning { text: text("text")?, signature })
            }
            Some("tool_call") => Ok(Self::ToolCall {
                id: id("id")?,
                name: read_tool_name(raw.get("name"), &format_args!("{label}.name"))?,
                arguments: text("arguments")?,
                cache_breakpoint,
            }),
            Some("tool_result") => {
                let is_error = optional(raw.get("is_error"), |value| {
                    read_boolean(value, &format_args!("{label}.is_error"))
                })?;
                Ok(Self::ToolResult {
                    tool_call_id: id("tool_call_id")?,
                    content: text("content")?,
                    is_error,
                    cache_breakpoint,
                })
            }
            _ => Err(Error::validation(format!("{label}.type is not a known content type"))),
        }
    }

    fn to_json(&self) -> JsonObject {
        let json = JsonObject::new();
        match self {
            Self::Text { text, cache_breakpoint } => json
                .with("type", "text")
                .with("text", text)
                .with_some("cache_breakpoint", true_or_left_out(*cache_breakpoint)),
            Self::Image { media_type, data, cache_breakpoint } => json
                .with("type", "image")
                .with("media_type", media_type.as_str())
                .with("data", data.as_str())
                .with_some("cache_breakpoint", true_or_left_out(*cache_breakpoint)),
            Self::Reasoning { text, signature } => {
                json.with("type", "reasoning").with("text", text).with_some("signature", signature.as_ref())
            }
            Self::ToolCall { id, name, arguments, cache_breakpoint } => json
                .with("type", "tool_call")
                .with("id", id)
                .with("name", name.as_str())
                .with("arguments", arguments)
                .with_some("cache_breakpoint", true_or_left_out(*cache_breakpoint)),
            Self::ToolResult { tool_call_id, content, is_error, cache_breakpoint } => json
                .with("type", "tool_result")
                .with("tool_call_id", tool_call_id)
                .with("content", content)
                .with_some("is_error", *is_error)
                .with_some("cache_breakpoint", true_or_left_out(*cache_breakpoint)),
        }
    }
}

impl Message {
    fn read(value: Option<&Json>, label: &dyn Display) -> Result<Self> {
        let raw = read_record(value, label)?;
        Ok(Self {
            role: read_word(raw.get("role"), &format_args!("{label}.role"))?,
            content: read_list(
                raw.get("content"),
                &format_args!("{label}.content"),
                10_000,
                ContentBlock::read,
            )?,
        })
    }

    fn to_json(&self) -> JsonObject {
        let content: Vec<_> = self.content.iter().map(ContentBlock::to_json).collect();
        JsonObject::new().with("role", self.role).with("content", content)
    }
}

impl ToolSpec {
    fn read(value: Option<&Json>, label: &dyn Display) -> Result<Self> {
        let raw = read_record(value, label)?;
        let description = optional(raw.get("description"), |value| {
            read_text(value, &format_args!("{label}.description")).cloned()
        })?;
        let strict = optional(raw.get("strict"), |value| read_boolean(value, &format_args!("{label}.strict")))?;
        Ok(Self {
            name: read_tool_name(raw.get("name"), &format_args!("{label}.name"))?,
            description,
            parameters: read_record(raw.get("parameters"), &format_args!("{label}.parameters"))?.clone(),
            strict,
            cache_breakpoint: is_true(raw.get("cache_breakpoint")),
        })
    }

    fn to_json(&self) -> JsonObject {
        JsonObject::new()
            .with("name", self.name.as_str())
            .with_some("description", self.description.as_ref())
            .with("parameters", self.parameters.clone())
            .with_some("strict", self.strict)
            .with_some("cache_breakpoint", true_or_left_out(self.cache_breakpoint))
    }
}

impl ToolChoice {
    fn read(value: Option<&Json>) -> Result<Self> {
        if let Some(Json::String(_)) = value {
            return read_word(value, &"tool_choice").map(Self::Mode);
        }
        let raw = read_record(value, &"tool_choice")?;
        read_tool_name(raw.get("name"), &"tool_choice.name").map(Self::Name)
    }

    fn to_json(&self) -> Json {
        match self {
            Self::Mode(mode) => Json::from(*mode),
            Self::Name(name) => Json::from(JsonObject::new().with("name", name.as_str())),
        }
    }
}

impl ResponseFormat {
    fn read(value: Option<&Json>) -> Result<Self> {
        let raw = read_record(value, &"response_format")?;
        match read_word(raw.get("type"), &"response_format.type")? {
            ResponseFormatType::Text => Ok(Self::Text),
            ResponseFormatType::JsonObject => Ok(Self::JsonObject),
            ResponseFormatType::JsonSchema => {
                let strict =
                    optional(raw.get("strict"), |value| read_boolean(value, &"response_format.strict"))?;
                Ok(Self::JsonSchema {
                    name: read_tool_name(raw.get("name"), &"response_format.name")?,
                    schema: read_record(raw.get("schema"), &"response_format.schema")?.clone(),
                    strict,
                })
            }
        }
    }

    fn to_json(&self) -> JsonObject {
        let of = |kind: ResponseFormatType| JsonObject::new().with("type", kind);
        match self {
            Self::Text => of(ResponseFormatType::Text),
            Self::JsonObject => of(ResponseFormatType::JsonObject),
            Self::JsonSchema { name, schema, strict } => of(ResponseFormatType::JsonSchema)
                .with("name", name.as_str())
                .with("schema", schema.clone())
                .with_some("strict", *strict),
        }
    }
}

impl InferRequest {
    pub fn read(value: &Json) -> Result<Self> {
        let raw = read_record(Some(value), &"request")?;
        let messages = read_list(raw.get("messages"), &"messages", 10_000, Message::read)?;
        if messages.is_empty() {
            return Err(Error::validation("messages must not be empty"));
        }
        Ok(Self {
            request_id: RequestId::read(raw.get("request_id"), &"request_id")?,
            service_id: read_string(raw.get("service_id"), &"service_id", 128)?.clone(),
            messages,
            max_output_tokens: read_integer(raw.get("max_output_tokens"), &"max_output_tokens", 1, 10_000_000)?,
            tools: optional(raw.get("tools"), |v| read_list(v, &"tools", 1_024, ToolSpec::read))?,
            tool_choice: optional(raw.get("tool_choice"), ToolChoice::read)?,
            parallel_tool_calls: optional(raw.get("parallel_tool_calls"), |v| {
                read_boolean(v, &"parallel_tool_calls")
            })?,
            response_format: optional(raw.get("response_format"), ResponseFormat::read)?,
            reasoning_effort: optional(raw.get("reasoning_effort"), |v| read_word(v, &"reasoning_effort"))?,
            temperature: optional(raw.get("temperature"), |v| read_finite(v, &"temperature", 2))?,
            top_p: optional(raw.get("top_p"), |v| read_finite(v, &"top_p", 1))?,
            seed: optional(raw.get("seed"), |v| read_integer(v, &"seed", 0, MAX_SAFE_INTEGER))?,
            stop: optional(raw.get("stop"), |v| {
                read_list(v, &"stop", 16, |entry, label| read_string(entry, label, 256).cloned())
            })?,
        })
    }

    pub fn to_json(&self) -> JsonObject {
        let messages: Vec<_> = self.messages.iter().map(Message::to_json).collect();
        let tools = self.tools.as_ref().map(|tools| tools.iter().map(ToolSpec::to_json).collect::<Vec<_>>());
        JsonObject::new()
            .with("request_id", &self.request_id)
            .with("service_id", &self.service_id)
            .with("messages", messages)
            .with("max_output_tokens", self.max_output_tokens)
            .with_some("tools", tools)
            .with_some("tool_choice", self.tool_choice.as_ref().map(ToolChoice::to_json))
            .with_some("parallel_tool_calls", self.parallel_tool_calls)
            .with_some("response_format", self.response_format.as_ref().map(ResponseFormat::to_json))
            .with_some("reasoning_effort", self.reasoning_effort)
            .with_some("temperature", self.temperature)
            .with_some("top_p", self.top_p)
            .with_some("seed", self.seed)
            .with_some("stop", self.stop.clone())
    }

    /// The body to send, before any encryption.
    pub fn to_body(&self) -> String {
        Json::from(self.to_json()).stringify()
    }
}

// ---------------------------------------------------------------------------
// Event stream
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ToolCallDelta {
    pub index: u32,
    /// `id` and `name` come with the first piece of each call.
    pub id: Option<Text>,
    pub name: Option<Text>,
    pub arguments: Option<Text>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Delta {
    Text(Text),
    Reasoning(Text),
    ReasoningSignature(Text),
    ToolCall(ToolCallDelta),
}

words!(FinishReason {
    Stop = "stop",
    Length = "length",
    ToolCalls = "tool_calls",
    ContentFilter = "content_filter",
    Cancelled = "cancelled",
    Error = "error",
});

/// What a model yields: any deltas and usage counts, then one `Done`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PluginEvent {
    Delta(Delta),
    /// Counts so far. They only grow, and the last one before `Done` is the final count.
    Usage(Usage),
    Done { finish_reason: FinishReason, enclave_sig: Option<Text> },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamError {
    pub code: Text,
    pub message: Text,
    pub retryable: bool,
}

/// What a buyer receives: the model's events, then `Receipt`. An `Error` may replace `Done`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StreamEvent {
    Plugin(PluginEvent),
    Receipt(Box<SignedReceipt>),
    Error(StreamError),
}

impl Delta {
    fn read(raw: &JsonObject) -> Result<Self> {
        if let text @ Some(_) = raw.get("text") {
            return Ok(Self::Text(read_text(text, &"delta.text")?.clone()));
        }
        if let text @ Some(_) = raw.get("reasoning") {
            return Ok(Self::Reasoning(read_text(text, &"delta.reasoning")?.clone()));
        }
        if let text @ Some(_) = raw.get("reasoning_signature") {
            return Ok(Self::ReasoningSignature(read_text(text, &"delta.reasoning_signature")?.clone()));
        }
        let call = read_record(raw.get("tool_call"), &"delta.tool_call")?;
        let id = optional(call.get("id"), |v| read_string(v, &"delta.tool_call.id", 256).cloned())?;
        let name = optional(call.get("name"), |v| read_string(v, &"delta.tool_call.name", 256).cloned())?;
        let arguments =
            optional(call.get("arguments"), |v| read_text(v, &"delta.tool_call.arguments").cloned())?;
        let index = read_integer(call.get("index"), &"delta.tool_call.index", 0, 10_000)?;
        Ok(Self::ToolCall(ToolCallDelta { index, id, name, arguments }))
    }

    pub fn to_json(&self) -> JsonObject {
        let json = JsonObject::new().with("type", "delta");
        match self {
            Self::Text(text) => json.with("text", text),
            Self::Reasoning(text) => json.with("reasoning", text),
            Self::ReasoningSignature(text) => json.with("reasoning_signature", text),
            Self::ToolCall(call) => {
                let call = JsonObject::new()
                    .with("index", call.index)
                    .with_some("id", call.id.as_ref())
                    .with_some("name", call.name.as_ref())
                    .with_some("arguments", call.arguments.as_ref());
                json.with("tool_call", call)
            }
        }
    }
}

impl PluginEvent {
    pub fn read(value: &Json) -> Result<Self> {
        let raw = read_record(Some(value), &"event")?;
        let kind = match raw.get("type") {
            Some(Json::String(kind)) => kind.as_str(),
            _ => None,
        };
        match kind {
            Some("delta") => Delta::read(raw).map(Self::Delta),
            Some("usage") => Usage::read(Some(value), &"usage").map(Self::Usage),
            Some("done") => {
                let enclave_sig =
                    optional(raw.get("enclave_sig"), |v| read_string(v, &"done.enclave_sig", 4_096).cloned())?;
                Ok(Self::Done { finish_reason: read_word(raw.get("finish_reason"), &"done.finish_reason")?, enclave_sig })
            }
            _ => Err(Error::validation("event.type must be delta, usage or done")),
        }
    }

    pub fn to_json(&self) -> JsonObject {
        match self {
            Self::Delta(delta) => delta.to_json(),
            Self::Usage(usage) => usage.add_json(JsonObject::new().with("type", "usage")),
            Self::Done { finish_reason, enclave_sig } => JsonObject::new()
                .with("type", "done")
                .with("finish_reason", *finish_reason)
                .with_some("enclave_sig", enclave_sig.as_ref()),
        }
    }
}

impl StreamEvent {
    pub fn read(value: &Json) -> Result<Self> {
        let raw = read_record(Some(value), &"event")?;
        let is = |kind: &str| matches!(raw.get("type"), Some(Json::String(found)) if *found == kind);
        if is("receipt") {
            return Ok(Self::Receipt(Box::new(SignedReceipt::read(raw.get("receipt"))?)));
        }
        if is("error") {
            let error = read_record(raw.get("error"), &"error")?;
            let shown = |name: &str, fallback: &str| match error.get(name) {
                None | Some(Json::Null) => Text::from(fallback),
                Some(value) => value.to_js_string(),
            };
            return Ok(Self::Error(StreamError {
                code: shown("code", "unknown"),
                message: shown("message", "The seller reported an error"),
                retryable: is_true(error.get("retryable")),
            }));
        }
        PluginEvent::read(value).map(Self::Plugin)
    }

    pub fn to_json(&self) -> JsonObject {
        match self {
            Self::Plugin(event) => event.to_json(),
            Self::Receipt(receipt) => JsonObject::new().with("type", "receipt").with("receipt", receipt.to_json()),
            Self::Error(error) => {
                let details = JsonObject::new()
                    .with("code", &error.code)
                    .with("message", &error.message)
                    .with("retryable", error.retryable);
                JsonObject::new().with("type", "error").with("error", details)
            }
        }
    }
}

/// SHA-256 over the canonical JSON and a line feed of every `delta` event in the order it was streamed.
/// The seller signs it in the receipt, so nothing between seller and buyer can change a reply.
///
/// With the `hash_key` of an encrypted turn it is HMAC-SHA256 over the same bytes. The voucher shows a
/// hash of the receipt to everybody on the way, who could otherwise test guesses of a short reply.
#[derive(Clone)]
pub struct ResponseHasher(Hash);

#[derive(Clone)]
enum Hash {
    Plain(Context),
    Keyed(Box<hmac::Context>),
}

impl ResponseHasher {
    pub fn new(hash_key: Option<&[u8; 32]>) -> Self {
        Self(match hash_key {
            None => Hash::Plain(Context::new(&SHA256)),
            Some(key) => {
                Hash::Keyed(Box::new(hmac::Context::with_key(&hmac::Key::new(hmac::HMAC_SHA256, key))))
            }
        })
    }

    pub fn add(&mut self, delta: &Delta) -> Result<()> {
        let mut line = Json::from(delta.to_json()).canonical()?;
        line.push('\n');
        match &mut self.0 {
            Hash::Plain(hash) => hash.update(line.as_bytes()),
            Hash::Keyed(hash) => hash.update(line.as_bytes()),
        }
        Ok(())
    }

    /// The hash so far. More may follow.
    pub fn digest(&self) -> [u8; 32] {
        match self.0.clone() {
            Hash::Plain(hash) => digest_bytes(hash),
            Hash::Keyed(hash) => tag_bytes(&hash.sign()),
        }
    }
}

fn tag_bytes(tag: &hmac::Tag) -> [u8; 32] {
    let mut out = [0; 32];
    out.copy_from_slice(tag.as_ref());
    out
}

// ---------------------------------------------------------------------------
// Payment headers. Each value is base64url(JSON), without padding.
// ---------------------------------------------------------------------------

pub const AUTH_HEADER: &str = "x-starcast-auth";
pub const RESERVE_HEADER: &str = "x-starcast-reserve";
pub const TOP_UP_HEADER: &str = "x-starcast-topup";
pub const VOUCHER_HEADER: &str = "x-starcast-voucher";
const MAX_HEADER_CHARS: usize = 4_096;

pub fn encode_header_json(value: impl Into<Json>) -> String {
    to_base64url(value.into().stringify().as_bytes())
}

pub fn decode_header_json(value: &str, header: &str) -> Result<Json> {
    if value.is_empty() || value.len() > MAX_HEADER_CHARS || !is_name(value) {
        let message = format!("{header} must be base64url JSON of at most {MAX_HEADER_CHARS} characters");
        return Err(Error::validation(message));
    }
    Json::parse(&String::from_utf8_lossy(&from_base64url_loose(value)))
        .map_err(|_| Error::validation(format!("{header} does not hold valid JSON")))
}

words!(AuthOp { Infer = "infer", Close = "close" });

/// Proves that the buyer sent this exact body, encrypted with these keys if at all. Channel IDs are
/// public on the ledger, so without it anyone could run up a buyer's channel.
///
/// Signature: Ed25519 over `"STARCAST_V2_REQ1" || SHA-256(canonical JSON of the auth without "sig")`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestAuth {
    pub op: AuthOp,
    pub channel_id: [u8; 32],
    pub request_id: RequestId,
    /// SHA-256 of the exact body bytes.
    pub request_hash: [u8; 32],
    /// `infer` only: `pricing_hash` of the prices the buyer agreed to.
    pub pricing_hash: Option<[u8; 32]>,
    /// SHA-256 of the exact `x-starcast-e2ee` value, if and only if the request has one. The seller
    /// encrypts its answer to the key in there, so without this anyone on the way could put in a key of
    /// their own.
    pub e2ee_hash: Option<[u8; 32]>,
    pub issued_at_unix: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedRequestAuth {
    pub auth: RequestAuth,
    pub signature: Signature,
}

pub const REQUEST_AUTH_TAG: &str = "STARCAST_V2_REQ1";
pub const MAX_REQUEST_AGE_SEC: u64 = 120;

impl RequestAuth {
    fn to_json(&self) -> JsonObject {
        let hex = |hash: [u8; 32]| bytes_to_hex(&hash);
        JsonObject::new()
            .with("op", self.op)
            .with("channel_id", hex(self.channel_id))
            .with("request_id", &self.request_id)
            .with("request_hash", hex(self.request_hash))
            .with_some("pricing_hash", self.pricing_hash.map(hex))
            .with_some("e2ee_hash", self.e2ee_hash.map(hex))
            .with("issued_at_unix", self.issued_at_unix)
    }

    fn signing_bytes(&self) -> Result<Vec<u8>> {
        let canonical = Json::from(self.to_json()).canonical()?;
        Ok([REQUEST_AUTH_TAG.as_bytes(), &sha256(&[canonical.as_bytes()])].concat())
    }

    pub fn sign(self, signer: &Ed25519Signer) -> Result<SignedRequestAuth> {
        let signature = signer.sign(&self.signing_bytes()?)?;
        Ok(SignedRequestAuth { auth: self, signature })
    }
}

impl SignedRequestAuth {
    pub fn verify(&self, buyer: &PublicKey) -> bool {
        self.auth.signing_bytes().is_ok_and(|bytes| buyer.verify(&bytes, &self.signature))
    }

    pub fn to_json(&self) -> JsonObject {
        self.auth.to_json().with("sig", self.signature)
    }

    /// Checks the shape, but not the signature.
    pub fn read(value: &Json) -> Result<Self> {
        let raw = read_record(Some(value), &"auth")?;
        let op = read_word(raw.get("op"), &"auth.op")?;
        let auth = RequestAuth {
            op,
            channel_id: read_hex(raw.get("channel_id"), &"auth.channel_id")?,
            request_id: RequestId::read(raw.get("request_id"), &"auth.request_id")?,
            request_hash: read_hex(raw.get("request_hash"), &"auth.request_hash")?,
            pricing_hash: match op {
                AuthOp::Infer => Some(read_hex(raw.get("pricing_hash"), &"auth.pricing_hash")?),
                AuthOp::Close => None,
            },
            // Not `optional`: a null must not pass for a request that is not encrypted.
            e2ee_hash: match raw.get("e2ee_hash") {
                None => None,
                present => Some(read_hex(present, &"auth.e2ee_hash")?),
            },
            issued_at_unix: read_integer(raw.get("issued_at_unix"), &"auth.issued_at_unix", 0, MAX_SAFE_INTEGER)?,
        };
        Ok(Self { auth, signature: Signature(read_hex(raw.get("sig"), &"auth.sig")?) })
    }
}

/// Prices are public, so their plain hash names the model to everybody who sees the header. An
/// encrypted request uses HMAC-SHA256 with its `hash_key` instead.
pub fn pricing_hash(pricing: &Pricing, hash_key: Option<&[u8; 32]>) -> Result<[u8; 32]> {
    let canonical = Json::from(pricing.to_json()).canonical()?;
    Ok(match hash_key {
        None => sha256(&[canonical.as_bytes()]),
        Some(key) => tag_bytes(&hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key), canonical.as_bytes())),
    })
}

// ---------------------------------------------------------------------------
// Voucher and close replies
// ---------------------------------------------------------------------------

/// A seller's answer to `voucher`. Buyers get it as the seller wrote it: nothing in it is signed, and
/// `BuyerChannel` relies on none of it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VoucherAck {
    pub channel_id: [u8; 32],
    /// Highest accepted voucher. 0 and 0 before the first.
    pub accepted_seq: u64,
    pub accepted_amount_stroops: u128,
    pub reserved_stroops: u128,
    /// Receipts issued after the accepted voucher.
    pub unpaid_receipts: u32,
    /// True once 80% of the reserve is spent.
    pub top_up_suggested: bool,
}

impl VoucherAck {
    pub fn to_json(&self) -> JsonObject {
        JsonObject::new()
            .with("type", "voucher_ack")
            .with("channel_id", bytes_to_hex(&self.channel_id))
            .with("accepted_seq", self.accepted_seq.to_string())
            .with("accepted_amount_stroops", self.accepted_amount_stroops.to_string())
            .with("reserved_stroops", self.reserved_stroops.to_string())
            .with("unpaid_receipts", self.unpaid_receipts)
            .with("top_up_suggested", self.top_up_suggested)
    }
}

words!(CloseStatus { Settled = "settled", Cancelled = "cancelled" });

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CloseAck {
    pub channel_id: [u8; 32],
    pub status: CloseStatus,
    pub spent_stroops: u128,
    pub tx_hash: Option<String>,
}

impl CloseAck {
    pub fn to_json(&self) -> JsonObject {
        JsonObject::new()
            .with("type", "close_ack")
            .with("channel_id", bytes_to_hex(&self.channel_id))
            .with("status", self.status)
            .with("spent_stroops", self.spent_stroops.to_string())
            .with("tx_hash", or_null(self.tx_hash.clone()))
    }
}
