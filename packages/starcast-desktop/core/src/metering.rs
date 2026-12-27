//! Exact integer metering. Rates are whole nanodollars per token (1 nUSD per token is $0.001 per
//! million tokens), and 100 nUSD make one stroop of USDC. A channel adds up nanodollars and rounds only
//! the running total, so rounding never costs a buyer more than one stroop per channel.
//!
//! Counts and rates are `u32`, which holds the largest that the protocol allows. The cost of a turn is
//! then below 2^67, and no sum here can overflow a `u128`.

use std::fmt::Display;

use crate::error::{Error, ErrorKind, Result};
use crate::json::{Json, JsonObject, MAX_SAFE_INTEGER};
use crate::validate::{read_integer, read_record};

pub const NUSD_PER_STROOP: u128 = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TokenRates {
    pub input: u32,
    pub cache_read: u32,
    pub cache_write: u32,
    pub output: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pricing {
    pub rates: TokenRates,
    /// Total input tokens above which `long_context` applies to the whole turn. 0 turns it off.
    pub long_context_threshold: u64,
    pub long_context: Option<TokenRates>,
}

/// Tokens of one turn, each counted once: `input_tokens` leaves out cached tokens, and
/// `output_tokens` leaves out reasoning.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Usage {
    pub input_tokens: u32,
    pub cache_read_tokens: u32,
    pub cache_write_tokens: u32,
    pub output_tokens: u32,
    pub reasoning_tokens: u32,
}

/// $1 per token. Far above any real price.
const MAX_RATE_NUSD: u64 = 1_000_000_000;
const MAX_TOKENS_PER_TURN: u64 = 1_000_000_000;

impl TokenRates {
    fn read(raw: &JsonObject, label: &dyn Display) -> Result<Self> {
        let rate = |name: &str| read_integer(raw.get(name), &format_args!("{label}.{name}"), 0, MAX_RATE_NUSD);
        Ok(Self {
            input: rate("input")?,
            cache_read: rate("cache_read")?,
            cache_write: rate("cache_write")?,
            output: rate("output")?,
        })
    }

    fn to_json(self) -> JsonObject {
        JsonObject::new()
            .with("input", self.input)
            .with("cache_read", self.cache_read)
            .with("cache_write", self.cache_write)
            .with("output", self.output)
    }
}

impl Pricing {
    pub fn read(value: Option<&Json>, label: &dyn Display) -> Result<Self> {
        let raw = read_record(value, label)?;
        let zero = Json::from(0u32);
        let threshold = raw.get("long_context_threshold").filter(|value| **value != Json::Null).unwrap_or(&zero);
        let long_context_threshold =
            read_integer(Some(threshold), &format_args!("{label}.long_context_threshold"), 0, MAX_SAFE_INTEGER)?;
        let rates = TokenRates::read(raw, label)?;
        let long_context = if long_context_threshold > 0 {
            let label = format!("{label}.long_context");
            Some(TokenRates::read(read_record(raw.get("long_context"), &label)?, &label)?)
        } else {
            None
        };
        Ok(Self { rates, long_context_threshold, long_context })
    }

    pub fn to_json(&self) -> JsonObject {
        self.rates
            .to_json()
            .with("long_context_threshold", self.long_context_threshold)
            .with_some("long_context", self.long_context.map(TokenRates::to_json))
    }

    fn rates_for(&self, input_tokens: u64) -> &TokenRates {
        let is_long = self.long_context_threshold > 0 && input_tokens > self.long_context_threshold;
        self.long_context.as_ref().filter(|_| is_long).unwrap_or(&self.rates)
    }
}

impl Usage {
    pub fn read(value: Option<&Json>, label: &dyn Display) -> Result<Self> {
        let raw = read_record(value, label)?;
        let count =
            |name: &str| read_integer(raw.get(name), &format_args!("{label}.{name}"), 0, MAX_TOKENS_PER_TURN);
        Ok(Self {
            input_tokens: count("input_tokens")?,
            cache_read_tokens: count("cache_read_tokens")?,
            cache_write_tokens: count("cache_write_tokens")?,
            output_tokens: count("output_tokens")?,
            reasoning_tokens: count("reasoning_tokens")?,
        })
    }

    pub(crate) fn add_json(&self, json: JsonObject) -> JsonObject {
        json.with("input_tokens", self.input_tokens)
            .with("cache_read_tokens", self.cache_read_tokens)
            .with("cache_write_tokens", self.cache_write_tokens)
            .with("output_tokens", self.output_tokens)
            .with("reasoning_tokens", self.reasoning_tokens)
    }

    pub fn to_json(&self) -> JsonObject {
        self.add_json(JsonObject::new())
    }

    pub fn total_input_tokens(&self) -> u64 {
        [self.input_tokens, self.cache_read_tokens, self.cache_write_tokens].map(u64::from).iter().sum()
    }

    pub fn total_output_tokens(&self) -> u64 {
        [self.output_tokens, self.reasoning_tokens].map(u64::from).iter().sum()
    }
}

/// `count * rate`, which 96 bits always hold.
fn cost(count: u64, rate: u32) -> u128 {
    u128::from(count).saturating_mul(u128::from(rate))
}

pub fn turn_nanodollars(usage: &Usage, pricing: &Pricing) -> u128 {
    let rates = pricing.rates_for(usage.total_input_tokens());
    [
        cost(usage.input_tokens.into(), rates.input),
        cost(usage.cache_read_tokens.into(), rates.cache_read),
        cost(usage.cache_write_tokens.into(), rates.cache_write),
        cost(usage.total_output_tokens(), rates.output),
    ]
    .iter()
    .sum()
}

/// Fewer bytes per token than text or code in practice, so the estimate errs on the high side.
const MIN_BYTES_PER_TOKEN: u64 = 3;

/// The most one turn is expected to cost, from the size of its request body. A seller holds this much
/// of the reserve free before it starts the turn.
pub fn turn_ceiling_nanodollars(body_bytes: u64, max_output_tokens: u32, pricing: &Pricing) -> u128 {
    let tokens = body_bytes.div_ceil(MIN_BYTES_PER_TOKEN);
    let rates = pricing.rates_for(tokens);
    let input = cost(tokens, rates.input.max(rates.cache_write));
    input.saturating_add(cost(max_output_tokens.into(), rates.output))
}

/// Input tokens that a chat template and tool preamble may add on top of the request's own bytes.
const TEMPLATE_TOKEN_ALLOWANCE: u64 = 4_096;

/// The most input a buyer pays for: no tokenizer makes more than one token out of a byte.
pub fn max_billable_input_tokens(body_bytes: u64) -> u64 {
    body_bytes.saturating_add(TEMPLATE_TOKEN_ALLOWANCE)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BillingLimits {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub nusd: u128,
}

fn waive(count: &mut u32, excess: u128) -> u128 {
    let cut = u32::try_from(excess).map_or(*count, |excess| excess.min(*count));
    *count = count.saturating_sub(cut);
    excess.saturating_sub(cut.into())
}

/// Waives the tokens above the limits, which the buyer would refuse to pay for.
pub fn limit_usage(usage: &Usage, pricing: &Pricing, limits: &BillingLimits) -> Usage {
    type Count = fn(&mut Usage) -> &mut u32;
    type Rate = fn(&TokenRates) -> u32;

    let mut billed = *usage;
    let mut excess = u128::from(billed.total_output_tokens().saturating_sub(limits.output_tokens));
    for count in [&mut billed.output_tokens, &mut billed.reasoning_tokens] {
        excess = waive(count, excess);
    }
    let mut excess = u128::from(billed.total_input_tokens().saturating_sub(limits.input_tokens));
    for count in [&mut billed.input_tokens, &mut billed.cache_write_tokens, &mut billed.cache_read_tokens] {
        excess = waive(count, excess);
    }

    let by_kind: [(Count, Rate); 5] = [
        (|usage| &mut usage.output_tokens, |rates| rates.output),
        (|usage| &mut usage.reasoning_tokens, |rates| rates.output),
        (|usage| &mut usage.input_tokens, |rates| rates.input),
        (|usage| &mut usage.cache_write_tokens, |rates| rates.cache_write),
        (|usage| &mut usage.cache_read_tokens, |rates| rates.cache_read),
    ];
    for (count, rate) in by_kind {
        let excess = turn_nanodollars(&billed, pricing).saturating_sub(limits.nusd);
        if excess == 0 {
            break;
        }
        // Read anew each time: with less input the turn may fall back to the lower rates.
        let rate = u128::from(rate(pricing.rates_for(billed.total_input_tokens())));
        if rate > 0 {
            waive(count(&mut billed), excess.div_ceil(rate));
        }
    }
    billed
}

pub fn nanodollars_to_stroops_ceil(nusd: u128) -> u128 {
    nusd.div_ceil(NUSD_PER_STROOP)
}

/// Adds up one channel.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ChannelMeter {
    cumulative_nusd: u128,
}

impl ChannelMeter {
    pub fn new(cumulative_nusd: u128) -> Self {
        Self { cumulative_nusd }
    }

    pub fn cumulative_nusd(&self) -> u128 {
        self.cumulative_nusd
    }

    pub fn cumulative_stroops(&self) -> u128 {
        nanodollars_to_stroops_ceil(self.cumulative_nusd)
    }

    /// Adds one turn and returns what it cost in nanodollars.
    pub fn add_turn(&mut self, usage: &Usage, pricing: &Pricing) -> Result<u128> {
        let turn = turn_nanodollars(usage, pricing);
        self.cumulative_nusd = self
            .cumulative_nusd
            .checked_add(turn)
            .ok_or_else(|| Error::new(ErrorKind::Range, "The channel's total is too large"))?;
        Ok(turn)
    }
}
