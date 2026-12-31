"""Curated multi-provider model catalog, allowlist, and USDC margin pricing for Starcast Tier B relays.

Supports both:
  1. **Direct first-party lab APIs & custom OpenAI-compatible servers** (auto-enabled whenever
     matching API keys or custom base URL env vars are set):
     - OpenAI (`OPENAI_API_KEY`): `gpt-6.2-sol`, `gpt-6.3-astra`, `gpt-6-luna`
     - Anthropic (`ANTHROPIC_API_KEY`): `claude-sonnet-5.5`, `claude-opus-5.5`,
       `claude-haiku-5.5`, `claude-fable-5.2`
     - xAI (`XAI_API_KEY`): `grok-4.7`
     - DeepSeek (`DEEPSEEK_API_KEY`): `deepseek-flash`, `deepseek-v4-pro`
     - Google Gemini (`GEMINI_API_KEY`): `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`
     - Hosted open models (`FEATHERLESS_API_KEY`): seven models, which an operator can also offer for
       free (`free_tier.py`)
     - Custom OpenAI-compatible (`STARCAST_CUSTOM_OPENAI_BASE_URL` + `STARCAST_CUSTOM_OPENAI_MODELS`):
       self-hosted vLLM/SGLang/Modal/RunPod or any OpenAI-compatible server
  2. **Amazon Bedrock ConverseStream** (default when no direct-API keys are set, or hybrid when
     `STARCAST_BEDROCK_ENABLED=1`):
     17 live-verified eligible `eu-north-1` models (10 in-Region `ON_DEMAND` + 7 `eu.*` profiles)
     with live `eu-north-1` AWS Pricing API rates.

Operators can override or narrow the allowlist via:
  - `STARCAST_DIRECT_PROVIDERS`: comma-separated subset (`openai,anthropic,xai,deepseek,gemini,open-models,custom`),
    `all` (auto-detect from env keys), or `none` (disable direct-API auto-discovery)
  - `STARCAST_BEDROCK_ENABLED`: `1`/`true` (always include Bedrock), `0`/`false` (disable Bedrock),
    or `auto` (default: include Bedrock when no direct-API providers are active)
  - `STARCAST_RELAY_MODELS_FILE` / `STARCAST_BEDROCK_MODELS_FILE`: JSON file of model specs
  - `STARCAST_RELAY_MODELS` / `STARCAST_BEDROCK_MODELS`: comma-separated aliases or upstream IDs
  - `STARCAST_RELAY_DEFAULT_MODEL` / `STARCAST_BEDROCK_DEFAULT_MODEL`: default alias or upstream ID
  - `STARCAST_BEDROCK_IN_REGION_ONLY=1`: restrict Bedrock entries to in-Region ON_DEMAND models
  - `MPP_MARGIN_MULTIPLIER`: relay margin multiplier (default 1.10 = 10% markup)
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import pathlib
from dataclasses import dataclass, fields, replace
from decimal import Decimal, ROUND_CEILING
from typing import Any, Dict, Iterable, List, Optional, Tuple

DEFAULT_BEDROCK_REGION = "eu-north-1"
DEFAULT_BEDROCK_MODEL_ALIAS = "gpt-oss-120b"
CATALOG_ROOT_DOMAIN_TAG = b"STARCAST_BEDROCK_RELAY_CATALOG_V1\x00"

BACKEND_BEDROCK = "bedrock"
BACKEND_OPENAI_COMPAT = "openai_compat"
BACKEND_OPENAI_RESPONSES = "openai_responses"
BACKEND_ANTHROPIC = "anthropic"
VALID_BACKENDS: Tuple[str, ...] = (
    BACKEND_BEDROCK,
    BACKEND_OPENAI_COMPAT,
    BACKEND_OPENAI_RESPONSES,
    BACKEND_ANTHROPIC,
)

DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1"
DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1"
DEFAULT_XAI_BASE_URL = "https://api.x.ai/v1"
DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1"
DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai"
DEFAULT_OPEN_MODELS_BASE_URL = "https://api.featherless.ai/v1"
# The service that hosts other makers' models. Buyers see this id, never the service's name.
OPEN_MODELS_HOST = "open-models"

# Payments are in USDC (7 decimals), so one on-chain unit ("stroop" on the wire) is $0.0000001.
UNITS_PER_USD = 10_000_000
DEFAULT_MARGIN_MULTIPLIER = 1.10


def configured_margin_multiplier() -> float:
    raw = os.environ.get("MPP_MARGIN_MULTIPLIER", "").strip()
    if raw:
        try:
            val = float(raw)
            if math.isfinite(val) and val >= 1.0:
                return val
        except ValueError:
            pass
    return DEFAULT_MARGIN_MULTIPLIER


def usd_per_1m_to_stroops_per_token(
    usd_per_1m: float,
    margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
) -> int:
    """Convert USD per 1M tokens into USDC units per token: ceil(usd_per_1m * margin * 10), at least 1.

    Exact Decimal math. One unit per token is $0.10 per 1M tokens, so any cheaper rate rounds
    up to that floor; this granularity is accepted for now.
    """
    if usd_per_1m <= 0.0:
        return 1
    margin = margin_multiplier if (math.isfinite(margin_multiplier) and margin_multiplier >= 1.0) else DEFAULT_MARGIN_MULTIPLIER
    units = Decimal(str(usd_per_1m)) * Decimal(str(margin)) * Decimal(UNITS_PER_USD) / Decimal(1_000_000)
    return max(1, int(units.to_integral_value(rounding=ROUND_CEILING)))


def _stroops_per_1m(usd_per_1m: float, multiplier: float, margin: float) -> int:
    units = Decimal(str(usd_per_1m)) * Decimal(str(multiplier)) * Decimal(str(margin)) * Decimal(UNITS_PER_USD)
    return int(units.to_integral_value(rounding=ROUND_CEILING))


def ceil_div(numerator: int, denominator: int) -> int:
    return -(-numerator // denominator)


def rates_for_prompt(usage_rates: Dict[str, Any], prompt_tokens: int) -> Tuple[Dict[str, Any], bool]:
    """The rates that apply to the whole request, and whether they are the long-prompt ones."""
    long_prompt = usage_rates["long_prompt"]
    is_long = long_prompt is not None and prompt_tokens > long_prompt["over_tokens"]
    return (long_prompt if is_long else usage_rates), is_long


def usage_cost_stroops(
    usage_rates: Dict[str, Any],
    *,
    input_tokens: int,
    cache_read_tokens: int,
    cache_write_tokens: int,
    output_tokens: int,
) -> int:
    """Cost of one reply in USDC units (docs/RELAY.md, "The charge"). The input counts must not overlap."""
    rates, _ = rates_for_prompt(usage_rates, input_tokens + cache_read_tokens + cache_write_tokens)
    return ceil_div(
        input_tokens * rates["input_stroops_per_1m"]
        + cache_read_tokens * rates["cache_read_stroops_per_1m"]
        + cache_write_tokens * rates["cache_write_stroops_per_1m"]
        + output_tokens * rates["output_stroops_per_1m"],
        1_000_000,
    )


class UnknownBedrockModelError(ValueError):
    """Raised when a requested model is not present in the gateway allowlist."""

    def __init__(self, requested: str, available_aliases: List[str]) -> None:
        self.requested = requested
        self.available_aliases = available_aliases
        sample = ", ".join(available_aliases[:10])
        suffix = f" (+{len(available_aliases) - 10} more)" if len(available_aliases) > 10 else ""
        super().__init__(
            f"Unknown or disallowed Bedrock model '{requested}'. Allowed models: {sample}{suffix}."
        )


@dataclass(frozen=True)
class FreeLimits:
    """How many free replies a model gives each person a day, and how long each may be."""

    guest_daily_turns: int
    guest_max_tokens: int
    wallet_daily_turns: int
    wallet_max_tokens: int


@dataclass(frozen=True)
class BedrockModelSpec:
    alias: str
    bedrock_model_id: str
    provider: str
    access_type: str  # "on_demand" | "inference_profile_eu" | "inference_profile_global" | "direct_api"
    max_context_tokens: int
    max_output_tokens: int
    supports_tools: bool = True
    supports_prompt_caching: bool = False
    cache_min_tokens: int = 1024
    supports_tool_cache_point: bool = False
    supports_both_temp_and_top_p: bool = True
    supports_custom_sampling: bool = True
    supports_assistant_prefill: bool = True
    requires_anthropic_use_case: bool = False
    input_usd_per_1m: float = 0.50
    output_usd_per_1m: float = 1.50
    cache_read_usd_per_1m: Optional[float] = None
    cache_write_usd_per_1m: Optional[float] = None
    # Some providers bill the whole request at higher rates once the prompt, cached tokens
    # included, is longer than `long_prompt_over_tokens`.
    long_prompt_over_tokens: Optional[int] = None
    long_prompt_input_multiplier: float = 1.0  # applies to cache reads and writes too
    long_prompt_output_multiplier: float = 1.0
    backend: str = BACKEND_BEDROCK
    upstream_provider_id: str = "bedrock"
    upstream_base_url: Optional[str] = None
    api_key_env: Optional[str] = None
    uses_max_completion_tokens: bool = False
    supports_stream_options: bool = True
    supports_reasoning_effort: bool = False
    display_name: Optional[str] = None
    is_abliterated: bool = False
    # None means that every reply is paid, which has to stay the default.
    free: Optional[FreeLimits] = None

    @property
    def upstream_model_id(self) -> str:
        return self.bedrock_model_id

    @property
    def upstream_label(self) -> str:
        """How an error names the service behind this model."""
        if self.upstream_provider_id == OPEN_MODELS_HOST:
            return "The upstream provider"
        return f"Upstream provider '{self.provider}'"

    @property
    def is_bedrock(self) -> bool:
        return self.backend == BACKEND_BEDROCK

    @property
    def effective_cache_read_usd_per_1m(self) -> float:
        if self.cache_read_usd_per_1m is not None:
            return self.cache_read_usd_per_1m
        return round(self.input_usd_per_1m * 0.10, 6)

    @property
    def effective_cache_write_usd_per_1m(self) -> float:
        if self.cache_write_usd_per_1m is not None:
            return self.cache_write_usd_per_1m
        return round(self.input_usd_per_1m * 1.25, 6)

    def split_input_tokens(self, input_tokens: int, cache_read_tokens: int, cache_write_tokens: int) -> Tuple[int, int, int]:
        """Split reported usage into (uncached, cache-read, cache-write) tokens that never overlap.

        OpenAI-style APIs count cached tokens inside the input total. Anthropic and Bedrock report
        them next to it.
        """
        total, read, write = (max(0, int(n)) for n in (input_tokens, cache_read_tokens, cache_write_tokens))
        if self.backend in (BACKEND_OPENAI_COMPAT, BACKEND_OPENAI_RESPONSES):
            return max(0, total - read - write), read, write
        return total, read, write

    def is_long_prompt(self, prompt_tokens: int) -> bool:
        return self.long_prompt_over_tokens is not None and prompt_tokens > self.long_prompt_over_tokens

    def input_price_per_token_stroops(self, margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER) -> int:
        return usd_per_1m_to_stroops_per_token(self.input_usd_per_1m, margin_multiplier)

    def output_price_per_token_stroops(self, margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER) -> int:
        return usd_per_1m_to_stroops_per_token(self.output_usd_per_1m, margin_multiplier)

    def estimate_turn_cost_stroops(
        self,
        *,
        input_tokens: int,
        output_tokens: int,
        cache_read_tokens: int = 0,
        cache_write_tokens: int = 0,
        margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
    ) -> int:
        """Compute the total USDC units (1e-7 USD) for one turn from the usage its provider reported."""
        in_tok, cr_tok, cw_tok = self.split_input_tokens(input_tokens, cache_read_tokens, cache_write_tokens)
        return usage_cost_stroops(
            self.usage_rates(margin_multiplier),
            input_tokens=in_tok,
            cache_read_tokens=cr_tok,
            cache_write_tokens=cw_tok,
            output_tokens=max(0, int(output_tokens)),
        )

    def usage_rates(self, margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER) -> Dict[str, Any]:
        """USDC units per million tokens, margin included. Integers, so every client computes the same bill."""
        margin = margin_multiplier if (math.isfinite(margin_multiplier) and margin_multiplier >= 1.0) else DEFAULT_MARGIN_MULTIPLIER

        def tier(input_multiplier: float, output_multiplier: float) -> Dict[str, int]:
            return {
                "input_stroops_per_1m": _stroops_per_1m(self.input_usd_per_1m, input_multiplier, margin),
                "cache_read_stroops_per_1m": _stroops_per_1m(
                    self.effective_cache_read_usd_per_1m, input_multiplier, margin
                ),
                "cache_write_stroops_per_1m": _stroops_per_1m(
                    self.effective_cache_write_usd_per_1m, input_multiplier, margin
                ),
                "output_stroops_per_1m": _stroops_per_1m(self.output_usd_per_1m, output_multiplier, margin),
            }

        return {
            **tier(1.0, 1.0),
            "long_prompt": (
                {
                    "over_tokens": self.long_prompt_over_tokens,
                    **tier(self.long_prompt_input_multiplier, self.long_prompt_output_multiplier),
                }
                if self.long_prompt_over_tokens is not None
                else None
            ),
        }

    def to_public_dict(
        self,
        price_per_token_stroops: Optional[int],
        region: str,
        *,
        margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
    ) -> Dict[str, Any]:
        in_stroops = self.input_price_per_token_stroops(margin_multiplier)
        out_stroops = self.output_price_per_token_stroops(margin_multiplier)
        effective_price = int(price_per_token_stroops) if price_per_token_stroops is not None else out_stroops
        return {
            "id": self.alias,
            "alias": self.alias,
            "display_name": self.display_name,
            "is_abliterated": self.is_abliterated,
            "bedrock_model_id": self.bedrock_model_id,
            "upstream_model_id": self.bedrock_model_id,
            "backend": self.backend,
            "upstream_provider_id": self.upstream_provider_id,
            "provider": self.provider,
            "access_type": self.access_type,
            "region": region if self.is_bedrock else "direct",
            "max_context_tokens": self.max_context_tokens,
            "max_output_tokens": self.max_output_tokens,
            "supports_tools": self.supports_tools,
            "supports_prompt_caching": self.supports_prompt_caching,
            "supports_tool_cache_point": self.supports_tool_cache_point,
            "supports_custom_sampling": self.supports_custom_sampling,
            "supports_assistant_prefill": self.supports_assistant_prefill,
            "supports_reasoning_effort": self.supports_reasoning_effort,
            "cache_min_tokens": self.cache_min_tokens if self.supports_prompt_caching else None,
            "price_per_token_stroops": effective_price,
            "model_price_per_token_stroops": out_stroops,
            "input_price_per_token_stroops": in_stroops,
            "output_price_per_token_stroops": out_stroops,
            "input_usd_per_1m": self.input_usd_per_1m,
            "output_usd_per_1m": self.output_usd_per_1m,
            "cache_read_usd_per_1m": self.effective_cache_read_usd_per_1m if self.supports_prompt_caching else None,
            "cache_write_usd_per_1m": self.effective_cache_write_usd_per_1m if self.supports_prompt_caching else None,
            "usage_rates": self.usage_rates(margin_multiplier),
            "long_prompt": (
                {
                    "over_tokens": self.long_prompt_over_tokens,
                    "input_multiplier": self.long_prompt_input_multiplier,
                    "output_multiplier": self.long_prompt_output_multiplier,
                }
                if self.long_prompt_over_tokens is not None
                else None
            ),
            "margin_multiplier": margin_multiplier,
            "verification_mode": "unverified_relay",
            "requires_anthropic_use_case": self.requires_anthropic_use_case,
        }


# Curated live-verified eligible models in `eu-north-1` (10 in-Region ON_DEMAND + 7 eu.* profiles = 17).
# Rates match the live AWS Pricing API for `eu-north-1` Standard on-demand inference.
DEFAULT_EU_NORTH_1_MODELS: Tuple[BedrockModelSpec, ...] = (
    # --- In-Region ON_DEMAND foundation models (`eu-north-1`) ---
    BedrockModelSpec(
        alias="gpt-oss-120b",
        bedrock_model_id="openai.gpt-oss-120b-1:0",
        provider="OpenAI",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.15,
        output_usd_per_1m=0.60,
    ),
    BedrockModelSpec(
        alias="qwen3-coder-480b",
        bedrock_model_id="qwen.qwen3-coder-480b-a35b-v1:0",
        provider="Qwen",
        access_type="on_demand",
        max_context_tokens=262_144,
        max_output_tokens=8_192,
        input_usd_per_1m=0.45,
        output_usd_per_1m=1.80,
    ),
    BedrockModelSpec(
        alias="qwen3-235b",
        bedrock_model_id="qwen.qwen3-235b-a22b-2507-v1:0",
        provider="Qwen",
        access_type="on_demand",
        max_context_tokens=262_144,
        max_output_tokens=8_192,
        input_usd_per_1m=0.22,
        output_usd_per_1m=0.88,
    ),
    BedrockModelSpec(
        alias="glm-5",
        bedrock_model_id="zai.glm-5",
        provider="Z.AI",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=1.20,
        output_usd_per_1m=3.84,
    ),
    BedrockModelSpec(
        alias="glm-4.7-flash",
        bedrock_model_id="zai.glm-4.7-flash",
        provider="Z.AI",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.08,
        output_usd_per_1m=0.48,
    ),
    BedrockModelSpec(
        alias="kimi-k2.5",
        bedrock_model_id="moonshotai.kimi-k2.5",
        provider="Moonshot AI",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.72,
        output_usd_per_1m=3.60,
    ),
    BedrockModelSpec(
        alias="minimax-m2.5",
        bedrock_model_id="minimax.minimax-m2.5",
        provider="MiniMax",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.36,
        output_usd_per_1m=1.44,
    ),
    BedrockModelSpec(
        alias="devstral-2-123b",
        bedrock_model_id="mistral.devstral-2-123b",
        provider="Mistral AI",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.48,
        output_usd_per_1m=2.40,
    ),
    BedrockModelSpec(
        alias="nemotron-super-3-120b",
        bedrock_model_id="nvidia.nemotron-super-3-120b",
        provider="NVIDIA",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.18,
        output_usd_per_1m=0.78,
    ),
    BedrockModelSpec(
        alias="nova-lite",
        bedrock_model_id="amazon.nova-lite-v1:0",
        provider="Amazon",
        access_type="on_demand",
        max_context_tokens=300_000,
        max_output_tokens=5_120,
        supports_prompt_caching=True,
        cache_min_tokens=1_536,
        supports_tool_cache_point=False,
        input_usd_per_1m=0.065,
        output_usd_per_1m=0.26,
        cache_read_usd_per_1m=0.01625,
    ),
    # --- EU Cross-Region Inference Profiles (`eu.*`, verified eligible in `eu-north-1`) ---
    BedrockModelSpec(
        alias="nova-2-lite",
        bedrock_model_id="eu.amazon.nova-2-lite-v1:0",
        provider="Amazon",
        access_type="inference_profile_eu",
        max_context_tokens=300_000,
        max_output_tokens=8_192,
        supports_prompt_caching=True,
        cache_min_tokens=1_024,
        supports_tool_cache_point=False,
        input_usd_per_1m=0.363,
        output_usd_per_1m=2.992,
        cache_read_usd_per_1m=0.09075,
    ),
    BedrockModelSpec(
        alias="nova-pro",
        bedrock_model_id="eu.amazon.nova-pro-v1:0",
        provider="Amazon",
        access_type="inference_profile_eu",
        max_context_tokens=300_000,
        max_output_tokens=5_120,
        supports_prompt_caching=True,
        cache_min_tokens=1_024,
        supports_tool_cache_point=False,
        input_usd_per_1m=0.87,
        output_usd_per_1m=3.48,
        cache_read_usd_per_1m=0.2175,
    ),
    BedrockModelSpec(
        alias="nova-micro",
        bedrock_model_id="eu.amazon.nova-micro-v1:0",
        provider="Amazon",
        access_type="inference_profile_eu",
        max_context_tokens=128_000,
        max_output_tokens=5_120,
        supports_prompt_caching=True,
        cache_min_tokens=1_536,
        supports_tool_cache_point=False,
        input_usd_per_1m=0.038,
        output_usd_per_1m=0.152,
        cache_read_usd_per_1m=0.0095,
    ),
    BedrockModelSpec(
        alias="pixtral-large",
        bedrock_model_id="eu.mistral.pixtral-large-2502-v1:0",
        provider="Mistral AI",
        access_type="inference_profile_eu",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=2.00,
        output_usd_per_1m=6.00,
    ),
    BedrockModelSpec(
        alias="claude-opus-4-6",
        bedrock_model_id="eu.anthropic.claude-opus-4-6-v1",
        provider="Anthropic",
        access_type="inference_profile_eu",
        max_context_tokens=200_000,
        max_output_tokens=64_000,
        supports_prompt_caching=True,
        cache_min_tokens=4_096,
        supports_tool_cache_point=True,
        supports_both_temp_and_top_p=False,
        supports_assistant_prefill=False,
        requires_anthropic_use_case=True,
        input_usd_per_1m=5.50,
        output_usd_per_1m=27.50,
        cache_read_usd_per_1m=0.55,
    ),
    BedrockModelSpec(
        alias="claude-sonnet-4-6",
        bedrock_model_id="eu.anthropic.claude-sonnet-4-6",
        provider="Anthropic",
        access_type="inference_profile_eu",
        max_context_tokens=200_000,
        max_output_tokens=64_000,
        supports_prompt_caching=True,
        cache_min_tokens=2_048,
        supports_tool_cache_point=True,
        supports_both_temp_and_top_p=False,
        supports_assistant_prefill=False,
        requires_anthropic_use_case=True,
        input_usd_per_1m=3.30,
        output_usd_per_1m=16.50,
        cache_read_usd_per_1m=0.33,
    ),
    BedrockModelSpec(
        alias="claude-haiku-4-5",
        bedrock_model_id="eu.anthropic.claude-haiku-4-5-20251001-v1:0",
        provider="Anthropic",
        access_type="inference_profile_eu",
        max_context_tokens=200_000,
        max_output_tokens=64_000,
        supports_prompt_caching=True,
        cache_min_tokens=4_096,
        supports_tool_cache_point=True,
        supports_both_temp_and_top_p=False,
        supports_assistant_prefill=True,
        requires_anthropic_use_case=True,
        input_usd_per_1m=1.10,
        output_usd_per_1m=5.50,
        cache_read_usd_per_1m=0.11,
    ),
)


# Curated first-party direct-API model catalogs (auto-enabled when matching API keys are set).
DIRECT_PROVIDER_CONFIG: Dict[str, Dict[str, str]] = {
    "openai": {
        "api_key_env": "OPENAI_API_KEY",
        "base_url_env": "OPENAI_BASE_URL",
        "default_base_url": DEFAULT_OPENAI_BASE_URL,
    },
    "anthropic": {
        "api_key_env": "ANTHROPIC_API_KEY",
        "base_url_env": "ANTHROPIC_BASE_URL",
        "default_base_url": DEFAULT_ANTHROPIC_BASE_URL,
    },
    "xai": {
        "api_key_env": "XAI_API_KEY",
        "base_url_env": "XAI_BASE_URL",
        "default_base_url": DEFAULT_XAI_BASE_URL,
    },
    "deepseek": {
        "api_key_env": "DEEPSEEK_API_KEY",
        "base_url_env": "DEEPSEEK_BASE_URL",
        "default_base_url": DEFAULT_DEEPSEEK_BASE_URL,
    },
    "gemini": {
        "api_key_env": "GEMINI_API_KEY",
        "base_url_env": "GEMINI_BASE_URL",
        "default_base_url": DEFAULT_GEMINI_BASE_URL,
    },
    OPEN_MODELS_HOST: {
        "api_key_env": "FEATHERLESS_API_KEY",
        "base_url_env": "FEATHERLESS_BASE_URL",
        "default_base_url": DEFAULT_OPEN_MODELS_BASE_URL,
    },
}


def _open_model(
    alias: str, model_id: str, name: str, usd: Tuple[float, float], context: int, free: FreeLimits, **extra: Any
) -> BedrockModelSpec:
    return BedrockModelSpec(
        alias=alias,
        bedrock_model_id=model_id,
        access_type="direct_api",
        max_context_tokens=context,
        max_output_tokens=4_096,
        input_usd_per_1m=usd[0],
        output_usd_per_1m=usd[1],
        # One input price, cached or not. The defaults would add a surcharge for storing it.
        cache_read_usd_per_1m=usd[0],
        cache_write_usd_per_1m=usd[0],
        backend=BACKEND_OPENAI_COMPAT,
        upstream_provider_id=OPEN_MODELS_HOST,
        upstream_base_url=DEFAULT_OPEN_MODELS_BASE_URL,
        api_key_env="FEATHERLESS_API_KEY",
        display_name=name,
        free=free,
        **{"provider": "Open community", "is_abliterated": True, **extra},
    )


# The dearer the model, the fewer and shorter its free replies.
OPEN_MODELS: Tuple[BedrockModelSpec, ...] = (
    # Bedrock lists this model too, and an alias has to be unique across a relay's providers.
    _open_model(
        "open-glm-4.7-flash", "zai-org/GLM-4.7-Flash", "GLM-4.7-Flash",
        (0.0653, 0.40), 202_752, FreeLimits(25, 2_048, 120, 4_096),
        provider="Z.AI", is_abliterated=False,
    ),
    _open_model(
        "gemma-4-31b-abliterated", "huihui-ai/Huihui-gemma-4-31B-it-abliterated-v2", "Gemma 4 31B Abliterated",
        (0.12, 0.36), 32_768, FreeLimits(25, 2_048, 120, 4_096),
    ),
    _open_model(
        "llama-3.1-8b-abliterated", "mlabonne/Meta-Llama-3.1-8B-Instruct-abliterated", "Llama 3.1 8B Abliterated",
        (0.05, 0.08), 32_768, FreeLimits(50, 2_048, 250, 4_096),
    ),
    _open_model(
        "gemma-4-26b-a4b-abliterated", "Blackroot/Gemma-4-26B-A4B-Preserving-Abliteration",
        "Gemma 4 26B-A4B Abliterated", (0.40, 0.80), 32_768, FreeLimits(12, 1_536, 60, 3_072),
    ),
    _open_model(
        "qwen3-14b-abliterated", "huihui-ai/Huihui-Qwen3-14B-abliterated-v2", "Qwen3 14B Abliterated",
        (0.48, 0.96), 32_768, FreeLimits(10, 1_536, 50, 3_072),
    ),
    _open_model(
        "muse-glimmer-30b-uncensored", "OpenUncensored/Muse-Glimmer-1.5-30B-Uncensored",
        "Muse Glimmer 30B Uncensored", (0.30, 1.10), 131_072, FreeLimits(10, 1_536, 50, 3_072),
        supports_tools=False,
    ),
    _open_model(
        "llama-3.3-70b-abliterated", "huihui-ai/Llama-3.3-70B-Instruct-abliterated", "Llama 3.3 70B Abliterated",
        (0.65, 0.75), 32_768, FreeLimits(8, 1_024, 35, 2_048),
    ),
    _open_model(
        "open-deepseek-v4-flash", "deepseek-ai/DeepSeek-V4-Flash", "DeepSeek V4 Flash",
        (0.14, 0.28), 262_144, FreeLimits(25, 2_048, 120, 4_096),
        provider="DeepSeek", is_abliterated=False,
    ),
    _open_model(
        "open-deepseek-v4.1-flash", "deepseek-ai/DeepSeek-V4.1-Flash-1214", "DeepSeek V4.1 Flash",
        (0.10, 0.60), 1_048_576, FreeLimits(20, 2_048, 100, 4_096),
        provider="DeepSeek", is_abliterated=False, supports_tools=False,
    ),
    _open_model(
        "open-glm-5.3-flash", "zai-org/GLM-5.3-Flash", "GLM-5.3-Flash",
        (0.15, 0.50), 262_144, FreeLimits(20, 2_048, 100, 4_096),
        provider="Z.AI", is_abliterated=False,
    ),
    _open_model(
        "open-qwen3.8-flash-next", "Qwen/Qwen3.8-Flash-Next", "Qwen3.8 Flash Next",
        (0.15, 0.50), 262_144, FreeLimits(20, 2_048, 100, 4_096),
        provider="Qwen", is_abliterated=False,
    ),
    _open_model(
        "open-qwen3-coder-next", "Qwen/Qwen3-Coder-Next", "Qwen3 Coder Next",
        (0.16, 1.15), 32_768, FreeLimits(12, 1_536, 60, 3_072),
        provider="Qwen", is_abliterated=False,
    ),
    _open_model(
        "open-qwen4-35b-a3b", "Qwen/Qwen4-35B-A3B", "Qwen4 35B-A3B",
        (0.06, 0.36), 1_048_576, FreeLimits(25, 2_048, 120, 4_096),
        provider="Qwen", is_abliterated=False, supports_tools=False,
    ),
    _open_model(
        "open-gemma-4-31b", "google/gemma-4-31B-it", "Gemma 4 31B",
        (0.12, 0.36), 262_144, FreeLimits(25, 2_048, 120, 4_096),
        provider="Google", is_abliterated=False,
    ),
    _open_model(
        "open-gpt-oss-120b", "openai/gpt-oss-120b", "GPT-OSS 120B",
        (0.15, 0.60), 131_072, FreeLimits(20, 2_048, 100, 4_096),
        provider="OpenAI", is_abliterated=False, supports_tools=False,
    ),
)

DIRECT_PROVIDER_CATALOGS: Dict[str, Tuple[BedrockModelSpec, ...]] = {
    OPEN_MODELS_HOST: OPEN_MODELS,
    "openai": (
        BedrockModelSpec(
            alias="gpt-6.2-sol",
            bedrock_model_id="gpt-6.2-sol",
            provider="OpenAI",
            access_type="direct_api",
            max_context_tokens=400_000,
            max_output_tokens=32_768,
            supports_prompt_caching=True,
            supports_custom_sampling=False,
            input_usd_per_1m=2.00,
            output_usd_per_1m=10.00,
            cache_read_usd_per_1m=0.10,
            long_prompt_over_tokens=272_000,
            long_prompt_input_multiplier=2.0,
            long_prompt_output_multiplier=1.5,
            backend=BACKEND_OPENAI_RESPONSES,
            upstream_provider_id="openai",
            upstream_base_url=DEFAULT_OPENAI_BASE_URL,
            api_key_env="OPENAI_API_KEY",
            uses_max_completion_tokens=True,
            supports_reasoning_effort=True,
        ),
        BedrockModelSpec(
            alias="gpt-6.3-astra",
            bedrock_model_id="gpt-6.3-astra",
            provider="OpenAI",
            access_type="direct_api",
            max_context_tokens=1_050_000,
            max_output_tokens=32_768,
            supports_prompt_caching=True,
            supports_custom_sampling=False,
            input_usd_per_1m=8.00,
            output_usd_per_1m=40.00,
            cache_read_usd_per_1m=0.40,
            long_prompt_over_tokens=272_000,
            long_prompt_input_multiplier=2.0,
            long_prompt_output_multiplier=1.5,
            backend=BACKEND_OPENAI_RESPONSES,
            upstream_provider_id="openai",
            upstream_base_url=DEFAULT_OPENAI_BASE_URL,
            api_key_env="OPENAI_API_KEY",
            uses_max_completion_tokens=True,
            supports_reasoning_effort=True,
        ),
        BedrockModelSpec(
            alias="gpt-6-luna",
            bedrock_model_id="gpt-6-luna",
            provider="OpenAI",
            access_type="direct_api",
            max_context_tokens=400_000,
            max_output_tokens=32_768,
            supports_prompt_caching=True,
            supports_custom_sampling=False,
            input_usd_per_1m=0.10,
            output_usd_per_1m=0.50,
            cache_read_usd_per_1m=0.01,
            long_prompt_over_tokens=272_000,
            long_prompt_input_multiplier=2.0,
            long_prompt_output_multiplier=1.5,
            backend=BACKEND_OPENAI_RESPONSES,
            upstream_provider_id="openai",
            upstream_base_url=DEFAULT_OPENAI_BASE_URL,
            api_key_env="OPENAI_API_KEY",
            uses_max_completion_tokens=True,
            supports_reasoning_effort=True,
        ),
    ),
    "anthropic": (
        BedrockModelSpec(
            alias="claude-sonnet-5.5",
            bedrock_model_id="claude-sonnet-5-5",
            provider="Anthropic",
            access_type="direct_api",
            max_context_tokens=1_000_000,
            max_output_tokens=32_768,
            supports_prompt_caching=True,
            cache_min_tokens=1_024,
            supports_tool_cache_point=True,
            supports_both_temp_and_top_p=False,
            supports_custom_sampling=False,
            supports_assistant_prefill=False,
            input_usd_per_1m=2.00,
            output_usd_per_1m=10.00,
            cache_read_usd_per_1m=0.10,
            backend=BACKEND_ANTHROPIC,
            upstream_provider_id="anthropic",
            upstream_base_url=DEFAULT_ANTHROPIC_BASE_URL,
            api_key_env="ANTHROPIC_API_KEY",
            supports_reasoning_effort=True,
        ),
        BedrockModelSpec(
            alias="claude-opus-5.5",
            bedrock_model_id="claude-opus-5-5",
            provider="Anthropic",
            access_type="direct_api",
            max_context_tokens=1_000_000,
            max_output_tokens=32_768,
            supports_prompt_caching=True,
            cache_min_tokens=1_024,
            supports_tool_cache_point=True,
            supports_both_temp_and_top_p=False,
            supports_custom_sampling=False,
            supports_assistant_prefill=False,
            input_usd_per_1m=4.00,
            output_usd_per_1m=20.00,
            cache_read_usd_per_1m=0.20,
            backend=BACKEND_ANTHROPIC,
            upstream_provider_id="anthropic",
            upstream_base_url=DEFAULT_ANTHROPIC_BASE_URL,
            api_key_env="ANTHROPIC_API_KEY",
            supports_reasoning_effort=True,
        ),
        BedrockModelSpec(
            alias="claude-haiku-5.5",
            bedrock_model_id="claude-haiku-5-5",
            provider="Anthropic",
            access_type="direct_api",
            max_context_tokens=1_000_000,
            max_output_tokens=16_384,
            supports_prompt_caching=True,
            cache_min_tokens=1_024,
            supports_tool_cache_point=True,
            supports_both_temp_and_top_p=False,
            supports_custom_sampling=False,
            supports_assistant_prefill=False,
            input_usd_per_1m=0.10,
            output_usd_per_1m=0.50,
            cache_read_usd_per_1m=0.01,
            long_prompt_over_tokens=100_000,
            long_prompt_input_multiplier=5.0,
            long_prompt_output_multiplier=5.0,
            backend=BACKEND_ANTHROPIC,
            upstream_provider_id="anthropic",
            upstream_base_url=DEFAULT_ANTHROPIC_BASE_URL,
            api_key_env="ANTHROPIC_API_KEY",
            supports_reasoning_effort=True,
        ),
        BedrockModelSpec(
            alias="claude-fable-5.2",
            bedrock_model_id="claude-fable-5-2",
            provider="Anthropic",
            access_type="direct_api",
            max_context_tokens=1_000_000,
            max_output_tokens=32_768,
            supports_prompt_caching=True,
            cache_min_tokens=1_024,
            supports_tool_cache_point=True,
            supports_both_temp_and_top_p=False,
            supports_custom_sampling=False,
            supports_assistant_prefill=False,
            input_usd_per_1m=8.00,
            output_usd_per_1m=40.00,
            cache_read_usd_per_1m=0.20,
            backend=BACKEND_ANTHROPIC,
            upstream_provider_id="anthropic",
            upstream_base_url=DEFAULT_ANTHROPIC_BASE_URL,
            api_key_env="ANTHROPIC_API_KEY",
            supports_reasoning_effort=True,
        ),
    ),
    "xai": (
        BedrockModelSpec(
            alias="grok-4.7",
            bedrock_model_id="grok-4.7",
            provider="xAI",
            access_type="direct_api",
            max_context_tokens=500_000,
            max_output_tokens=32_768,
            supports_prompt_caching=True,
            input_usd_per_1m=2.00,
            output_usd_per_1m=6.00,
            cache_read_usd_per_1m=0.50,
            long_prompt_over_tokens=199_999,
            long_prompt_input_multiplier=2.0,
            long_prompt_output_multiplier=2.0,
            backend=BACKEND_OPENAI_COMPAT,
            upstream_provider_id="xai",
            upstream_base_url=DEFAULT_XAI_BASE_URL,
            api_key_env="XAI_API_KEY",
            supports_reasoning_effort=True,
        ),
    ),
    # DeepSeek's off-peak rates, used at all hours: it bills twice as much on weekdays 01:00-04:00
    # and 06:00-10:00 UTC, and the relay absorbs that. It has no separate charge for cache writes.
    "deepseek": (
        BedrockModelSpec(
            alias="deepseek-flash",
            bedrock_model_id="deepseek-flash",
            provider="DeepSeek",
            access_type="direct_api",
            max_context_tokens=1_048_576,
            max_output_tokens=128_000,
            supports_prompt_caching=True,
            input_usd_per_1m=0.15,
            output_usd_per_1m=0.60,
            cache_read_usd_per_1m=0.003,
            cache_write_usd_per_1m=0.15,
            backend=BACKEND_OPENAI_COMPAT,
            upstream_provider_id="deepseek",
            upstream_base_url=DEFAULT_DEEPSEEK_BASE_URL,
            api_key_env="DEEPSEEK_API_KEY",
            supports_reasoning_effort=True,
        ),
        BedrockModelSpec(
            alias="deepseek-v4-pro",
            bedrock_model_id="deepseek-v4-pro",
            provider="DeepSeek",
            access_type="direct_api",
            max_context_tokens=1_048_576,
            max_output_tokens=65_536,
            supports_prompt_caching=True,
            input_usd_per_1m=0.66,
            output_usd_per_1m=1.98,
            cache_read_usd_per_1m=0.022,
            cache_write_usd_per_1m=0.66,
            backend=BACKEND_OPENAI_COMPAT,
            upstream_provider_id="deepseek",
            upstream_base_url=DEFAULT_DEEPSEEK_BASE_URL,
            api_key_env="DEEPSEEK_API_KEY",
            supports_reasoning_effort=True,
        ),
    ),
    "gemini": (
        BedrockModelSpec(
            alias="gemini-4-neon",
            bedrock_model_id="gemini-4-neon",
            provider="Google",
            access_type="direct_api",
            max_context_tokens=1_000_000,
            max_output_tokens=32_768,
            supports_prompt_caching=True,
            input_usd_per_1m=3.00,
            output_usd_per_1m=15.00,
            cache_read_usd_per_1m=0.15,
            backend=BACKEND_OPENAI_COMPAT,
            upstream_provider_id="gemini",
            upstream_base_url=DEFAULT_GEMINI_BASE_URL,
            api_key_env="GEMINI_API_KEY",
            supports_reasoning_effort=True,
        ),
        BedrockModelSpec(
            alias="gemini-4-carbon",
            bedrock_model_id="gemini-4-carbon",
            provider="Google",
            access_type="direct_api",
            max_context_tokens=1_000_000,
            max_output_tokens=32_768,
            supports_prompt_caching=True,
            input_usd_per_1m=4.00,
            output_usd_per_1m=20.00,
            cache_read_usd_per_1m=0.20,
            backend=BACKEND_OPENAI_COMPAT,
            upstream_provider_id="gemini",
            upstream_base_url=DEFAULT_GEMINI_BASE_URL,
            api_key_env="GEMINI_API_KEY",
            supports_reasoning_effort=True,
        ),
        BedrockModelSpec(
            alias="gemini-4-hydrogen",
            bedrock_model_id="gemini-4-hydrogen",
            provider="Google",
            access_type="direct_api",
            max_context_tokens=1_000_000,
            max_output_tokens=32_768,
            supports_prompt_caching=True,
            input_usd_per_1m=1.50,
            output_usd_per_1m=7.50,
            cache_read_usd_per_1m=0.075,
            backend=BACKEND_OPENAI_COMPAT,
            upstream_provider_id="gemini",
            upstream_base_url=DEFAULT_GEMINI_BASE_URL,
            api_key_env="GEMINI_API_KEY",
            supports_reasoning_effort=True,
        ),
    ),
}


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
        if math.isfinite(val) and val >= 0.0:
            return val
    except ValueError:
        pass
    return default


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
        if val >= minimum:
            return val
    except ValueError:
        pass
    return default


def _load_custom_openai_models_from_env() -> List[BedrockModelSpec]:
    base_url = os.environ.get("STARCAST_CUSTOM_OPENAI_BASE_URL", "").strip()
    models_raw = os.environ.get("STARCAST_CUSTOM_OPENAI_MODELS", "").strip()
    if not base_url or not models_raw:
        return []
    provider = os.environ.get("STARCAST_CUSTOM_OPENAI_PROVIDER", "").strip() or "Custom"
    input_usd = _env_float("STARCAST_CUSTOM_OPENAI_INPUT_USD", 0.20)
    output_usd = _env_float("STARCAST_CUSTOM_OPENAI_OUTPUT_USD", 0.80)
    max_ctx = _env_int("STARCAST_CUSTOM_OPENAI_CONTEXT", 128_000, minimum=64)
    max_out = _env_int("STARCAST_CUSTOM_OPENAI_MAX_OUTPUT", 8_192, minimum=1)
    uses_mct = os.environ.get("STARCAST_CUSTOM_OPENAI_MAX_COMPLETION_TOKENS", "").strip().lower() in (
        "1",
        "true",
        "yes",
    )
    api_key_env = (
        "STARCAST_CUSTOM_OPENAI_API_KEY"
        if os.environ.get("STARCAST_CUSTOM_OPENAI_API_KEY", "").strip()
        else None
    )
    specs: List[BedrockModelSpec] = []
    for entry in models_raw.split(","):
        cleaned = entry.strip()
        if not cleaned:
            continue
        if "=" in cleaned:
            alias, model_id = [p.strip() for p in cleaned.split("=", 1)]
        else:
            alias, model_id = cleaned, cleaned
        if not alias or not model_id:
            raise ValueError(f"Invalid STARCAST_CUSTOM_OPENAI_MODELS entry: '{entry}'")
        specs.append(
            BedrockModelSpec(
                alias=alias,
                bedrock_model_id=model_id,
                provider=provider,
                access_type="direct_api",
                max_context_tokens=max_ctx,
                max_output_tokens=max_out,
                input_usd_per_1m=input_usd,
                output_usd_per_1m=output_usd,
                backend=BACKEND_OPENAI_COMPAT,
                upstream_provider_id="custom",
                upstream_base_url=base_url,
                api_key_env=api_key_env,
                uses_max_completion_tokens=uses_mct,
            )
        )
    return specs


def _load_direct_models_from_env() -> List[BedrockModelSpec]:
    """Build direct-API specs from configured env keys or explicit `STARCAST_DIRECT_PROVIDERS`."""
    raw = os.environ.get("STARCAST_DIRECT_PROVIDERS", "").strip().lower()
    if raw in ("none", "0", "false", "off"):
        return []

    explicit = raw not in ("", "auto", "all")
    requested: List[str] = []
    if explicit:
        for tok in raw.split(","):
            name = tok.strip()
            if not name:
                continue
            if name not in DIRECT_PROVIDER_CONFIG and name != "custom":
                allowed = ", ".join([*DIRECT_PROVIDER_CONFIG.keys(), "custom"])
                raise ValueError(
                    f"Unknown provider '{name}' in STARCAST_DIRECT_PROVIDERS. Allowed: {allowed}."
                )
            if name not in requested:
                requested.append(name)
    else:
        requested = [*DIRECT_PROVIDER_CONFIG.keys(), "custom"]

    specs: List[BedrockModelSpec] = []
    for prov_id in requested:
        if prov_id == "custom":
            specs.extend(_load_custom_openai_models_from_env())
            continue
        cfg = DIRECT_PROVIDER_CONFIG[prov_id]
        has_key = bool(os.environ.get(cfg["api_key_env"], "").strip())
        if not explicit and not has_key:
            continue
        base_override = os.environ.get(cfg["base_url_env"], "").strip() or cfg["default_base_url"]
        for spec in DIRECT_PROVIDER_CATALOGS[prov_id]:
            specs.append(replace(spec, upstream_base_url=base_override))
    return specs


def _free_limits_from_json(raw: Any, alias: str, backend: str) -> Optional[FreeLimits]:
    if raw is None:
        return None
    names = [f.name for f in fields(FreeLimits)]
    # A boolean is an int in Python, and `"free": true` would leave the limits unsaid.
    if not isinstance(raw, dict) or set(raw) != set(names) or not all(
        type(raw[name]) is int and raw[name] >= 1 for name in names
    ):
        raise ValueError(f"'free' for model '{alias}' needs a whole number of at least 1 for each of: {', '.join(names)}.")
    if backend == BACKEND_BEDROCK:
        raise ValueError(f"Model '{alias}' runs on Bedrock, and free replies need a direct-API backend.")
    return FreeLimits(**raw)


def _spec_from_json(raw: Dict[str, Any]) -> BedrockModelSpec:
    if "api_key" in raw and raw.get("api_key"):
        raise ValueError(
            "Do not put raw 'api_key' secrets in models JSON; reference an environment variable via 'api_key_env'."
        )
    alias = str(raw.get("alias") or raw.get("id") or "").strip()
    bedrock_model_id = str(raw.get("upstream_model_id") or raw.get("bedrock_model_id") or "").strip()
    if not alias or not bedrock_model_id:
        raise ValueError(
            "Custom model entry requires non-empty 'alias' and 'bedrock_model_id' (or 'upstream_model_id')"
        )
    backend = str(raw.get("backend") or BACKEND_BEDROCK).strip().lower()
    if backend not in VALID_BACKENDS:
        raise ValueError(
            f"Invalid backend '{backend}' for model '{alias}'. Allowed: {', '.join(VALID_BACKENDS)}."
        )
    provider = str(raw.get("provider") or "Custom").strip()
    default_access = "on_demand" if backend == BACKEND_BEDROCK else "direct_api"
    access_type = str(raw.get("access_type") or default_access).strip()
    max_context_tokens = int(raw.get("max_context_tokens") or 128_000)
    max_output_tokens = int(raw.get("max_output_tokens") or 4_096)
    if max_context_tokens < 64 or max_output_tokens < 1:
        raise ValueError(f"Invalid context/output limits for model '{alias}'")
    is_anthropic = (
        backend == BACKEND_ANTHROPIC
        or provider.lower() == "anthropic"
        or "anthropic." in bedrock_model_id.lower()
    )
    input_usd = float(raw.get("input_usd_per_1m", 0.50))
    output_usd = float(raw.get("output_usd_per_1m", 1.50))
    if not math.isfinite(input_usd) or input_usd < 0 or not math.isfinite(output_usd) or output_usd < 0:
        raise ValueError(f"Invalid USD pricing for model '{alias}'")
    long_over = raw.get("long_prompt_over_tokens")
    long_input, long_output = (
        float(raw.get(key, 1.0)) for key in ("long_prompt_input_multiplier", "long_prompt_output_multiplier")
    )
    if (long_over is not None and int(long_over) < 1) or not all(
        math.isfinite(m) and m >= 1.0 for m in (long_input, long_output)
    ):
        raise ValueError(f"Invalid long-prompt pricing for model '{alias}'")
    cr_raw = raw.get("cache_read_usd_per_1m")
    cw_raw = raw.get("cache_write_usd_per_1m")
    default_provider_id = (
        "bedrock"
        if backend == BACKEND_BEDROCK
        else (
            "anthropic"
            if backend == BACKEND_ANTHROPIC
            else ("openai" if backend == BACKEND_OPENAI_RESPONSES else provider.lower().replace(" ", "_"))
        )
    )
    upstream_provider_id = str(raw.get("upstream_provider_id") or default_provider_id).strip().lower()
    upstream_base_url_raw = raw.get("upstream_base_url")
    upstream_base_url = str(upstream_base_url_raw).strip() if upstream_base_url_raw else None
    if backend == BACKEND_ANTHROPIC and not upstream_base_url:
        upstream_base_url = DEFAULT_ANTHROPIC_BASE_URL
    if backend == BACKEND_OPENAI_RESPONSES and not upstream_base_url:
        upstream_base_url = DEFAULT_OPENAI_BASE_URL
    if backend == BACKEND_OPENAI_COMPAT and not upstream_base_url:
        raise ValueError(f"Model '{alias}' with backend 'openai_compat' requires 'upstream_base_url'")
    api_key_env_raw = raw.get("api_key_env")
    api_key_env = str(api_key_env_raw).strip() if api_key_env_raw else None
    return BedrockModelSpec(
        alias=alias,
        bedrock_model_id=bedrock_model_id,
        provider=provider,
        access_type=access_type,
        max_context_tokens=max_context_tokens,
        max_output_tokens=max_output_tokens,
        supports_tools=bool(raw.get("supports_tools", True)),
        supports_prompt_caching=bool(raw.get("supports_prompt_caching", False)),
        cache_min_tokens=max(1, int(raw.get("cache_min_tokens") or 1_024)),
        supports_tool_cache_point=bool(raw.get("supports_tool_cache_point", is_anthropic)),
        supports_both_temp_and_top_p=bool(raw.get("supports_both_temp_and_top_p", not is_anthropic)),
        supports_custom_sampling=bool(
            raw.get("supports_custom_sampling", backend != BACKEND_ANTHROPIC)
        ),
        supports_assistant_prefill=bool(raw.get("supports_assistant_prefill", not is_anthropic)),
        requires_anthropic_use_case=bool(
            raw.get("requires_anthropic_use_case", backend == BACKEND_BEDROCK and is_anthropic)
        ),
        input_usd_per_1m=input_usd,
        output_usd_per_1m=output_usd,
        cache_read_usd_per_1m=float(cr_raw) if cr_raw is not None else None,
        cache_write_usd_per_1m=float(cw_raw) if cw_raw is not None else None,
        long_prompt_over_tokens=int(long_over) if long_over is not None else None,
        long_prompt_input_multiplier=long_input,
        long_prompt_output_multiplier=long_output,
        backend=backend,
        upstream_provider_id=upstream_provider_id,
        upstream_base_url=upstream_base_url,
        api_key_env=api_key_env,
        uses_max_completion_tokens=bool(raw.get("uses_max_completion_tokens", False)),
        supports_stream_options=bool(raw.get("supports_stream_options", True)),
        supports_reasoning_effort=bool(raw.get("supports_reasoning_effort", False)),
        display_name=str(raw["display_name"]).strip()[:80] if raw.get("display_name") else None,
        is_abliterated=bool(raw.get("is_abliterated", False)),
        free=_free_limits_from_json(raw.get("free"), alias, backend),
    )


def _profile_matches_region(spec: BedrockModelSpec, region: str) -> bool:
    """Return False if a Bedrock geographic inference profile cannot be called from `region`."""
    if not spec.is_bedrock:
        return True
    reg = region.strip().lower()
    mid = spec.bedrock_model_id.lower()
    if spec.access_type == "inference_profile_eu" or mid.startswith("eu."):
        return reg.startswith("eu-")
    if spec.access_type == "inference_profile_us" or mid.startswith("us."):
        return reg.startswith("us-")
    if spec.access_type == "inference_profile_apac" or mid.startswith("apac."):
        return reg.startswith("ap-")
    return True


class BedrockModelCatalog:
    """Allowlisted Tier B model catalog with alias/ID resolution and catalog digest."""

    def __init__(
        self,
        models: Iterable[BedrockModelSpec],
        default_model: Optional[str] = None,
        region: str = DEFAULT_BEDROCK_REGION,
        model_slot: int = 3,
    ) -> None:
        self.region = region.strip() or DEFAULT_BEDROCK_REGION
        self.model_slot = int(model_slot)
        self._models: List[BedrockModelSpec] = []
        self._by_key: Dict[str, BedrockModelSpec] = {}

        for spec in models:
            alias_key = spec.alias.lower()
            id_key = spec.bedrock_model_id.lower()
            if alias_key in self._by_key:
                raise ValueError(f"Duplicate model alias in catalog: {spec.alias}")
            if id_key != alias_key and id_key in self._by_key:
                raise ValueError(f"Duplicate model ID in catalog: {spec.bedrock_model_id}")
            self._models.append(spec)
            self._by_key[alias_key] = spec
            self._by_key[id_key] = spec

        if not self._models:
            raise ValueError("Model catalog must contain at least one model")

        if default_model and default_model.strip():
            self.default_spec = self.resolve(default_model)
        elif not self.has_direct_models and DEFAULT_BEDROCK_MODEL_ALIAS.lower() in self._by_key:
            self.default_spec = self._by_key[DEFAULT_BEDROCK_MODEL_ALIAS.lower()]
        else:
            self.default_spec = self._models[0]

        self.weights_root = self._compute_catalog_weights_root()

    @property
    def models(self) -> Tuple[BedrockModelSpec, ...]:
        return tuple(self._models)

    @property
    def aliases(self) -> List[str]:
        return [m.alias for m in self._models]

    @property
    def backends(self) -> Tuple[str, ...]:
        return tuple(dict.fromkeys(m.backend for m in self._models))

    @property
    def upstream_providers(self) -> Tuple[str, ...]:
        return tuple(dict.fromkeys(m.upstream_provider_id for m in self._models))

    @property
    def has_bedrock_models(self) -> bool:
        return any(m.is_bedrock for m in self._models)

    @property
    def has_direct_models(self) -> bool:
        return any(not m.is_bedrock for m in self._models)

    def resolve(self, requested: Optional[str]) -> BedrockModelSpec:
        """Resolve an alias or raw upstream model ID against the strict allowlist."""
        if requested is None:
            return self.default_spec
        cleaned = requested.strip()
        if not cleaned or cleaned.lower() == "starcast":
            return self.default_spec
        spec = self._by_key.get(cleaned.lower())
        if spec is None:
            raise UnknownBedrockModelError(cleaned, self.aliases)
        return spec

    def list_public_models(
        self,
        price_per_token_stroops: Optional[int],
        *,
        margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
    ) -> List[Dict[str, Any]]:
        return [
            m.to_public_dict(
                price_per_token_stroops,
                self.region,
                margin_multiplier=margin_multiplier,
            )
            for m in self._models
        ]

    def _compute_catalog_weights_root(self) -> str:
        """Deterministic 32-byte commitment to this Tier B relay's allowlist and Region.

        Intentionally distinct from any Tier A `opml-judge` BN254 Poseidon2 weights root.
        """
        entries: List[Dict[str, Any]] = []
        for m in self._models:
            item: Dict[str, Any] = {
                "alias": m.alias,
                "bedrock_model_id": m.bedrock_model_id,
                "max_context_tokens": m.max_context_tokens,
                "max_output_tokens": m.max_output_tokens,
            }
            if not m.is_bedrock:
                item["backend"] = m.backend
                item["upstream_provider_id"] = m.upstream_provider_id
            entries.append(item)
        canonical = json.dumps(
            {
                "tier": "UNVERIFIED_RELAY",
                "region": self.region,
                "model_slot": self.model_slot,
                "default_model": self.default_spec.bedrock_model_id,
                "models": entries,
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
        return hashlib.sha256(CATALOG_ROOT_DOMAIN_TAG + canonical).hexdigest()


def load_catalog_from_env(
    region: Optional[str] = None,
    model_slot: int = 3,
) -> BedrockModelCatalog:
    """Build the active Tier B catalog from direct-API keys, Bedrock defaults, and env overrides.

    Discovery rules:
      - If `STARCAST_RELAY_MODELS_FILE` or `STARCAST_BEDROCK_MODELS_FILE` is set, loads from JSON.
      - Otherwise loads direct-API models for any configured lab API key (`OPENAI_API_KEY`,
        `ANTHROPIC_API_KEY`, `XAI_API_KEY`, `DEEPSEEK_API_KEY`, `GEMINI_API_KEY`, `FEATHERLESS_API_KEY`, or
        `STARCAST_CUSTOM_OPENAI_BASE_URL` + `STARCAST_CUSTOM_OPENAI_MODELS`).
      - Bedrock models are included when `STARCAST_BEDROCK_ENABLED=1`, OR in `auto` mode when no
        direct-API models are active (100% backward compatible with Bedrock-only deployments).
      - Automatically filters Bedrock geographic cross-Region inference profiles (`eu.*`, `us.*`,
        `apac.*`) that do not match the selected Region, and restricts Bedrock models to in-Region
        `on_demand` when `STARCAST_BEDROCK_IN_REGION_ONLY=1`.
    """
    resolved_region = (
        region
        or os.environ.get("STARCAST_BEDROCK_REGION")
        or os.environ.get("AWS_REGION")
        or DEFAULT_BEDROCK_REGION
    ).strip() or DEFAULT_BEDROCK_REGION

    models_file = (
        os.environ.get("STARCAST_RELAY_MODELS_FILE", "").strip()
        or os.environ.get("STARCAST_BEDROCK_MODELS_FILE", "").strip()
    )
    if models_file:
        raw_data = json.loads(pathlib.Path(models_file).read_text(encoding="utf-8"))
        if not isinstance(raw_data, list):
            raise ValueError("STARCAST_BEDROCK_MODELS_FILE must contain a JSON array of models")
        base_models: List[BedrockModelSpec] = [_spec_from_json(item) for item in raw_data]
    else:
        direct_models = _load_direct_models_from_env()
        bedrock_flag = os.environ.get("STARCAST_BEDROCK_ENABLED", "").strip().lower()
        if bedrock_flag in ("1", "true", "yes"):
            include_bedrock = True
        elif bedrock_flag in ("0", "false", "no"):
            include_bedrock = False
        else:
            include_bedrock = len(direct_models) == 0

        base_models = list(direct_models)
        if include_bedrock:
            base_models.extend(DEFAULT_EU_NORTH_1_MODELS)

    # Enforce single-Region / geographic profile compatibility for Bedrock models only.
    in_region_only = os.environ.get("STARCAST_BEDROCK_IN_REGION_ONLY", "").strip().lower() in (
        "1",
        "true",
        "yes",
    )
    filtered_region_models: List[BedrockModelSpec] = []
    for spec in base_models:
        if spec.is_bedrock:
            if in_region_only and spec.access_type != "on_demand":
                continue
            if not _profile_matches_region(spec, resolved_region):
                continue
        filtered_region_models.append(spec)
    base_models = filtered_region_models

    filter_raw = (
        os.environ.get("STARCAST_RELAY_MODELS", "").strip()
        or os.environ.get("STARCAST_BEDROCK_MODELS", "").strip()
    )
    if filter_raw:
        requested = [tok.strip().lower() for tok in filter_raw.split(",") if tok.strip()]
        if requested:
            lookup: Dict[str, BedrockModelSpec] = {}
            for spec in base_models:
                lookup[spec.alias.lower()] = spec
                lookup[spec.bedrock_model_id.lower()] = spec
            selected: List[BedrockModelSpec] = []
            seen: set[str] = set()
            for key in requested:
                spec = lookup.get(key)
                if spec is None:
                    raise UnknownBedrockModelError(key, [m.alias for m in base_models])
                if spec.alias not in seen:
                    seen.add(spec.alias)
                    selected.append(spec)
            base_models = selected

    default_override = (
        os.environ.get("STARCAST_RELAY_DEFAULT_MODEL", "").strip()
        or os.environ.get("STARCAST_BEDROCK_DEFAULT_MODEL", "").strip()
        or None
    )
    return BedrockModelCatalog(
        models=base_models,
        default_model=default_override,
        region=resolved_region,
        model_slot=model_slot,
    )
