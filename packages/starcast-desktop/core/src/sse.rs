//! Reader for the two streaming body formats: server-sent events and newline-delimited JSON.

use crate::error::{Error, ErrorKind, Result};
use crate::json::{Json, JsonObject};
use crate::text::{len_utf16, trim_js};

pub const SSE_CONTENT_TYPE: &str = "text/event-stream";
pub const NDJSON_CONTENT_TYPE: &str = "application/x-ndjson";

/// A line longer than this is not a stream event but an attempt to fill our memory. In UTF-16 units.
const MAX_LINE_CHARS: usize = 8 * 1024 * 1024;

/// UTF-8 that may be cut anywhere. What is not UTF-8 becomes U+FFFD, as in a browser's `TextDecoder`, and a
/// byte order mark at the start is dropped.
#[derive(Debug, Default)]
struct Utf8Decoder {
    /// The start of a character whose rest is still to come.
    cut: Vec<u8>,
    has_begun: bool,
}

impl Utf8Decoder {
    fn decode(&mut self, chunk: &[u8], out: &mut String) {
        let mut bytes = std::mem::take(&mut self.cut);
        bytes.extend_from_slice(chunk);
        let mut chunks = bytes.utf8_chunks().peekable();
        while let Some(part) = chunks.next() {
            self.push(part.valid(), out);
            let invalid = part.invalid();
            if invalid.is_empty() {
                continue;
            }
            let is_cut = chunks.peek().is_none()
                && std::str::from_utf8(invalid).is_err_and(|err| err.error_len().is_none());
            if is_cut {
                self.cut = invalid.to_vec();
            } else {
                self.push("\u{fffd}", out);
            }
        }
    }

    fn finish(&mut self, out: &mut String) {
        if !std::mem::take(&mut self.cut).is_empty() {
            self.push("\u{fffd}", out);
        }
    }

    fn push(&mut self, text: &str, out: &mut String) {
        if text.is_empty() {
            return;
        }
        let is_first = !std::mem::replace(&mut self.has_begun, true);
        out.push_str(if is_first { text.strip_prefix('\u{feff}').unwrap_or(text) } else { text });
    }
}

/// A whole body as text, read like a stream.
pub(crate) fn decode_utf8(body: &[u8]) -> String {
    let mut text = String::with_capacity(body.len());
    let mut decoder = Utf8Decoder::default();
    decoder.decode(body, &mut text);
    decoder.finish(&mut text);
    text
}

#[derive(Debug, Default)]
struct Lines {
    buffered: String,
    /// Where the first line that was not taken yet starts.
    start: usize,
    /// Up to here there is no line end, and these are the UTF-16 units from `start`.
    searched: usize,
    units: usize,
    is_whole: bool,
}

fn without_cr(line: &str) -> String {
    line.strip_suffix('\r').unwrap_or(line).to_owned()
}

impl Lines {
    fn next(&mut self) -> Result<Option<String>> {
        let rest = self.buffered.get(self.searched..).unwrap_or_default();
        if let Some(found) = rest.find('\n') {
            let end = self.searched.saturating_add(found);
            let line = without_cr(self.buffered.get(self.start..end).unwrap_or_default());
            self.start = end.saturating_add(1);
            self.searched = self.start;
            self.units = 0;
            return Ok(Some(line));
        }
        self.units = self.units.saturating_add(len_utf16(rest));
        self.buffered.drain(..self.start);
        self.start = 0;
        self.searched = self.buffered.len();
        if self.units > MAX_LINE_CHARS {
            return Err(Error::new(ErrorKind::Stream, "A line in the stream is too long"));
        }
        if self.is_whole && !self.buffered.is_empty() {
            self.searched = 0;
            return Ok(Some(without_cr(&std::mem::take(&mut self.buffered))));
        }
        Ok(None)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Format {
    Sse,
    Ndjson,
}

/// Turns the bytes of a stream into its JSON values. Give it each chunk with `push`, take values with
/// `next_value` until there is none, and call `finish` once the body has ended.
#[derive(Debug)]
pub struct JsonStream {
    decoder: Utf8Decoder,
    lines: Lines,
    format: Format,
    end_marker: Option<&'static str>,
    /// The `data` lines of the server-sent event that is being read.
    data: Option<String>,
    data_units: usize,
    has_ended: bool,
}

impl JsonStream {
    pub fn new(content_type: &str) -> Self {
        let is_sse = content_type.starts_with(SSE_CONTENT_TYPE);
        Self {
            decoder: Utf8Decoder::default(),
            lines: Lines::default(),
            format: if is_sse { Format::Sse } else { Format::Ndjson },
            end_marker: None,
            data: None,
            data_units: 0,
            has_ended: false,
        }
    }

    /// Text that ends the stream, such as OpenAI's `[DONE]`.
    pub fn with_end_marker(mut self, marker: &'static str) -> Self {
        self.end_marker = Some(marker);
        self
    }

    pub fn push(&mut self, chunk: &[u8]) {
        if !self.has_ended {
            self.decoder.decode(chunk, &mut self.lines.buffered);
        }
    }

    pub fn finish(&mut self) {
        self.decoder.finish(&mut self.lines.buffered);
        self.lines.is_whole = true;
    }

    /// `None` until more bytes come, and for good after `finish`, the end marker or an error.
    pub fn next_value(&mut self) -> Result<Option<Json>> {
        if self.has_ended {
            return Ok(None);
        }
        let value = self.read_value();
        self.has_ended |= value.is_err();
        value
    }

    fn read_value(&mut self) -> Result<Option<Json>> {
        while let Some(text) = self.next_text()? {
            if self.end_marker == Some(text.as_str()) {
                self.has_ended = true;
                return Ok(None);
            }
            if !trim_js(&text).is_empty() {
                return Json::parse(&text).map(Some);
            }
        }
        Ok(None)
    }

    fn next_text(&mut self) -> Result<Option<String>> {
        if self.format == Format::Ndjson {
            return self.lines.next();
        }
        while let Some(line) = self.lines.next()? {
            if line.is_empty() {
                self.data_units = 0;
                if let Some(data) = self.data.take() {
                    return Ok(Some(data));
                }
            } else if let Some(value) = line.strip_prefix("data:") {
                let value = value.strip_prefix(' ').unwrap_or(value);
                self.data_units = self.data_units.saturating_add(len_utf16(value));
                if self.data_units > MAX_LINE_CHARS {
                    return Err(Error::new(ErrorKind::Stream, "An event in the stream is too long"));
                }
                match &mut self.data {
                    None => self.data = Some(value.to_owned()),
                    Some(data) => {
                        data.push('\n');
                        data.push_str(value);
                    }
                }
            }
        }
        // The last event counts even without a blank line.
        Ok(if self.lines.is_whole { self.data.take() } else { None })
    }
}

pub fn format_stream_event(event: JsonObject, content_type: &str) -> String {
    let kind = match event.get("type") {
        Some(Json::String(kind)) => kind.to_string(),
        _ => "undefined".to_owned(),
    };
    let json = Json::from(event).stringify();
    if content_type == SSE_CONTENT_TYPE { format!("event: {kind}\ndata: {json}\n\n") } else { format!("{json}\n") }
}
