#!/usr/bin/env python3
"""Starcast Tier B (UNVERIFIED_RELAY) MPP streaming gateway backed by Amazon Bedrock.

Architecture:
  - Serving engine : Amazon Bedrock ConverseStream API (`boto3` `bedrock-runtime`)
                     in the project's selected Region (default `eu-north-1`), supporting
                     multi-model routing across allowlisted in-Region ON_DEMAND models
                     and verified geographic inference profiles matching the selected Region.
  - Verifiability  : Tier B `UNVERIFIED_RELAY` (hosted API compute; NOT verifiable by
                     `opml-judge` v2 BN254 Poseidon2 fraud proofs). `simulate_fraud`
                     and `/api/mpp/dispute-bundle` are explicitly rejected.
  - Payments       : Stellar Protocol 30 ("Bell") MPP one-way payment channels (`HTTP 402`,
                     live SSE token streaming, off-chain 120-byte `BTSR_MPP_VOUCH_1` Ed25519
                     cumulative vouchers verified at 0 gas/token).
  - Local CPU test : Set `MPP_MOCK_MODE=1` to run deterministic multi-model streaming
                     and tool-calling tests offline without AWS network access.
"""

from __future__ import annotations

import argparse
import asyncio
import collections
import hashlib
import json
import math
import os
import re
import struct
import sys
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import (
    Any, AsyncGenerator, AsyncIterator, Callable, Deque, Dict, List, Optional, Set, Tuple, Union,
)

import boto3
import httpx
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, field_validator

import free_tier
import web_search
from bedrock_catalog import (
    BedrockModelCatalog,
    BedrockModelSpec,
    DEFAULT_BEDROCK_REGION,
    UnknownBedrockModelError,
    ceil_div,
    configured_margin_multiplier,
    load_catalog_from_env,
    rates_for_prompt,
    usage_cost_stroops,
)
from relay_upstreams import (
    UPSTREAM_MAX_CONNECTIONS,
    UpstreamRequestError,
    UpstreamStreamEvent,
    UpstreamTranslationError,
    create_upstream_http_client,
    iter_direct_upstream_events,
    prepare_direct_upstream_payload,
    sanitize_upstream_error,
)
from mpp_wire import (
    DEFAULT_MAX_NEW_TOKENS,
    DEFAULT_VOUCHER_CADENCE_TOKENS,
    BoundedRegistry,
    CHANNEL_TIER_UNVERIFIED_RELAY,
    DEFAULT_MAX_CHANNELS,
    DEFAULT_MAX_STREAMS,
    DEFAULT_MPP_CHANNEL_ID,
    DEFAULT_OPML_JUDGE_V2_ID,
    DEFAULT_PROVIDER_ADDRESS,
    ED25519_BACKEND,
    MPP_PROTOCOL_NAME,
    MPP_PROTOCOL_VERSION,
    MPP_STATUS_DOMAIN_TAG,
    MPP_STATUS_MAX_SKEW_SEC,
    MPP_TOPUP_DOMAIN_TAG,
    MaxBodySizeMiddleware,
    MppPaymentFields,
    MppVoucherRequest,
    OnChainChannelRecord,
    OnChainVerificationError,
    SorobanChannelVerifier,
    VaultError,
    VaultLeaseGate,
    VaultLeaseReleaseRequest,
    VaultLeaseSession,
    add_tool_call_delta,
    build_topup_preimage,
    build_voucher_preimage,
    build_voucher_preimage_for_version,
    compute_canonical_response_hash,
    configured_network_passphrase,
    configured_voucher_version,
    cors_middleware_kwargs,
    decode_stellar_contract_id_32,
    ed25519_verify,
    ed25519_verify_voucher,
    ed25519_verify_voucher_for_version,
    format_sse,
    mock_stream_tool_deltas,
    network_id_from_passphrase,
    parse_fixed_hex,
    payment_token_info_fields,
    sanitize_public_error,
    should_mock_tool_call,
)

# ---------------------------------------------------------------------------
# Constants & Configuration Helpers
# ---------------------------------------------------------------------------

MPP_PRIVACY_TIER = "UNVERIFIED_RELAY"
MPP_VERIFICATION_MODE = "unverified_relay"
MPP_CHANNEL_TIER = CHANNEL_TIER_UNVERIFIED_RELAY
MPP_SETTLEMENT_MODE = "unilateral_relay_v2"
MPP_PRIVACY_NOTE = (
    "On-chain: hashes only (zero prompts on Stellar). "
    "Execution: Tier B Amazon Bedrock relay (not verifiable by opml-judge fraud proofs)."
)
TRACE_ROOT_DOMAIN_TAG = b"STARCAST_BEDROCK_RELAY_TRACE_V1\x00"

# Each model's `max_output_tokens` is the limit that usually applies; this one bounds them all.
MAX_NEW_TOKENS_CAP = 128_000
MIN_COMPLETION_HEADROOM = 64
FINAL_CHARGE_GRACE_SEC = 10.0  # parallel chats may still have their final vouchers in flight
BROKEN_CONNECTION_GRACE_SEC = 1.0  # a client can ask again before the relay sees that its connection broke
USAGE_WAIT_SEC = 10.0  # how long a provider may go on past the reply limit before its usage is given up
HTTP_SLOT_WAIT_SEC = 10.0  # as long as the HTTP client waits for a free connection
ANSWER_WITHIN_SEC = 40.0  # clients give up on an answer after 45 seconds
DEFAULT_MODEL_SLOT = 3
DEFAULT_BEDROCK_MAX_WORKERS = 32
_BEDROCK_IDENT_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_ZERO_HASH_32 = b"\x00" * 32


def _is_mock_mode() -> bool:
    return os.environ.get("MPP_MOCK_MODE", "").strip().lower() in ("1", "true", "yes")


def _prompt_caching_enabled() -> bool:
    return os.environ.get("STARCAST_BEDROCK_PROMPT_CACHING", "").strip().lower() in (
        "1",
        "true",
        "yes",
    )


def _voucher_wait_timeout_sec() -> float:
    raw = os.environ.get("MPP_VOUCHER_TIMEOUT_SEC", "15").strip()
    try:
        val = float(raw)
        return val if val > 0 else 15.0
    except ValueError:
        return 15.0


def _stop_wait_sec() -> float:
    """How long to read on for the provider's usage once the buyer has left."""
    raw = os.environ.get("MPP_STOP_WAIT_SEC", "30").strip()
    try:
        val = float(raw)
        return min(val, ANSWER_WITHIN_SEC) if 0 <= val < math.inf else 30.0
    except ValueError:
        return 30.0


def _sse_keepalive_sec() -> float:
    raw = os.environ.get("MPP_SSE_KEEPALIVE_SEC", "15").strip()
    try:
        val = float(raw)
        return val if val > 0 else 15.0
    except ValueError:
        return 15.0


def _log_reply_error(done: "asyncio.Future[str]") -> None:
    """Log what broke a reply, as its reader may be gone. The message can hold their text, so it stays out."""
    error = None if done.cancelled() else done.exception()
    # A client can hang up just as the frames end. asyncio would log that end as a lost error.
    if error is None or isinstance(error, StopAsyncIteration):
        return
    stack = "".join(traceback.format_tb(error.__traceback__))
    print(f"[starcast-bedrock] A reply broke with {type(error).__name__}\n{stack}", file=sys.stderr, flush=True)


async def _with_keepalive(frames: AsyncGenerator[str, None], interval_sec: float) -> AsyncIterator[str]:
    """Send an SSE comment whenever `frames` is silent for `interval_sec`.

    A model that thinks without showing it can be silent for minutes, and clients give up on a
    silent host after about 90 seconds. `frames` is still advanced only once the client has taken
    the previous frame, so token accounting does not run ahead of delivery.
    """
    pending: Optional["asyncio.Future[str]"] = None
    try:
        while True:
            pending = asyncio.ensure_future(frames.__anext__())
            pending.add_done_callback(_log_reply_error)
            while not (await asyncio.wait({pending}, timeout=interval_sec))[0]:
                yield ": keepalive\n\n"
            try:
                frame = pending.result()
            except StopAsyncIteration:
                return
            yield frame
    finally:
        if pending is not None and not pending.done():
            pending.cancel()
        else:
            await frames.aclose()


def _max_new_tokens_cap() -> int:
    raw = os.environ.get("MPP_MAX_NEW_TOKENS_CAP", "").strip()
    if raw:
        try:
            val = int(raw)
            if 1 <= val <= MAX_NEW_TOKENS_CAP:
                return val
        except ValueError:
            pass
    return MAX_NEW_TOKENS_CAP


def _configured_model_slot() -> int:
    raw = os.environ.get("STARCAST_BEDROCK_MODEL_SLOT", str(DEFAULT_MODEL_SLOT)).strip()
    try:
        val = int(raw)
        return val if val >= 0 else DEFAULT_MODEL_SLOT
    except ValueError:
        return DEFAULT_MODEL_SLOT


def _configured_region() -> str:
    return (
        os.environ.get("STARCAST_BEDROCK_REGION")
        or os.environ.get("AWS_REGION")
        or DEFAULT_BEDROCK_REGION
    ).strip() or DEFAULT_BEDROCK_REGION


def _configured_profile() -> Optional[str]:
    profile = (
        os.environ.get("STARCAST_BEDROCK_PROFILE") or os.environ.get("AWS_PROFILE") or ""
    ).strip()
    return profile or None


def _configured_max_workers() -> int:
    raw = os.environ.get("STARCAST_BEDROCK_MAX_WORKERS", "").strip()
    if raw:
        try:
            val = int(raw)
            if 1 <= val <= 256:
                return val
        except ValueError:
            pass
    return DEFAULT_BEDROCK_MAX_WORKERS


def _provider_address() -> str:
    return (
        os.environ.get("MPP_PROVIDER_ADDRESS", DEFAULT_PROVIDER_ADDRESS).strip()
        or DEFAULT_PROVIDER_ADDRESS
    )


def _channel_contract_id() -> str:
    return (
        os.environ.get("MPP_CHANNEL_CONTRACT_ID", DEFAULT_MPP_CHANNEL_ID).strip()
        or DEFAULT_MPP_CHANNEL_ID
    )


def _opml_judge_id() -> str:
    return (
        os.environ.get("OPML_JUDGE_V2_ID", DEFAULT_OPML_JUDGE_V2_ID).strip()
        or DEFAULT_OPML_JUDGE_V2_ID
    )


def _voucher_domain_context() -> Tuple[int, str, bytes, str, bytes]:
    ver = configured_voucher_version()
    passphrase = configured_network_passphrase()
    net_id = network_id_from_passphrase(passphrase)
    contract_id = _channel_contract_id()
    contract_32 = decode_stellar_contract_id_32(contract_id)
    return ver, passphrase, net_id, contract_id, contract_32


def _explicit_flat_price_override() -> Optional[int]:
    raw = os.environ.get("MPP_PRICE_PER_TOKEN_STROOPS", "").strip()
    if not raw:
        return None
    return max(1, int(raw))


def _dynamic_pricing_enabled() -> bool:
    raw = os.environ.get("MPP_DYNAMIC_PRICING", "").strip().lower()
    if raw in ("1", "true", "yes"):
        return True
    if raw in ("0", "false", "no"):
        return False
    return not runtime.mock_mode


DEFAULT_FLAT_PRICE_PER_TOKEN_STROOPS = 10  # 10 units of 1e-7 USDC per token = $1.00 per 1M tokens


def _price_per_token_stroops(spec: Optional[BedrockModelSpec] = None) -> int:
    flat = _explicit_flat_price_override()
    if flat is not None:
        return flat
    if _dynamic_pricing_enabled() and spec is not None:
        return spec.output_price_per_token_stroops(margin_multiplier=configured_margin_multiplier())
    return DEFAULT_FLAT_PRICE_PER_TOKEN_STROOPS


def _final_charge_mode() -> str:
    """Whether replies end with a charge for input and hidden thinking: off, optional or required."""
    mode = os.environ.get("MPP_FINAL_CHARGE", "").strip().lower() or "off"
    if mode not in ("off", "optional", "required"):
        raise ValueError(f"MPP_FINAL_CHARGE must be off, optional or required, not {mode!r}")
    # A flat price already says what a token costs, so there is no provider cost left to pass on.
    if _explicit_flat_price_override() is not None or not _dynamic_pricing_enabled():
        return "off"
    return mode


def _voucher_cadence_tokens() -> int:
    return max(1, int(os.environ.get("MPP_VOUCHER_CADENCE_TOKENS", "").strip() or DEFAULT_VOUCHER_CADENCE_TOKENS))


def _effective_strict_vouchers(client_requested: bool) -> bool:
    if os.environ.get("MPP_FORCE_STRICT_VOUCHERS", "").strip().lower() in ("1", "true", "yes"):
        return True
    if not runtime.mock_mode:
        allow_unstrict = os.environ.get("MPP_ALLOW_UNSTRICT_VOUCHERS", "").strip().lower() in (
            "1",
            "true",
            "yes",
        )
        return client_requested if allow_unstrict else True
    return bool(client_requested)


def _should_verify_onchain() -> bool:
    raw = os.environ.get("MPP_VERIFY_ONCHAIN", "").strip().lower()
    if raw in ("1", "true", "yes"):
        return True
    if raw in ("0", "false", "no"):
        return False
    return not runtime.mock_mode


def _require_signed_topup() -> bool:
    raw = os.environ.get("MPP_REQUIRE_SIGNED_TOPUP", "").strip().lower()
    if raw in ("1", "true", "yes"):
        return True
    if raw in ("0", "false", "no"):
        return False
    return not runtime.mock_mode


def _parse_hex_or_400(val: str, expected_len: int, field_name: str) -> bytes:
    try:
        return parse_fixed_hex(val, expected_len, field_name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# ---------------------------------------------------------------------------
# OpenAI Chat -> Amazon Bedrock Converse Translation
# ---------------------------------------------------------------------------


class ConverseTranslationError(ValueError):
    """Raised when an OpenAI chat payload cannot be validly mapped to Bedrock Converse."""


def _parse_tool_arguments_dict(raw_args: Any) -> Dict[str, Any]:
    """Convert OpenAI function arguments JSON string into a Bedrock toolUse input object."""
    if raw_args is None:
        return {}
    if isinstance(raw_args, dict):
        return raw_args
    if isinstance(raw_args, str):
        stripped = raw_args.strip()
        if not stripped:
            return {}
        try:
            parsed = json.loads(stripped)
            if isinstance(parsed, dict):
                return parsed
            return {"value": parsed}
        except json.JSONDecodeError:
            return {"raw": raw_args}
    return {"value": raw_args}


def _normalize_tool_input_schema(raw_params: Any) -> Dict[str, Any]:
    if isinstance(raw_params, dict) and raw_params:
        schema = dict(raw_params)
        if "type" not in schema:
            schema["type"] = "object"
        return schema
    return {"type": "object", "properties": {}}


def _estimate_tokens_from_obj(obj: Any) -> int:
    # Count characters, not \uXXXX escapes, so Cyrillic/CJK prompts are not inflated 6x.
    encoded = json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return max(1, math.ceil(len(encoded) / 4))


def translate_openai_to_bedrock_converse(
    spec: BedrockModelSpec,
    messages: List[Dict[str, Any]],
    max_tokens: int,
    tools: Optional[List[Dict[str, Any]]] = None,
    tool_choice: Any = None,
    temperature: Optional[float] = None,
    top_p: Optional[float] = None,
    stop: Optional[Union[str, List[str]]] = None,
    enable_prompt_caching: bool = False,
) -> Dict[str, Any]:
    """Build a valid `bedrock-runtime.converse_stream` request payload.

    Handles:
      - OpenAI `system`/`developer` extraction into Bedrock `system` blocks
      - Consecutive same-role message merging (including grouped `tool` results)
      - OpenAI `tools` + `tool_choice` -> Bedrock `toolConfig`
      - Safe text fallback for historical tool turns when `toolConfig` is omitted
      - Explicit `inferenceConfig.maxTokens` clamping (never unset)
      - Anthropic Claude 4.5+/5.x restriction against sending both `temperature` and `topP`
      - Claude 4.6+/5.x restriction against trailing assistant prefill messages
      - Opt-in `cachePoint` insertion only on supported slots (never inside `toolConfig.tools` for Nova)
    """
    include_tool_config = bool(tools) and tool_choice != "none" and spec.supports_tools

    system_blocks: List[Dict[str, Any]] = []
    converse_messages: List[Dict[str, Any]] = []

    def append_role_blocks(role: str, blocks: List[Dict[str, Any]]) -> None:
        if not blocks:
            return
        if converse_messages and converse_messages[-1]["role"] == role:
            converse_messages[-1]["content"].extend(blocks)
        else:
            converse_messages.append({"role": role, "content": list(blocks)})

    for msg in messages:
        role = str(msg.get("role") or "").strip().lower()
        if role in ("system", "developer"):
            text = str(msg.get("content") or "").strip()
            if text:
                system_blocks.append({"text": text})
            continue

        if role == "user":
            text = str(msg.get("content") or "")
            if text:
                append_role_blocks("user", [{"text": text}])
            continue

        if role == "assistant":
            blocks: List[Dict[str, Any]] = []
            content = msg.get("content")
            if isinstance(content, str) and content:
                blocks.append({"text": content})
            raw_calls = msg.get("tool_calls") or []
            for call in raw_calls:
                if not isinstance(call, dict):
                    continue
                fn = call.get("function") if isinstance(call.get("function"), dict) else {}
                tc_id = str(call.get("id") or f"call_{uuid.uuid4().hex[:8]}")
                tc_name = str(fn.get("name") or "tool")
                tc_input = _parse_tool_arguments_dict(fn.get("arguments"))
                if include_tool_config:
                    blocks.append(
                        {
                            "toolUse": {
                                "toolUseId": tc_id,
                                "name": tc_name,
                                "input": tc_input,
                            }
                        }
                    )
                else:
                    args_str = json.dumps(tc_input, separators=(",", ":"))
                    blocks.append({"text": f"[Tool call {tc_name}({tc_id}): {args_str}]"})
            append_role_blocks("assistant", blocks)
            continue

        if role == "tool":
            tc_id = str(msg.get("tool_call_id") or "")
            raw_content = str(msg.get("content") or "")
            text_content = raw_content if raw_content else "(empty)"
            if include_tool_config and tc_id:
                append_role_blocks(
                    "user",
                    [
                        {
                            "toolResult": {
                                "toolUseId": tc_id,
                                "content": [{"text": text_content}],
                                "status": "success",
                            }
                        }
                    ],
                )
            else:
                name_label = str(msg.get("name") or tc_id or "tool")
                append_role_blocks("user", [{"text": f"[Tool result {name_label}]: {text_content}"}])
            continue

    if not converse_messages:
        converse_messages.append({"role": "user", "content": [{"text": "Continue."}]})
    elif converse_messages[0]["role"] != "user":
        converse_messages.insert(0, {"role": "user", "content": [{"text": "Continue."}]})

    if not spec.supports_assistant_prefill and converse_messages[-1]["role"] == "assistant":
        raise ConverseTranslationError(
            f"Model '{spec.alias}' ({spec.bedrock_model_id}) does not support assistant prefill. "
            "End the conversation with a user or tool message."
        )

    clamped_max_tokens = max(1, min(int(max_tokens), spec.max_output_tokens))
    inference_config: Dict[str, Any] = {"maxTokens": clamped_max_tokens}

    if spec.supports_custom_sampling:
        if temperature is not None:
            inference_config["temperature"] = float(temperature)
        if top_p is not None and (spec.supports_both_temp_and_top_p or temperature is None):
            inference_config["topP"] = float(top_p)

    if stop is not None:
        stop_list = [stop] if isinstance(stop, str) else list(stop)
        cleaned_stops = [s for s in stop_list if isinstance(s, str) and s][:4]
        if cleaned_stops:
            inference_config["stopSequences"] = cleaned_stops

    payload: Dict[str, Any] = {
        "modelId": spec.bedrock_model_id,
        "messages": converse_messages,
        "inferenceConfig": inference_config,
    }

    tool_config: Optional[Dict[str, Any]] = None
    if include_tool_config and tools:
        bedrock_tools: List[Dict[str, Any]] = []
        for tool in tools:
            fn = tool.get("function") if isinstance(tool.get("function"), dict) else {}
            name = str(fn.get("name") or "").strip()
            if not name:
                continue
            desc = str(fn.get("description") or "").strip() or f"Function {name}"
            bedrock_tools.append(
                {
                    "toolSpec": {
                        "name": name,
                        "description": desc,
                        "inputSchema": {
                            "json": _normalize_tool_input_schema(fn.get("parameters")),
                        },
                    }
                }
            )
        if bedrock_tools:
            tool_config = {"tools": bedrock_tools}
            if tool_choice == "required":
                tool_config["toolChoice"] = {"any": {}}
            elif isinstance(tool_choice, dict):
                fn_choice = tool_choice.get("function")
                if isinstance(fn_choice, dict) and isinstance(fn_choice.get("name"), str):
                    tool_config["toolChoice"] = {"tool": {"name": fn_choice["name"].strip()}}
            else:
                tool_config["toolChoice"] = {"auto": {}}

    # Opt-in prompt caching: add cachePoint only when model supports that slot and prefix >= minimum.
    if enable_prompt_caching and spec.supports_prompt_caching:
        sys_tokens = _estimate_tokens_from_obj(system_blocks) if system_blocks else 0
        tools_tokens = _estimate_tokens_from_obj(tool_config["tools"]) if tool_config else 0
        if system_blocks and sys_tokens >= spec.cache_min_tokens:
            system_blocks.append({"cachePoint": {"type": "default"}})
        if (
            tool_config
            and spec.supports_tool_cache_point
            and (sys_tokens + tools_tokens) >= spec.cache_min_tokens
        ):
            tool_config["tools"].append({"cachePoint": {"type": "default"}})

    if system_blocks:
        payload["system"] = system_blocks
    if tool_config:
        payload["toolConfig"] = tool_config

    return payload


def _map_bedrock_stop_reason(raw_reason: Optional[str], has_tool_calls: bool) -> str:
    if raw_reason == "max_tokens":
        return "length"
    if raw_reason == "tool_use" or has_tool_calls:
        return "tool_calls"
    return "stop"


def _classify_bedrock_exception(
    exc: Exception,
    spec: BedrockModelSpec,
    region: str,
) -> Tuple[str, str]:
    """Map botocore/Bedrock exceptions into stable, sanitized Starcast SSE error codes."""
    if isinstance(exc, ClientError):
        err = exc.response.get("Error") or {}
        code = str(err.get("Code") or "ClientError")
        raw_msg = str(err.get("Message") or str(exc))
        low = raw_msg.lower()

        # Log full diagnostics server-side only (never expose raw IAM ARNs or project IDs to clients).
        ops_hint = ""
        if code == "AccessDeniedException":
            ops_hint = (
                " Check project spend limit in AWS Settings > Billing, managed single-Region SCPs "
                "(for cross-Region profiles), and Marketplace subscription / Anthropic use-case form."
            )
        print(
            f"[starcast-bedrock] Bedrock ClientError model={spec.bedrock_model_id} region={region} "
            f"code={code} detail={raw_msg}{ops_hint}",
            file=sys.stderr,
            flush=True,
        )

        safe_msg = sanitize_public_error(raw_msg, fallback=code)

        if code in ("ThrottlingException", "ServiceQuotaExceededException", "TooManyRequestsException"):
            return (
                "rate_limit_exceeded",
                f"Bedrock throttled '{spec.alias}' in {region} ({code}). "
                "Verify project billing plan and Bedrock Service Quotas in the selected Region.",
            )
        if code == "ValidationException":
            if any(
                needle in low
                for needle in (
                    "too long",
                    "too many tokens",
                    "maximum context",
                    "context length",
                    "input is too long",
                    "exceeds the maximum",
                    "token limit",
                )
            ):
                return ("context_length_exceeded", f"Bedrock rejected prompt length: {safe_msg}")
            return ("invalid_request", f"Bedrock rejected request ({code}): {safe_msg}")
        if code in ("AccessDeniedException", "ResourceNotFoundException"):
            hint = ""
            if spec.requires_anthropic_use_case:
                hint = (
                    " Submit the one-time Anthropic model use-case details in the Bedrock console "
                    "or via PutUseCaseForModelAccess."
                )
            return (
                "model_access_denied",
                f"Bedrock model '{spec.alias}' is unavailable or access denied in {region} ({code}).{hint}",
            )
        if code in (
            "ModelTimeoutException",
            "ServiceUnavailableException",
            "ModelNotReadyException",
            "InternalServerException",
        ):
            return ("upstream_unavailable", f"Bedrock upstream error ({code}). Please retry.")
        return ("stream_failed", f"Bedrock request failed ({code}).")

    if isinstance(exc, BotoCoreError):
        print(
            f"[starcast-bedrock] BotoCoreError model={spec.bedrock_model_id} region={region}: {exc}",
            file=sys.stderr,
            flush=True,
        )
        return ("upstream_unavailable", "AWS Bedrock transport error. Please retry.")

    print(
        f"[starcast-bedrock] Unexpected error model={spec.bedrock_model_id}: {exc}",
        file=sys.stderr,
        flush=True,
    )
    return ("stream_failed", sanitize_public_error(str(exc), fallback="Bedrock stream failed."))


# ---------------------------------------------------------------------------
# Runtime & Bedrock Client Management
# ---------------------------------------------------------------------------


def _mock_stream_tokens(spec: BedrockModelSpec, max_new_tokens: int) -> Tuple[List[str], str]:
    base = [
        f"[{spec.alias}]",
        " Amazon",
        " Bedrock",
        " Tier",
        " B",
        " UNVERIFIED_RELAY",
        " streams",
        " multi-model",
        " inference",
        " over",
        " Stellar",
        " Protocol",
        " 30",
        " MPP",
        " payment",
        " channels",
        " using",
        " off-chain",
        " Ed25519",
        " vouchers.",
        " Model:",
        f" {spec.bedrock_model_id}.",
    ]
    if max_new_tokens < len(base):
        return base[:max_new_tokens], "length"
    return list(base), "stop"


class BedrockRelayRuntime:
    """Manages reusable Tier B upstream clients (Bedrock + direct APIs), worker pool, and catalog."""

    def __init__(self) -> None:
        self.ready = False
        self.mock_mode = False
        self.startup_sec = 0.0
        self.region = DEFAULT_BEDROCK_REGION
        self.profile: Optional[str] = None
        self.model_slot = DEFAULT_MODEL_SLOT
        self.catalog: Optional[BedrockModelCatalog] = None
        self.bedrock_client: Any = None
        self.http_client: Optional[httpx.AsyncClient] = None
        self.http_slots = asyncio.Semaphore(UPSTREAM_MAX_CONNECTIONS)
        self.executor: Optional[ThreadPoolExecutor] = None
        self.max_workers = DEFAULT_BEDROCK_MAX_WORKERS
        self.channel_verifier = SorobanChannelVerifier()

    def _ensure_executor(self) -> ThreadPoolExecutor:
        if self.executor is None:
            self.max_workers = _configured_max_workers()
            self.executor = ThreadPoolExecutor(
                max_workers=self.max_workers,
                thread_name_prefix="bedrock-converse-stream",
            )
        return self.executor

    def ensure_http_client(self) -> httpx.AsyncClient:
        if self.http_client is None or self.http_client.is_closed:
            self.http_client = create_upstream_http_client()
            self.http_slots = asyncio.Semaphore(UPSTREAM_MAX_CONNECTIONS)
        return self.http_client

    def device_label(self, *, include_region: bool = False) -> str:
        catalog = self.catalog
        has_bedrock = catalog.has_bedrock_models if catalog else True
        has_direct = catalog.has_direct_models if catalog else False
        if has_bedrock and not has_direct:
            base = "mock-bedrock" if self.mock_mode else "aws-bedrock"
            return f"{base} ({self.region})" if include_region else base
        if has_direct and not has_bedrock:
            return "mock-direct-api" if self.mock_mode else "direct-api"
        base = "mock-tier-b-hybrid" if self.mock_mode else "tier-b-hybrid"
        return f"{base} ({self.region})" if include_region else base

    def gpu_name_label(self) -> str:
        catalog = self.catalog
        has_bedrock = catalog.has_bedrock_models if catalog else True
        has_direct = catalog.has_direct_models if catalog else False
        if has_bedrock and not has_direct:
            return (
                f"Amazon Bedrock Mock ({self.region})"
                if self.mock_mode
                else f"Amazon Bedrock ({self.region})"
            )
        providers = ", ".join(catalog.upstream_providers) if catalog else "direct"
        prefix = "Mock " if self.mock_mode else ""
        if has_direct and not has_bedrock:
            return f"{prefix}Direct API Relay ({providers})"
        return f"{prefix}Tier B Multi-Provider Relay ({providers})"

    def startup(self) -> None:
        t0 = time.monotonic()
        self.mock_mode = _is_mock_mode()
        self.region = _configured_region()
        self.profile = _configured_profile()
        self.model_slot = _configured_model_slot()
        self.catalog = free_tier.offered(
            load_catalog_from_env(region=self.region, model_slot=self.model_slot)
        )

        if not self.mock_mode and self.catalog.has_bedrock_models:
            self._ensure_executor()
            session_kwargs: Dict[str, Any] = {"region_name": self.region}
            if self.profile:
                session_kwargs["profile_name"] = self.profile
            session = boto3.Session(**session_kwargs)
            self.bedrock_client = session.client(
                "bedrock-runtime",
                config=BotoConfig(
                    retries={"total_max_attempts": 5, "mode": "adaptive"},
                    connect_timeout=10,
                    read_timeout=180,
                    max_pool_connections=max(50, self.max_workers),
                ),
            )
        else:
            self.bedrock_client = None

        self.startup_sec = time.monotonic() - t0
        self.ready = True
        print(
            f"[starcast-relay] READY in {self.startup_sec:.2f}s | tier={MPP_PRIVACY_TIER} | "
            f"backends={','.join(self.catalog.backends)} | "
            f"providers={','.join(self.catalog.upstream_providers)} | "
            f"region={self.region} | slot={self.model_slot} | models={len(self.catalog.models)} | "
            f"default={self.catalog.default_spec.alias} ({self.catalog.default_spec.bedrock_model_id}) | "
            f"final_charge={_final_charge_mode()} | "
            f"free_models={sum(map(free_tier.is_free, self.catalog.models))} | mock={self.mock_mode} | ed25519={ED25519_BACKEND}",
            flush=True,
        )

    async def aclose(self) -> None:
        if self.http_client is not None:
            try:
                await self.http_client.aclose()
            except Exception:
                pass
            self.http_client = None

    def shutdown(self) -> None:
        if self.executor is not None:
            self.executor.shutdown(wait=False, cancel_futures=True)
            self.executor = None
        if self.bedrock_client is not None and hasattr(self.bedrock_client, "close"):
            try:
                self.bedrock_client.close()
            except Exception:
                pass
        self.bedrock_client = None
        self.http_client = None
        self.ready = False

    def require_catalog(self) -> BedrockModelCatalog:
        if self.catalog is None:
            raise HTTPException(503, "Starcast Bedrock relay is still starting")
        return self.catalog

    def estimate_prompt_tokens(
        self,
        messages: List[Dict[str, Any]],
        tools: Optional[List[Dict[str, Any]]] = None,
    ) -> int:
        return _estimate_tokens_from_obj({"messages": messages, "tools": tools or []})

    async def iter_converse_stream_events(
        self,
        converse_kwargs: Dict[str, Any],
        cancel_event: threading.Event,
        buyer_left: Callable[[], bool] = lambda: False,
    ) -> AsyncIterator[Dict[str, Any]]:
        """Bridge synchronous boto3 `converse_stream` onto asyncio via a bounded ThreadPoolExecutor.

        Uses a bounded semaphore for backpressure on data chunks while always delivering
        terminal `error`/`done` sentinels non-blockingly so `/stop` and client disconnects
        can never deadlock. A call still waiting for a worker is not made once `buyer_left()`.
        """
        if self.bedrock_client is None:
            raise RuntimeError("Bedrock runtime client is not initialized")

        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[Tuple[str, Any]] = asyncio.Queue()
        backpressure = threading.Semaphore(64)
        client = self.bedrock_client
        executor = self._ensure_executor()

        def _enqueue_nowait(item: Tuple[str, Any]) -> None:
            if loop.is_closed():
                return
            try:
                loop.call_soon_threadsafe(queue.put_nowait, item)
            except RuntimeError:
                cancel_event.set()

        def _worker() -> None:
            stream_obj: Any = None
            terminal_sent = False
            try:
                if cancel_event.is_set() or buyer_left() or loop.is_closed():
                    return
                response = client.converse_stream(**converse_kwargs)
                stream_obj = response.get("stream")
                if stream_obj is None:
                    return
                for event in stream_obj:
                    while not backpressure.acquire(timeout=0.05):
                        if cancel_event.is_set() or loop.is_closed():
                            return
                    if cancel_event.is_set() or loop.is_closed():
                        backpressure.release()
                        return
                    _enqueue_nowait(("event", event))
            except Exception as exc:
                if not cancel_event.is_set():
                    terminal_sent = True
                    _enqueue_nowait(("error", exc))
            finally:
                if stream_obj is not None and hasattr(stream_obj, "close"):
                    try:
                        stream_obj.close()
                    except Exception:
                        pass
                if not terminal_sent:
                    _enqueue_nowait(("done", None))

        executor.submit(_worker)

        try:
            while True:
                kind, payload = await queue.get()
                if kind == "event":
                    backpressure.release()
                    yield payload
                elif kind == "error":
                    raise payload
                elif kind == "done":
                    break
        finally:
            cancel_event.set()


runtime = BedrockRelayRuntime()


# ---------------------------------------------------------------------------
# Channel & Stream State Registry (Bounded LRU/TTL with Active Pinning)
# ---------------------------------------------------------------------------


@dataclass
class MppChannelSession:
    channel_id: int
    client_ed25519_pk_hex: str
    client_ed25519_pk_bytes: bytes
    deposit_stroops: int
    price_per_token_stroops: int
    cumulative_tokens_delivered: int = 0
    last_voucher_seq: int = 0
    last_voucher_tokens: int = 0
    last_voucher_amount: int = 0
    latest_voucher: Optional[Dict[str, Any]] = None
    turn_count: int = 0
    stream_ids: List[str] = field(default_factory=list)
    active_stream_id: Optional[str] = None

    @property
    def remaining_stroops(self) -> int:
        return self.deposit_stroops - self.cumulative_tokens_delivered * self.price_per_token_stroops


@dataclass
class MppStreamState:
    channel: Union[MppChannelSession, VaultLeaseSession]
    channel_id: Optional[int]  # None when a vault lease pays
    turn_index: int
    prior_channel_tokens: int
    prior_amount: int
    price_per_token_stroops: int
    tokens_streamed: int = 0
    stop_requested: bool = False
    cancel_event: threading.Event = field(default_factory=threading.Event)
    voucher_event: asyncio.Event = field(default_factory=asyncio.Event)
    pending_voucher_acks: List[Dict[str, Any]] = field(default_factory=list)
    latest_voucher: Optional[Dict[str, Any]] = None
    receipt: Optional[Dict[str, Any]] = None
    charges_usage: bool = False  # its buyer agreed to a final charge
    final_charge_units: int = 0  # offered on the receipt and not paid yet
    # Set while a reply that ends with a charge is being read. It ends the reply for the buyer only.
    leave: Optional[Callable[[], None]] = None
    left: bool = False
    reader_gone: bool = False  # before the receipt, so no voucher for it can be on its way
    closing: Optional["asyncio.Task[None]"] = None  # waits for the provider's usage after the buyer left


MPP_CHANNELS: BoundedRegistry[Tuple[int, str], MppChannelSession] = BoundedRegistry(
    max_entries=int(os.environ.get("MPP_MAX_CHANNELS", str(DEFAULT_MAX_CHANNELS)) or DEFAULT_MAX_CHANNELS),
    can_evict=lambda _k, ch: ch.active_stream_id is None,
)
# Client key -> replies whose final charge it still owes. Kept until paid, so it has no time limit.
UNPAID_FINAL_CHARGES: BoundedRegistry[str, List[MppStreamState]] = BoundedRegistry(
    max_entries=10_000, ttl_sec=math.inf
)


# Client key -> replies whose buyer left, while the relay still waits for what they cost.
CLOSING_REPLIES: Dict[str, Set["asyncio.Task[None]"]] = {}
MAX_CLOSING_PER_KEY = 4
MAX_CLOSING = 16


def _room_to_read_on(client_pk_hex: str) -> bool:
    """Replies whose buyer left hold connections and workers that other buyers need."""
    limit = min(MAX_CLOSING, max(1, _configured_max_workers() // 2))
    closing = sum(map(len, CLOSING_REPLIES.values()))
    return closing < limit and len(CLOSING_REPLIES.get(client_pk_hex, ())) < MAX_CLOSING_PER_KEY


def _can_forget_stream(stream_id: str, state: MppStreamState) -> bool:
    # A key that owes a final charge is refused until it pays, and it needs the reply's receipt for that.
    owes = state.final_charge_units and state.channel.client_ed25519_pk_hex in UNPAID_FINAL_CHARGES
    return state.channel.active_stream_id != stream_id and not owes


MPP_STREAMS: BoundedRegistry[str, MppStreamState] = BoundedRegistry(
    max_entries=int(os.environ.get("MPP_MAX_STREAMS", str(DEFAULT_MAX_STREAMS)) or DEFAULT_MAX_STREAMS),
    can_evict=_can_forget_stream,
)


# Free replies that are being written. Kept apart from the paid ones, which all have a payer.
FREE_REPLIES: Dict[str, free_tier.FreeReply] = {}


def _unpaid_final_charge(client_pk_hex: str) -> Optional[MppStreamState]:
    unpaid = [s for s in UNPAID_FINAL_CHARGES.get(client_pk_hex, []) if s.final_charge_units]
    if unpaid:
        UNPAID_FINAL_CHARGES[client_pk_hex] = unpaid
        return unpaid[0]
    UNPAID_FINAL_CHARGES.pop(client_pk_hex, None)
    return None


def _get_stream(stream_id: str) -> MppStreamState:
    state = MPP_STREAMS.get(stream_id)
    if state is None:
        raise HTTPException(status_code=404, detail="Unknown stream_id")
    return state


def _channels_with_id(channel_id: int) -> List[MppChannelSession]:
    return [c for (cid, _pk), c in MPP_CHANNELS.items() if cid == channel_id]


def _compute_relay_trace_root(
    region: str,
    bedrock_model_id: str,
    stream_id: str,
    prompt_hash: str,
    response_hash: str,
    turn_tokens: int,
    bedrock_usage: Dict[str, Any],
    final_charge: Optional[Dict[str, Any]] = None,
) -> str:
    """Compute a deterministic non-zero 32-byte commitment for a Tier B relay turn."""
    body = json.dumps(
        {
            "region": region,
            "bedrock_model_id": bedrock_model_id,
            "stream_id": stream_id,
            "prompt_hash": prompt_hash,
            "response_hash": response_hash,
            "turn_tokens": turn_tokens,
            "bedrock_usage": bedrock_usage,
            **({} if final_charge is None else {"final_charge": final_charge}),
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(TRACE_ROOT_DOMAIN_TAG + body).hexdigest()


# ---------------------------------------------------------------------------
# FastAPI App & Request Models
# ---------------------------------------------------------------------------


@asynccontextmanager
async def lifespan(_app: FastAPI):
    runtime.startup()
    try:
        yield
    finally:
        await runtime.aclose()
        runtime.shutdown()


app = FastAPI(title="Starcast Amazon Bedrock MPP Streaming Relay (Tier B)", lifespan=lifespan)
app.add_middleware(MaxBodySizeMiddleware)
app.add_middleware(CORSMiddleware, **cors_middleware_kwargs())

vault_gate = VaultLeaseGate(
    tier=MPP_CHANNEL_TIER,
    provider_address=_provider_address,
    model_slot=lambda: runtime.model_slot,
    mock_mode=lambda: runtime.mock_mode,
    verify_onchain=_should_verify_onchain,
    max_leases=int(os.environ.get("MPP_MAX_CHANNELS", str(DEFAULT_MAX_CHANNELS)) or DEFAULT_MAX_CHANNELS),
)
VAULT_LEASES = vault_gate.leases  # (vault_id, lease_id, client_ed25519_pk_hex) -> VaultLeaseSession


@app.exception_handler(VaultError)
async def _vault_error_response(_request: Request, exc: VaultError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content=exc.body())


class MppStreamRequest(MppPaymentFields):
    model: Optional[str] = None
    prompt: Optional[str] = None
    messages: Optional[List[Dict[str, Any]]] = None
    tools: Optional[List[Dict[str, Any]]] = None
    tool_choice: Optional[Any] = None
    parallel_tool_calls: Optional[bool] = None
    temperature: Optional[float] = None
    top_p: Optional[float] = None
    stop: Optional[Union[str, List[str]]] = None
    reasoning_effort: Optional[str] = None

    @field_validator("reasoning_effort", mode="before")
    @classmethod
    def _validate_reasoning_effort(cls, value: Any) -> Optional[str]:
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError("reasoning_effort must be a string")
        cleaned = value.strip().lower()
        if not cleaned or cleaned == "auto":
            return None
        if cleaned == "xhigh":
            return "max"
        if cleaned not in ("low", "medium", "high", "max"):
            raise ValueError("reasoning_effort must be one of: low, medium, high, max")
        return cleaned

    @field_validator("temperature", "top_p", mode="before")
    @classmethod
    def _reject_bool_sampling_param(cls, value: Any) -> Any:
        if isinstance(value, bool):
            raise ValueError("must be a number, not a boolean")
        return value

    client_ed25519_pk_hex: Optional[str] = None
    deposit_stroops: Optional[int] = Field(default=None, ge=0, lt=2**127)
    expected_prior_channel_tokens: Optional[int] = Field(default=None, ge=0, lt=2**64)
    price_per_token_stroops: Optional[int] = Field(default=None, ge=1, lt=2**127)
    max_new_tokens: int = Field(default_factory=lambda: min(DEFAULT_MAX_NEW_TOKENS, _max_new_tokens_cap()), ge=1)
    simulate_fraud: bool = False
    fraud_layer: int = 0
    fraud_row: int = 0
    fraud_delta_q10: int = 0
    voucher_cadence_tokens: int = Field(default=DEFAULT_VOUCHER_CADENCE_TOKENS, ge=1, le=128)
    strict_vouchers: bool = False
    usage_rates: Optional[Dict[str, Any]] = None  # the published rates the client agrees to pay
    system_prompt: Optional[str] = None
    # Asks for a free reply. Ignored when the request also names a channel or lease to pay from.
    free_tier: bool = False
    web_search: bool = False
    free_wallet_pk_hex: Optional[str] = Field(default=None, max_length=66)
    free_wallet_sig_hex: Optional[str] = Field(default=None, max_length=130)
    free_wallet_day: Optional[str] = Field(default=None, max_length=10)
    cf_turnstile_token: Optional[str] = Field(default=None, max_length=2_048)


class FreeQuotaRequest(BaseModel):
    model: Optional[str] = None
    free_wallet_pk_hex: Optional[str] = Field(default=None, max_length=66)
    free_wallet_sig_hex: Optional[str] = Field(default=None, max_length=130)
    free_wallet_day: Optional[str] = Field(default=None, max_length=10)


class MppTopUpRequest(BaseModel):
    channel_id: int = Field(..., ge=0, lt=2**64)
    new_deposit_stroops: int = Field(..., gt=0, lt=2**127)
    client_ed25519_pk_hex: Optional[str] = None


class MppDisputeBundleRequest(BaseModel):
    stream_id: str = Field(..., min_length=1, max_length=128)


def _extract_text_content(content: Any, *, allow_empty: bool = False) -> Optional[str]:
    """Accept plain strings or OpenAI multimodal text-part lists (`[{'type':'text','text':...}]`)."""
    if content is None:
        return None
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for idx, item in enumerate(content):
            if not isinstance(item, dict):
                raise HTTPException(422, f"content[{idx}] must be an object")
            if item.get("type") == "text" and isinstance(item.get("text"), str):
                parts.append(item["text"])
            else:
                raise HTTPException(422, f"Unsupported content[{idx}] part type '{item.get('type')}'")
        joined = "".join(parts)
        if not joined and not allow_empty:
            return ""
        return joined
    raise HTTPException(422, "message content must be a string or list of text content parts")


def _validate_bedrock_identifier(value: str, label: str) -> str:
    cleaned = value.strip()
    if not _BEDROCK_IDENT_RE.match(cleaned):
        raise HTTPException(
            422,
            f"{label} '{cleaned[:48]}' must match ^[a-zA-Z0-9_-]{{1,64}}$ for Amazon Bedrock Converse",
        )
    return cleaned


def _normalize_tool_calls_input(raw_calls: Any) -> List[Dict[str, Any]]:
    if not isinstance(raw_calls, list):
        raise HTTPException(422, "assistant tool_calls must be a list")
    out: List[Dict[str, Any]] = []
    for idx, call in enumerate(raw_calls):
        if not isinstance(call, dict):
            raise HTTPException(422, f"tool_calls[{idx}] must be an object")
        call_type = call.get("type") or "function"
        if call_type != "function":
            raise HTTPException(422, f"tool_calls[{idx}].type must be 'function'")
        fn = call.get("function")
        if not isinstance(fn, dict):
            raise HTTPException(422, f"tool_calls[{idx}].function must be an object")
        name = fn.get("name")
        if not isinstance(name, str) or not name.strip():
            raise HTTPException(422, f"tool_calls[{idx}].function.name must be a non-empty string")
        name = _validate_bedrock_identifier(name, f"tool_calls[{idx}].function.name")
        raw_args = fn.get("arguments")
        if raw_args is None:
            args_str = "{}"
        elif isinstance(raw_args, str):
            args_str = raw_args
        else:
            args_str = json.dumps(raw_args, separators=(",", ":"))
        call_id = call.get("id")
        if call_id is not None:
            if not isinstance(call_id, str):
                raise HTTPException(422, f"tool_calls[{idx}].id must be a string")
            call_id = _validate_bedrock_identifier(call_id, f"tool_calls[{idx}].id")
        out.append(
            {
                "id": (call_id or f"call_hist_{idx}"),
                "type": "function",
                "function": {"name": name, "arguments": args_str},
            }
        )
    return out


def _messages(req: MppStreamRequest) -> List[Dict[str, Any]]:
    raw_messages = list(req.messages or [])
    if not raw_messages:
        if not req.prompt or not req.prompt.strip():
            raise HTTPException(422, "Supply a prompt or non-empty messages")
        raw_messages = [{"role": "user", "content": req.prompt}]
    if req.system_prompt:
        raw_messages.insert(0, {"role": "system", "content": req.system_prompt})

    messages: List[Dict[str, Any]] = []
    for raw in raw_messages:
        if not isinstance(raw, dict):
            raise HTTPException(422, "Each message must be an object")
        role_raw = str(raw.get("role") or "").strip().lower()
        role = "system" if role_raw == "developer" else role_raw
        if role in ("system", "user"):
            content = _extract_text_content(raw.get("content"))
            if not isinstance(content, str) or not content.strip():
                raise HTTPException(
                    422, f"Message with role '{role}' requires nonblank string content"
                )
            messages.append({"role": role, "content": content})
        elif role == "assistant":
            content = _extract_text_content(raw.get("content"), allow_empty=True)
            tool_calls = (
                _normalize_tool_calls_input(raw["tool_calls"]) if raw.get("tool_calls") else None
            )
            if (content is None or not content.strip()) and not tool_calls:
                raise HTTPException(
                    422, "assistant message must include nonblank content or tool_calls"
                )
            entry: Dict[str, Any] = {"role": "assistant", "content": content}
            if tool_calls:
                entry["tool_calls"] = tool_calls
            messages.append(entry)
        elif role == "tool":
            tool_call_id = raw.get("tool_call_id")
            if not isinstance(tool_call_id, str) or not tool_call_id.strip():
                raise HTTPException(422, "tool message requires a non-empty tool_call_id")
            tool_call_id = _validate_bedrock_identifier(tool_call_id, "tool.tool_call_id")
            content = _extract_text_content(raw.get("content"), allow_empty=True)
            if content is None:
                content = ""
            entry = {"role": "tool", "tool_call_id": tool_call_id, "content": content}
            if isinstance(raw.get("name"), str) and raw["name"].strip():
                entry["name"] = raw["name"]
            messages.append(entry)
        else:
            raise HTTPException(
                422, "Expected role (system, developer, user, assistant, or tool)"
            )
    return messages


def _validate_tools_and_sampling(
    req: MppStreamRequest,
) -> Tuple[
    Optional[List[Dict[str, Any]]],
    Any,
    Optional[bool],
    Optional[float],
    Optional[float],
    Optional[Union[str, List[str]]],
]:
    tools: Optional[List[Dict[str, Any]]] = None
    tool_names: set[str] = set()
    if req.tools is not None:
        if not isinstance(req.tools, list):
            raise HTTPException(422, "tools must be a list")
        cleaned_tools: List[Dict[str, Any]] = []
        for idx, t in enumerate(req.tools):
            if not isinstance(t, dict) or t.get("type") != "function":
                raise HTTPException(422, f"tools[{idx}] must have type='function'")
            fn = t.get("function")
            if (
                not isinstance(fn, dict)
                or not isinstance(fn.get("name"), str)
                or not fn["name"].strip()
            ):
                raise HTTPException(422, f"tools[{idx}].function.name must be a non-empty string")
            clean_name = _validate_bedrock_identifier(fn["name"], f"tools[{idx}].function.name")
            if (
                "parameters" in fn
                and fn["parameters"] is not None
                and not isinstance(fn["parameters"], dict)
            ):
                raise HTTPException(422, f"tools[{idx}].function.parameters must be a JSON object")
            tool_names.add(clean_name)
            cleaned_tools.append(t)
        tools = cleaned_tools or None

    tool_choice = req.tool_choice
    if tool_choice is not None:
        if isinstance(tool_choice, str):
            if tool_choice not in ("auto", "none", "required"):
                raise HTTPException(
                    422, "tool_choice string must be 'auto', 'none', or 'required'"
                )
            if tool_choice == "required" and not tools:
                raise HTTPException(422, "tool_choice='required' requires a non-empty tools list")
        elif isinstance(tool_choice, dict):
            fn = tool_choice.get("function")
            if (
                tool_choice.get("type") != "function"
                or not isinstance(fn, dict)
                or not isinstance(fn.get("name"), str)
                or not fn["name"].strip()
            ):
                raise HTTPException(
                    422,
                    "tool_choice object must be {'type': 'function', 'function': {'name': '...'}}",
                )
            chosen_name = fn["name"].strip()
            if not tools or chosen_name not in tool_names:
                raise HTTPException(
                    422, f"tool_choice function '{chosen_name}' is not declared in tools"
                )
        else:
            raise HTTPException(422, "Invalid tool_choice value")

    parallel_tool_calls = req.parallel_tool_calls
    if not tools:
        tool_choice = None
        parallel_tool_calls = None

    temperature: Optional[float] = None
    if req.temperature is not None:
        if isinstance(req.temperature, bool):
            raise HTTPException(422, "temperature must be a number between 0.0 and 2.0")
        temperature = float(req.temperature)
        if not math.isfinite(temperature) or temperature < 0.0 or temperature > 2.0:
            raise HTTPException(422, "temperature must be between 0.0 and 2.0")

    top_p: Optional[float] = None
    if req.top_p is not None:
        if isinstance(req.top_p, bool):
            raise HTTPException(422, "top_p must be a number in (0.0, 1.0]")
        top_p = float(req.top_p)
        if not math.isfinite(top_p) or top_p <= 0.0 or top_p > 1.0:
            raise HTTPException(422, "top_p must be in (0.0, 1.0]")

    stop = req.stop
    if stop is not None:
        if isinstance(stop, str):
            if not stop:
                raise HTTPException(422, "stop sequence must be non-empty")
        elif isinstance(stop, list):
            if len(stop) == 0 or len(stop) > 4 or any(not isinstance(s, str) or not s for s in stop):
                raise HTTPException(422, "stop must be a list of 1 to 4 non-empty strings")
        else:
            raise HTTPException(422, "stop must be a string or list of strings")

    return tools, tool_choice, parallel_tool_calls, temperature, top_p, stop


def _build_402_response(
    catalog: BedrockModelCatalog,
    spec: BedrockModelSpec,
    price_stroops: int,
    cadence_tokens: int,
    max_new_tokens: int,
    error_code: str = "payment_required",
    **extra: Any,
) -> JSONResponse:
    margin = configured_margin_multiplier()
    voucher_version, network_passphrase, net_id, contract_id, _ = _voucher_domain_context()
    suggested_deposit = max(price_stroops * max_new_tokens, price_stroops * 512)
    return JSONResponse(
        status_code=402,
        headers={
            "WWW-Authenticate": (
                f'MPP method="stellar-channel", model_slot="{runtime.model_slot}", '
                f'price_per_token_stroops="{price_stroops}", voucher_version="{voucher_version}"'
            )
        },
        content={
            "error": error_code,
            "error_code": error_code,
            **extra,
            "mpp_challenge": {
                "protocol": MPP_PROTOCOL_NAME,
                "voucher_version": voucher_version,
                "network_passphrase": network_passphrase,
                "network_id_hex": net_id.hex(),
                "channel_contract_id": contract_id,
                "opml_judge_id": _opml_judge_id(),
                **payment_token_info_fields(),
                **vault_gate.info_fields(),
                "provider_address": _provider_address(),
                "model_slot": runtime.model_slot,
                "model_id": spec.alias,
                "bedrock_model_id": spec.bedrock_model_id,
                "upstream_model_id": spec.upstream_model_id,
                "backend": spec.backend,
                "upstream_provider_id": spec.upstream_provider_id,
                "weights_root": catalog.weights_root,
                "privacy_tier": MPP_PRIVACY_TIER,
                "verification_mode": MPP_VERIFICATION_MODE,
                "channel_tier": MPP_CHANNEL_TIER,
                "settlement_mode": MPP_SETTLEMENT_MODE,
                "supports_opml_dispute": False,
                "price_per_token_stroops": price_stroops,
                "model_pricing": {
                    "input_usd_per_1m": spec.input_usd_per_1m,
                    "output_usd_per_1m": spec.output_usd_per_1m,
                    "input_price_per_token_stroops": spec.input_price_per_token_stroops(margin),
                    "output_price_per_token_stroops": spec.output_price_per_token_stroops(margin),
                    "margin_multiplier": margin,
                },
                "final_charge": _final_charge_mode(),
                "usage_rates": spec.usage_rates(margin),
                "voucher_cadence_tokens": cadence_tokens,
                "suggested_deposit_stroops": suggested_deposit,
            },
        },
    )


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


@app.get("/api/opml/health")
def opml_health() -> Dict[str, Any]:
    catalog = runtime.catalog
    return {
        "status": "ok" if runtime.ready else "loading",
        "ready": runtime.ready,
        "privacy_tier": MPP_PRIVACY_TIER,
        "verification_mode": MPP_VERIFICATION_MODE,
        "supports_opml_dispute": False,
        "bedrock_region": runtime.region,
        "backends": list(catalog.backends) if catalog else [],
        "upstream_providers": list(catalog.upstream_providers) if catalog else [],
        "default_backend": catalog.default_spec.backend if catalog else "",
        "model_id": catalog.default_spec.alias if catalog else "",
        "bedrock_model_id": catalog.default_spec.bedrock_model_id if catalog else "",
        "upstream_model_id": catalog.default_spec.upstream_model_id if catalog else "",
        "model_count": len(catalog.models) if catalog else 0,
        "model_slot": runtime.model_slot,
        "quant_scheme": 0,
        "hash_scheme": "unverified_relay_sha256",
        "device": runtime.device_label(include_region=True),
        "num_layers": 0,
        "d_model": 0,
        "model_weights_root": catalog.weights_root if catalog else "",
        "startup_sec": round(runtime.startup_sec, 2),
    }


@app.get("/api/mpp/info")
async def mpp_info() -> Dict[str, Any]:
    catalog = runtime.require_catalog()
    default_spec = catalog.default_spec
    margin = configured_margin_multiplier()
    voucher_version, network_passphrase, net_id, contract_id, _ = _voucher_domain_context()
    flat_override = _explicit_flat_price_override()
    default_price = _price_per_token_stroops(default_spec)
    public_price_arg: Optional[int] = (
        flat_override if flat_override is not None else (None if _dynamic_pricing_enabled() else default_price)
    )
    web_search_info = await web_search.public_info_async(
        runtime.ensure_http_client(), mock_mode=runtime.mock_mode
    )
    return {
        "protocol": MPP_PROTOCOL_NAME,
        "protocol_version": MPP_PROTOCOL_VERSION,
        "voucher_version": voucher_version,
        "network_passphrase": network_passphrase,
        "network_id_hex": net_id.hex(),
        "privacy_tier": MPP_PRIVACY_TIER,
        "privacy_note": MPP_PRIVACY_NOTE,
        "verification_mode": MPP_VERIFICATION_MODE,
        "channel_tier": MPP_CHANNEL_TIER,
        "settlement_mode": MPP_SETTLEMENT_MODE,
        "supports_opml_dispute": False,
        "bedrock_region": runtime.region,
        "backends": list(catalog.backends),
        "upstream_providers": list(catalog.upstream_providers),
        "default_backend": default_spec.backend,
        "prompt_caching_enabled": _prompt_caching_enabled(),
        "provider_address": _provider_address(),
        "channel_contract_id": contract_id,
        "opml_judge_id": _opml_judge_id(),
        **payment_token_info_fields(),
        **vault_gate.info_fields(),
        "model_slot": runtime.model_slot,
        "model_id": default_spec.alias,
        "bedrock_model_id": default_spec.bedrock_model_id,
        "upstream_model_id": default_spec.upstream_model_id,
        "models": [
            {**entry, **free_tier.public_model_fields(spec)}
            for spec, entry in zip(
                catalog.models, catalog.list_public_models(public_price_arg, margin_multiplier=margin)
            )
        ],
        "free_tier": free_tier.public_info(),
        "web_search": web_search_info,
        "num_layers": 0,
        "d_model": 0,
        "quant_scheme": 0,
        "weights_root": catalog.weights_root,
        "price_per_token_stroops": default_price,
        "margin_multiplier": margin,
        "final_charge": _final_charge_mode(),
        "voucher_cadence_tokens": _voucher_cadence_tokens(),
        "max_new_tokens_cap": _max_new_tokens_cap(),
        "max_model_len": default_spec.max_context_tokens,
        "supports_tools": True,
        "gpu_name": runtime.gpu_name_label(),
        "device": runtime.device_label(include_region=False),
        "ready": runtime.ready,
        "mock_mode": runtime.mock_mode,
        "ed25519_backend": ED25519_BACKEND,
    }


@app.get("/v1/models")
def list_v1_models() -> Dict[str, Any]:
    catalog = runtime.require_catalog()
    margin = configured_margin_multiplier()
    flat_override = _explicit_flat_price_override()
    default_price = _price_per_token_stroops(catalog.default_spec)
    public_price_arg: Optional[int] = (
        flat_override if flat_override is not None else (None if _dynamic_pricing_enabled() else default_price)
    )
    now = int(time.time())
    data: List[Dict[str, Any]] = []
    entries = catalog.list_public_models(public_price_arg, margin_multiplier=margin)
    for spec, entry in zip(catalog.models, entries):
        is_bedrock_entry = entry.get("backend", "bedrock") == "bedrock"
        owned_by = (
            f"starcast-bedrock-{entry['provider'].lower().replace(' ', '-')}"
            if is_bedrock_entry
            else f"starcast-{entry.get('upstream_provider_id', 'direct')}"
        )
        data.append(
            {
                "id": entry["id"],
                "object": "model",
                "created": now,
                "owned_by": owned_by,
                "starcast": {
                    "model_slot": runtime.model_slot,
                    "weights_root": catalog.weights_root,
                    "verification_mode": MPP_VERIFICATION_MODE,
                    "privacy_tier": MPP_PRIVACY_TIER,
                    "supports_opml_dispute": False,
                    "backend": entry["backend"],
                    "upstream_provider_id": entry["upstream_provider_id"],
                    "upstream_model_id": entry["upstream_model_id"],
                    "bedrock_model_id": entry["bedrock_model_id"],
                    "bedrock_region": entry["region"],
                    "access_type": entry["access_type"],
                    "max_context_tokens": entry["max_context_tokens"],
                    "max_output_tokens": entry["max_output_tokens"],
                    "supports_prompt_caching": entry["supports_prompt_caching"],
                    "supports_tool_cache_point": entry["supports_tool_cache_point"],
                    "supports_custom_sampling": entry["supports_custom_sampling"],
                    "supports_assistant_prefill": entry["supports_assistant_prefill"],
                    "supports_reasoning_effort": entry["supports_reasoning_effort"],
                    "price_per_token_stroops": entry["price_per_token_stroops"],
                    "model_price_per_token_stroops": entry["model_price_per_token_stroops"],
                    "input_price_per_token_stroops": entry["input_price_per_token_stroops"],
                    "output_price_per_token_stroops": entry["output_price_per_token_stroops"],
                    "input_usd_per_1m": entry["input_usd_per_1m"],
                    "output_usd_per_1m": entry["output_usd_per_1m"],
                    "usage_rates": entry["usage_rates"],
                    "display_name": entry["display_name"],
                    "is_abliterated": entry["is_abliterated"],
                    **free_tier.public_model_fields(spec),
                },
            }
        )
    return {"object": "list", "data": data}


@app.post("/api/mpp/free/quota")
def mpp_free_quota(req: FreeQuotaRequest, request: Request) -> Dict[str, Any]:
    """What is left of today's free replies, for a guest or for the wallet that signed the request."""
    try:
        spec = runtime.require_catalog().resolve(req.model)
    except UnknownBedrockModelError as exc:
        raise HTTPException(400, str(exc)) from exc
    caller = free_tier.identify(
        request, req.free_wallet_pk_hex, req.free_wallet_sig_hex, req.free_wallet_day
    )
    return free_tier.FREE_QUOTA.snapshot(caller, spec)


def _require_channel_key(request: Request, channel_id: int, pk: bytes) -> None:
    """Check the signed `x-mpp-*` headers: channel ids and client keys are public on-chain."""
    sig = _parse_hex_or_400(request.headers.get("x-mpp-signature") or "", 64, "x-mpp-signature")
    try:
        signed_at = int(request.headers.get("x-mpp-timestamp") or "")
        preimage = MPP_STATUS_DOMAIN_TAG + struct.pack(">QQ", channel_id, signed_at)
    except (ValueError, struct.error) as exc:
        raise HTTPException(400, "Invalid channel_id or x-mpp-timestamp") from exc
    if abs(time.time() - signed_at) > MPP_STATUS_MAX_SKEW_SEC:
        raise HTTPException(401, "x-mpp-timestamp is outside the accepted window")
    if not ed25519_verify(pk, preimage, sig):
        raise HTTPException(401, "Invalid channel status signature")


@app.get("/api/mpp/channel/{channel_id}")
async def mpp_channel_status(channel_id: int, request: Request) -> Dict[str, Any]:
    """Channel accounting, readable only by the key that signs its vouchers."""
    pk_hex = request.headers.get("x-mpp-client-pk")
    if not pk_hex:
        return {
            "ok": True,
            "exists": bool(_channels_with_id(channel_id)),
            "channel_id": channel_id,
            "redacted": True,
            "latest_voucher": None,
        }
    pk = _parse_hex_or_400(pk_hex, 32, "x-mpp-client-pk")
    _require_channel_key(request, channel_id, pk)
    channel = MPP_CHANNELS.get((channel_id, pk.hex()))
    if channel is None:
        return {
            "ok": True,
            "exists": False,
            "channel_id": channel_id,
            "latest_voucher": None,
        }
    return {
        "ok": True,
        "exists": True,
        "channel_id": channel.channel_id,
        "client_ed25519_pk_hex": channel.client_ed25519_pk_hex,
        "deposit_stroops": channel.deposit_stroops,
        "cumulative_tokens": channel.cumulative_tokens_delivered,
        "last_voucher_seq": channel.last_voucher_seq,
        "last_voucher_tokens": channel.last_voucher_tokens,
        "last_voucher_amount_stroops": channel.last_voucher_amount,
        "latest_voucher": channel.latest_voucher,
        "active_stream": channel.active_stream_id is not None,
    }


@app.post("/api/mpp/channel/topup")
async def mpp_topup(req: MppTopUpRequest, request: Request) -> Dict[str, Any]:
    hdr_pk = request.headers.get("x-mpp-client-pk")
    hdr_sig = request.headers.get("x-mpp-signature")
    hdr_ts = request.headers.get("x-mpp-timestamp")
    has_sig_headers = bool(hdr_pk or hdr_sig or hdr_ts)

    verified_pk_hex: Optional[str] = None
    if has_sig_headers:
        pk = _parse_hex_or_400(hdr_pk or "", 32, "x-mpp-client-pk")
        sig = _parse_hex_or_400(hdr_sig or "", 64, "x-mpp-signature")
        try:
            signed_at = int(hdr_ts or "")
            preimage = build_topup_preimage(req.channel_id, signed_at, req.new_deposit_stroops)
        except (ValueError, struct.error, OverflowError) as exc:
            raise HTTPException(400, "Invalid channel_id, new_deposit_stroops, or x-mpp-timestamp") from exc
        if abs(time.time() - signed_at) > MPP_STATUS_MAX_SKEW_SEC:
            raise HTTPException(401, "x-mpp-timestamp is outside the accepted window")
        if not ed25519_verify(pk, preimage, sig):
            raise HTTPException(401, "Invalid top-up authorization signature")
        verified_pk_hex = pk.hex()
        if req.client_ed25519_pk_hex:
            body_pk = _parse_hex_or_400(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")
            if body_pk.hex() != verified_pk_hex:
                raise HTTPException(401, "Signed key does not match client_ed25519_pk_hex")
        channel = MPP_CHANNELS.get((req.channel_id, verified_pk_hex))
    else:
        if _require_signed_topup() and not _should_verify_onchain():
            raise HTTPException(
                401,
                "Signed top-up authorization headers (x-mpp-client-pk, x-mpp-timestamp, x-mpp-signature) are required.",
            )
        if req.client_ed25519_pk_hex:
            pk = _parse_hex_or_400(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")
            channel = MPP_CHANNELS.get((req.channel_id, pk.hex()))
        else:
            matches = _channels_with_id(req.channel_id)
            if len(matches) > 1:
                raise HTTPException(400, "client_ed25519_pk_hex is required for this channel_id")
            channel = matches[0] if matches else None

    if channel is None:
        raise HTTPException(status_code=404, detail="Unknown channel_id")

    if _should_verify_onchain():
        try:
            onchain = await asyncio.to_thread(
                runtime.channel_verifier.get_verified_channel,
                channel_id=channel.channel_id,
                contract_id=_channel_contract_id(),
                expected_provider=_provider_address(),
                expected_client_pk_hex=channel.client_ed25519_pk_hex,
                min_price_per_token=channel.price_per_token_stroops,
                expected_model_slot=runtime.model_slot,
                expected_tier=MPP_CHANNEL_TIER,
                force_refresh=True,
            )
        except OnChainVerificationError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        if req.new_deposit_stroops > onchain.deposit_stroops:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Requested deposit ({req.new_deposit_stroops}) exceeds confirmed on-chain "
                    f"deposit ({onchain.deposit_stroops})."
                ),
            )
        channel.deposit_stroops = max(channel.deposit_stroops, onchain.deposit_stroops)
    else:
        channel.deposit_stroops = max(channel.deposit_stroops, req.new_deposit_stroops)

    return {
        "ok": True,
        "channel_id": channel.channel_id,
        "deposit_stroops": channel.deposit_stroops,
        "remaining_stroops": channel.remaining_stroops,
        "remaining_tokens": channel.remaining_stroops // channel.price_per_token_stroops,
    }


def _request_stop(state: MppStreamState) -> None:
    """End the reply for the buyer but keep SSE alive through the partial receipt.

    A reply that ends with a charge still needs the provider's usage, so the relay reads on for that.
    """
    state.stop_requested = True
    if state.leave is not None:
        state.leave()
    else:
        state.cancel_event.set()
    state.voucher_event.set()


@app.post("/api/mpp/stream/{stream_id}/stop")
async def mpp_stop(stream_id: str) -> Dict[str, Any]:
    if (free_reply := FREE_REPLIES.get(stream_id)) is not None:
        free_reply.stop()
        return {"ok": True, "stream_id": stream_id}
    state = _get_stream(stream_id)
    if state.channel.active_stream_id == stream_id:
        _request_stop(state)
    return {"ok": True, "stream_id": stream_id}


@app.post("/api/mpp/lease/release")
async def mpp_lease_release(req: VaultLeaseReleaseRequest, request: Request) -> Dict[str, Any]:
    """Freeze a vault lease and return the provider-signed `STARCAST_VLT_RL1` release."""
    pk = _parse_hex_or_400(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")
    from_coordinator = vault_gate.authorize_release(
        request.headers, request.method, request.url.path, await request.body(), pk.hex()
    )

    def refuse_while_billing() -> None:
        """A release fixes the lease's final amount, and what the reply on it costs isn't known yet."""
        busy = vault_gate.leases.get((req.vault_id, req.lease_id, pk.hex()))
        reply = MPP_STREAMS.get(busy.active_stream_id) if busy is not None and busy.active_stream_id else None
        if reply is not None and reply.leave is not None and reply.receipt is None:
            _request_stop(reply)
            raise VaultError(409, "lease_busy", "A reply on this lease is still being billed. Ask again shortly.")

    refuse_while_billing()
    ledger: Optional[int] = None
    if not vault_gate.is_known(req.vault_id, req.lease_id):
        ledger = await asyncio.to_thread(vault_gate.check_unseen_release, req, pk.hex(), from_coordinator)
        refuse_while_billing()  # its first reply can have started in the meantime
    session, release = vault_gate.release(req, pk, ledger)
    if session.active_stream_id:
        _request_stop(MPP_STREAMS[session.active_stream_id])
    return release


def _prior_voucher_pays(req: MppStreamRequest, unpaid: MppStreamState) -> bool:
    """Try the final voucher sent along with a new request, in case its own request got lost."""
    prior, receipt = req.prior_voucher, unpaid.receipt
    if prior is None or prior.cumulative_amount_stroops != receipt["cumulative_amount_stroops"]:
        return False
    lease = req.vault_lease
    try:
        _accept_voucher(
            unpaid,
            MppVoucherRequest(
                **prior.model_dump(),
                stream_id=receipt["stream_id"],
                channel_id=req.channel_id,
                vault_id=lease.vault_id if lease else None,
                lease_id=lease.lease_id if lease else None,
            ),
        )
    except (HTTPException, VaultError, ValueError):
        return False
    return True


def _running_reply(req: MppStreamRequest, client_pk_hex: str) -> Optional[MppStreamState]:
    """The reply that occupies the lease or channel of this request."""
    if req.vault_lease is not None:
        payer = vault_gate.leases.get((req.vault_lease.vault_id, req.vault_lease.lease_id, client_pk_hex))
    else:
        payer = MPP_CHANNELS.get((req.channel_id, client_pk_hex))
    return MPP_STREAMS.get(payer.active_stream_id) if payer is not None and payer.active_stream_id else None


async def _await_final_charge(
    req: MppStreamRequest, client_pk_hex: str, answer_by: float
) -> Optional[MppStreamState]:
    """The reply this key still owes a final charge for, after giving a voucher in flight time to land."""
    waited = True
    while waited:  # another copy of this request can have been let in meanwhile
        waited = False
        deadline = min(answer_by, time.monotonic() + BROKEN_CONNECTION_GRACE_SEC)
        while (
            (running := _running_reply(req, client_pk_hex)) is not None
            and running.charges_usage
            and not running.left
            and time.monotonic() < deadline
        ):
            await asyncio.sleep(0.05)
        billing: Set["asyncio.Task[None]"] = set()
        if closing := CLOSING_REPLIES.get(client_pk_hex):
            waited = True
            _, billing = await asyncio.wait(set(closing), timeout=max(0.0, answer_by - time.monotonic()))
        unpaid = _unpaid_final_charge(client_pk_hex)
        if unpaid is not None and _prior_voucher_pays(req, unpaid):
            unpaid = _unpaid_final_charge(client_pk_hex)
        deadline = min(answer_by, time.monotonic() + FINAL_CHARGE_GRACE_SEC)
        while unpaid is not None and not unpaid.reader_gone and time.monotonic() < deadline:
            waited = True
            await asyncio.sleep(0.05)
            unpaid = _unpaid_final_charge(client_pk_hex)
        if unpaid is not None:
            return unpaid
        if billing:
            # Not `lease_busy`: this lease can be free, and clients would give it up.
            raise VaultError(409, "final_charge_pending", "An earlier reply is still being billed. Ask again shortly.")
    return None


def _input_reserve(
    usage_rates: Dict[str, Any], messages: List[Dict[str, Any]], tools: Optional[List[Dict[str, Any]]]
) -> Tuple[int, int]:
    """What to set aside for the input, and the output rate that goes with a prompt of that size."""
    sent = json.dumps({"messages": messages, "tools": tools or []}, separators=(",", ":"), ensure_ascii=False)
    reserve_tokens = ceil_div(len(sent.encode("utf-8")), 3)
    rates, _ = rates_for_prompt(usage_rates, reserve_tokens)
    input_rate = max(rates["input_stroops_per_1m"], rates["cache_write_stroops_per_1m"])
    return ceil_div(reserve_tokens * input_rate, 1_000_000), rates["output_stroops_per_1m"]


# These stream a summary of the thinking at most, never the thinking itself. Others stream all of it or none.
SUMMARIZE_THINKING = {"openai", "anthropic", "xai", "gemini"}


def _thinking_is_hidden(spec: BedrockModelSpec, usage: Dict[str, Any]) -> bool:
    return spec.upstream_provider_id in SUMMARIZE_THINKING or not usage["reasoning_chunks"]


def _visible_bytes(tok: str, tc_delta: Optional[Dict[str, Any]]) -> int:
    """The size of one streamed piece. Pieces range from part of a word to a whole tool call."""
    call = (tc_delta or {}).get("function") or {}
    return len(f"{tok}{call.get('name') or ''}{call.get('arguments') or ''}".encode("utf-8", "replace"))


def _final_charge(
    spec: BedrockModelSpec,
    usage_rates: Dict[str, Any],
    usage: Dict[str, Any],
    *,
    price: int,
    streamed_units: int,
    max_new_tokens: int,
    affordable_units: int,
    bytes_sent: int = 0,
    bytes_unsent: int = 0,
) -> Dict[str, Any]:
    """Full cost of a finished reply minus what was paid while it streamed, in whole price units.

    `bytes_unsent` of the visible output came after the buyer left, and they don't pay for that share.
    """
    uncached, cache_read, cache_write = spec.split_input_tokens(
        usage["input_tokens"], usage["cache_read_input_tokens"], usage["cache_write_input_tokens"]
    )
    output, thinking = max(0, usage["output_tokens"]), usage["reasoning_tokens"]
    hidden = min(thinking, output) if _thinking_is_hidden(spec, usage) else 0
    if bytes_unsent:
        output = hidden + (output - hidden) * bytes_sent // (bytes_sent + bytes_unsent)
    output = min(output, max_new_tokens)
    billed = {
        "input_tokens": uncached,
        "cache_read_tokens": cache_read,
        "cache_write_tokens": cache_write,
        "output_tokens": output,
    }
    cost = usage_cost_stroops(usage_rates, **billed)
    units = max(0, min(ceil_div(cost - streamed_units * price, price), affordable_units))
    return {
        "units": units,
        "amount_stroops": units * price,
        "cost_stroops": cost,
        "usage": {
            **billed,
            "hidden_thinking_tokens": min(hidden, output),
        },
        "usage_rates": usage_rates,
        "long_prompt_applied": rates_for_prompt(usage_rates, uncached + cache_read + cache_write)[1],
    }


def _prompt_hash(
    req: MppStreamRequest,
    spec: BedrockModelSpec,
    messages: List[Dict[str, Any]],
    tools: Optional[List[Dict[str, Any]]],
    tool_choice: Any,
) -> str:
    if not req.messages:
        return hashlib.sha256((req.prompt or "").encode("utf-8")).hexdigest()
    hashed: Dict[str, Any] = {"model": spec.bedrock_model_id, "messages": messages}
    if tools is not None or tool_choice is not None:
        hashed.update(tools=tools or [], tool_choice=tool_choice)
    return hashlib.sha256(json.dumps(hashed, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def _refuse_free_reply(
    code: str, quota: Dict[str, Any], refuse: Callable[..., JSONResponse]
) -> JSONResponse:
    if code in ("rate_limited", "free_concurrent_limit"):
        detail = (
            "Too many free messages at once. Wait a minute and try again."
            if code == "rate_limited"
            else "Wait for your other free reply to finish before you start another."
        )
        content = {"error": code, "error_code": code, "detail": detail, "free_quota": quota}
        return JSONResponse(status_code=429, content=content)
    if code == "free_global_cap_reached":
        detail = "This relay has given out all of its free replies for today."
    elif quota["turns_remaining"]:
        detail = "This message is too long for what is left of today's free allowance."
    else:
        detail = "You have used today's free replies for this model."
    if free_tier.is_only():  # no terms for a payment that would be refused
        content = {"error": code, "error_code": code, "detail": detail, "free_quota": quota}
        return JSONResponse(status_code=429, content=content)
    return refuse(code, detail=detail, free_quota=quota)


async def _iter_bedrock_as_upstream_events(
    converse_kwargs: Dict[str, Any],
    spec: BedrockModelSpec,
    stream_id: str,
    cancel_event: threading.Event,
) -> AsyncGenerator[UpstreamStreamEvent, None]:
    """Normalize Bedrock `converse_stream` events into `UpstreamStreamEvent` for unified streaming."""
    block_to_tool: Dict[int, bool] = {}
    next_tool_idx = 0
    try:
        async for ev in runtime.iter_converse_stream_events(converse_kwargs, cancel_event):
            if cancel_event.is_set():
                break
            if "contentBlockStart" in ev:
                cbs = ev["contentBlockStart"]
                b_idx = int(cbs.get("contentBlockIndex", 0))
                tu = (cbs.get("start") or {}).get("toolUse")
                if isinstance(tu, dict):
                    tc_name = str(tu.get("name") or "").strip() or "tool"
                    tc_id = str(tu.get("toolUseId") or "").strip() or f"call_{stream_id}_{next_tool_idx}"
                    next_tool_idx += 1
                    block_to_tool[b_idx] = True
                    yield UpstreamStreamEvent(
                        kind="tool_start",
                        block_key=b_idx,
                        tool_id=tc_id,
                        tool_name=tc_name,
                        arguments_delta="",
                    )
            elif "contentBlockDelta" in ev:
                cbd = ev["contentBlockDelta"]
                b_idx = int(cbd.get("contentBlockIndex", 0))
                delta = cbd.get("delta") or {}
                reasoning = delta.get("reasoningContent")
                if isinstance(reasoning, dict):
                    r_text = reasoning.get("text")
                    if isinstance(r_text, str) and r_text:
                        yield UpstreamStreamEvent(kind="reasoning", text=r_text)
                    elif reasoning.get("redactedContent"):
                        yield UpstreamStreamEvent(kind="redacted_reasoning")
                text_chunk = delta.get("text")
                if isinstance(text_chunk, str) and text_chunk:
                    yield UpstreamStreamEvent(kind="text", text=text_chunk)
                tu_delta = delta.get("toolUse")
                if isinstance(tu_delta, dict):
                    arg_chunk = tu_delta.get("input")
                    if isinstance(arg_chunk, str) and arg_chunk:
                        yield UpstreamStreamEvent(
                            kind="tool_args",
                            block_key=b_idx,
                            arguments_delta=arg_chunk,
                        )
            elif "contentBlockStop" in ev:
                b_idx = int(ev["contentBlockStop"].get("contentBlockIndex", 0))
                if b_idx in block_to_tool:
                    yield UpstreamStreamEvent(kind="tool_stop", block_key=b_idx)
            elif "messageStop" in ev:
                raw_sr = ev["messageStop"].get("stopReason")
                if isinstance(raw_sr, str) and raw_sr:
                    yield UpstreamStreamEvent(
                        kind="stop",
                        raw_stop_reason=raw_sr,
                        finish_reason=_map_bedrock_stop_reason(raw_sr, bool(block_to_tool)),
                    )
            elif "metadata" in ev:
                usage = ev["metadata"].get("usage")
                if isinstance(usage, dict):
                    in_tok = usage.get("inputTokens")
                    out_tok = usage.get("outputTokens")
                    tot_tok = usage.get("totalTokens")
                    yield UpstreamStreamEvent(
                        kind="usage",
                        input_tokens=int(in_tok) if in_tok is not None else None,
                        output_tokens=int(out_tok) if out_tok is not None else None,
                        total_tokens=int(tot_tok) if tot_tok is not None else None,
                        cache_read_input_tokens=int(usage.get("cacheReadInputTokens") or 0),
                        cache_write_input_tokens=int(usage.get("cacheWriteInputTokens") or 0),
                    )
    except Exception as exc:
        code, detail = _classify_bedrock_exception(exc, spec, runtime.region)
        raise UpstreamRequestError(code, detail) from exc


def _search_eligible(
    spec: BedrockModelSpec,
    messages: List[Dict[str, Any]],
    tools: Optional[List[Dict[str, Any]]],
    tool_choice: Any,
) -> bool:
    """Whether a free reply may search the web: never while the chat holds an attached file."""
    return bool(
        web_search.is_enabled()
        and spec.supports_tools
        and not tools
        and tool_choice != "none"
        and not web_search.has_attached_files(messages)
    )


async def _free_reply(
    req: MppStreamRequest,
    request: Request,
    spec: BedrockModelSpec,
    *,
    messages: List[Dict[str, Any]],
    tools: Optional[List[Dict[str, Any]]],
    tool_choice: Any,
    temperature: Optional[float],
    top_p: Optional[float],
    stop: Optional[List[str]],
    prompt_tokens: int,
    max_tokens: int,
    refuse: Callable[..., JSONResponse],
) -> Any:
    """A reply that its operator pays for. It has no channel, lease, voucher or charge."""
    if not free_tier.is_free(spec):
        return refuse("free_tier_unavailable", detail=f"{spec.alias} has no free replies on this relay.")
    caller = free_tier.identify(
        request, req.free_wallet_pk_hex, req.free_wallet_sig_hex, req.free_wallet_day
    )
    if caller.wallet is None and not runtime.mock_mode:
        await free_tier.check_turnstile(runtime.ensure_http_client(), req.cf_turnstile_token, caller.ip)
    max_tokens = min(max_tokens, free_tier.limits(spec, caller.mode)[1])

    def _build_upstream_payload(
        msg_list: List[Dict[str, Any]],
        max_out: int,
        req_tools: Optional[List[Dict[str, Any]]],
        req_tool_choice: Any,
    ) -> Dict[str, Any]:
        if spec.is_bedrock:
            return translate_openai_to_bedrock_converse(
                spec=spec,
                messages=msg_list,
                max_tokens=max(1, max_out),
                tools=req_tools,
                tool_choice=req_tool_choice,
                temperature=temperature,
                top_p=top_p,
                stop=stop,
                enable_prompt_caching=_prompt_caching_enabled(),
            )
        return prepare_direct_upstream_payload(
            spec=spec,
            messages=msg_list,
            max_tokens=max(1, max_out),
            tools=req_tools,
            tool_choice=req_tool_choice,
            temperature=temperature,
            top_p=top_p,
            stop=stop,
            enable_prompt_caching=_prompt_caching_enabled(),
            reasoning_effort=req.reasoning_effort,
        )

    # Validate client-supplied request shape before touching quotas.
    try:
        plain_payload = _build_upstream_payload(messages, max_tokens, tools, tool_choice)
    except (ConverseTranslationError, UpstreamTranslationError) as exc:
        content = {"error": "invalid_request", "error_code": "invalid_request", "detail": str(exc)}
        return JSONResponse(status_code=400, content=content)

    # Automatically expose the `web_search` tool on free turns when enabled, supported by the model,
    # no conflicting client tools were provided, and no file is attached. Legacy `req.web_search` is
    # ignored gracefully.
    search_eligible = _search_eligible(spec, messages, tools, tool_choice)
    sent = json.dumps({"messages": messages, "tools": tools or []}, separators=(",", ":"), ensure_ascii=False)
    sent_bytes = len(sent.encode("utf-8"))
    plain_most_input = ceil_div(sent_bytes, 3)
    plain_most_units = free_tier.cost_units(spec, plain_most_input, max_tokens)

    auto_search_most_units: Optional[int] = None
    auto_search_2hop_most_units: Optional[int] = None
    max_configured_hops = web_search.configured_max_hops()
    if search_eligible:
        tool_spec_bytes = len(
            json.dumps([web_search.WEB_SEARCH_TOOL_SPEC], separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        )
        pass1_most_input = ceil_div(sent_bytes + tool_spec_bytes, 3)
        pass2_most_input = min(
            spec.max_context_tokens,
            ceil_div(sent_bytes + web_search.max_context_chars() + 900, 3),
        )
        est_search_cost = web_search.max_configured_search_cost_units()
        auto_search_most_units = (
            free_tier.cost_units(spec, pass1_most_input + pass2_most_input, max_tokens + 128)
            + est_search_cost
        )
        if max_configured_hops >= 2 and est_search_cost == 0:
            pass2_with_tools_input = min(
                spec.max_context_tokens,
                pass2_most_input + ceil_div(tool_spec_bytes, 3),
            )
            pass3_most_input = min(
                spec.max_context_tokens,
                ceil_div(sent_bytes + web_search.max_context_chars() * 2 + 1800, 3),
            )
            auto_search_2hop_most_units = free_tier.cost_units(
                spec,
                pass1_most_input + pass2_with_tools_input + pass3_most_input,
                max_tokens + 256,
            )

    hold, code = free_tier.FREE_QUOTA.reserve(
        caller,
        spec,
        plain_most_units,
        auto_search_most_units=auto_search_most_units,
        auto_search_2hop_most_units=auto_search_2hop_most_units,
        max_search_hops=max_configured_hops,
    )
    if hold is None:
        return _refuse_free_reply(code, free_tier.FREE_QUOTA.snapshot(caller, spec), refuse)

    offer_web_search = search_eligible and hold.search_offered
    granted_max_hops = hold.search_max_hops if offer_web_search else 0
    pass1_tools = [web_search.WEB_SEARCH_TOOL_SPEC] if offer_web_search else tools
    pass1_tool_choice = "auto" if offer_web_search else tool_choice
    if offer_web_search:
        pass1_prompt_tokens = runtime.estimate_prompt_tokens(messages, pass1_tools)
        pass1_headroom = spec.max_context_tokens - pass1_prompt_tokens
        if pass1_headroom < min(max_tokens, MIN_COMPLETION_HEADROOM) or pass1_headroom < 1:
            # Prompt is already near context limit; skip tool schema overhead and answer directly.
            offer_web_search = False
            granted_max_hops = 0
            pass1_tools = tools
            pass1_tool_choice = tool_choice
            payload = plain_payload
        else:
            max_tokens = min(max_tokens, pass1_headroom)
            prompt_tokens = pass1_prompt_tokens
            try:
                payload = _build_upstream_payload(messages, max_tokens, pass1_tools, pass1_tool_choice)
            except (ConverseTranslationError, UpstreamTranslationError):
                offer_web_search = False
                granted_max_hops = 0
                pass1_tools = tools
                pass1_tool_choice = tool_choice
                payload = plain_payload
    else:
        payload = plain_payload

    prompt_hash = _prompt_hash(req, spec, messages, tools, tool_choice)
    stream_id = uuid.uuid4().hex[:16]
    reply = free_tier.FreeReply(
        stream_id,
        spec,
        hold,
        prompt_tokens,
        max_tokens,
        auto_web_search=offer_web_search,
        max_search_hops=granted_max_hops,
    )

    async def ask_provider(
        req_payload: Dict[str, Any],
    ) -> AsyncGenerator[UpstreamStreamEvent, None]:
        if spec.is_bedrock:
            if reply.stopped:
                return
            reply.mark_pass_sent()
            async for event in _iter_bedrock_as_upstream_events(
                req_payload, spec, stream_id, reply.cancel_event
            ):
                yield event
            return

        client, slots = runtime.ensure_http_client(), runtime.http_slots
        try:
            await asyncio.wait_for(slots.acquire(), HTTP_SLOT_WAIT_SEC)
        except asyncio.TimeoutError:
            raise UpstreamRequestError("upstream_unavailable", "The relay is busy. Please retry.") from None
        try:
            if reply.stopped:
                return
            reply.mark_pass_sent()
            async for event in iter_direct_upstream_events(
                client=client, spec=spec, payload=req_payload, stream_id=stream_id, cancel_event=reply.cancel_event
            ):
                yield event
        finally:
            slots.release()

    async def pretend_pass1() -> AsyncGenerator[UpstreamStreamEvent, None]:
        reply.mark_pass_sent()
        delay_sec = max(0, int(os.environ.get("MPP_MOCK_TOKEN_DELAY_MS", "2") or "2")) / 1000
        if offer_web_search:
            if web_search.should_mock_web_search(messages, legacy_flag=bool(req.web_search)):
                mock_query = web_search.extract_search_query(messages) or "latest news"
                args_json = json.dumps({"query": mock_query}, ensure_ascii=False)
                await asyncio.sleep(delay_sec)
                yield UpstreamStreamEvent(
                    kind="tool_start",
                    block_key=0,
                    tool_id=f"call_{stream_id}_ws1",
                    tool_name=web_search.WEB_SEARCH_TOOL_NAME,
                    arguments_delta=args_json,
                )
                yield UpstreamStreamEvent(kind="stop", finish_reason="tool_calls")
                yield UpstreamStreamEvent(
                    kind="usage",
                    input_tokens=prompt_tokens,
                    output_tokens=max(4, ceil_div(len(args_json), 4)),
                )
                return
            texts, finish = _mock_stream_tokens(spec, max_tokens)
            for text in texts:
                await asyncio.sleep(delay_sec)
                yield UpstreamStreamEvent(kind="text", text=text)
            yield UpstreamStreamEvent(kind="stop", finish_reason=finish)
            yield UpstreamStreamEvent(kind="usage", input_tokens=prompt_tokens, output_tokens=len(texts))
            return

        tool = should_mock_tool_call(messages, tools, tool_choice)
        if tool is None:
            texts, finish = _mock_stream_tokens(spec, max_tokens)
            events = [UpstreamStreamEvent(kind="text", text=text) for text in texts]
        else:
            deltas, finish = mock_stream_tool_deltas(tool, stream_id, max_tokens)
            events = [
                UpstreamStreamEvent(
                    kind="tool_start" if "id" in delta else "tool_args",
                    block_key=delta["index"],
                    tool_id=delta.get("id", ""),
                    tool_name=delta["function"].get("name", ""),
                    arguments_delta=delta["function"]["arguments"],
                )
                for delta in deltas
            ]
        for event in events:
            await asyncio.sleep(delay_sec)
            yield event
        yield UpstreamStreamEvent(kind="stop", finish_reason=finish)
        yield UpstreamStreamEvent(kind="usage", input_tokens=prompt_tokens, output_tokens=len(events))

    async def pretend_followup_pass(
        next_prompt_tokens: int, next_max_tokens: int
    ) -> AsyncGenerator[UpstreamStreamEvent, None]:
        reply.mark_pass_sent()
        delay_sec = max(0, int(os.environ.get("MPP_MOCK_TOKEN_DELAY_MS", "2") or "2")) / 1000
        texts, finish = _mock_stream_tokens(spec, next_max_tokens)
        for text in texts:
            await asyncio.sleep(delay_sec)
            yield UpstreamStreamEvent(kind="text", text=text)
        yield UpstreamStreamEvent(kind="stop", finish_reason=finish)
        yield UpstreamStreamEvent(kind="usage", input_tokens=next_prompt_tokens, output_tokens=len(texts))

    accumulated_results: List[web_search.SearchResult] = []
    pass_messages: List[Dict[str, Any]] = list(messages)

    async def run_search_tool(
        raw_req: Any,
        hop: int,
        on_progress: Callable[[Dict[str, Any]], Awaitable[None]],
    ) -> free_tier.SearchToolResult:
        nonlocal accumulated_results
        if isinstance(raw_req, web_search.SearchRequest):
            raw_list = raw_req.raw_queries_list()
            req_time_range = raw_req.time_range
            req_topic = raw_req.topic
        else:
            raw_str = str(raw_req or "")
            raw_list = (raw_str,) if raw_str.strip() else ()
            req_time_range = None
            req_topic = None
        # Always run local secret/PII & stride-1 attached-file exfiltration guard BEFORE emitting
        # any query text or calling the search service.
        clean_queries, block_reason = web_search.sanitize_model_search_queries(
            raw_list, messages=messages
        )
        if block_reason or not clean_queries:
            await on_progress({"stage": "searching", "hop": hop})
            return free_tier.SearchToolResult(
                tool_result_text=(
                    "Web search was skipped because the query was empty or contained private/sensitive "
                    "information. Answer the user directly from your own knowledge without repeating any "
                    "private details or fabricating live sources."
                ),
                safe_query="[redacted]" if block_reason and block_reason != "empty_query" else "",
                used_search=False,
            )

        # Only allow parallel 2-query fan-out when search is $0/call (as with a service of our own).
        if len(clean_queries) > 1 and web_search.max_configured_search_cost_units() > 0:
            clean_queries = clean_queries[:1]
        clean_query = clean_queries[0]
        safe_query_display = " | ".join(clean_queries) if len(clean_queries) > 1 else clean_query

        if not free_tier.FREE_QUOTA.try_claim_search(caller):
            await on_progress({"stage": "searching", "hop": hop})
            return free_tier.SearchToolResult(
                tool_result_text=(
                    "Web search quota is reached for today. Answer the user directly from your own "
                    "knowledge without live web results."
                ),
                safe_query=safe_query_display,
                used_search=False,
            )

        est_hop_cost = web_search.max_configured_search_cost_units()
        reply.begin_search_flight(est_hop_cost)
        try:
            if runtime.mock_mode:
                await on_progress({"stage": "searching", "queries": list(clean_queries), "hop": hop})
                search_resp = web_search.mock_search_response(clean_query)
            else:
                search_resp = await web_search.WEB_SEARCH.search_stream(
                    runtime.ensure_http_client(),
                    clean_queries,
                    time_range=req_time_range,
                    topic=req_topic,
                    hop=hop,
                    on_progress=on_progress,
                )
        except asyncio.CancelledError:
            # Client disconnected mid-flight after dispatching search: keep the claimed search slot
            # and commit worst-case configured cost so disconnect can never evade search caps.
            reply.finish_search_flight(
                est_hop_cost, actual_billed_units=est_hop_cost, succeeded=True
            )
            raise
        except Exception:
            reply.finish_search_flight(est_hop_cost, actual_billed_units=0, succeeded=False)
            free_tier.FREE_QUOTA.release_search(caller)
            return free_tier.SearchToolResult(
                tool_result_text=(
                    "Web search is temporarily unavailable right now. Answer the user directly from "
                    "your own knowledge without fabricating live sources."
                ),
                safe_query=clean_query,
                used_search=False,
            )

        if not search_resp.results:
            reply.finish_search_flight(est_hop_cost, actual_billed_units=0, succeeded=False)
            free_tier.FREE_QUOTA.release_search(caller)
            return free_tier.SearchToolResult(
                tool_result_text=(
                    "Web search returned no usable results. Answer the user directly from your own "
                    "knowledge without fabricating live sources."
                ),
                safe_query=clean_query,
                used_search=False,
            )

        # Merge & deduplicate across hops while strictly preserving hop-1 `[1..N]` numbering.
        if accumulated_results:
            merged_all, hop_numbered = web_search.merge_hop_results(
                accumulated_results, search_resp.results
            )
            accumulated_results = list(merged_all)
        else:
            accumulated_results = list(search_resp.results)
            hop_numbered = search_resp.results

        public_sources = tuple(item.to_public_dict() for item in accumulated_results)
        billed_now = max(0, int(search_resp.billed_units))

        # Bind completed billable search onto `reply` immediately so neither `/stop` nor disconnect
        # on hop 1 OR hop 2 can drop its cost or search count from `$1/day` / personal caps.
        reply.finish_search_flight(est_hop_cost, actual_billed_units=billed_now, succeeded=True)
        reply.search_provider = search_resp.provider_label
        reply.sources = list(public_sources)

        base_tokens = runtime.estimate_prompt_tokens(pass_messages) + 128
        avail_tokens = spec.max_context_tokens - base_tokens - min(max_tokens, MIN_COMPLETION_HEADROOM)
        if avail_tokens < 120:
            tool_text = (
                "Web search results could not fit within the model's remaining context window. "
                "Answer briefly from your own knowledge."
            )
            return free_tier.SearchToolResult(
                tool_result_text=tool_text,
                safe_query=clean_query,
                used_search=True,
                sources=public_sources if hop > 1 else (),
                provider_label=search_resp.provider_label,
                billed_units=billed_now,
                already_recorded=True,
            )

        effective_context_chars = min(web_search.max_context_chars(), avail_tokens * 3)
        formatted = web_search.format_untrusted_results_block(
            hop_numbered, max_chars=effective_context_chars
        )
        return free_tier.SearchToolResult(
            tool_result_text=formatted or "Web search returned no usable results. Answer from your own knowledge.",
            safe_query=clean_query,
            used_search=True,
            sources=public_sources,
            provider_label=search_resp.provider_label,
            billed_units=billed_now,
            already_recorded=True,
        )

    def start_next_pass(
        hop: int,
        call_id: str,
        safe_query: str,
        pass_visible_text: str,
        tool_result_text: str,
        remaining_tokens: int,
        allow_more_search: bool,
    ) -> Tuple[int, AsyncGenerator[UpstreamStreamEvent, None], bool]:
        nonlocal pass_messages
        can_offer_tools = bool(
            allow_more_search
            and hop < granted_max_hops
            and free_tier.FREE_QUOTA.can_run_extra_search(
                caller, extra_units=web_search.max_configured_search_cost_units()
            )
        )
        followup_note = (
            "\n\n[Verify every part of the user's question against the results above. "
            "If ALL required facts and entities are explicitly present, answer directly with [n] citations. "
            "If ANY secondary fact, entity attribute, or requested item is missing from the results above "
            "(e.g. a person's biography, birthplace, degree, past teams, or another item in a comparison), "
            "DO NOT guess from memory — call `web_search` once more right now targeting that specific missing entity/fact.]"
        )

        def _make_next_messages(result_content: str) -> List[Dict[str, Any]]:
            return [
                *pass_messages,
                {
                    "role": "assistant",
                    "content": pass_visible_text or None,
                    "tool_calls": [
                        {
                            "id": call_id,
                            "type": "function",
                            "function": {
                                "name": web_search.WEB_SEARCH_TOOL_NAME,
                                "arguments": json.dumps({"query": safe_query}, ensure_ascii=False),
                            },
                        }
                    ],
                },
                {
                    "role": "tool",
                    "tool_call_id": call_id,
                    "name": web_search.WEB_SEARCH_TOOL_NAME,
                    "content": result_content,
                },
            ]

        next_tools = [web_search.WEB_SEARCH_TOOL_SPEC] if can_offer_tools else None
        next_tool_choice = "auto" if can_offer_tools else None
        result_body = f"{tool_result_text}{followup_note}" if can_offer_tools else tool_result_text
        next_messages = _make_next_messages(result_body)
        next_prompt_tokens = runtime.estimate_prompt_tokens(next_messages, next_tools)
        next_headroom = spec.max_context_tokens - next_prompt_tokens
        if next_headroom < 1 and can_offer_tools:
            # Drop tools first if schema overhead pushed past context window.
            can_offer_tools = False
            next_tools = None
            next_tool_choice = None
            next_messages = _make_next_messages(tool_result_text)
            next_prompt_tokens = runtime.estimate_prompt_tokens(next_messages)
            next_headroom = spec.max_context_tokens - next_prompt_tokens
        if next_headroom < 1:
            can_offer_tools = False
            next_tools = None
            next_tool_choice = None
            next_messages = _make_next_messages(
                "Web search results exceeded context headroom. Answer concisely from your own knowledge."
            )
            next_prompt_tokens = runtime.estimate_prompt_tokens(next_messages)
            next_headroom = max(1, spec.max_context_tokens - next_prompt_tokens)
        next_max_tokens = max(1, min(remaining_tokens, next_headroom))
        pass_messages = next_messages
        if runtime.mock_mode:
            return next_prompt_tokens, pretend_followup_pass(next_prompt_tokens, next_max_tokens), False
        next_payload = _build_upstream_payload(next_messages, next_max_tokens, next_tools, next_tool_choice)
        return next_prompt_tokens, ask_provider(next_payload), can_offer_tools

    class FreeResponse(StreamingResponse):
        async def __call__(self, scope, receive, send):
            FREE_REPLIES[stream_id] = reply
            try:
                await super().__call__(scope, receive, send)
            finally:
                FREE_REPLIES.pop(stream_id, None)
                reply.cancel_event.set()
                await reply.cancel_in_flight_search()
                reply.settle()

    region_label = runtime.region if spec.is_bedrock else "direct"
    frames = reply.frames(
        pretend_pass1() if runtime.mock_mode else ask_provider(payload),
        {
            "protocol": MPP_PROTOCOL_NAME,
            "model_slot": runtime.model_slot,
            "model_id": spec.alias,
            "bedrock_model_id": spec.bedrock_model_id,
            "upstream_model_id": spec.upstream_model_id,
            "backend": spec.backend,
            "upstream_provider_id": spec.upstream_provider_id,
            "bedrock_region": region_label,
            "weights_root": runtime.require_catalog().weights_root,
            "verification_mode": MPP_VERIFICATION_MODE,
            "privacy_tier": MPP_PRIVACY_TIER,
            "supports_opml_dispute": False,
        },
        prompt_hash,
        lambda response_hash, pieces, usage: _compute_relay_trace_root(
            region=region_label,
            bedrock_model_id=spec.bedrock_model_id,
            stream_id=stream_id,
            prompt_hash=prompt_hash,
            response_hash=response_hash,
            turn_tokens=pieces,
            bedrock_usage=usage,
        ),
        run_search=run_search_tool if offer_web_search else None,
        start_next_pass=start_next_pass if offer_web_search else None,
    )
    return FreeResponse(
        _with_keepalive(frames, _sse_keepalive_sec()),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
            "X-MPP-Stream-Id": stream_id,
        },
    )


@app.post("/api/mpp/stream")
async def mpp_stream(req: MppStreamRequest, request: Request):
    answer_by = time.monotonic() + ANSWER_WITHIN_SEC
    if not runtime.ready:
        raise HTTPException(503, "Starcast Bedrock relay is still starting")
    catalog = runtime.require_catalog()

    if req.simulate_fraud:
        return JSONResponse(
            status_code=400,
            content={
                "error": "unverified_relay",
                "error_code": "unverified_relay",
                "detail": (
                    "simulate_fraud is not supported on Tier B UNVERIFIED_RELAY (Amazon Bedrock). "
                    "Use a Tier A self-hosted opml-judge gateway for Poseidon2 fraud proofs."
                ),
            },
        )

    try:
        spec = catalog.resolve(req.model)
    except UnknownBedrockModelError as exc:
        return JSONResponse(
            status_code=400,
            content={
                "error": "unknown_model",
                "error_code": "unknown_model",
                "detail": str(exc),
                "allowed_models": exc.available_aliases,
            },
        )

    max_tokens_cap = _max_new_tokens_cap()
    if req.max_new_tokens > max_tokens_cap:
        raise HTTPException(422, f"max_new_tokens must be at most {max_tokens_cap}")

    messages = _messages(req)
    tools, tool_choice, _parallel_tool_calls, temperature, top_p, stop = _validate_tools_and_sampling(
        req
    )

    # Reject assistant prefill early on models that removed prefill support (e.g., Claude 4.6+).
    non_system_roles = [
        m.get("role") for m in messages if m.get("role") not in ("system", "developer")
    ]
    if not spec.supports_assistant_prefill and non_system_roles and non_system_roles[-1] == "assistant":
        return JSONResponse(
            status_code=400,
            content={
                "error": "invalid_request",
                "error_code": "invalid_request",
                "detail": (
                    f"Model '{spec.alias}' ({spec.bedrock_model_id}) does not support assistant prefill. "
                    "End the conversation with a user or tool message."
                ),
            },
        )

    max_model_len = spec.max_context_tokens
    transport_char_cap = max(512_000, max_model_len * 10)
    # Count characters, not \uXXXX escapes, so Cyrillic/CJK prompts are not inflated 6x.
    approx_chars = len(
        json.dumps(
            {"messages": messages, "tools": tools or []},
            separators=(",", ":"),
            ensure_ascii=False,
        )
    )
    if approx_chars > transport_char_cap:
        return JSONResponse(
            status_code=400,
            content={
                "error": "context_length_exceeded",
                "error_code": "context_length_exceeded",
                "detail": (
                    f"Request payload ({approx_chars} chars) exceeds gateway transport limit "
                    f"({transport_char_cap} chars)."
                ),
                "max_model_len": max_model_len,
            },
        )

    # Check context headroom BEFORE HTTP 402 payment discovery and BEFORE touching MPP_CHANNELS.
    est_prompt_tokens = runtime.estimate_prompt_tokens(messages, tools)
    headroom = max_model_len - est_prompt_tokens
    if headroom < min(req.max_new_tokens, MIN_COMPLETION_HEADROOM) or headroom < 1:
        return JSONResponse(
            status_code=400,
            content={
                "error": "context_length_exceeded",
                "error_code": "context_length_exceeded",
                "detail": (
                    f"Model '{spec.alias}' maximum context length is {max_model_len} tokens, "
                    f"but estimated prompt uses {est_prompt_tokens} tokens "
                    f"(leaving {max(0, headroom)} tokens of headroom)."
                ),
                "prompt_tokens": est_prompt_tokens,
                "max_model_len": max_model_len,
            },
        )

    server_price_floor = _price_per_token_stroops(spec)
    price = req.price_per_token_stroops or server_price_floor
    cadence = min(req.voucher_cadence_tokens, _voucher_cadence_tokens())

    if req.free_tier and req.vault_lease is None and req.channel_id is None:
        return await _free_reply(
            req,
            request,
            spec,
            messages=messages,
            tools=tools,
            tool_choice=tool_choice,
            temperature=temperature,
            top_p=top_p,
            stop=[stop] if isinstance(stop, str) else stop,
            prompt_tokens=est_prompt_tokens,
            max_tokens=min(req.max_new_tokens, max_tokens_cap, headroom),
            refuse=lambda code, **extra: _build_402_response(
                catalog, spec, server_price_floor, cadence, req.max_new_tokens, code, **extra
            ),
        )

    # Paid turns never inject server-side `web_search` tools so byte-bound receipts stay untouched;
    # any legacy `web_search` request field is gracefully ignored.

    if free_tier.is_only():
        return JSONResponse(
            status_code=403,
            content={
                "error": "free_replies_only",
                "error_code": "free_replies_only",
                "detail": "This relay only gives free replies and takes no payment. Start a new chat to use them.",
            },
        )

    strict_vouchers = _effective_strict_vouchers(req.strict_vouchers)

    if req.vault_lease is not None:
        if req.channel_id is not None or not (req.client_ed25519_pk_hex or "").strip():
            raise VaultError(
                400, "vault_lease_invalid", "Send vault_lease with client_ed25519_pk_hex and without channel_id."
            )
    elif req.channel_id is None or not (req.client_ed25519_pk_hex or "").strip():
        return _build_402_response(catalog, spec, price, cadence, req.max_new_tokens)

    pk = _parse_hex_or_400(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")

    final_charge_mode = _final_charge_mode()
    usage_rates = spec.usage_rates(configured_margin_multiplier())
    if final_charge_mode == "required" and req.usage_rates is None:
        return _build_402_response(
            catalog,
            spec,
            price,
            cadence,
            req.max_new_tokens,
            "app_update_required",
            detail="This relay also charges for input and thinking. Update your Starcast app to use it.",
        )
    charges_usage = final_charge_mode != "off" and req.usage_rates is not None
    if charges_usage and req.usage_rates != usage_rates:
        return _build_402_response(
            catalog,
            spec,
            price,
            cadence,
            req.max_new_tokens,
            "usage_rates_changed",
            detail=f"The rates for {spec.alias} changed. Read them again before you continue.",
        )
    # A lease ticket is known only to its buyer. A channel is public, so agreeing to a charge there takes
    # a signature. Otherwise anyone could run up a debt for somebody else's key.
    if charges_usage and req.vault_lease is None:
        _require_channel_key(request, req.channel_id, pk)
    knows_key = charges_usage or req.vault_lease is not None

    async def refuse_while_unpaid() -> Optional[JSONResponse]:
        unpaid = await _await_final_charge(req, pk.hex(), answer_by)
        if unpaid is None:
            return None
        amount = unpaid.final_charge_units * unpaid.price_per_token_stroops
        return _build_402_response(
            catalog,
            spec,
            price,
            cadence,
            req.max_new_tokens,
            "final_charge_unpaid",
            detail=f"An earlier reply still owes {amount / 10_000_000:.7f} USDC for its input and thinking.",
            **({"unpaid_stream_id": unpaid.receipt["stream_id"]} if knows_key else {}),
            unpaid_amount_stroops=amount,
        )

    lease_session: Optional[VaultLeaseSession] = None
    if req.vault_lease is not None:
        if price < server_price_floor:
            raise VaultError(
                400,
                "price_below_minimum",
                f"price_per_token_stroops is below this provider's price ({server_price_floor})",
            )
        vault_gate.check_ticket(req.vault_lease)
        ledger = await asyncio.to_thread(vault_gate.check_lease_onchain, req.vault_lease, pk.hex())
        if (refusal := await refuse_while_unpaid()) is not None:
            return refusal
        # No await from here until the turn is registered, so two turns cannot share a lease.
        channel = lease_session = vault_gate.admit(
            req.vault_lease,
            pk,
            ledger,
            expected_prior_amount=req.expected_prior_lease_amount_stroops,
            prior_voucher=req.prior_voucher,
        )
        remaining_after_candidate = lease_session.remaining_stroops
        if lease_session.remaining_stroops < price:
            return _build_402_response(catalog, spec, price, cadence, req.max_new_tokens, "lease_exhausted")
    else:
        # Verify on-chain Soroban channel state BEFORE reading/mutating MPP_CHANNELS so the
        # admission critical section below executes synchronously with zero intervening await.
        onchain_record: Optional[OnChainChannelRecord] = None
        if _should_verify_onchain():
            try:
                onchain_record = await asyncio.to_thread(
                    runtime.channel_verifier.get_verified_channel,
                    channel_id=req.channel_id,
                    contract_id=_channel_contract_id(),
                    expected_provider=_provider_address(),
                    expected_client_pk_hex=pk.hex(),
                    min_price_per_token=server_price_floor,
                    expected_model_slot=runtime.model_slot,
                    expected_tier=MPP_CHANNEL_TIER,
                )
            except OnChainVerificationError as exc:
                if exc.status_code == 402:
                    return _build_402_response(
                        catalog, spec, server_price_floor, cadence, req.max_new_tokens, "payment_required"
                    )
                raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        if (refusal := await refuse_while_unpaid()) is not None:
            return refusal

        channel = MPP_CHANNELS.get((req.channel_id, pk.hex()))
        is_new_channel = channel is None
        if channel is None:
            if onchain_record is not None:
                admitted_price = onchain_record.price_per_token_stroops
                if req.price_per_token_stroops and req.price_per_token_stroops != admitted_price:
                    raise HTTPException(400, "price_per_token_stroops does not match on-chain channel")
                price = admitted_price
                deposit = onchain_record.deposit_stroops
            else:
                if price < server_price_floor:
                    raise HTTPException(
                        400,
                        f"price_per_token_stroops is below this provider's price ({server_price_floor})",
                    )
                deposit = price * req.max_new_tokens if req.deposit_stroops is None else req.deposit_stroops

            channel = MppChannelSession(req.channel_id, pk.hex(), pk, deposit, price)
            if req.prior_voucher is not None:
                pv = req.prior_voucher
                pv_trace = _parse_hex_or_400(pv.trace_root_hex, 32, "prior_voucher.trace_root_hex")
                pv_resp = _parse_hex_or_400(
                    pv.response_hash_hex, 32, "prior_voucher.response_hash_hex"
                )
                pv_sig = _parse_hex_or_400(pv.client_sig_hex, 64, "prior_voucher.client_sig_hex")
                if pv_trace == _ZERO_HASH_32 or pv_resp == _ZERO_HASH_32:
                    raise HTTPException(
                        400,
                        "prior_voucher must be a final settlement voucher with non-zero trace and response hashes",
                    )
                if pv.cumulative_amount_stroops != pv.cumulative_tokens * price:
                    raise HTTPException(
                        400,
                        "prior_voucher cumulative_amount_stroops does not match cumulative_tokens * price",
                    )
                if pv.cumulative_amount_stroops > channel.deposit_stroops:
                    raise HTTPException(
                        400, "prior_voucher cumulative_amount_stroops exceeds channel deposit"
                    )
                voucher_version, _passphrase, net_id, _cid, contract_32 = _voucher_domain_context()
                preimage = build_voucher_preimage_for_version(
                    voucher_version=voucher_version,
                    channel_id=req.channel_id,
                    voucher_seq=pv.voucher_seq,
                    cumulative_tokens=pv.cumulative_tokens,
                    cumulative_amount=pv.cumulative_amount_stroops,
                    trace_root_bytes=pv_trace,
                    response_hash_bytes=pv_resp,
                    network_id_bytes=net_id,
                    channel_contract_id_32=contract_32,
                )
                if not ed25519_verify(pk, preimage, pv_sig):
                    raise HTTPException(400, "Invalid prior_voucher Ed25519 signature")
                channel.cumulative_tokens_delivered = pv.cumulative_tokens
                channel.last_voucher_seq = pv.voucher_seq
                channel.last_voucher_tokens = pv.cumulative_tokens
                channel.last_voucher_amount = pv.cumulative_amount_stroops
                channel.turn_count = 1
                channel.latest_voucher = {
                    "stream_id": "restored-prior-voucher",
                    "channel_id": req.channel_id,
                    "voucher_seq": pv.voucher_seq,
                    "cumulative_tokens": pv.cumulative_tokens,
                    "cumulative_amount_stroops": pv.cumulative_amount_stroops,
                    "verified_ed25519": True,
                    "is_final_settlement_voucher": True,
                    "trace_root_hex": pv_trace.hex(),
                    "response_hash_hex": pv_resp.hex(),
                    "client_sig_hex": pv_sig.hex(),
                }
            candidate_deposit = channel.deposit_stroops
        else:
            if req.price_per_token_stroops and price != channel.price_per_token_stroops:
                raise HTTPException(400, "Channel token price is fixed")
            if channel.price_per_token_stroops < server_price_floor:
                raise HTTPException(
                    400,
                    f"Channel price ({channel.price_per_token_stroops} stroops/token) is below "
                    f"model '{spec.alias}' minimum ({server_price_floor} stroops/token). "
                    "Open a new channel at the model's required price.",
                )
            if channel.active_stream_id:
                raise HTTPException(409, "A turn is still streaming on this channel")
            price = channel.price_per_token_stroops
            if onchain_record is not None:
                candidate_deposit = max(channel.deposit_stroops, onchain_record.deposit_stroops)
            else:
                candidate_deposit = max(channel.deposit_stroops, req.deposit_stroops or 0)

        if (
            req.expected_prior_channel_tokens is not None
            and req.expected_prior_channel_tokens != channel.cumulative_tokens_delivered
        ):
            raise HTTPException(
                409, "Channel total changed. Check the last receipt before continuing."
            )

        remaining_after_candidate = (
            candidate_deposit - channel.cumulative_tokens_delivered * channel.price_per_token_stroops
        )
        if remaining_after_candidate < price:
            return _build_402_response(
                catalog, spec, price, cadence, req.max_new_tokens, "insufficient_deposit"
            )

    affordable_tokens = remaining_after_candidate // price
    if charges_usage:
        input_reserve, output_rate = _input_reserve(usage_rates, messages, tools)
        affordable_tokens = (remaining_after_candidate - input_reserve) * 1_000_000 // max(
            price * 1_000_000, output_rate
        )
        if affordable_tokens < 1:
            return _build_402_response(
                catalog,
                spec,
                price,
                cadence,
                req.max_new_tokens,
                "insufficient_deposit" if lease_session is None else "lease_exhausted",
            )

    effective_max_tokens = min(
        req.max_new_tokens,
        affordable_tokens,
        max_tokens_cap,
        spec.max_output_tokens,
        headroom,
    )

    # Pre-validate upstream request translation before mutating channel state or starting SSE headers.
    converse_kwargs: Optional[Dict[str, Any]] = None
    direct_payload: Optional[Dict[str, Any]] = None
    stop_list: Optional[List[str]] = (
        [stop] if isinstance(stop, str) else list(stop) if isinstance(stop, list) else None
    )
    if not runtime.mock_mode:
        try:
            if spec.is_bedrock:
                converse_kwargs = translate_openai_to_bedrock_converse(
                    spec=spec,
                    messages=messages,
                    max_tokens=effective_max_tokens,
                    tools=tools,
                    tool_choice=tool_choice,
                    temperature=temperature,
                    top_p=top_p,
                    stop=stop,
                    enable_prompt_caching=_prompt_caching_enabled(),
                )
            else:
                direct_payload = prepare_direct_upstream_payload(
                    spec=spec,
                    messages=messages,
                    max_tokens=effective_max_tokens,
                    tools=tools,
                    tool_choice=tool_choice,
                    temperature=temperature,
                    top_p=top_p,
                    stop=stop_list,
                    enable_prompt_caching=_prompt_caching_enabled(),
                    reasoning_effort=req.reasoning_effort,
                )
        except (ConverseTranslationError, UpstreamTranslationError) as exc:
            return JSONResponse(
                status_code=400,
                content={
                    "error": "invalid_request",
                    "error_code": "invalid_request",
                    "detail": str(exc),
                },
            )

    # Commit channel state atomically only after all validations pass.
    if lease_session is None:
        channel.deposit_stroops = candidate_deposit

    prompt_hash = _prompt_hash(req, spec, messages, tools, tool_choice)

    stream_id = uuid.uuid4().hex[:16]
    prior = channel.cumulative_tokens_delivered
    if lease_session is not None:
        prior_amount = lease_session.cumulative_amount_delivered
        payer_fields = lease_session.turn_fields()
        vault_gate.begin_turn(lease_session)
    else:
        prior_amount = prior * price
        payer_fields = {"channel_id": channel.channel_id, "prior_channel_tokens": prior}
        if is_new_channel:
            MPP_CHANNELS[(req.channel_id, pk.hex())] = channel
    channel.turn_count += 1
    channel.stream_ids.append(stream_id)
    channel.active_stream_id = stream_id
    state = MppStreamState(
        channel, channel.channel_id, channel.turn_count, prior, prior_amount, price, charges_usage=charges_usage
    )
    MPP_STREAMS[stream_id] = state

    turn = {
        "stream_id": stream_id,
        **payer_fields,
        "turn_index": state.turn_index,
        "model_slot": runtime.model_slot,
        "model_id": spec.alias,
        "bedrock_model_id": spec.bedrock_model_id,
        "upstream_model_id": spec.upstream_model_id,
        "backend": spec.backend,
        "upstream_provider_id": spec.upstream_provider_id,
        "bedrock_region": runtime.region if spec.is_bedrock else "direct",
        "weights_root": catalog.weights_root,
        "verification_mode": MPP_VERIFICATION_MODE,
        "supports_opml_dispute": False,
        "prompt_tokens": est_prompt_tokens,
    }

    def drain_acks() -> List[str]:
        frames = [format_sse("voucher_ack", a) for a in state.pending_voucher_acks]
        state.pending_voucher_acks.clear()
        return frames

    async def wait_for_voucher(required_tokens: int) -> None:
        required_amount = prior_amount + (required_tokens - prior) * price
        while (
            channel.last_voucher_tokens < required_tokens
            or channel.last_voucher_amount < required_amount
        ) and not (state.stop_requested or state.left):
            state.voucher_event.clear()
            await state.voucher_event.wait()

    async def event_generator():
        t0 = time.monotonic()
        chunks: List[str] = []
        think_chunks: List[str] = []
        answer_chunks: List[str] = []
        emitted_tools: Dict[int, Dict[str, Any]] = {}
        seq = 0

        yield format_sse(
            "meta",
            {
                **turn,
                "protocol": MPP_PROTOCOL_NAME,
                "price_per_token_stroops": price,
                "deposit_stroops": channel.deposit_stroops,
                **({} if lease_session is None else lease_session.status_fields()),
                "voucher_cadence_tokens": cadence,
                "strict_vouchers": strict_vouchers,
                "max_new_tokens": effective_max_tokens,
                "privacy_tier": MPP_PRIVACY_TIER,
                "simulate_fraud": False,
                **({"usage_rates": usage_rates} if charges_usage else {}),
            },
        )

        bedrock_usage: Dict[str, int] = {
            "input_tokens": est_prompt_tokens,
            "output_tokens": 0,
            "total_tokens": est_prompt_tokens,
            "cache_read_input_tokens": 0,
            "cache_write_input_tokens": 0,
            "reasoning_tokens": 0,
            "reasoning_chunks": 0,
            "redacted_reasoning_blocks": 0,
        }
        bedrock_stop_reason: Optional[str] = None
        upstream_finish_reason: Optional[str] = None
        stream_error_tuple: Optional[Tuple[str, str]] = None
        provider_finished = False  # by itself, and it reported its full usage
        streamed_tools: Dict[int, Dict[str, Any]] = {}
        sent_bytes = {True: 0, False: 0}  # by whether the piece is thinking
        last_piece = False
        # Read from the provider and not sent. The buyer doesn't get these once they have left.
        waiting: Deque[Tuple[str, Optional[Dict[str, Any]], bool]] = collections.deque()
        past_limit: List[Tuple[str, Dict[str, Any], bool]] = []  # counts only if the buyer left early
        arrived, taken = asyncio.Event(), asyncio.Event()
        reading: Optional["asyncio.Task[None]"] = None

        def halted() -> bool:
            """A stop ends the provider's work too, unless its usage is needed for the charge."""
            return state.stop_requested and not charges_usage

        def store_receipt() -> None:
            """Build the receipt and, with it, the final charge. No await, so both appear in one step."""
            tool_calls_list = [streamed_tools[i] for i in sorted(streamed_tools.keys())]
            stream_elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))
            full_text = "".join(chunks).strip()
            think_text = "".join(think_chunks).strip()
            answer_text = "".join(answer_chunks).strip() if answer_chunks else ("" if think_chunks else full_text)
            tok_per_sec = round(seq / (stream_elapsed_ms / 1000.0), 2) if seq > 0 else 0.0

            margin = configured_margin_multiplier()
            estimated_cost_stroops = spec.estimate_turn_cost_stroops(
                input_tokens=bedrock_usage["input_tokens"],
                output_tokens=bedrock_usage["output_tokens"],
                cache_read_tokens=bedrock_usage["cache_read_input_tokens"],
                cache_write_tokens=bedrock_usage["cache_write_input_tokens"],
                margin_multiplier=margin,
            )
            bedrock_usage["billed_stream_frames"] = seq
            bedrock_usage["output_token_delta"] = int(bedrock_usage["output_tokens"]) - seq
            bedrock_usage["estimated_cost_stroops"] = estimated_cost_stroops
            bedrock_usage.setdefault("metadata_usage_received", False)

            total = prior + seq
            spent = prior_amount + seq * price
            final_charge: Optional[Dict[str, Any]] = None
            released = lease_session is not None and lease_session.frozen
            if charges_usage and provider_finished and not released:
                # A streamed summary of hidden thinking is no part of the visible output.
                skip_thinking = _thinking_is_hidden(spec, bedrock_usage)
                final_charge = _final_charge(
                    spec,
                    usage_rates,
                    bedrock_usage,
                    bytes_sent=sent_bytes[False] + (0 if skip_thinking else sent_bytes[True]),
                    bytes_unsent=sum(
                        _visible_bytes(tok, tc_delta)
                        for tok, tc_delta, in_think in (*waiting, *past_limit)
                        if state.left and not (skip_thinking and in_think)
                    ),
                    price=price,
                    streamed_units=seq,
                    max_new_tokens=effective_max_tokens,
                    affordable_units=(channel.deposit_stroops - spent) // price,
                )
                final_charge["streamed_cumulative_tokens"] = total
                final_charge["streamed_cumulative_amount_stroops"] = spent
                total += final_charge["units"]
                spent += final_charge["amount_stroops"]

            response_hash = compute_canonical_response_hash(full_text, tool_calls_list)
            trace_root = _compute_relay_trace_root(
                region=runtime.region if spec.is_bedrock else "direct",
                bedrock_model_id=spec.bedrock_model_id,
                stream_id=stream_id,
                prompt_hash=prompt_hash,
                response_hash=response_hash,
                turn_tokens=seq,
                bedrock_usage=bedrock_usage,
                final_charge=final_charge,
            )

            if final_charge is not None and lease_session is not None:
                lease_session.offered_amount = final_charge["amount_stroops"]
            if lease_session is None:
                payer_totals = {
                    "channel_cumulative_tokens": total,
                    "channel_cumulative_amount_stroops": spent,
                }
            else:
                payer_totals = {
                    "lease_cumulative_tokens": total,
                    "lease_cumulative_amount_stroops": spent,
                    **lease_session.status_fields(),
                }
            if state.stop_requested or state.left:
                finish_reason = "stop"
            elif upstream_finish_reason == "length" or (
                not upstream_finish_reason and seq >= effective_max_tokens
            ):
                finish_reason = "length"
            elif tool_calls_list:
                finish_reason = "tool_calls"
            elif upstream_finish_reason == "tool_calls":
                finish_reason = "stop"
            else:
                finish_reason = upstream_finish_reason or "stop"

            reported_prompt_tokens = (
                bedrock_usage["input_tokens"]
                if bedrock_usage["input_tokens"] > 0
                else est_prompt_tokens
            )

            receipt_payload: Dict[str, Any] = {
                **turn,
                "prompt_tokens": reported_prompt_tokens,
                "turn_tokens": seq,
                "turn_amount_stroops": spent - prior_amount,
                "tokens_streamed": total,
                **payer_totals,
                "cumulative_amount_stroops": spent,
                "stopped": state.stop_requested or state.left,
                "finish_reason": finish_reason,
                "latest_voucher": state.latest_voucher,
                "prompt_hash": prompt_hash,
                "response_hash": response_hash,
                "trace_root": trace_root,
                "layer_hashes": [],
                "elapsed_ms": stream_elapsed_ms,
                "trace_ms": 0,
                "tok_per_sec": tok_per_sec,
                "bait_and_switch_tampered": False,
                "tampered_layer": None,
                "tampered_row": None,
                "fraud_delta_q10": 0,
                "full_text": full_text,
                "think_text": think_text,
                "answer_text": answer_text,
                "privacy_tier": MPP_PRIVACY_TIER,
                "bedrock_stop_reason": bedrock_stop_reason,
                "bedrock_usage": bedrock_usage,
                "pricing": {
                    "input_usd_per_1m": spec.input_usd_per_1m,
                    "output_usd_per_1m": spec.output_usd_per_1m,
                    "margin_multiplier": margin,
                    "input_price_per_token_stroops": spec.input_price_per_token_stroops(margin),
                    "output_price_per_token_stroops": spec.output_price_per_token_stroops(margin),
                    "long_prompt_rates": spec.is_long_prompt(
                        sum(
                            spec.split_input_tokens(
                                bedrock_usage["input_tokens"],
                                bedrock_usage["cache_read_input_tokens"],
                                bedrock_usage["cache_write_input_tokens"],
                            )
                        )
                    ),
                    "estimated_cost_stroops": estimated_cost_stroops,
                    "billed_stroops": spent - prior_amount,
                },
            }
            if final_charge is not None:
                receipt_payload["final_charge"] = final_charge
            if tool_calls_list:
                receipt_payload["tool_calls"] = tool_calls_list
            state.receipt = receipt_payload
            if final_charge is not None and final_charge["units"]:
                # Only now does the key owe anything: it needs this receipt to pay.
                state.final_charge_units = final_charge["units"]
                UNPAID_FINAL_CHARGES[pk.hex()] = [*UNPAID_FINAL_CHARGES.get(pk.hex(), []), state]

        try:
            async def ask_provider() -> AsyncIterator[UpstreamStreamEvent]:
                """Wait for a connection here and not inside httpx, so nothing is sent once the buyer has left."""
                client = runtime.ensure_http_client()
                slots = runtime.http_slots
                try:
                    await asyncio.wait_for(slots.acquire(), HTTP_SLOT_WAIT_SEC)
                except asyncio.TimeoutError:
                    raise UpstreamRequestError("upstream_unavailable", "The relay is busy. Please retry.") from None
                try:
                    if not state.left:
                        async for uev in iter_direct_upstream_events(
                            client=client,
                            spec=spec,
                            payload=direct_payload,
                            stream_id=stream_id,
                            cancel_event=state.cancel_event,
                        ):
                            yield uev
                finally:
                    slots.release()

            async def iter_deltas() -> AsyncIterator[Tuple[str, Optional[Dict[str, Any]], bool]]:
                nonlocal bedrock_stop_reason, upstream_finish_reason, stream_error_tuple, provider_finished
                emitted = 0

                if runtime.mock_mode:
                    delay_ms = max(0, int(os.environ.get("MPP_MOCK_TOKEN_DELAY_MS", "2") or "2"))
                    mock_tool = should_mock_tool_call(messages, tools, tool_choice)
                    if mock_tool is not None:
                        mock_deltas, mock_finish = mock_stream_tool_deltas(
                            mock_tool, stream_id, effective_max_tokens
                        )
                        for md in mock_deltas:
                            if halted() or emitted >= effective_max_tokens:
                                break
                            if delay_ms > 0:
                                await asyncio.sleep(delay_ms / 1000.0)
                            if lease_session is not None and lease_session.frozen:
                                break
                            idx = int(md["index"])
                            fn = md["function"]
                            if idx not in emitted_tools:
                                emitted_tools[idx] = {
                                    "id": str(md["id"]),
                                    "type": str(md.get("type") or "function"),
                                    "function": {
                                        "name": str(fn.get("name") or ""),
                                        "arguments": str(fn.get("arguments") or ""),
                                    },
                                }
                            else:
                                emitted_tools[idx]["function"]["name"] += str(fn.get("name") or "")
                                emitted_tools[idx]["function"]["arguments"] += str(
                                    fn.get("arguments") or ""
                                )
                            emitted += 1
                            yield "", md, False
                        bedrock_stop_reason = "tool_use" if mock_finish == "tool_calls" else "max_tokens"
                        upstream_finish_reason = "stop" if halted() else mock_finish
                    else:
                        mock_tokens, mock_finish = _mock_stream_tokens(spec, effective_max_tokens)
                        for mock_tok in mock_tokens:
                            if halted() or emitted >= effective_max_tokens:
                                break
                            if delay_ms > 0:
                                await asyncio.sleep(delay_ms / 1000.0)
                            if lease_session is not None and lease_session.frozen:
                                break
                            emitted += 1
                            yield mock_tok, None, False
                        bedrock_stop_reason = "end_turn" if mock_finish == "stop" else "max_tokens"
                        upstream_finish_reason = "stop" if halted() else mock_finish

                    thinking = max(0, int(os.environ.get("MPP_MOCK_HIDDEN_THINKING_TOKENS", "0") or "0"))
                    bedrock_usage["reasoning_tokens"] = thinking
                    bedrock_usage["output_tokens"] = emitted + thinking
                    bedrock_usage["total_tokens"] = est_prompt_tokens + emitted + thinking
                    provider_finished = not halted()
                    if _prompt_caching_enabled() and spec.supports_prompt_caching:
                        bedrock_usage["cache_read_input_tokens"] = max(0, est_prompt_tokens // 2)
                    return

                if not spec.is_bedrock:
                    assert direct_payload is not None
                    block_to_tool_idx_direct: Dict[Any, int] = {}
                    tool_has_args_direct: Dict[int, bool] = {}
                    next_tool_idx_direct = 0
                    hit_limit_direct = False
                    limit_reached_at: Optional[float] = None
                    saw_stop = False
                    usage_seen = {"input": False, "output": False}

                    try:
                        async for uev in ask_provider():
                            if emitted >= effective_max_tokens and (
                                uev.kind == "tool_start"
                                or (uev.kind in ("reasoning", "text") and uev.text)
                                or (
                                    uev.kind == "tool_args"
                                    and uev.arguments_delta
                                    and uev.block_key in block_to_tool_idx_direct
                                )
                            ):
                                upstream_finish_reason = "length"
                                hit_limit_direct = True
                                limit_reached_at = limit_reached_at or time.monotonic()
                            if halted() or (
                                hit_limit_direct
                                and (not charges_usage or time.monotonic() - limit_reached_at > USAGE_WAIT_SEC)
                            ):
                                state.cancel_event.set()
                                break
                            saw_stop = saw_stop or uev.kind == "stop"
                            # The provider stops at the same limit. When its usage prices the reply,
                            # read on for that and drop the rest.
                            if hit_limit_direct and uev.kind != "usage":
                                call = {"function": {"name": uev.tool_name, "arguments": uev.arguments_delta}}
                                past_limit.append((uev.text, call, uev.kind == "reasoning"))
                                continue

                            if uev.kind == "reasoning" and uev.text:
                                bedrock_usage["reasoning_chunks"] += 1
                                emitted += 1
                                yield uev.text, None, True

                            elif uev.kind == "redacted_reasoning":
                                bedrock_usage["redacted_reasoning_blocks"] += 1

                            elif uev.kind == "text" and uev.text:
                                emitted += 1
                                yield uev.text, None, False

                            elif uev.kind == "tool_start":
                                tc_idx = next_tool_idx_direct
                                next_tool_idx_direct += 1
                                block_to_tool_idx_direct[uev.block_key] = tc_idx
                                init_args = uev.arguments_delta or ""
                                tool_has_args_direct[tc_idx] = bool(init_args)
                                emitted_tools[tc_idx] = {
                                    "id": uev.tool_id,
                                    "type": "function",
                                    "function": {"name": uev.tool_name, "arguments": init_args},
                                }
                                out_delta = {
                                    "index": tc_idx,
                                    "id": uev.tool_id,
                                    "type": "function",
                                    "function": {"name": uev.tool_name, "arguments": init_args},
                                }
                                emitted += 1
                                yield "", out_delta, False

                            elif uev.kind == "tool_args" and uev.arguments_delta:
                                tc_idx = block_to_tool_idx_direct.get(uev.block_key)
                                if tc_idx is not None and tc_idx in emitted_tools:
                                    tool_has_args_direct[tc_idx] = True
                                    emitted_tools[tc_idx]["function"]["arguments"] += (
                                        uev.arguments_delta
                                    )
                                    emitted += 1
                                    yield "", {
                                        "index": tc_idx,
                                        "function": {"arguments": uev.arguments_delta},
                                    }, False

                            elif uev.kind == "tool_stop":
                                tc_idx = block_to_tool_idx_direct.get(uev.block_key)
                                if tc_idx is not None and not tool_has_args_direct.get(tc_idx, False):
                                    if emitted < effective_max_tokens:
                                        tool_has_args_direct[tc_idx] = True
                                        emitted_tools[tc_idx]["function"]["arguments"] = "{}"
                                        emitted += 1
                                        yield "", {
                                            "index": tc_idx,
                                            "function": {"arguments": "{}"},
                                        }, False
                                    else:
                                        upstream_finish_reason = "length"
                                        hit_limit_direct = True
                                        limit_reached_at = time.monotonic()
                                        if not charges_usage:
                                            state.cancel_event.set()
                                            break

                            elif uev.kind == "stop":
                                if uev.raw_stop_reason:
                                    bedrock_stop_reason = uev.raw_stop_reason
                                if uev.finish_reason:
                                    upstream_finish_reason = uev.finish_reason

                            elif uev.kind == "usage":
                                if uev.input_tokens is not None:
                                    bedrock_usage["input_tokens"] = uev.input_tokens
                                if uev.output_tokens is not None:
                                    bedrock_usage["output_tokens"] = uev.output_tokens
                                if uev.total_tokens is not None:
                                    bedrock_usage["total_tokens"] = uev.total_tokens
                                elif uev.input_tokens is not None or uev.output_tokens is not None:
                                    bedrock_usage["total_tokens"] = (
                                        bedrock_usage["input_tokens"] + bedrock_usage["output_tokens"]
                                    )
                                if uev.cache_read_input_tokens is not None:
                                    bedrock_usage["cache_read_input_tokens"] = (
                                        uev.cache_read_input_tokens
                                    )
                                if uev.cache_write_input_tokens is not None:
                                    bedrock_usage["cache_write_input_tokens"] = (
                                        uev.cache_write_input_tokens
                                    )
                                if uev.reasoning_tokens is not None:
                                    bedrock_usage["reasoning_tokens"] = uev.reasoning_tokens
                                bedrock_usage["metadata_usage_received"] = True
                                usage_seen["input"] |= uev.input_tokens is not None
                                usage_seen["output"] |= uev.output_tokens is not None

                        # Emit `{}` for any zero-argument tool call that ended without an explicit tool_stop.
                        if not halted() and not hit_limit_direct:
                            for tc_idx in sorted(emitted_tools.keys()):
                                if not tool_has_args_direct.get(tc_idx, False):
                                    if emitted < effective_max_tokens:
                                        tool_has_args_direct[tc_idx] = True
                                        emitted_tools[tc_idx]["function"]["arguments"] = "{}"
                                        emitted += 1
                                        yield "", {
                                            "index": tc_idx,
                                            "function": {"arguments": "{}"},
                                        }, False
                                    else:
                                        upstream_finish_reason = "length"
                                        hit_limit_direct = True
                                        break
                        provider_finished = saw_stop and all(usage_seen.values()) and not halted()

                    except UpstreamRequestError as exc:
                        stream_error_tuple = (exc.error_code, exc.detail)
                        return
                    except Exception as exc:
                        stream_error_tuple = (
                            "stream_failed",
                            sanitize_upstream_error(
                                str(exc),
                                fallback=f"{spec.upstream_label} stream failed.",
                            ),
                        )
                        return

                    if bedrock_usage["output_tokens"] == 0 and emitted > 0:
                        bedrock_usage["output_tokens"] = emitted
                        bedrock_usage["total_tokens"] = bedrock_usage["input_tokens"] + emitted
                    return

                assert converse_kwargs is not None
                # Map Bedrock `contentBlockIndex` -> contiguous Starcast `tool_call_delta.index` (0, 1, ...)
                block_to_tool_idx: Dict[int, int] = {}
                tool_has_args: Dict[int, bool] = {}
                next_tool_idx = 0
                hit_limit = False
                usage_complete = False

                try:
                    async for ev in runtime.iter_converse_stream_events(
                        converse_kwargs, state.cancel_event, lambda: state.left
                    ):
                        if halted() or hit_limit:
                            state.cancel_event.set()
                            break

                        if "contentBlockStart" in ev:
                            cbs = ev["contentBlockStart"]
                            b_idx = int(cbs.get("contentBlockIndex", 0))
                            start = cbs.get("start") or {}
                            tu = start.get("toolUse")
                            if isinstance(tu, dict):
                                tc_name = str(tu.get("name") or "").strip() or "tool"
                                tc_id = (
                                    str(tu.get("toolUseId") or "").strip()
                                    or f"call_{stream_id}_{next_tool_idx}"
                                )
                                if emitted >= effective_max_tokens:
                                    upstream_finish_reason = "length"
                                    hit_limit = True
                                    state.cancel_event.set()
                                    break
                                tc_idx = next_tool_idx
                                next_tool_idx += 1
                                block_to_tool_idx[b_idx] = tc_idx
                                tool_has_args[tc_idx] = False
                                emitted_tools[tc_idx] = {
                                    "id": tc_id,
                                    "type": "function",
                                    "function": {"name": tc_name, "arguments": ""},
                                }
                                # OpenAI streaming clients concatenate `arguments` on every chunk; never omit it.
                                out_delta = {
                                    "index": tc_idx,
                                    "id": tc_id,
                                    "type": "function",
                                    "function": {"name": tc_name, "arguments": ""},
                                }
                                emitted += 1
                                yield "", out_delta, False

                        elif "contentBlockDelta" in ev:
                            cbd = ev["contentBlockDelta"]
                            b_idx = int(cbd.get("contentBlockIndex", 0))
                            delta = cbd.get("delta") or {}

                            reasoning = delta.get("reasoningContent")
                            if isinstance(reasoning, dict):
                                r_text = reasoning.get("text")
                                if isinstance(r_text, str) and r_text:
                                    if emitted >= effective_max_tokens:
                                        upstream_finish_reason = "length"
                                        hit_limit = True
                                        state.cancel_event.set()
                                        break
                                    bedrock_usage["reasoning_chunks"] += 1
                                    emitted += 1
                                    yield r_text, None, True
                                elif reasoning.get("redactedContent"):
                                    bedrock_usage["redacted_reasoning_blocks"] += 1

                            text_chunk = delta.get("text")
                            if isinstance(text_chunk, str) and text_chunk:
                                if emitted >= effective_max_tokens:
                                    upstream_finish_reason = "length"
                                    hit_limit = True
                                    state.cancel_event.set()
                                    break
                                emitted += 1
                                yield text_chunk, None, False

                            tu_delta = delta.get("toolUse")
                            if isinstance(tu_delta, dict):
                                arg_chunk = tu_delta.get("input")
                                if isinstance(arg_chunk, str) and arg_chunk:
                                    tc_idx = block_to_tool_idx.get(b_idx)
                                    if tc_idx is not None and tc_idx in emitted_tools:
                                        if emitted >= effective_max_tokens:
                                            upstream_finish_reason = "length"
                                            hit_limit = True
                                            state.cancel_event.set()
                                            break
                                        tool_has_args[tc_idx] = True
                                        emitted_tools[tc_idx]["function"]["arguments"] += arg_chunk
                                        emitted += 1
                                        yield "", {
                                            "index": tc_idx,
                                            "function": {"arguments": arg_chunk},
                                        }, False

                        elif "contentBlockStop" in ev:
                            cb_stop = ev["contentBlockStop"]
                            b_idx = int(cb_stop.get("contentBlockIndex", 0))
                            tc_idx = block_to_tool_idx.get(b_idx)
                            if tc_idx is not None and not tool_has_args.get(tc_idx, False):
                                # Zero-argument Bedrock toolUse emits no input delta; emit `{}` if budget allows.
                                if emitted < effective_max_tokens:
                                    tool_has_args[tc_idx] = True
                                    emitted_tools[tc_idx]["function"]["arguments"] = "{}"
                                    emitted += 1
                                    yield "", {"index": tc_idx, "function": {"arguments": "{}"}}, False
                                else:
                                    upstream_finish_reason = "length"
                                    hit_limit = True
                                    state.cancel_event.set()
                                    break

                        elif "messageStop" in ev:
                            ms = ev["messageStop"]
                            raw_sr = ms.get("stopReason")
                            if isinstance(raw_sr, str) and raw_sr:
                                bedrock_stop_reason = raw_sr
                                upstream_finish_reason = _map_bedrock_stop_reason(
                                    raw_sr, bool(emitted_tools)
                                )

                        elif "metadata" in ev:
                            meta_ev = ev["metadata"]
                            usage = meta_ev.get("usage")
                            if isinstance(usage, dict):
                                in_tok = int(usage.get("inputTokens") or est_prompt_tokens)
                                out_tok = int(usage.get("outputTokens") or emitted)
                                tot_tok = int(usage.get("totalTokens") or (in_tok + out_tok))
                                cache_read = int(usage.get("cacheReadInputTokens") or 0)
                                cache_write = int(usage.get("cacheWriteInputTokens") or 0)
                                bedrock_usage["input_tokens"] = in_tok
                                bedrock_usage["output_tokens"] = out_tok
                                bedrock_usage["total_tokens"] = tot_tok
                                bedrock_usage["cache_read_input_tokens"] = cache_read
                                bedrock_usage["cache_write_input_tokens"] = cache_write
                                bedrock_usage["metadata_usage_received"] = True
                                usage_complete = "inputTokens" in usage and "outputTokens" in usage
                            metrics = meta_ev.get("metrics")
                            if isinstance(metrics, dict) and metrics.get("latencyMs") is not None:
                                bedrock_usage["latency_ms"] = int(metrics["latencyMs"])

                except Exception as exc:
                    stream_error_tuple = _classify_bedrock_exception(exc, spec, runtime.region)
                    return

                provider_finished = (
                    bedrock_stop_reason is not None
                    and usage_complete
                    and not (halted() or hit_limit)
                )
                if bedrock_usage["output_tokens"] == 0 and emitted > 0:
                    bedrock_usage["output_tokens"] = emitted
                    bedrock_usage["total_tokens"] = bedrock_usage["input_tokens"] + emitted

            async def read_provider() -> None:
                """Read in a task of its own, so that a buyer who leaves doesn't end it."""
                async for piece in iter_deltas():
                    while len(waiting) > 1 and not state.left:
                        taken.clear()
                        await taken.wait()
                    waiting.append(piece)
                    arrived.set()

            async def pieces() -> AsyncIterator[Tuple[str, Optional[Dict[str, Any]], bool]]:
                """Hold the newest piece back until the next one, when the reply ends with a charge.

                The last piece then leaves only once the provider has reported its usage, so the receipt
                with the charge exists before the buyer has the whole reply. Nothing the buyer does
                afterwards (stop, disconnect, withhold a voucher, release the lease) can undo it.
                """
                nonlocal last_piece
                if not charges_usage:
                    async for piece in iter_deltas():
                        yield piece
                    return
                while reading is not None and not state.left:
                    if len(waiting) < 2 and not reading.done():
                        arrived.clear()
                        await arrived.wait()
                        continue
                    if not waiting:
                        reading.result()  # raises what the reading task raised
                        return
                    last_piece = len(waiting) == 1
                    piece = waiting.popleft()
                    taken.set()
                    yield piece

            async def close_reply(wait_sec: float) -> None:
                """The buyer left. Wait for the provider's own end, for a while, and price the reply."""
                try:
                    await asyncio.wait({reading}, timeout=wait_sec)
                    if not reading.done():
                        state.cancel_event.set()
                        reading.cancel()
                        await asyncio.wait({reading})
                    if not reading.cancelled() and (failure := reading.exception()) is not None:
                        print(f"[starcast-bedrock] sid={stream_id} failed after its buyer left: {failure}", file=sys.stderr, flush=True)
                    # A stopped reader still waits for a receipt. Others need one only to pay a charge.
                    if state.receipt is None and (provider_finished or state.stop_requested):
                        store_receipt()
                except Exception as exc:
                    print(f"[starcast-bedrock] No receipt for sid={stream_id}: {exc}", file=sys.stderr, flush=True)
                finally:
                    end_turn()

            def leave() -> None:
                if state.left or state.receipt is not None:
                    return
                state.left = True
                for event in (arrived, taken, state.voucher_event):
                    event.set()
                wait_sec = _stop_wait_sec() if _room_to_read_on(pk.hex()) else 0
                state.closing = task = asyncio.create_task(close_reply(wait_sec))
                tasks = CLOSING_REPLIES.setdefault(pk.hex(), set())
                tasks.add(task)

                def forget(_task: "asyncio.Task[None]") -> None:
                    tasks.discard(task)
                    if not tasks and CLOSING_REPLIES.get(pk.hex()) is tasks:
                        del CLOSING_REPLIES[pk.hex()]

                task.add_done_callback(forget)

            if charges_usage and not state.stop_requested:
                reading = asyncio.create_task(read_provider())
                reading.add_done_callback(lambda _task: arrived.set())
                state.leave = leave

            async for tok, tc_delta, in_think in pieces():
                if lease_session is not None and lease_session.frozen:
                    break  # the signed release already fixed this lease's final amount
                seq += 1
                sent_bytes[in_think] += _visible_bytes(tok, tc_delta)
                if tc_delta is not None:
                    add_tool_call_delta(streamed_tools, tc_delta)
                if tok:
                    chunks.append(tok)
                    if in_think:
                        think_chunks.append(tok)
                    else:
                        answer_chunks.append(tok)
                state.tokens_streamed = seq
                total = prior + seq
                spent = prior_amount + seq * price
                channel.cumulative_tokens_delivered = total
                if lease_session is not None:
                    lease_session.cumulative_amount_delivered = spent
                if last_piece and provider_finished:
                    store_receipt()
                needs_voucher = seq % cadence == 0
                elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))

                token_event: Dict[str, Any] = {
                    "stream_id": stream_id,
                    "seq": seq,
                    "token_text": tok,
                    "turn_tokens": seq,
                    "cumulative_tokens": total,
                    "cumulative_amount_stroops": spent,
                    "elapsed_ms": elapsed_ms,
                    "in_think": in_think,
                    "needs_voucher": needs_voucher,
                }
                if tc_delta is not None:
                    token_event["tool_call_delta"] = tc_delta

                yield format_sse("token", token_event)

                if strict_vouchers and needs_voucher:
                    try:
                        await asyncio.wait_for(
                            wait_for_voucher(total), timeout=_voucher_wait_timeout_sec()
                        )
                    except asyncio.TimeoutError:
                        if not charges_usage:
                            state.cancel_event.set()
                        yield format_sse(
                            "error",
                            {
                                "stream_id": stream_id,
                                "error": "voucher_timeout",
                                "detail": f"Timed out waiting for Ed25519 voucher covering {total} tokens",
                                "cumulative_tokens": total,
                            },
                        )
                        return

                for frame in drain_acks():
                    yield frame
                if state.stop_requested:
                    if not charges_usage:
                        state.cancel_event.set()
                    break

            if state.closing is not None:
                # Shielded, as the buyer can still drop the connection and owes the charge all the same.
                await asyncio.shield(state.closing)
            elif stream_error_tuple is not None:
                err_code, err_detail = stream_error_tuple
                yield format_sse(
                    "error",
                    {
                        "stream_id": stream_id,
                        "error": err_code,
                        "detail": err_detail,
                    },
                )
                return

            for frame in drain_acks():
                yield frame
            if state.receipt is None:
                store_receipt()
            state.receipt["latest_voucher"] = state.latest_voucher
            yield format_sse("receipt", state.receipt)

        except Exception as exc:
            print(f"[starcast-bedrock] Unhandled stream error sid={stream_id}: {exc}", file=sys.stderr, flush=True)
            # The relay broke this reply, so the buyer didn't leave it and owes nothing more.
            if state.closing is None and reading is not None:
                state.leave = None
                reading.cancel()
            yield format_sse(
                "error",
                {
                    "stream_id": stream_id,
                    "error": "stream_failed",
                    "detail": sanitize_public_error(str(exc), fallback="Bedrock relay stream failed."),
                },
            )

    def end_turn() -> None:
        state.cancel_event.set()
        state.leave = None  # it holds on to the whole request
        channel.active_stream_id = None
        if charges_usage and "final_charge" not in (state.receipt or {}):
            input_cost = spec.estimate_turn_cost_stroops(
                input_tokens=est_prompt_tokens,
                output_tokens=0,
                margin_multiplier=1.0,
            )
            print(
                f"[starcast-bedrock] sid={stream_id} ended early after {state.tokens_streamed} pieces: "
                f"{spec.alias} may still bill about ${input_cost / 10_000_000:.4f} for its input, "
                "plus any thinking. The buyer paid only for what arrived.",
                file=sys.stderr,
                flush=True,
            )

    class TurnResponse(StreamingResponse):
        async def __call__(self, scope, receive, send):
            try:
                await super().__call__(scope, receive, send)
            finally:
                state.reader_gone = state.receipt is None
                if state.leave is not None:
                    state.leave()
                if state.closing is None:
                    end_turn()

    return TurnResponse(
        _with_keepalive(event_generator(), _sse_keepalive_sec()),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
            "X-MPP-Stream-Id": stream_id,
        },
    )


@app.post("/api/mpp/receipt")
async def mpp_receipt(req: MppDisputeBundleRequest) -> Dict[str, Any]:
    """The receipt of a reply, for a client whose connection dropped before it arrived.

    Asking says that the client has lost the reply, even if the relay hasn't seen the connection break.
    """
    state = _get_stream(req.stream_id)
    if state.leave is not None and not state.left:
        _request_stop(state)
    if state.closing is not None:
        await asyncio.wait({state.closing})
    if state.receipt is None:
        raise HTTPException(404, "No receipt for this stream")
    state.reader_gone = False  # the client can pay now, so a voucher can be on its way
    return state.receipt


@app.post("/api/mpp/voucher")
async def mpp_voucher(req: MppVoucherRequest) -> Dict[str, Any]:
    return _accept_voucher(_get_stream(req.stream_id), req)


def _accept_voucher(state: MppStreamState, req: MppVoucherRequest) -> Dict[str, Any]:
    if req.is_vault:
        return {"ok": True, **vault_gate.accept_voucher(state, req)}
    channel = state.channel
    if req.channel_id != state.channel_id:
        raise HTTPException(
            status_code=400,
            detail=f"channel_id mismatch: expected {state.channel_id}, got {req.channel_id}",
        )
    if channel.stream_ids and req.stream_id != channel.stream_ids[-1]:
        raise HTTPException(
            status_code=400,
            detail="Cannot submit voucher for a superseded stream_id",
        )

    trace_root_bytes = _parse_hex_or_400(req.trace_root_hex, 32, "trace_root_hex")
    response_hash_bytes = _parse_hex_or_400(req.response_hash_hex, 32, "response_hash_hex")
    sig_bytes = _parse_hex_or_400(req.client_sig_hex, 64, "client_sig_hex")

    is_final = (trace_root_bytes != _ZERO_HASH_32) or (response_hash_bytes != _ZERO_HASH_32)
    offered_tokens = state.final_charge_units if is_final else 0
    if req.cumulative_tokens > channel.cumulative_tokens_delivered + offered_tokens:
        raise HTTPException(400, "Voucher exceeds delivered tokens")
    if req.cumulative_amount_stroops > channel.deposit_stroops:
        raise HTTPException(
            status_code=400, detail="cumulative_amount_stroops exceeds channel deposit"
        )
    expected_amount = req.cumulative_tokens * channel.price_per_token_stroops
    if req.cumulative_amount_stroops != expected_amount:
        raise HTTPException(
            status_code=400,
            detail="cumulative_amount_stroops must equal cumulative_tokens * price_per_token_stroops",
        )

    if is_final:
        if state.receipt is None:
            raise HTTPException(
                status_code=400,
                detail="Final settlement voucher submitted before turn receipt is ready",
            )
        if trace_root_bytes == _ZERO_HASH_32 or response_hash_bytes == _ZERO_HASH_32:
            raise HTTPException(
                status_code=400,
                detail="Final settlement voucher must bind both non-zero trace_root and response_hash",
            )
        if trace_root_bytes.hex() != str(state.receipt.get("trace_root") or "").lower():
            raise HTTPException(
                status_code=400,
                detail="Final voucher trace_root_hex does not match turn receipt",
            )
        if response_hash_bytes.hex() != str(state.receipt.get("response_hash") or "").lower():
            raise HTTPException(
                status_code=400,
                detail="Final voucher response_hash_hex does not match turn receipt",
            )
        # With a final charge the client may decline it and pay only for what was streamed.
        full_tokens = int(state.receipt.get("channel_cumulative_tokens", -1))
        declined_tokens = (state.receipt.get("final_charge") or {}).get("streamed_cumulative_tokens")
        if req.cumulative_tokens not in (full_tokens, declined_tokens):
            raise HTTPException(
                status_code=400,
                detail="Final voucher cumulative_tokens does not match turn receipt",
            )

    voucher_version, _passphrase, net_id, _cid, contract_32 = _voucher_domain_context()
    valid = ed25519_verify_voucher_for_version(
        voucher_version=voucher_version,
        client_pk_bytes=channel.client_ed25519_pk_bytes,
        channel_id=req.channel_id,
        voucher_seq=req.voucher_seq,
        cumulative_tokens=req.cumulative_tokens,
        cumulative_amount=req.cumulative_amount_stroops,
        trace_root_bytes=trace_root_bytes,
        response_hash_bytes=response_hash_bytes,
        sig_bytes=sig_bytes,
        network_id_bytes=net_id,
        channel_contract_id_32=contract_32,
    )
    if not valid:
        raise HTTPException(status_code=401, detail="Invalid Ed25519 voucher signature")

    ack_payload = {
        "stream_id": req.stream_id,
        "channel_id": req.channel_id,
        "voucher_version": voucher_version,
        "voucher_seq": req.voucher_seq,
        "cumulative_tokens": req.cumulative_tokens,
        "cumulative_amount_stroops": req.cumulative_amount_stroops,
        "verified_ed25519": True,
        "is_final_settlement_voucher": is_final,
    }
    voucher_record = {
        **ack_payload,
        "trace_root_hex": trace_root_bytes.hex(),
        "response_hash_hex": response_hash_bytes.hex(),
        "client_sig_hex": sig_bytes.hex(),
    }

    if req.voucher_seq <= channel.last_voucher_seq:
        raise HTTPException(400, "Non-monotonic voucher_seq")
    if (
        req.cumulative_tokens < channel.last_voucher_tokens
        or req.cumulative_amount_stroops < channel.last_voucher_amount
    ):
        raise HTTPException(400, "Cumulative tokens/amount must be non-decreasing")

    if is_final and req.cumulative_tokens == full_tokens:
        channel.cumulative_tokens_delivered += state.final_charge_units
        state.final_charge_units = 0
    channel.last_voucher_seq = req.voucher_seq
    channel.last_voucher_tokens = req.cumulative_tokens
    channel.last_voucher_amount = req.cumulative_amount_stroops
    channel.latest_voucher = state.latest_voucher = voucher_record
    if state.receipt is not None:
        state.receipt["latest_voucher"] = voucher_record
    if channel.active_stream_id == req.stream_id:
        state.pending_voucher_acks.append(ack_payload)
        state.voucher_event.set()

    return {"ok": True, **ack_payload}


def _reject_dispute_bundle() -> JSONResponse:
    return JSONResponse(
        status_code=400,
        content={
            "error": "unverified_relay",
            "error_code": "unverified_relay",
            "detail": (
                "Dispute bundles are not available on Tier B UNVERIFIED_RELAY (Amazon Bedrock). "
                "Only Tier A self-hosted opml-judge gateways emit BN254 Poseidon2 fraud proofs."
            ),
        },
    )


@app.get("/api/mpp/dispute-bundle/{stream_id}")
async def get_dispute_bundle(stream_id: str) -> JSONResponse:
    _get_stream(stream_id)
    return _reject_dispute_bundle()


@app.post("/api/mpp/dispute-bundle")
async def post_dispute_bundle(req: MppDisputeBundleRequest) -> JSONResponse:
    _get_stream(req.stream_id)
    return _reject_dispute_bundle()


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Starcast Tier B Amazon Bedrock MPP streaming relay server"
    )
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8090, help="Listen port (default: 8090)")
    args = parser.parse_args()

    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
