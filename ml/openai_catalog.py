"""Curated OpenAI-compatible model catalog, URL validation, and price-tiered free quotas.

Defaults to a 7-model Featherless.ai Developer PAYG catalog (`https://api.featherless.ai/v1`),
verified active against live Featherless pricing and capabilities, with per-model Guest and
Wallet daily turn/token limits scaled to each model's live token cost:

  - `glm-4.7-flash`              (`zai-org/GLM-4.7-Flash`)                         $0.0653 / $0.40  -> 25 guest / 120 wallet
  - `gemma-4-31b-abliterated`    (`huihui-ai/Huihui-gemma-4-31B-it-abliterated-v2`) $0.12  / $0.36  -> 25 guest / 120 wallet
  - `llama-3.1-8b-abliterated`   (`mlabonne/Meta-Llama-3.1-8B-Instruct-abliterated`) $0.05 / $0.08  -> 50 guest / 250 wallet
  - `gemma-4-26b-a4b-abliterated`(`Blackroot/Gemma-4-26B-A4B-Preserving-Abliteration`)$0.40 / $0.80 -> 12 guest / 60 wallet
  - `qwen3-14b-abliterated`      (`huihui-ai/Huihui-Qwen3-14B-abliterated-v2`)      $0.48  / $0.96  -> 10 guest / 50 wallet
  - `muse-glimmer-30b-uncensored`(`OpenUncensored/Muse-Glimmer-1.5-30B-Uncensored`) $0.30  / $1.10  -> 10 guest / 50 wallet
  - `llama-3.3-70b-abliterated`  (`huihui-ai/Llama-3.3-70B-Instruct-abliterated`)   $0.65  / $0.75  ->  8 guest / 35 wallet

Operators can override or narrow the catalog via:
  - `STARCAST_OPENAI_BASE_URL` / `STARCAST_OPENAI_API_KEY` / `FEATHERLESS_API_KEY`
  - `STARCAST_OPENAI_STANDARD_MODEL_ID` / `STARCAST_OPENAI_ABLITERATED_MODEL_ID`
  - `STARCAST_OPENAI_MODELS_FILE` / `STARCAST_OPENAI_MODELS_JSON`
  - `STARCAST_OPENAI_MODELS` (comma-separated allowlist subset)
  - `STARCAST_OPENAI_DEFAULT_MODEL`
  - `MPP_XLM_USD_RATE` (default 0.25) / `MPP_MARGIN_MULTIPLIER` (default 1.10)
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import math
import os
import pathlib
import urllib.parse
from dataclasses import dataclass
from decimal import Decimal, ROUND_CEILING
from typing import Any, Dict, Iterable, List, Optional, Tuple

DEFAULT_OPENAI_BASE_URL = "https://api.featherless.ai/v1"
DEFAULT_OPENAI_PROVIDER = "Featherless"
DEFAULT_OPENAI_MODEL_ALIAS = "glm-4.7-flash"
DEFAULT_STANDARD_UPSTREAM_MODEL = "zai-org/GLM-4.7-Flash"
DEFAULT_ABLITERATED_UPSTREAM_MODEL = "huihui-ai/Huihui-gemma-4-31B-it-abliterated-v2"

CATALOG_ROOT_DOMAIN_TAG = b"STARCAST_OPENAI_RELAY_CATALOG_V1\x00"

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
    margin = (
        margin_multiplier
        if (math.isfinite(margin_multiplier) and margin_multiplier >= 1.0)
        else DEFAULT_MARGIN_MULTIPLIER
    )
    stroops = (
        Decimal(str(usd_per_1m))
        * Decimal(str(margin))
        * Decimal(STROOPS_PER_XLM)
        / (Decimal(1_000_000) * Decimal(str(rate)))
    )
    return max(1, int(stroops.to_integral_value(rounding=ROUND_CEILING)))


def default_quota_for_pricing(
    input_usd_per_1m: float, output_usd_per_1m: float
) -> Tuple[int, int, int, int]:
    """Derive sensible (guest_turns, guest_max_tokens, wallet_turns, wallet_max_tokens)
    for custom JSON models when explicit per-model limits are omitted.

    Targets roughly <= $0.008–$0.010 per maxed-out guest day (at 1K in / 500 out).
    """
    est_turn_usd = (max(0.0, input_usd_per_1m) * 1000.0 + max(0.0, output_usd_per_1m) * 500.0) / 1_000_000.0
    if est_turn_usd <= 0.00015:
        return (50, 2048, 250, 4096)
    if est_turn_usd <= 0.00040:
        return (25, 2048, 120, 4096)
    if est_turn_usd <= 0.00085:
        return (12, 1536, 60, 3072)
    if est_turn_usd <= 0.00120:
        return (10, 1536, 50, 3072)
    return (8, 1024, 35, 2048)


def validate_upstream_base_url(raw_url: str) -> str:
    """Validate an OpenAI-compatible upstream base URL (anti-SSRF).

    Allows `https://` for public hosts (blocking link-local metadata IPs such as
    169.254.169.254 / fe80::) and `http://` strictly for loopback hosts (`localhost`,
    `127.0.0.1`, `::1`) for local vLLM development.
    """
    cleaned = str(raw_url or "").strip().rstrip("/")
    if not cleaned:
        raise ValueError("Upstream base_url must be a non-empty URL")
    parsed = urllib.parse.urlparse(cleaned)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ValueError(f"Invalid upstream base_url (missing host): {cleaned!r}")
    if parsed.username or parsed.password:
        raise ValueError("Upstream base_url must not embed credentials")

    is_loopback = host in ("localhost", "127.0.0.1", "::1")
    try:
        ip_obj = ipaddress.ip_address(host)
        if ip_obj.is_loopback:
            is_loopback = True
        elif ip_obj.is_link_local or ip_obj.is_multicast or ip_obj.is_unspecified:
            raise ValueError(f"Refusing link-local/reserved upstream IP: {host}")
    except ValueError as exc:
        if "Refusing link-local" in str(exc):
            raise

    if scheme == "http":
        if not is_loopback:
            raise ValueError(
                f"Plaintext http:// upstream base_url is allowed only for loopback hosts, got {host!r}"
            )
    elif scheme != "https":
        raise ValueError(f"Unsupported upstream base_url scheme {scheme!r}; expected https or loopback http")

    return cleaned


class UnknownOpenAIModelError(ValueError):
    """Raised when a requested model is not present in the gateway allowlist."""

    def __init__(self, requested: str, available_aliases: List[str]) -> None:
        self.requested = requested
        self.available_aliases = available_aliases
        sample = ", ".join(available_aliases[:10])
        suffix = f" (+{len(available_aliases) - 10} more)" if len(available_aliases) > 10 else ""
        super().__init__(
            f"Unknown or disallowed relay model '{requested}'. Allowed models: {sample}{suffix}."
        )


@dataclass(frozen=True)
class OpenAIModelSpec:
    alias: str
    upstream_model_id: str
    display_name: str
    provider: str
    base_url: str
    api_key_env: str = "STARCAST_OPENAI_API_KEY"
    fallback_api_key_envs: Tuple[str, ...] = ("FEATHERLESS_API_KEY", "OPENAI_API_KEY")
    max_context_tokens: int = 32_768
    max_output_tokens: int = 4096
    supports_tools: bool = True
    free_tier_enabled: bool = True
    is_abliterated: bool = False
    input_usd_per_1m: float = 0.12
    output_usd_per_1m: float = 0.36
    guest_daily_turns: int = 25
    guest_max_tokens: int = 2048
    wallet_daily_turns: int = 120
    wallet_max_tokens: int = 4096
    region: str = "global"

    def resolve_api_key(self, env: Optional[Dict[str, str]] = None) -> str:
        src = os.environ if env is None else env
        candidates = (self.api_key_env, *self.fallback_api_key_envs)
        for name in candidates:
            if not name:
                continue
            val = src.get(name, "").strip()
            if val:
                return val
        return ""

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

    def effective_price_per_token_stroops(
        self,
        xlm_usd_rate: float = DEFAULT_XLM_USD_RATE,
        margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
    ) -> int:
        """Per-streamed-token stroop floor covering output cost + ~1.5x input overhead."""
        blended_usd_per_1m = self.output_usd_per_1m + self.input_usd_per_1m * 1.5
        return usd_per_1m_to_stroops_per_token(blended_usd_per_1m, xlm_usd_rate, margin_multiplier)

    def estimate_turn_cost_usd(self, *, input_tokens: int, output_tokens: int) -> Decimal:
        in_tok = max(0, int(input_tokens))
        out_tok = max(0, int(output_tokens))
        total_millionths = (
            Decimal(in_tok) * Decimal(str(self.input_usd_per_1m))
            + Decimal(out_tok) * Decimal(str(self.output_usd_per_1m))
        )
        if total_millionths <= 0:
            return Decimal("0")
        return total_millionths / Decimal(1_000_000)

    def estimate_turn_cost_stroops(
        self,
        *,
        input_tokens: int,
        output_tokens: int,
        xlm_usd_rate: float = DEFAULT_XLM_USD_RATE,
        margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
    ) -> int:
        rate = xlm_usd_rate if (math.isfinite(xlm_usd_rate) and xlm_usd_rate > 0.0) else DEFAULT_XLM_USD_RATE
        margin = (
            margin_multiplier
            if (math.isfinite(margin_multiplier) and margin_multiplier >= 1.0)
            else DEFAULT_MARGIN_MULTIPLIER
        )
        usd = self.estimate_turn_cost_usd(input_tokens=input_tokens, output_tokens=output_tokens)
        if usd <= 0:
            return 0
        stroops = usd * Decimal(str(margin)) * Decimal(STROOPS_PER_XLM) / Decimal(str(rate))
        return max(1, int(stroops.to_integral_value(rounding=ROUND_CEILING)))


def default_model_specs(env: Optional[Dict[str, str]] = None) -> List[OpenAIModelSpec]:
    """Build the curated 7-model Featherless PAYG catalog with price-tiered free quotas."""
    src = os.environ if env is None else env
    base_url = validate_upstream_base_url(
        src.get("STARCAST_OPENAI_BASE_URL", "").strip() or DEFAULT_OPENAI_BASE_URL
    )
    provider = src.get("STARCAST_OPENAI_PROVIDER_NAME", "").strip() or DEFAULT_OPENAI_PROVIDER
    std_model = (
        src.get("STARCAST_OPENAI_STANDARD_MODEL_ID", "").strip() or DEFAULT_STANDARD_UPSTREAM_MODEL
    )

    abl_base_raw = src.get("STARCAST_OPENAI_ABLITERATED_BASE_URL", "").strip()
    abl_base_url = validate_upstream_base_url(abl_base_raw) if abl_base_raw else base_url
    abl_provider = src.get("STARCAST_OPENAI_ABLITERATED_PROVIDER_NAME", "").strip() or provider
    abl_model = (
        src.get("STARCAST_OPENAI_ABLITERATED_MODEL_ID", "").strip()
        or DEFAULT_ABLITERATED_UPSTREAM_MODEL
    )
    abl_fallbacks = ("STARCAST_OPENAI_API_KEY", "FEATHERLESS_API_KEY", "OPENAI_API_KEY")

    return [
        # 1. Standard daily driver — hot live, 203K ctx ($0.0653 / $0.40)
        OpenAIModelSpec(
            alias="glm-4.7-flash",
            upstream_model_id=std_model,
            display_name="GLM-4.7-Flash",
            provider=provider,
            base_url=base_url,
            api_key_env="STARCAST_OPENAI_API_KEY",
            fallback_api_key_envs=("FEATHERLESS_API_KEY", "OPENAI_API_KEY"),
            max_context_tokens=202_752,
            max_output_tokens=4096,
            supports_tools=True,
            free_tier_enabled=True,
            is_abliterated=False,
            input_usd_per_1m=0.0653,
            output_usd_per_1m=0.40,
            guest_daily_turns=25,
            guest_max_tokens=2048,
            wallet_daily_turns=120,
            wallet_max_tokens=4096,
        ),
        # 2. Best-value abliterated — Gemma 4 31B dense, Apache-2.0 ($0.12 / $0.36)
        OpenAIModelSpec(
            alias="gemma-4-31b-abliterated",
            upstream_model_id=abl_model,
            display_name="Gemma 4 31B Abliterated",
            provider=abl_provider,
            base_url=abl_base_url,
            api_key_env="STARCAST_OPENAI_ABLITERATED_API_KEY",
            fallback_api_key_envs=abl_fallbacks,
            max_context_tokens=32_768,
            max_output_tokens=4096,
            supports_tools=True,
            free_tier_enabled=True,
            is_abliterated=True,
            input_usd_per_1m=0.12,
            output_usd_per_1m=0.36,
            guest_daily_turns=25,
            guest_max_tokens=2048,
            wallet_daily_turns=120,
            wallet_max_tokens=4096,
        ),
        # 3. Ultra-budget abliterated — Llama 3.1 8B ($0.05 / $0.08) -> generous volume
        OpenAIModelSpec(
            alias="llama-3.1-8b-abliterated",
            upstream_model_id="mlabonne/Meta-Llama-3.1-8B-Instruct-abliterated",
            display_name="Llama 3.1 8B Abliterated",
            provider=abl_provider,
            base_url=abl_base_url,
            api_key_env="STARCAST_OPENAI_ABLITERATED_API_KEY",
            fallback_api_key_envs=abl_fallbacks,
            max_context_tokens=32_768,
            max_output_tokens=4096,
            supports_tools=True,
            free_tier_enabled=True,
            is_abliterated=True,
            input_usd_per_1m=0.05,
            output_usd_per_1m=0.08,
            guest_daily_turns=50,
            guest_max_tokens=2048,
            wallet_daily_turns=250,
            wallet_max_tokens=4096,
        ),
        # 4. Fast MoE abliterated — Gemma 4 26B-A4B ($0.40 / $0.80)
        OpenAIModelSpec(
            alias="gemma-4-26b-a4b-abliterated",
            upstream_model_id="Blackroot/Gemma-4-26B-A4B-Preserving-Abliteration",
            display_name="Gemma 4 26B-A4B Abliterated",
            provider=abl_provider,
            base_url=abl_base_url,
            api_key_env="STARCAST_OPENAI_ABLITERATED_API_KEY",
            fallback_api_key_envs=abl_fallbacks,
            max_context_tokens=32_768,
            max_output_tokens=4096,
            supports_tools=True,
            free_tier_enabled=True,
            is_abliterated=True,
            input_usd_per_1m=0.40,
            output_usd_per_1m=0.80,
            guest_daily_turns=12,
            guest_max_tokens=1536,
            wallet_daily_turns=60,
            wallet_max_tokens=3072,
        ),
        # 5. Starcast Slot #4 parity — Qwen3 14B Abliterated v2 ($0.48 / $0.96)
        OpenAIModelSpec(
            alias="qwen3-14b-abliterated",
            upstream_model_id="huihui-ai/Huihui-Qwen3-14B-abliterated-v2",
            display_name="Qwen3 14B Abliterated",
            provider=abl_provider,
            base_url=abl_base_url,
            api_key_env="STARCAST_OPENAI_ABLITERATED_API_KEY",
            fallback_api_key_envs=abl_fallbacks,
            max_context_tokens=32_768,
            max_output_tokens=4096,
            supports_tools=True,
            free_tier_enabled=True,
            is_abliterated=True,
            input_usd_per_1m=0.48,
            output_usd_per_1m=0.96,
            guest_daily_turns=10,
            guest_max_tokens=1536,
            wallet_daily_turns=50,
            wallet_max_tokens=3072,
        ),
        # 6. Long-context 131K uncensored — Muse Glimmer 1.5 30B ($0.30 / $1.10)
        OpenAIModelSpec(
            alias="muse-glimmer-30b-uncensored",
            upstream_model_id="OpenUncensored/Muse-Glimmer-1.5-30B-Uncensored",
            display_name="Muse Glimmer 30B Uncensored",
            provider=abl_provider,
            base_url=abl_base_url,
            api_key_env="STARCAST_OPENAI_ABLITERATED_API_KEY",
            fallback_api_key_envs=abl_fallbacks,
            max_context_tokens=131_072,
            max_output_tokens=4096,
            supports_tools=False,
            free_tier_enabled=True,
            is_abliterated=True,
            input_usd_per_1m=0.30,
            output_usd_per_1m=1.10,
            guest_daily_turns=10,
            guest_max_tokens=1536,
            wallet_daily_turns=50,
            wallet_max_tokens=3072,
        ),
        # 7. Flagship 70B heavyweight — hot live, Llama 3.3 70B Abliterated ($0.65 / $0.75)
        OpenAIModelSpec(
            alias="llama-3.3-70b-abliterated",
            upstream_model_id="huihui-ai/Llama-3.3-70B-Instruct-abliterated",
            display_name="Llama 3.3 70B Abliterated",
            provider=abl_provider,
            base_url=abl_base_url,
            api_key_env="STARCAST_OPENAI_ABLITERATED_API_KEY",
            fallback_api_key_envs=abl_fallbacks,
            max_context_tokens=32_768,
            max_output_tokens=4096,
            supports_tools=True,
            free_tier_enabled=True,
            is_abliterated=True,
            input_usd_per_1m=0.65,
            output_usd_per_1m=0.75,
            guest_daily_turns=8,
            guest_max_tokens=1024,
            wallet_daily_turns=35,
            wallet_max_tokens=2048,
        ),
    ]


class OpenAIModelCatalog:
    """Allowlisted catalog for Starcast Tier B OpenAI-compatible relay gateways."""

    def __init__(
        self,
        models: Iterable[OpenAIModelSpec],
        default_model: Optional[str] = None,
    ) -> None:
        self._models: List[OpenAIModelSpec] = []
        self._by_key: Dict[str, OpenAIModelSpec] = {}
        seen_aliases: set[str] = set()

        for spec in models:
            alias_key = spec.alias.strip().lower()
            if not alias_key or alias_key in seen_aliases:
                raise ValueError(f"Duplicate or empty model alias: {spec.alias!r}")
            validate_upstream_base_url(spec.base_url)
            seen_aliases.add(alias_key)
            self._models.append(spec)
            self._by_key[alias_key] = spec
            self._by_key[spec.upstream_model_id.strip().lower()] = spec

        if not self._models:
            raise ValueError("OpenAIModelCatalog requires at least one allowlisted model")

        if default_model:
            self._default = self.resolve(default_model)
        else:
            self._default = self._by_key.get(DEFAULT_OPENAI_MODEL_ALIAS, self._models[0])

        self._weights_root = self._compute_weights_root()

    def _compute_weights_root(self) -> str:
        payload = json.dumps(
            {
                "models": [
                    {
                        "alias": m.alias,
                        "upstream_model_id": m.upstream_model_id,
                        "provider": m.provider,
                        "is_abliterated": m.is_abliterated,
                        "free_tier_enabled": m.free_tier_enabled,
                    }
                    for m in self._models
                ],
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
        return hashlib.sha256(CATALOG_ROOT_DOMAIN_TAG + payload).hexdigest()

    @property
    def models(self) -> Tuple[OpenAIModelSpec, ...]:
        return tuple(self._models)

    @property
    def default_spec(self) -> OpenAIModelSpec:
        return self._default

    @property
    def weights_root(self) -> str:
        return self._weights_root

    def aliases(self) -> List[str]:
        return [m.alias for m in self._models]

    def has_free_models(self) -> bool:
        return any(m.free_tier_enabled for m in self._models)

    def resolve(self, requested: Optional[str] = None) -> OpenAIModelSpec:
        if requested is None or not str(requested).strip():
            return self._default
        key = str(requested).strip().lower()
        found = self._by_key.get(key)
        if found is None:
            raise UnknownOpenAIModelError(str(requested).strip(), self.aliases())
        return found

    def list_public_models(
        self,
        price_per_token_stroops: Optional[int] = None,
        *,
        xlm_usd_rate: float = DEFAULT_XLM_USD_RATE,
        margin_multiplier: float = DEFAULT_MARGIN_MULTIPLIER,
        free_tier_global_enabled: bool = True,
        guest_turns_override: Optional[int] = None,
        guest_max_tokens_override: Optional[int] = None,
        wallet_turns_override: Optional[int] = None,
        wallet_max_tokens_override: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        for m in self._models:
            model_price = m.effective_price_per_token_stroops(xlm_usd_rate, margin_multiplier)
            advertised_price = (
                price_per_token_stroops if price_per_token_stroops is not None else model_price
            )
            g_turns = guest_turns_override if guest_turns_override is not None else m.guest_daily_turns
            g_tok = guest_max_tokens_override if guest_max_tokens_override is not None else m.guest_max_tokens
            w_turns = wallet_turns_override if wallet_turns_override is not None else m.wallet_daily_turns
            w_tok = wallet_max_tokens_override if wallet_max_tokens_override is not None else m.wallet_max_tokens
            out.append(
                {
                    "id": m.alias,
                    "alias": m.alias,
                    "display_name": m.display_name,
                    "upstream_model_id": m.upstream_model_id,
                    "provider": m.provider,
                    "region": m.region,
                    "access_type": "openai_compatible_relay",
                    "max_context_tokens": m.max_context_tokens,
                    "max_output_tokens": m.max_output_tokens,
                    "supports_tools": m.supports_tools,
                    "supports_prompt_caching": False,
                    "free_tier_enabled": bool(free_tier_global_enabled and m.free_tier_enabled),
                    "is_abliterated": m.is_abliterated,
                    "guest_daily_turns": g_turns,
                    "guest_max_tokens": g_tok,
                    "wallet_daily_turns": w_turns,
                    "wallet_max_tokens": w_tok,
                    "price_per_token_stroops": advertised_price,
                    "model_price_per_token_stroops": model_price,
                    "input_price_per_token_stroops": m.input_price_per_token_stroops(
                        xlm_usd_rate, margin_multiplier
                    ),
                    "output_price_per_token_stroops": m.output_price_per_token_stroops(
                        xlm_usd_rate, margin_multiplier
                    ),
                    "input_usd_per_1m": m.input_usd_per_1m,
                    "output_usd_per_1m": m.output_usd_per_1m,
                    "verification_mode": "unverified_relay",
                }
            )
        return out


def _spec_from_dict(raw: Dict[str, Any], default_base_url: str, default_provider: str) -> OpenAIModelSpec:
    alias = str(raw.get("alias") or raw.get("id") or "").strip()
    upstream_model_id = str(raw.get("upstream_model_id") or raw.get("model_id") or alias).strip()
    if not alias or not upstream_model_id:
        raise ValueError(f"Model entry requires non-empty alias and upstream_model_id: {raw!r}")
    base_url = validate_upstream_base_url(str(raw.get("base_url") or default_base_url))
    provider = str(raw.get("provider") or default_provider).strip() or default_provider
    display_name = str(raw.get("display_name") or alias).strip()
    api_key_env = str(raw.get("api_key_env") or "STARCAST_OPENAI_API_KEY").strip()
    raw_fallbacks = raw.get("fallback_api_key_envs")
    if isinstance(raw_fallbacks, list):
        fallbacks = tuple(str(x).strip() for x in raw_fallbacks if str(x).strip())
    else:
        fallbacks = ("STARCAST_OPENAI_API_KEY", "FEATHERLESS_API_KEY", "OPENAI_API_KEY")

    in_usd = max(0.0, float(raw.get("input_usd_per_1m", 0.12)))
    out_usd = max(0.0, float(raw.get("output_usd_per_1m", 0.36)))
    def_g_turns, def_g_tok, def_w_turns, def_w_tok = default_quota_for_pricing(in_usd, out_usd)

    return OpenAIModelSpec(
        alias=alias,
        upstream_model_id=upstream_model_id,
        display_name=display_name,
        provider=provider,
        base_url=base_url,
        api_key_env=api_key_env,
        fallback_api_key_envs=fallbacks,
        max_context_tokens=max(1024, int(raw.get("max_context_tokens", 32_768))),
        max_output_tokens=max(64, int(raw.get("max_output_tokens", 4096))),
        supports_tools=bool(raw.get("supports_tools", True)),
        free_tier_enabled=bool(raw.get("free_tier_enabled", True)),
        is_abliterated=bool(raw.get("is_abliterated", False)),
        input_usd_per_1m=in_usd,
        output_usd_per_1m=out_usd,
        guest_daily_turns=max(0, int(raw.get("guest_daily_turns", def_g_turns))),
        guest_max_tokens=max(64, int(raw.get("guest_max_tokens", def_g_tok))),
        wallet_daily_turns=max(0, int(raw.get("wallet_daily_turns", def_w_turns))),
        wallet_max_tokens=max(64, int(raw.get("wallet_max_tokens", def_w_tok))),
        region=str(raw.get("region") or "global").strip() or "global",
    )


def load_catalog_from_env(env: Optional[Dict[str, str]] = None) -> OpenAIModelCatalog:
    """Load the OpenAI-compatible Tier B catalog from env / JSON file with allowlist filtering."""
    src = os.environ if env is None else env
    default_base_url = validate_upstream_base_url(
        src.get("STARCAST_OPENAI_BASE_URL", "").strip() or DEFAULT_OPENAI_BASE_URL
    )
    default_provider = src.get("STARCAST_OPENAI_PROVIDER_NAME", "").strip() or DEFAULT_OPENAI_PROVIDER

    models_file = src.get("STARCAST_OPENAI_MODELS_FILE", "").strip()
    models_json = src.get("STARCAST_OPENAI_MODELS_JSON", "").strip()

    if models_file:
        raw_list = json.loads(pathlib.Path(models_file).read_text(encoding="utf-8"))
        if not isinstance(raw_list, list):
            raise ValueError("STARCAST_OPENAI_MODELS_FILE must contain a JSON array")
        specs = [_spec_from_dict(item, default_base_url, default_provider) for item in raw_list]
    elif models_json:
        raw_list = json.loads(models_json)
        if not isinstance(raw_list, list):
            raise ValueError("STARCAST_OPENAI_MODELS_JSON must contain a JSON array")
        specs = [_spec_from_dict(item, default_base_url, default_provider) for item in raw_list]
    else:
        specs = default_model_specs(src)

    subset_raw = src.get("STARCAST_OPENAI_MODELS", "").strip()
    if subset_raw:
        requested = [item.strip().lower() for item in subset_raw.split(",") if item.strip()]
        by_key: Dict[str, OpenAIModelSpec] = {}
        for s in specs:
            by_key[s.alias.lower()] = s
            by_key[s.upstream_model_id.lower()] = s
        filtered: List[OpenAIModelSpec] = []
        seen: set[str] = set()
        for key in requested:
            if key not in by_key:
                raise UnknownOpenAIModelError(key, [s.alias for s in specs])
            spec = by_key[key]
            if spec.alias not in seen:
                seen.add(spec.alias)
                filtered.append(spec)
        specs = filtered

    default_model = src.get("STARCAST_OPENAI_DEFAULT_MODEL", "").strip() or None
    return OpenAIModelCatalog(specs, default_model=default_model)
