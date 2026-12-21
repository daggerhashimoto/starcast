"""Curated Amazon Bedrock model catalog, allowlist, and FX/margin pricing for Starcast Tier B relays.

All default entries are verified active in the selected Region (`eu-north-1`) via
`list-foundation-models` (16 in-Region `ON_DEMAND`) and `list-inference-profiles`
(10 `eu.*` cross-Region profiles). Operators can override or narrow the allowlist via:
  - `STARCAST_BEDROCK_MODELS_FILE`: path to a JSON file containing a list of model specs
  - `STARCAST_BEDROCK_MODELS`: comma-separated subset of aliases or Bedrock model IDs
  - `STARCAST_BEDROCK_DEFAULT_MODEL`: default alias or Bedrock model ID
  - `STARCAST_BEDROCK_IN_REGION_ONLY=1`: restrict strictly to in-Region ON_DEMAND models
  - `MPP_XLM_USD_RATE`: USD price per 1 XLM for per-model stroop pricing (default 0.25)
  - `MPP_MARGIN_MULTIPLIER`: relay margin multiplier (default 1.10 = 10% markup)
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import pathlib
from dataclasses import dataclass
from decimal import Decimal, ROUND_CEILING
from typing import Any, Dict, Iterable, List, Optional, Tuple

DEFAULT_BEDROCK_REGION = "eu-north-1"
DEFAULT_BEDROCK_MODEL_ALIAS = "gpt-oss-120b"
CATALOG_ROOT_DOMAIN_TAG = b"STARCAST_BEDROCK_RELAY_CATALOG_V1\x00"

STROOPS_PER_XLM = 10_000_000
DEFAULT_XLM_USD_RATE = 0.25
DEFAULT_MARGIN_MULTIPLIER = 1.10


def configured_xlm_usd_rate() -> float:
    raw = os.environ.get("MPP_XLM_USD_RATE", "").strip()
    if raw:
        try:
            val = float(raw)
            if math.isfinite(val) and val > 0.0:
                return val
        except ValueError:
            pass
    return DEFAULT_XLM_USD_RATE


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
    xlm_usd_rate: float = DEFAULT_XLM_USD_RATE,
    margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
) -> int:
    """Convert USD per 1M tokens into stroops per token with exact Decimal FX/margin math."""
    if usd_per_1m <= 0.0:
        return 1
    rate = xlm_usd_rate if (math.isfinite(xlm_usd_rate) and xlm_usd_rate > 0.0) else DEFAULT_XLM_USD_RATE
    margin = margin_multiplier if (math.isfinite(margin_multiplier) and margin_multiplier >= 1.0) else DEFAULT_MARGIN_MULTIPLIER
    stroops = (
        Decimal(str(usd_per_1m))
        * Decimal(str(margin))
        * Decimal(STROOPS_PER_XLM)
        / (Decimal(1_000_000) * Decimal(str(rate)))
    )
    return max(1, int(stroops.to_integral_value(rounding=ROUND_CEILING)))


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
class BedrockModelSpec:
    alias: str
    bedrock_model_id: str
    provider: str
    access_type: str  # "on_demand" | "inference_profile_eu" | "inference_profile_global"
    max_context_tokens: int
    max_output_tokens: int
    supports_tools: bool = True
    supports_prompt_caching: bool = False
    cache_min_tokens: int = 1024
    supports_tool_cache_point: bool = False
    supports_both_temp_and_top_p: bool = True
    supports_assistant_prefill: bool = True
    requires_anthropic_use_case: bool = False
    input_usd_per_1m: float = 0.50
    output_usd_per_1m: float = 1.50
    cache_read_usd_per_1m: Optional[float] = None
    cache_write_usd_per_1m: Optional[float] = None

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

    def input_price_per_token_stroops(
        self,
        xlm_usd_rate: float = DEFAULT_XLM_USD_RATE,
        margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
    ) -> int:
        return usd_per_1m_to_stroops_per_token(self.input_usd_per_1m, xlm_usd_rate, margin_multiplier)

    def output_price_per_token_stroops(
        self,
        xlm_usd_rate: float = DEFAULT_XLM_USD_RATE,
        margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
    ) -> int:
        return usd_per_1m_to_stroops_per_token(self.output_usd_per_1m, xlm_usd_rate, margin_multiplier)

    def estimate_turn_cost_stroops(
        self,
        *,
        input_tokens: int,
        output_tokens: int,
        cache_read_tokens: int = 0,
        cache_write_tokens: int = 0,
        xlm_usd_rate: float = DEFAULT_XLM_USD_RATE,
        margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
    ) -> int:
        """Compute total billed stroops across input, cache-read, cache-write, and output tokens."""
        rate = xlm_usd_rate if (math.isfinite(xlm_usd_rate) and xlm_usd_rate > 0.0) else DEFAULT_XLM_USD_RATE
        margin = margin_multiplier if (math.isfinite(margin_multiplier) and margin_multiplier >= 1.0) else DEFAULT_MARGIN_MULTIPLIER
        in_tok = max(0, int(input_tokens))
        out_tok = max(0, int(output_tokens))
        cr_tok = max(0, int(cache_read_tokens))
        cw_tok = max(0, int(cache_write_tokens))
        total_usd_millionths = (
            Decimal(in_tok) * Decimal(str(self.input_usd_per_1m))
            + Decimal(out_tok) * Decimal(str(self.output_usd_per_1m))
            + Decimal(cr_tok) * Decimal(str(self.effective_cache_read_usd_per_1m))
            + Decimal(cw_tok) * Decimal(str(self.effective_cache_write_usd_per_1m))
        )
        if total_usd_millionths <= 0:
            return 0
        stroops = (
            total_usd_millionths
            * Decimal(str(margin))
            * Decimal(STROOPS_PER_XLM)
            / (Decimal(1_000_000) * Decimal(str(rate)))
        )
        return max(1, int(stroops.to_integral_value(rounding=ROUND_CEILING)))

    def to_public_dict(
        self,
        price_per_token_stroops: Optional[int],
        region: str,
        *,
        xlm_usd_rate: float = DEFAULT_XLM_USD_RATE,
        margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
    ) -> Dict[str, Any]:
        in_stroops = self.input_price_per_token_stroops(xlm_usd_rate, margin_multiplier)
        out_stroops = self.output_price_per_token_stroops(xlm_usd_rate, margin_multiplier)
        effective_price = int(price_per_token_stroops) if price_per_token_stroops is not None else out_stroops
        return {
            "id": self.alias,
            "alias": self.alias,
            "bedrock_model_id": self.bedrock_model_id,
            "provider": self.provider,
            "access_type": self.access_type,
            "region": region,
            "max_context_tokens": self.max_context_tokens,
            "max_output_tokens": self.max_output_tokens,
            "supports_tools": self.supports_tools,
            "supports_prompt_caching": self.supports_prompt_caching,
            "supports_tool_cache_point": self.supports_tool_cache_point,
            "supports_assistant_prefill": self.supports_assistant_prefill,
            "cache_min_tokens": self.cache_min_tokens if self.supports_prompt_caching else None,
            "price_per_token_stroops": effective_price,
            "model_price_per_token_stroops": out_stroops,
            "input_price_per_token_stroops": in_stroops,
            "output_price_per_token_stroops": out_stroops,
            "input_usd_per_1m": self.input_usd_per_1m,
            "output_usd_per_1m": self.output_usd_per_1m,
            "cache_read_usd_per_1m": self.effective_cache_read_usd_per_1m if self.supports_prompt_caching else None,
            "cache_write_usd_per_1m": self.effective_cache_write_usd_per_1m if self.supports_prompt_caching else None,
            "xlm_usd_rate": xlm_usd_rate,
            "margin_multiplier": margin_multiplier,
            "verification_mode": "unverified_relay",
            "requires_anthropic_use_case": self.requires_anthropic_use_case,
        }


# Curated models verified active in `eu-north-1` (16 in-Region ON_DEMAND + 10 eu.* profiles = 26).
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
        alias="gpt-oss-20b",
        bedrock_model_id="openai.gpt-oss-20b-1:0",
        provider="OpenAI",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.07,
        output_usd_per_1m=0.30,
    ),
    BedrockModelSpec(
        alias="deepseek-v3.2",
        bedrock_model_id="deepseek.v3.2",
        provider="DeepSeek",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.62,
        output_usd_per_1m=1.85,
    ),
    BedrockModelSpec(
        alias="deepseek-v3",
        bedrock_model_id="deepseek.v3-v1:0",
        provider="DeepSeek",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.58,
        output_usd_per_1m=1.68,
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
        alias="qwen3-coder-30b",
        bedrock_model_id="qwen.qwen3-coder-30b-a3b-v1:0",
        provider="Qwen",
        access_type="on_demand",
        max_context_tokens=262_144,
        max_output_tokens=8_192,
        input_usd_per_1m=0.15,
        output_usd_per_1m=0.60,
    ),
    BedrockModelSpec(
        alias="qwen3-32b",
        bedrock_model_id="qwen.qwen3-32b-v1:0",
        provider="Qwen",
        access_type="on_demand",
        max_context_tokens=131_072,
        max_output_tokens=8_192,
        input_usd_per_1m=0.15,
        output_usd_per_1m=0.60,
    ),
    BedrockModelSpec(
        alias="glm-5",
        bedrock_model_id="zai.glm-5",
        provider="Z.AI",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.80,
        output_usd_per_1m=3.20,
    ),
    BedrockModelSpec(
        alias="glm-4.7",
        bedrock_model_id="zai.glm-4.7",
        provider="Z.AI",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.50,
        output_usd_per_1m=2.00,
    ),
    BedrockModelSpec(
        alias="glm-4.7-flash",
        bedrock_model_id="zai.glm-4.7-flash",
        provider="Z.AI",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.07,
        output_usd_per_1m=0.28,
    ),
    BedrockModelSpec(
        alias="kimi-k2.5",
        bedrock_model_id="moonshotai.kimi-k2.5",
        provider="Moonshot AI",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.60,
        output_usd_per_1m=2.40,
    ),
    BedrockModelSpec(
        alias="minimax-m2.5",
        bedrock_model_id="minimax.minimax-m2.5",
        provider="MiniMax",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.30,
        output_usd_per_1m=1.20,
    ),
    BedrockModelSpec(
        alias="devstral-2-123b",
        bedrock_model_id="mistral.devstral-2-123b",
        provider="Mistral AI",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.40,
        output_usd_per_1m=1.60,
    ),
    BedrockModelSpec(
        alias="nemotron-super-3-120b",
        bedrock_model_id="nvidia.nemotron-super-3-120b",
        provider="NVIDIA",
        access_type="on_demand",
        max_context_tokens=128_000,
        max_output_tokens=8_192,
        input_usd_per_1m=0.40,
        output_usd_per_1m=1.60,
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
        input_usd_per_1m=0.06,
        output_usd_per_1m=0.24,
    ),
    # --- EU Cross-Region Inference Profiles (`eu.*`, verified active in `eu-north-1`) ---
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
        input_usd_per_1m=0.30,
        output_usd_per_1m=2.50,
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
        input_usd_per_1m=0.80,
        output_usd_per_1m=3.20,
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
        input_usd_per_1m=0.035,
        output_usd_per_1m=0.14,
    ),
    BedrockModelSpec(
        alias="claude-haiku-4-5",
        bedrock_model_id="eu.anthropic.claude-haiku-4-5-20251001-v1:0",
        provider="Anthropic",
        access_type="inference_profile_eu",
        max_context_tokens=200_000,
        max_output_tokens=8_192,
        supports_prompt_caching=True,
        cache_min_tokens=4_096,
        supports_tool_cache_point=True,
        supports_both_temp_and_top_p=False,
        supports_assistant_prefill=True,
        requires_anthropic_use_case=True,
        input_usd_per_1m=1.00,
        output_usd_per_1m=5.00,
    ),
    BedrockModelSpec(
        alias="claude-sonnet-4-5",
        bedrock_model_id="eu.anthropic.claude-sonnet-4-5-20250929-v1:0",
        provider="Anthropic",
        access_type="inference_profile_eu",
        max_context_tokens=200_000,
        max_output_tokens=8_192,
        supports_prompt_caching=True,
        cache_min_tokens=1_024,
        supports_tool_cache_point=True,
        supports_both_temp_and_top_p=False,
        supports_assistant_prefill=True,
        requires_anthropic_use_case=True,
        input_usd_per_1m=3.00,
        output_usd_per_1m=15.00,
    ),
    BedrockModelSpec(
        alias="claude-sonnet-4-6",
        bedrock_model_id="eu.anthropic.claude-sonnet-4-6",
        provider="Anthropic",
        access_type="inference_profile_eu",
        max_context_tokens=200_000,
        max_output_tokens=8_192,
        supports_prompt_caching=True,
        cache_min_tokens=2_048,
        supports_tool_cache_point=True,
        supports_both_temp_and_top_p=False,
        supports_assistant_prefill=False,
        requires_anthropic_use_case=True,
        input_usd_per_1m=3.00,
        output_usd_per_1m=15.00,
    ),
    BedrockModelSpec(
        alias="claude-opus-4-6",
        bedrock_model_id="eu.anthropic.claude-opus-4-6-v1",
        provider="Anthropic",
        access_type="inference_profile_eu",
        max_context_tokens=200_000,
        max_output_tokens=8_192,
        supports_prompt_caching=True,
        cache_min_tokens=4_096,
        supports_tool_cache_point=True,
        supports_both_temp_and_top_p=False,
        supports_assistant_prefill=False,
        requires_anthropic_use_case=True,
        input_usd_per_1m=5.00,
        output_usd_per_1m=25.00,
    ),
    BedrockModelSpec(
        alias="claude-sonnet-5-5",
        bedrock_model_id="eu.anthropic.claude-sonnet-5-5",
        provider="Anthropic",
        access_type="inference_profile_eu",
        max_context_tokens=200_000,
        max_output_tokens=8_192,
        supports_prompt_caching=True,
        cache_min_tokens=2_048,
        supports_tool_cache_point=True,
        supports_both_temp_and_top_p=False,
        supports_assistant_prefill=False,
        requires_anthropic_use_case=True,
        input_usd_per_1m=3.00,
        output_usd_per_1m=15.00,
    ),
    BedrockModelSpec(
        alias="claude-opus-5-5",
        bedrock_model_id="eu.anthropic.claude-opus-5-5",
        provider="Anthropic",
        access_type="inference_profile_eu",
        max_context_tokens=200_000,
        max_output_tokens=8_192,
        supports_prompt_caching=True,
        cache_min_tokens=4_096,
        supports_tool_cache_point=True,
        supports_both_temp_and_top_p=False,
        supports_assistant_prefill=False,
        requires_anthropic_use_case=True,
        input_usd_per_1m=5.00,
        output_usd_per_1m=25.00,
    ),
    BedrockModelSpec(
        alias="claude-haiku-5-5",
        bedrock_model_id="eu.anthropic.claude-haiku-5-5",
        provider="Anthropic",
        access_type="inference_profile_eu",
        max_context_tokens=200_000,
        max_output_tokens=8_192,
        supports_prompt_caching=True,
        cache_min_tokens=4_096,
        supports_tool_cache_point=True,
        supports_both_temp_and_top_p=False,
        supports_assistant_prefill=False,
        requires_anthropic_use_case=True,
        input_usd_per_1m=1.00,
        output_usd_per_1m=5.00,
    ),
)


def _spec_from_json(raw: Dict[str, Any]) -> BedrockModelSpec:
    alias = str(raw.get("alias") or raw.get("id") or "").strip()
    bedrock_model_id = str(raw.get("bedrock_model_id") or "").strip()
    if not alias or not bedrock_model_id:
        raise ValueError("Custom Bedrock model entry requires non-empty 'alias' and 'bedrock_model_id'")
    provider = str(raw.get("provider") or "Custom").strip()
    access_type = str(raw.get("access_type") or "on_demand").strip()
    max_context_tokens = int(raw.get("max_context_tokens") or 128_000)
    max_output_tokens = int(raw.get("max_output_tokens") or 4_096)
    if max_context_tokens < 64 or max_output_tokens < 1:
        raise ValueError(f"Invalid context/output limits for model '{alias}'")
    is_anthropic = provider.lower() == "anthropic" or "anthropic." in bedrock_model_id.lower()
    input_usd = float(raw.get("input_usd_per_1m", 0.50))
    output_usd = float(raw.get("output_usd_per_1m", 1.50))
    if not math.isfinite(input_usd) or input_usd < 0 or not math.isfinite(output_usd) or output_usd < 0:
        raise ValueError(f"Invalid USD pricing for model '{alias}'")
    cr_raw = raw.get("cache_read_usd_per_1m")
    cw_raw = raw.get("cache_write_usd_per_1m")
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
        supports_assistant_prefill=bool(raw.get("supports_assistant_prefill", True)),
        requires_anthropic_use_case=bool(raw.get("requires_anthropic_use_case", is_anthropic)),
        input_usd_per_1m=input_usd,
        output_usd_per_1m=output_usd,
        cache_read_usd_per_1m=float(cr_raw) if cr_raw is not None else None,
        cache_write_usd_per_1m=float(cw_raw) if cw_raw is not None else None,
    )


def _profile_matches_region(spec: BedrockModelSpec, region: str) -> bool:
    """Return False if a geographic cross-Region inference profile cannot be called from `region`."""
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
    """Allowlisted Bedrock model catalog with alias/ID resolution and catalog digest."""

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
                raise ValueError(f"Duplicate Bedrock model alias in catalog: {spec.alias}")
            if id_key != alias_key and id_key in self._by_key:
                raise ValueError(f"Duplicate Bedrock model ID in catalog: {spec.bedrock_model_id}")
            self._models.append(spec)
            self._by_key[alias_key] = spec
            self._by_key[id_key] = spec

        if not self._models:
            raise ValueError("Bedrock model catalog must contain at least one model")

        if default_model and default_model.strip():
            self.default_spec = self.resolve(default_model)
        elif DEFAULT_BEDROCK_MODEL_ALIAS.lower() in self._by_key:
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

    def resolve(self, requested: Optional[str]) -> BedrockModelSpec:
        """Resolve an alias or raw Bedrock model ID against the strict allowlist."""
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
        xlm_usd_rate: float = DEFAULT_XLM_USD_RATE,
        margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
    ) -> List[Dict[str, Any]]:
        return [
            m.to_public_dict(
                price_per_token_stroops,
                self.region,
                xlm_usd_rate=xlm_usd_rate,
                margin_multiplier=margin_multiplier,
            )
            for m in self._models
        ]

    def _compute_catalog_weights_root(self) -> str:
        """Deterministic 32-byte commitment to this Tier B relay's allowlist and Region.

        Intentionally distinct from any Tier A `opml-judge` BN254 Poseidon2 weights root.
        """
        canonical = json.dumps(
            {
                "tier": "UNVERIFIED_RELAY",
                "region": self.region,
                "model_slot": self.model_slot,
                "default_model": self.default_spec.bedrock_model_id,
                "models": [
                    {
                        "alias": m.alias,
                        "bedrock_model_id": m.bedrock_model_id,
                        "max_context_tokens": m.max_context_tokens,
                        "max_output_tokens": m.max_output_tokens,
                    }
                    for m in self._models
                ],
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
        return hashlib.sha256(CATALOG_ROOT_DOMAIN_TAG + canonical).hexdigest()


def load_catalog_from_env(
    region: Optional[str] = None,
    model_slot: int = 3,
) -> BedrockModelCatalog:
    """Build the active Bedrock catalog from defaults plus optional env overrides.

    Automatically filters geographic cross-Region inference profiles (`eu.*`, `us.*`,
    `apac.*`) that do not match the project's selected Region, and optionally restricts
    strictly to in-Region `on_demand` models when `STARCAST_BEDROCK_IN_REGION_ONLY=1`.
    """
    resolved_region = (
        region
        or os.environ.get("STARCAST_BEDROCK_REGION")
        or os.environ.get("AWS_REGION")
        or DEFAULT_BEDROCK_REGION
    ).strip() or DEFAULT_BEDROCK_REGION

    models_file = os.environ.get("STARCAST_BEDROCK_MODELS_FILE", "").strip()
    if models_file:
        raw_data = json.loads(pathlib.Path(models_file).read_text(encoding="utf-8"))
        if not isinstance(raw_data, list):
            raise ValueError("STARCAST_BEDROCK_MODELS_FILE must contain a JSON array of models")
        base_models: List[BedrockModelSpec] = [_spec_from_json(item) for item in raw_data]
    else:
        base_models = list(DEFAULT_EU_NORTH_1_MODELS)

    # Enforce single-Region / geographic profile compatibility with the selected Region.
    in_region_only = os.environ.get("STARCAST_BEDROCK_IN_REGION_ONLY", "").strip().lower() in (
        "1",
        "true",
        "yes",
    )
    filtered_region_models: List[BedrockModelSpec] = []
    for spec in base_models:
        if in_region_only and spec.access_type != "on_demand":
            continue
        if not _profile_matches_region(spec, resolved_region):
            continue
        filtered_region_models.append(spec)
    base_models = filtered_region_models

    filter_raw = os.environ.get("STARCAST_BEDROCK_MODELS", "").strip()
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

    default_override = os.environ.get("STARCAST_BEDROCK_DEFAULT_MODEL", "").strip() or None
    return BedrockModelCatalog(
        models=base_models,
        default_model=default_override,
        region=resolved_region,
        model_slot=model_slot,
    )
