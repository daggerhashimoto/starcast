//! Field readers for untrusted JSON. Each names the field in its error. `None` stands for a member
//! that is not there, which JavaScript calls `undefined`.

use std::fmt::Display;

use crate::bytes::{hex_to_bytes, is_lower_hex};
use crate::error::{Error, Result};
use crate::json::{Json, JsonObject, Number};
use crate::text::Text;

type Field<'a> = Option<&'a Json>;

pub fn read_record<'a>(value: Field<'a>, label: &dyn Display) -> Result<&'a JsonObject> {
    value.and_then(Json::as_object).ok_or_else(|| Error::validation(format!("{label} must be a JSON object")))
}

pub fn read_array<'a>(value: Field<'a>, label: &dyn Display, max_length: usize) -> Result<&'a [Json]> {
    let Some(Json::Array(items)) = value else {
        return Err(Error::validation(format!("{label} must be an array")));
    };
    if items.len() > max_length {
        let length = items.len();
        return Err(Error::validation(format!("{label} has {length} entries, at most {max_length} are allowed")));
    }
    Ok(items)
}

/// Reads each entry of an array. `read` gets the entry and its label, such as `tools[2]`.
pub(crate) fn read_list<T>(
    value: Field<'_>,
    label: &dyn Display,
    max_length: usize,
    read: impl Fn(Field<'_>, &dyn Display) -> Result<T>,
) -> Result<Vec<T>> {
    let items = read_array(value, label, max_length)?;
    items.iter().enumerate().map(|(i, item)| read(Some(item), &format_args!("{label}[{i}]"))).collect()
}

/// `max_length` counts UTF-16 units.
pub fn read_string<'a>(value: Field<'a>, label: &dyn Display, max_length: usize) -> Result<&'a Text> {
    let text = match value {
        Some(Json::String(text)) if !text.is_empty() => text,
        _ => return Err(Error::validation(format!("{label} must be a non-empty string"))),
    };
    if text.len_utf16() > max_length {
        return Err(Error::validation(format!("{label} is longer than {max_length} characters")));
    }
    Ok(text)
}

pub fn read_text<'a>(value: Field<'a>, label: &dyn Display) -> Result<&'a Text> {
    match value {
        Some(Json::String(text)) => Ok(text),
        _ => Err(Error::validation(format!("{label} must be a string"))),
    }
}

pub fn read_boolean(value: Field<'_>, label: &dyn Display) -> Result<bool> {
    match value {
        Some(Json::Bool(value)) => Ok(*value),
        _ => Err(Error::validation(format!("{label} must be true or false"))),
    }
}

/// `T` must hold every number up to `max`.
pub fn read_integer<T: TryFrom<i64>>(value: Field<'_>, label: &dyn Display, min: u64, max: u64) -> Result<T> {
    let found = match value {
        Some(Json::Number(Number::Integer(integer))) => u64::try_from(*integer)
            .ok()
            .filter(|unsigned| (min..=max).contains(unsigned))
            .and_then(|_| T::try_from(*integer).ok()),
        _ => None,
    };
    found.ok_or_else(|| Error::validation(format!("{label} must be an integer from {min} to {max}")))
}

/// For settings and measurements. Amounts are integers and never come through here.
pub fn read_finite(value: Field<'_>, label: &dyn Display, max: u64) -> Result<f64> {
    match value {
        Some(Json::Number(number)) if (0.0..=max as f64).contains(&number.as_f64()) => Ok(number.as_f64()),
        _ => Err(Error::validation(format!("{label} must be a number from 0 to {max}"))),
    }
}

/// Lowercase hex of exactly `N` bytes.
pub fn read_hex<const N: usize>(value: Field<'_>, label: &dyn Display) -> Result<[u8; N]> {
    let bytes = match value {
        Some(Json::String(text)) => text.as_str().filter(|hex| is_lower_hex(hex)).and_then(hex_to_bytes),
        _ => None,
    };
    bytes.ok_or_else(|| {
        let length = N.saturating_mul(2);
        Error::validation(format!("{label} must be {length} lowercase hex characters"))
    })
}

/// A non-negative integer written as a decimal string, the form of every u64 and i128 in JSON.
pub fn read_decimal(value: Field<'_>, label: &dyn Display, max: u128) -> Result<u128> {
    let digits = match value {
        Some(Json::String(text)) => text.as_str().filter(|text| is_decimal(text)),
        _ => None,
    };
    let Some(digits) = digits else {
        let message = format!("{label} must be a non-negative integer written as a decimal string");
        return Err(Error::validation(message));
    };
    // 39 digits can be more than even a u128 holds.
    let parsed = digits.parse().ok().filter(|parsed| *parsed <= max);
    parsed.ok_or_else(|| Error::validation(format!("{label} is too large")))
}

fn is_decimal(text: &str) -> bool {
    let is_short = (1..=39).contains(&text.len());
    is_short && text.bytes().all(|b| b.is_ascii_digit()) && (text == "0" || !text.starts_with('0'))
}

pub fn read_u64_decimal(value: Field<'_>, label: &dyn Display) -> Result<u64> {
    let parsed = read_decimal(value, label, u128::from(u64::MAX))?;
    u64::try_from(parsed).map_err(|_| Error::validation(format!("{label} is too large")))
}

/// A member that may be left out, or be null, which means the same.
pub(crate) fn optional<'a, T>(value: Field<'a>, read: impl FnOnce(Field<'a>) -> Result<T>) -> Result<Option<T>> {
    match value {
        None | Some(Json::Null) => Ok(None),
        present => read(present).map(Some),
    }
}

/// Whether a member is this very number, as `===` in JavaScript.
pub(crate) fn is_integer(value: Option<&Json>, expected: u64) -> bool {
    matches!(value, Some(Json::Number(Number::Integer(found))) if u64::try_from(*found) == Ok(expected))
}

/// An enum whose values are fixed words in JSON.
pub trait Word: Copy + 'static {
    const ALL: &'static [Self];
    fn as_str(self) -> &'static str;
}

pub fn read_word<T: Word>(value: Field<'_>, label: &dyn Display) -> Result<T> {
    let found = match value {
        Some(Json::String(text)) => T::ALL.iter().find(|word| *text == word.as_str()),
        _ => None,
    };
    found.copied().ok_or_else(|| {
        let allowed: Vec<_> = T::ALL.iter().map(|word| word.as_str()).collect();
        Error::validation(format!("{label} must be one of: {}", allowed.join(", ")))
    })
}

macro_rules! words {
    ($(#[$meta:meta])* $name:ident { $($(#[$inner:meta])* $variant:ident = $word:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum $name { $($(#[$inner])* $variant),+ }

        impl $crate::validate::Word for $name {
            const ALL: &'static [Self] = &[$(Self::$variant),+];

            fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $word),+ }
            }
        }

        impl From<$name> for $crate::json::Json {
            fn from(value: $name) -> Self {
                Self::from($crate::validate::Word::as_str(value))
            }
        }
    };
}
pub(crate) use words;
