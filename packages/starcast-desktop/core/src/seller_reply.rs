//! What a buyer makes of a seller's refusal. The part of `seller_connection.ts` that is not I/O.

use crate::e2ee::{E2eeTurn, decrypt_error_details};
use crate::error::{Error, ErrorKind, Result};
use crate::json::{Json, JsonObject};
use crate::sse::decode_utf8;
use crate::text::{Text, len_utf16};
use crate::validate::read_record;

/// Callers can stop reading the body of a refusal or an acknowledgement here. In UTF-16 units.
pub const MAX_JSON_REPLY_CHARS: usize = 1024 * 1024;

/// The seller, or the directory on the way to it, answered with an error.
#[derive(Clone, Debug, PartialEq)]
pub struct SellerRefusal {
    pub status: u16,
    pub code: Text,
    pub message: Text,
    pub retryable: bool,
    pub details: JsonObject,
}

impl SellerRefusal {
    /// Reads any answer whose status is not 200. `turn` is that of the request, if it was encrypted.
    ///
    /// Fails if the details are encrypted, but not by the seller for this request and code. Without
    /// `error.e2ee` nobody vouches for any of it: the seller may not have had the keys yet, or someone on
    /// the way made the error up.
    pub fn read(status: u16, body: &[u8], turn: Option<&E2eeTurn>) -> Result<Self> {
        let fallback = Text::from(format!("The seller answered with HTTP {status}"));
        let Some(error) = read_error(body) else {
            return Ok(Self {
                status,
                code: Text::from("unknown"),
                message: fallback,
                retryable: status >= 500,
                details: JsonObject::new(),
            });
        };
        let code = match error.get("code") {
            Some(Json::String(code)) => code.clone(),
            _ => Text::from("unknown"),
        };
        let retryable = error.get("retryable") == Some(&Json::Bool(true));
        let plain = error.without("code").without("retryable");
        let plain_message = plain.get("message").cloned();
        let details = match (turn, plain.get("e2ee")) {
            (Some(turn), Some(sealed)) => decrypt_error_details(turn, &code.to_string_lossy(), sealed)?,
            _ => plain,
        };
        // The message in plain text says no more than the code. The exact one is among the details.
        let message = match details.get("message").cloned().or(plain_message) {
            Some(Json::String(message)) => message,
            _ => fallback,
        };
        Ok(Self { status, code, message, retryable, details: details.without("message") })
    }
}

/// Reads the answer to `voucher` or `close`, if its status is 200. Nothing in it is signed or checked.
pub fn read_ack(body: &[u8]) -> Result<JsonObject> {
    let text = decode_utf8(body);
    if len_utf16(&text) > MAX_JSON_REPLY_CHARS {
        return Err(Error::new(ErrorKind::Stream, "The seller's reply is too long"));
    }
    read_record(Some(&Json::parse(&text)?), &"reply").cloned()
}

fn read_error(body: &[u8]) -> Option<JsonObject> {
    read_record(read_ack(body).ok()?.get("error"), &"error").ok().cloned()
}
