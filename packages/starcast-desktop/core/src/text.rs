//! Strings as JavaScript has them.
//!
//! A model server may cut an emoji in two and send each half as an escape (`"\ud83d"`). The seller
//! hashes such a reply as it is, so the halves must survive here as well, and a `String` cannot hold
//! them. Lengths and order count UTF-16 units, as everywhere in the protocol.

use std::borrow::Cow;
use std::cmp::Ordering;
use std::fmt;

#[derive(Clone, PartialEq, Eq, Hash)]
pub struct Text(Repr);

#[derive(Clone, PartialEq, Eq, Hash)]
enum Repr {
    Utf8(String),
    /// Only for text with at least one lone surrogate, so that equal texts are equal here too.
    Units(Vec<u16>),
}

impl Text {
    pub fn from_units(units: Vec<u16>) -> Self {
        match String::from_utf16(&units) {
            Ok(text) => Self(Repr::Utf8(text)),
            Err(_) => Self(Repr::Units(units)),
        }
    }

    /// `None` if the text holds half a character.
    pub fn as_str(&self) -> Option<&str> {
        match &self.0 {
            Repr::Utf8(text) => Some(text),
            Repr::Units(_) => None,
        }
    }

    /// Half characters become U+FFFD, as when JavaScript encodes a string as UTF-8.
    pub fn to_string_lossy(&self) -> Cow<'_, str> {
        match &self.0 {
            Repr::Utf8(text) => Cow::Borrowed(text),
            Repr::Units(units) => Cow::Owned(String::from_utf16_lossy(units)),
        }
    }

    pub fn is_empty(&self) -> bool {
        match &self.0 {
            Repr::Utf8(text) => text.is_empty(),
            Repr::Units(units) => units.is_empty(),
        }
    }

    pub fn len_utf16(&self) -> usize {
        match &self.0 {
            Repr::Utf8(text) => len_utf16(text),
            Repr::Units(units) => units.len(),
        }
    }

    pub(crate) fn to_units(&self) -> Vec<u16> {
        match &self.0 {
            Repr::Utf8(text) => text.encode_utf16().collect(),
            Repr::Units(units) => units.clone(),
        }
    }

    pub(crate) fn cmp_utf16(&self, other: &Self) -> Ordering {
        match (&self.0, &other.0) {
            (Repr::Utf8(a), Repr::Utf8(b)) => a.encode_utf16().cmp(b.encode_utf16()),
            (Repr::Utf8(a), Repr::Units(b)) => a.encode_utf16().cmp(b.iter().copied()),
            (Repr::Units(a), Repr::Utf8(b)) => a.iter().copied().cmp(b.encode_utf16()),
            (Repr::Units(a), Repr::Units(b)) => a.cmp(b),
        }
    }

    pub(crate) fn to_lowercase(&self) -> Self {
        match &self.0 {
            Repr::Utf8(text) => Self::from(text.to_lowercase()),
            Repr::Units(units) => {
                // A whole run at a time, since the end of a word decides how a sigma is written.
                let mut lower = Vec::with_capacity(units.len());
                let mut run = String::new();
                for unit in char::decode_utf16(units.iter().copied()) {
                    match unit {
                        Ok(c) => run.push(c),
                        Err(lone) => {
                            lower.extend(std::mem::take(&mut run).to_lowercase().encode_utf16());
                            lower.push(lone.unpaired_surrogate());
                        }
                    }
                }
                lower.extend(run.to_lowercase().encode_utf16());
                Self::from_units(lower)
            }
        }
    }

    /// Appends the text as `JSON.stringify` writes it, quotes included.
    pub(crate) fn write_json(&self, out: &mut String) {
        out.push('"');
        match &self.0 {
            Repr::Utf8(text) => escape(text, out),
            Repr::Units(units) => {
                for unit in char::decode_utf16(units.iter().copied()) {
                    match unit {
                        Ok(c) => escape(c.encode_utf8(&mut [0; 4]), out),
                        Err(lone) => push_escape(lone.unpaired_surrogate(), out),
                    }
                }
            }
        }
        out.push('"');
    }
}

pub(crate) fn len_utf16(text: &str) -> usize {
    if text.is_ascii() { text.len() } else { text.encode_utf16().count() }
}

fn push_escape(unit: u16, out: &mut String) {
    out.push_str(&format!("\\u{unit:04x}"));
}

fn escape(text: &str, out: &mut String) {
    out.reserve(text.len());
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\0'..='\u{1f}' => push_escape(c as u16, out),
            _ => out.push(c),
        }
    }
}

/// What `String.prototype.trim` takes away. Rust's own `trim` differs at U+0085 and U+FEFF.
pub(crate) fn trim_js(text: &str) -> &str {
    text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

impl From<String> for Text {
    fn from(text: String) -> Self {
        Self(Repr::Utf8(text))
    }
}

impl From<&str> for Text {
    fn from(text: &str) -> Self {
        Self::from(text.to_owned())
    }
}

impl PartialEq<str> for Text {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == Some(other)
    }
}

impl PartialEq<&str> for Text {
    fn eq(&self, other: &&str) -> bool {
        self == *other
    }
}

impl fmt::Display for Text {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_string_lossy())
    }
}

impl fmt::Debug for Text {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut json = String::new();
        self.write_json(&mut json);
        f.write_str(&json)
    }
}
