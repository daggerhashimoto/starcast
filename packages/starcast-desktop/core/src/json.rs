//! JSON exactly as `JSON.parse` and `JSON.stringify` see it, and the canonical form that is signed.
//!
//! `serde_json` differs where it matters here: it refuses half characters, and it tells `1.0` from
//! `1`, which are the same signed number to every other implementation.

use std::collections::HashMap;

use crate::error::{Error, ErrorKind, Result};
use crate::text::Text;

/// JavaScript has no limit of its own until its stack is full. No honest message comes near this.
pub const MAX_DEPTH: usize = 512;
/// `Number.MAX_SAFE_INTEGER`.
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Number(Number),
    String(Text),
    Array(Vec<Json>),
    Object(JsonObject),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Number {
    /// At most `MAX_SAFE_INTEGER` either way, however it was written: `1`, `1.0` and `10e-1` are one.
    Integer(i64),
    /// A fraction, or an integer that a double cannot hold for certain. Never signed, never money.
    Other(f64),
}

impl Number {
    pub fn from_f64(value: f64) -> Self {
        let is_safe = value.trunc() == value && value.abs() <= MAX_SAFE_INTEGER as f64;
        if is_safe { Self::Integer(value as i64) } else { Self::Other(value) }
    }

    pub fn as_f64(self) -> f64 {
        match self {
            Self::Integer(value) => value as f64,
            Self::Other(value) => value,
        }
    }

    /// As `String(value)` in JavaScript.
    pub(crate) fn to_js_string(self) -> String {
        match self {
            Self::Integer(value) => value.to_string(),
            Self::Other(value) => format_double(value),
        }
    }
}

/// The shortest digits that read back as the same double. Halfway between two of them JavaScript takes the
/// even one and Rust the upper one, so 2^50 + 0.25 would end in .2 there and in .3 here.
fn shortest_scientific(value: f64) -> String {
    let shortest = format!("{value:e}");
    let mantissa = shortest.split('e').next().unwrap_or_default();
    let decimals = mantissa.len().saturating_sub(2);
    let nearest = format!("{value:.decimals$e}");
    if nearest.parse() == Ok(value) { nearest } else { shortest }
}

/// `Number::toString` of ECMAScript.
fn format_double(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_owned();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    if value.is_infinite() {
        return format!("{sign}Infinity");
    }
    let scientific = shortest_scientific(value.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let point = exponent.saturating_add(1);
    let zeros = |count: i32| "0".repeat(usize::try_from(count).unwrap_or(0));
    let split = usize::try_from(point).unwrap_or(0);
    let body = match (point, digits.split_at_checked(split)) {
        (1..=21, Some((whole, ""))) => whole.to_owned(),
        (1..=21, Some((whole, fraction))) => format!("{whole}.{fraction}"),
        (1..=21, None) => {
            let missing = split.saturating_sub(digits.len());
            format!("{digits}{}", "0".repeat(missing))
        }
        (-5..=0, _) => format!("0.{}{digits}", zeros(point.saturating_neg())),
        _ => {
            let (first, rest) = digits.split_at_checked(1).unwrap_or((&digits, ""));
            let dot = if rest.is_empty() { "" } else { "." };
            format!("{first}{dot}{rest}e{exponent:+}")
        }
    };
    format!("{sign}{body}")
}

/// Members in the order they came. A repeated key keeps its first place and its last value.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct JsonObject(Vec<(Text, Json)>);

impl JsonObject {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_pairs(pairs: Vec<(Text, Json)>) -> Self {
        let places: Vec<usize> = {
            let mut seen = HashMap::with_capacity(pairs.len());
            pairs.iter().enumerate().map(|(at, (key, _))| *seen.entry(key).or_insert(at)).collect()
        };
        if places.iter().enumerate().all(|(at, place)| at == *place) {
            return Self(pairs);
        }
        let mut slots: Vec<Option<(Text, Json)>> = Vec::with_capacity(pairs.len());
        for (place, (key, value)) in places.into_iter().zip(pairs) {
            match slots.get_mut(place) {
                Some(slot) => {
                    *slot = Some((key, value));
                    slots.push(None);
                }
                None => slots.push(Some((key, value))),
            }
        }
        Self(slots.into_iter().flatten().collect())
    }

    /// Sets a member. A new one goes to the end.
    pub fn with(mut self, key: &str, value: impl Into<Json>) -> Self {
        match self.0.iter_mut().find(|(name, _)| *name == key) {
            Some((_, old)) => *old = value.into(),
            None => self.0.push((Text::from(key), value.into())),
        }
        self
    }

    /// Leaves the member out if there is no value.
    pub fn with_some(self, key: &str, value: Option<impl Into<Json>>) -> Self {
        match value {
            Some(value) => self.with(key, value),
            None => self,
        }
    }

    pub fn get(&self, key: &str) -> Option<&Json> {
        self.0.iter().find(|(name, _)| *name == key).map(|(_, value)| value)
    }

    pub fn without(mut self, key: &str) -> Self {
        self.0.retain(|(name, _)| *name != key);
        self
    }

    /// In JavaScript's order: keys that are array indexes first, by their value.
    pub fn iter(&self) -> impl Iterator<Item = (&Text, &Json)> {
        let (mut indexes, others): (Vec<_>, Vec<_>) =
            self.0.iter().map(|member| (array_index(&member.0), member)).partition(|(index, _)| index.is_some());
        indexes.sort_by_key(|(index, _)| *index);
        indexes.into_iter().chain(others).map(|(_, (key, value))| (key, value))
    }

    /// The canonical form, without the member that holds the signature.
    pub(crate) fn canonical_without(&self, left_out: Option<&str>) -> Result<String> {
        let mut out = String::new();
        self.write_canonical(&mut out, left_out)?;
        Ok(out)
    }

    fn write_canonical(&self, out: &mut String, left_out: Option<&str>) -> Result<()> {
        let mut members: Vec<_> =
            self.0.iter().filter(|(key, _)| left_out.is_none_or(|name| *key != name)).collect();
        members.sort_by(|(a, _), (b, _)| a.cmp_utf16(b));
        out.push('{');
        for (at, (key, value)) in members.into_iter().enumerate() {
            if at > 0 {
                out.push(',');
            }
            key.write_json(out);
            out.push(':');
            value.write_canonical(out)?;
        }
        out.push('}');
        Ok(())
    }
}

fn array_index(key: &Text) -> Option<u32> {
    let text = key.as_str()?;
    let is_plain = text == "0" || (!text.starts_with('0') && text.bytes().all(|b| b.is_ascii_digit()));
    if !is_plain {
        return None;
    }
    text.parse().ok().filter(|index| *index != u32::MAX)
}

impl Json {
    pub fn parse(text: &str) -> Result<Self> {
        let mut parser = Parser { text, at: 0 };
        let value = parser.value(0)?;
        parser.skip_space();
        match parser.peek() {
            None => Ok(value),
            Some(_) => Err(parser.error()),
        }
    }

    pub fn as_object(&self) -> Option<&JsonObject> {
        match self {
            Self::Object(object) => Some(object),
            _ => None,
        }
    }

    /// The one JSON form that is hashed or signed: UTF-8, keys sorted by UTF-16 unit, no whitespace,
    /// and only integers as numbers. It equals RFC 8785 (JCS) for such values.
    pub fn canonical(&self) -> Result<String> {
        let mut out = String::new();
        self.write_canonical(&mut out)?;
        Ok(out)
    }

    fn write_canonical(&self, out: &mut String) -> Result<()> {
        match self {
            Self::Number(number @ Number::Other(_)) => {
                let shown = number.to_js_string();
                return Err(Error::new(ErrorKind::Type, format!("Canonical JSON only holds safe integers, got {shown}")));
            }
            Self::Array(items) => {
                out.push('[');
                for (at, item) in items.iter().enumerate() {
                    if at > 0 {
                        out.push(',');
                    }
                    item.write_canonical(out)?;
                }
                out.push(']');
            }
            Self::Object(object) => object.write_canonical(out, None)?,
            scalar => scalar.write_json(out),
        }
        Ok(())
    }

    fn write_json(&self, out: &mut String) {
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
            Self::Number(Number::Other(value)) if !value.is_finite() => out.push_str("null"),
            Self::Number(number) => out.push_str(&number.to_js_string()),
            Self::String(text) => text.write_json(out),
            Self::Array(items) => {
                out.push('[');
                for (at, item) in items.iter().enumerate() {
                    if at > 0 {
                        out.push(',');
                    }
                    item.write_json(out);
                }
                out.push(']');
            }
            Self::Object(object) => {
                out.push('{');
                for (at, (key, value)) in object.iter().enumerate() {
                    if at > 0 {
                        out.push(',');
                    }
                    key.write_json(out);
                    out.push(':');
                    value.write_json(out);
                }
                out.push('}');
            }
        }
    }

    /// As `JSON.stringify` writes it.
    pub fn stringify(&self) -> String {
        let mut out = String::new();
        self.write_json(&mut out);
        out
    }

    /// As `String(value)` in JavaScript.
    pub(crate) fn to_js_string(&self) -> Text {
        match self {
            Self::Null => Text::from("null"),
            Self::Bool(value) => Text::from(value.to_string()),
            Self::Number(number) => Text::from(number.to_js_string()),
            Self::String(text) => text.clone(),
            Self::Array(items) => {
                let mut units = Vec::new();
                for (at, item) in items.iter().enumerate() {
                    if at > 0 {
                        units.push(u16::from(b','));
                    }
                    if *item != Self::Null {
                        units.extend(item.to_js_string().to_units());
                    }
                }
                Text::from_units(units)
            }
            Self::Object(_) => Text::from("[object Object]"),
        }
    }
}

impl From<bool> for Json {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<u32> for Json {
    fn from(value: u32) -> Self {
        Self::Number(Number::Integer(i64::from(value)))
    }
}

impl From<u64> for Json {
    /// Above `MAX_SAFE_INTEGER` it is a number that canonical JSON refuses.
    fn from(value: u64) -> Self {
        Self::Number(match i64::try_from(value) {
            Ok(integer) if value <= MAX_SAFE_INTEGER => Number::Integer(integer),
            _ => Number::Other(value as f64),
        })
    }
}

impl From<f64> for Json {
    fn from(value: f64) -> Self {
        Self::Number(Number::from_f64(value))
    }
}

impl From<&str> for Json {
    fn from(value: &str) -> Self {
        Self::String(Text::from(value))
    }
}

impl From<String> for Json {
    fn from(value: String) -> Self {
        Self::String(Text::from(value))
    }
}

impl From<Text> for Json {
    fn from(value: Text) -> Self {
        Self::String(value)
    }
}

impl From<&Text> for Json {
    fn from(value: &Text) -> Self {
        Self::String(value.clone())
    }
}

impl From<JsonObject> for Json {
    fn from(value: JsonObject) -> Self {
        Self::Object(value)
    }
}

impl<T: Into<Json>> From<Vec<T>> for Json {
    fn from(items: Vec<T>) -> Self {
        Self::Array(items.into_iter().map(Into::into).collect())
    }
}

pub(crate) fn or_null(value: Option<impl Into<Json>>) -> Json {
    value.map_or(Json::Null, Into::into)
}

struct Parser<'a> {
    text: &'a str,
    at: usize,
}

impl<'a> Parser<'a> {
    fn error(&self) -> Error {
        Error::new(ErrorKind::Syntax, format!("Not valid JSON at byte {}", self.at))
    }

    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }

    fn step(&mut self) {
        self.at = self.at.saturating_add(1);
    }

    fn eat(&mut self, byte: u8) -> bool {
        let found = self.peek() == Some(byte);
        if found {
            self.step();
        }
        found
    }

    fn skip_space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.step();
        }
    }

    fn since(&self, start: usize) -> Result<&'a str> {
        self.text.get(start..self.at).ok_or_else(|| self.error())
    }

    fn value(&mut self, depth: usize) -> Result<Json> {
        if depth > MAX_DEPTH {
            return Err(Error::new(ErrorKind::Syntax, format!("JSON nested more than {MAX_DEPTH} levels deep")));
        }
        let deeper = depth.saturating_add(1);
        self.skip_space();
        match self.peek() {
            Some(b'{') => self.object(deeper),
            Some(b'[') => self.array(deeper),
            Some(b'"') => Ok(Json::String(self.string()?)),
            Some(b'-' | b'0'..=b'9') => self.number(),
            Some(b't') => self.word("true", Json::Bool(true)),
            Some(b'f') => self.word("false", Json::Bool(false)),
            Some(b'n') => self.word("null", Json::Null),
            _ => Err(self.error()),
        }
    }

    fn word(&mut self, word: &str, value: Json) -> Result<Json> {
        for byte in word.bytes() {
            if !self.eat(byte) {
                return Err(self.error());
            }
        }
        Ok(value)
    }

    fn array(&mut self, depth: usize) -> Result<Json> {
        self.step();
        let mut items = Vec::new();
        self.skip_space();
        if self.eat(b']') {
            return Ok(Json::Array(items));
        }
        loop {
            items.push(self.value(depth)?);
            self.skip_space();
            if self.eat(b']') {
                return Ok(Json::Array(items));
            }
            if !self.eat(b',') {
                return Err(self.error());
            }
        }
    }

    fn object(&mut self, depth: usize) -> Result<Json> {
        self.step();
        let mut members = Vec::new();
        self.skip_space();
        if self.eat(b'}') {
            return Ok(Json::Object(JsonObject::new()));
        }
        loop {
            self.skip_space();
            if self.peek() != Some(b'"') {
                return Err(self.error());
            }
            let key = self.string()?;
            self.skip_space();
            if !self.eat(b':') {
                return Err(self.error());
            }
            members.push((key, self.value(depth)?));
            self.skip_space();
            if self.eat(b'}') {
                return Ok(Json::Object(JsonObject::from_pairs(members)));
            }
            if !self.eat(b',') {
                return Err(self.error());
            }
        }
    }

    fn digits(&mut self) -> Result<()> {
        if !matches!(self.peek(), Some(b'0'..=b'9')) {
            return Err(self.error());
        }
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.step();
        }
        Ok(())
    }

    fn number(&mut self) -> Result<Json> {
        let start = self.at;
        self.eat(b'-');
        if !self.eat(b'0') {
            self.digits()?;
        }
        if self.eat(b'.') {
            self.digits()?;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.step();
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.step();
            }
            self.digits()?;
        }
        // Rust rounds to the nearest double, as JavaScript does, and to infinity if it is too large.
        let value: f64 = self.since(start)?.parse().map_err(|_| self.error())?;
        Ok(Json::from(value))
    }

    fn string(&mut self) -> Result<Text> {
        self.step();
        let mut built = StringBuilder::Utf8(String::new());
        loop {
            let start = self.at;
            while !matches!(self.peek(), None | Some(b'"' | b'\\' | 0..=0x1f)) {
                self.step();
            }
            built.push_str(self.since(start)?);
            match self.peek() {
                Some(b'"') => {
                    self.step();
                    return Ok(built.finish());
                }
                Some(b'\\') => {
                    self.step();
                    self.escape(&mut built)?;
                }
                _ => return Err(self.error()),
            }
        }
    }

    fn escape(&mut self, built: &mut StringBuilder) -> Result<()> {
        let plain = match self.peek() {
            Some(b'u') => {
                self.step();
                let unit = self.hex4()?;
                return self.unit(unit, built);
            }
            Some(b'"') => "\"",
            Some(b'\\') => "\\",
            Some(b'/') => "/",
            Some(b'b') => "\u{8}",
            Some(b'f') => "\u{c}",
            Some(b'n') => "\n",
            Some(b'r') => "\r",
            Some(b't') => "\t",
            _ => return Err(self.error()),
        };
        self.step();
        built.push_str(plain);
        Ok(())
    }

    fn hex4(&mut self) -> Result<u16> {
        let start = self.at;
        for _ in 0..4 {
            if !self.peek().is_some_and(|byte| byte.is_ascii_hexdigit()) {
                return Err(self.error());
            }
            self.step();
        }
        u16::from_str_radix(self.since(start)?, 16).map_err(|_| self.error())
    }

    /// One escaped unit, joined with the escape after it if the two are one character.
    fn unit(&mut self, unit: u16, built: &mut StringBuilder) -> Result<()> {
        if let Some(Ok(c)) = char::decode_utf16([unit]).next() {
            built.push_str(c.encode_utf8(&mut [0; 4]));
            return Ok(());
        }
        let after = self.at;
        if (0xd800..0xdc00).contains(&unit) && self.eat(b'\\') && self.eat(b'u') {
            let low = self.hex4()?;
            if let Some(Ok(c)) = char::decode_utf16([unit, low]).next() {
                built.push_str(c.encode_utf8(&mut [0; 4]));
                return Ok(());
            }
        }
        self.at = after;
        built.push_lone(unit);
        Ok(())
    }
}

enum StringBuilder {
    Utf8(String),
    Units(Vec<u16>),
}

impl StringBuilder {
    fn push_str(&mut self, part: &str) {
        match self {
            Self::Utf8(text) => text.push_str(part),
            Self::Units(units) => units.extend(part.encode_utf16()),
        }
    }

    fn push_lone(&mut self, unit: u16) {
        if let Self::Utf8(text) = self {
            *self = Self::Units(text.encode_utf16().collect());
        }
        if let Self::Units(units) = self {
            units.push(unit);
        }
    }

    fn finish(self) -> Text {
        match self {
            Self::Utf8(text) => Text::from(text),
            Self::Units(units) => Text::from_units(units),
        }
    }
}
