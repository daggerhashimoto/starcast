//! The Starcast v2 protocol, for the app's local proxy and seller.
//!
//! `packages/starcast-protocol` is the specification, and each module here has the name of the file it
//! mirrors. Nothing in this crate opens a socket or a file or reads the clock: callers bring bytes and the
//! time, and get back bytes to send and decisions.

pub mod buyer_channel;
pub mod bytes;
pub mod discovery;
pub mod e2ee;
pub mod error;
pub mod json;
pub mod keys;
pub mod manifest;
pub mod messages;
pub mod metering;
pub mod net_guard;
pub mod receipt;
pub mod seller_reply;
pub mod sse;
mod strkey;
pub mod text;
pub mod tunnel;
pub mod validate;
pub mod wire;

pub use error::{Error, ErrorKind, Result};
pub use json::{Json, JsonObject};
pub use text::Text;
