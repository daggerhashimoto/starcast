#!/usr/bin/env python3
"""Starcast Tier B (UNVERIFIED_RELAY) MPP streaming gateway backed by Amazon Bedrock.

Architecture:
  - Serving engine : Amazon Bedrock ConverseStream API (`boto3` `bedrock-runtime`)
                     in the project's selected Region (default `eu-north-1`), supporting
                     multi-model routing across allowlisted in-Region ON_DEMAND models
                     and verified `eu.*` cross-Region inference profiles.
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
import hashlib
import json
import math
import os
import struct
import threading
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple, Union

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, field_validator

from bedrock_catalog import (
    BedrockModelCatalog,
    BedrockModelSpec,
    DEFAULT_BEDROCK_REGION,
    UnknownBedrockModelError,
    load_catalog_from_env,
)
from mpp_wire import (
    DEFAULT_MPP_CHANNEL_ID,
    DEFAULT_OPML_JUDGE_V2_ID,
    DEFAULT_PROVIDER_ADDRESS,
    ED25519_BACKEND,
    MPP_PROTOCOL_NAME,
    MPP_PROTOCOL_VERSION,
    MPP_STATUS_DOMAIN_TAG,
    MPP_STATUS_MAX_SKEW_SEC,
    build_voucher_preimage,
    compute_canonical_response_hash,
    ed25519_verify,
    ed25519_verify_voucher,
    format_sse,
    mock_stream_tool_deltas,
    parse_fixed_hex,
    should_mock_tool_call,
)

# ---------------------------------------------------------------------------
# Constants & Configuration Helpers
# ---------------------------------------------------------------------------

MPP_PRIVACY_TIER = "UNVERIFIED_RELAY"
MPP_VERIFICATION_MODE = "unverified_relay"
MPP_PRIVACY_NOTE = (
    "On-chain: hashes only (zero prompts on Stellar). "
    "Execution: Tier B Amazon Bedrock relay (not verifiable by opml-judge fraud proofs)."
)
TRACE_ROOT_DOMAIN_TAG = b"STARCAST_BEDROCK_RELAY_TRACE_V1\x00"

MAX_NEW_TOKENS_CAP = 4096
MIN_COMPLETION_HEADROOM = 64
DEFAULT_MODEL_SLOT = 3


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


def _max_new_tokens_cap() -> int:
    raw = os.environ.get("MPP_MAX_NEW_TOKENS_CAP", "").strip()
    if raw:
        try:
            val = int(raw)
            if 1 <= val <= 16384:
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


def _price_per_token_stroops() -> int:
    return max(1, int(os.environ.get("MPP_PRICE_PER_TOKEN_STROOPS", "1000") or "1000"))


def _voucher_cadence_tokens() -> int:
    return max(1, int(os.environ.get("MPP_VOUCHER_CADENCE_TOKENS", "8") or "8"))


def _parse_hex_or_400(val: str, expected_len: int, field_name: str) -> bytes:
    try:
        return parse_fixed_hex(val, expected_len, field_name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# ---------------------------------------------------------------------------
# OpenAI Chat -> Amazon Bedrock Converse Translation
# ---------------------------------------------------------------------------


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
    encoded = json.dumps(obj, sort_keys=True, separators=(",", ":"))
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
      - Opt-in `cachePoint` insertion only when model supports caching and prefix >= minimum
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

    clamped_max_tokens = max(1, min(int(max_tokens), spec.max_output_tokens))
    inference_config: Dict[str, Any] = {"maxTokens": clamped_max_tokens}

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

    # Opt-in prompt caching: add cachePoint only when model supports it and prefix clears minimum.
    if enable_prompt_caching and spec.supports_prompt_caching:
        sys_tokens = _estimate_tokens_from_obj(system_blocks) if system_blocks else 0
        tools_tokens = _estimate_tokens_from_obj(tool_config["tools"]) if tool_config else 0
        if system_blocks and sys_tokens >= spec.cache_min_tokens:
            system_blocks.append({"cachePoint": {"type": "default"}})
        if tool_config and (sys_tokens + tools_tokens) >= spec.cache_min_tokens:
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
    """Map botocore/Bedrock exceptions into stable Starcast SSE error codes."""
    if isinstance(exc, ClientError):
        err = exc.response.get("Error") or {}
        code = str(err.get("Code") or "ClientError")
        msg = str(err.get("Message") or str(exc))
        low = msg.lower()

        if code in ("ThrottlingException", "ServiceQuotaExceededException", "TooManyRequestsException"):
            return (
                "rate_limit_exceeded",
                f"Bedrock throttled '{spec.bedrock_model_id}' in {region} ({code}: {msg}). "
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
                return ("context_length_exceeded", f"Bedrock rejected prompt length: {msg}")
            return ("invalid_request", f"Bedrock ValidationException: {msg}")
        if code in ("AccessDeniedException", "ResourceNotFoundException"):
            hint = ""
            if spec.requires_anthropic_use_case:
                hint = (
                    " Submit the one-time Anthropic model use-case details in the Bedrock console "
                    "or via PutUseCaseForModelAccess."
                )
            return (
                "model_access_denied",
                f"Bedrock access denied/unavailable for '{spec.bedrock_model_id}' in {region} "
                f"({code}: {msg}).{hint}",
            )
        if code in (
            "ModelTimeoutException",
            "ServiceUnavailableException",
            "ModelNotReadyException",
            "InternalServerException",
        ):
            return ("upstream_unavailable", f"Bedrock upstream error ({code}): {msg}")
        return ("stream_failed", f"Bedrock ClientError ({code}): {msg}")

    if isinstance(exc, BotoCoreError):
        return ("upstream_unavailable", f"AWS SDK transport error: {exc}")

    return ("stream_failed", str(exc))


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
    """Manages the reusable `bedrock-runtime` boto3 client and curated model catalog."""

    def __init__(self) -> None:
        self.ready = False
        self.mock_mode = False
        self.startup_sec = 0.0
        self.region = DEFAULT_BEDROCK_REGION
        self.profile: Optional[str] = None
        self.model_slot = DEFAULT_MODEL_SLOT
        self.catalog: Optional[BedrockModelCatalog] = None
        self.bedrock_client: Any = None

    def startup(self) -> None:
        t0 = time.monotonic()
        self.mock_mode = _is_mock_mode()
        self.region = _configured_region()
        self.profile = _configured_profile()
        self.model_slot = _configured_model_slot()
        self.catalog = load_catalog_from_env(region=self.region, model_slot=self.model_slot)

        if not self.mock_mode:
            session_kwargs: Dict[str, Any] = {"region_name": self.region}
            if self.profile:
                session_kwargs["profile_name"] = self.profile
            session = boto3.Session(**session_kwargs)
            self.bedrock_client = session.client(
                "bedrock-runtime",
                config=BotoConfig(
                    retries={"max_attempts": 5, "mode": "adaptive"},
                    connect_timeout=10,
                    read_timeout=180,
                    max_pool_connections=50,
                ),
            )
        else:
            self.bedrock_client = None

        self.startup_sec = time.monotonic() - t0
        self.ready = True
        print(
            f"[starcast-bedrock] READY in {self.startup_sec:.2f}s | tier={MPP_PRIVACY_TIER} | "
            f"region={self.region} | slot={self.model_slot} | models={len(self.catalog.models)} | "
            f"default={self.catalog.default_spec.alias} ({self.catalog.default_spec.bedrock_model_id}) | "
            f"mock={self.mock_mode} | ed25519={ED25519_BACKEND}",
            flush=True,
        )

    def shutdown(self) -> None:
        if self.bedrock_client is not None and hasattr(self.bedrock_client, "close"):
            try:
                self.bedrock_client.close()
            except Exception:
                pass
        self.bedrock_client = None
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
    ) -> AsyncIterator[Dict[str, Any]]:
        """Bridge synchronous boto3 `converse_stream` onto the asyncio event loop.

        Uses a bounded semaphore for backpressure on data chunks while always delivering
        terminal `error`/`done` sentinels non-blockingly so `/stop` and client disconnects
        can never deadlock.
        """
        if self.bedrock_client is None:
            raise RuntimeError("Bedrock runtime client is not initialized")

        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[Tuple[str, Any]] = asyncio.Queue()
        backpressure = threading.Semaphore(64)
        client = self.bedrock_client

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

        worker = threading.Thread(target=_worker, name="bedrock-converse-stream", daemon=True)
        worker.start()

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
# Channel & Stream State Registry (matching `colab_qwen30b_vllm_server.py`)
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
    channel: MppChannelSession
    channel_id: int
    turn_index: int
    prior_channel_tokens: int
    tokens_streamed: int = 0
    stop_requested: bool = False
    cancel_event: threading.Event = field(default_factory=threading.Event)
    voucher_event: asyncio.Event = field(default_factory=asyncio.Event)
    pending_voucher_acks: List[Dict[str, Any]] = field(default_factory=list)
    latest_voucher: Optional[Dict[str, Any]] = None
    receipt: Optional[Dict[str, Any]] = None


MPP_CHANNELS: Dict[Tuple[int, str], MppChannelSession] = {}
MPP_STREAMS: Dict[str, MppStreamState] = {}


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
    bedrock_usage: Dict[str, int],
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
        runtime.shutdown()


app = FastAPI(title="Starcast Amazon Bedrock MPP Streaming Relay (Tier B)", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["WWW-Authenticate"],
)


class MppPriorVoucherPayload(BaseModel):
    voucher_seq: int = Field(..., ge=1, lt=2**64)
    cumulative_tokens: int = Field(..., ge=1, lt=2**64)
    cumulative_amount_stroops: int = Field(..., ge=1, lt=2**127)
    trace_root_hex: str = Field(..., min_length=64, max_length=66)
    response_hash_hex: str = Field(..., min_length=64, max_length=66)
    client_sig_hex: str = Field(..., min_length=128, max_length=130)


class MppStreamRequest(BaseModel):
    model: Optional[str] = None
    prompt: Optional[str] = None
    messages: Optional[List[Dict[str, Any]]] = None
    tools: Optional[List[Dict[str, Any]]] = None
    tool_choice: Optional[Any] = None
    parallel_tool_calls: Optional[bool] = None
    temperature: Optional[float] = None
    top_p: Optional[float] = None
    stop: Optional[Union[str, List[str]]] = None

    @field_validator("temperature", "top_p", mode="before")
    @classmethod
    def _reject_bool_sampling_param(cls, value: Any) -> Any:
        if isinstance(value, bool):
            raise ValueError("must be a number, not a boolean")
        return value
    channel_id: Optional[int] = Field(default=None, ge=0, lt=2**64)
    client_ed25519_pk_hex: Optional[str] = None
    deposit_stroops: Optional[int] = Field(default=None, ge=0, lt=2**127)
    expected_prior_channel_tokens: Optional[int] = Field(default=None, ge=0, lt=2**64)
    price_per_token_stroops: Optional[int] = Field(default=None, ge=1)
    max_new_tokens: int = Field(default=512, ge=1)
    simulate_fraud: bool = False
    fraud_layer: int = 0
    fraud_row: int = 0
    fraud_delta_q10: int = 0
    voucher_cadence_tokens: int = Field(default=8, ge=1, le=128)
    strict_vouchers: bool = False
    system_prompt: Optional[str] = None
    prior_voucher: Optional[MppPriorVoucherPayload] = None


class MppVoucherRequest(BaseModel):
    stream_id: str = Field(..., min_length=1, max_length=128)
    channel_id: int = Field(..., ge=0)
    voucher_seq: int = Field(..., ge=1, lt=2**64)
    cumulative_tokens: int = Field(..., ge=0, lt=2**64)
    cumulative_amount_stroops: int = Field(..., ge=0, lt=2**127)
    trace_root_hex: str = Field(..., min_length=64, max_length=66)
    response_hash_hex: str = Field(..., min_length=64, max_length=66)
    client_sig_hex: str = Field(..., min_length=128, max_length=130)


class MppTopUpRequest(BaseModel):
    channel_id: int = Field(..., ge=0, lt=2**64)
    new_deposit_stroops: int = Field(..., gt=0, lt=2**127)
    client_ed25519_pk_hex: Optional[str] = None


class MppDisputeBundleRequest(BaseModel):
    stream_id: str = Field(..., min_length=1, max_length=128)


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
        raw_args = fn.get("arguments")
        if raw_args is None:
            args_str = "{}"
        elif isinstance(raw_args, str):
            args_str = raw_args
        else:
            args_str = json.dumps(raw_args, separators=(",", ":"))
        call_id = call.get("id")
        if call_id is not None and not isinstance(call_id, str):
            raise HTTPException(422, f"tool_calls[{idx}].id must be a string")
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
            content = raw.get("content")
            if not isinstance(content, str) or not content.strip():
                raise HTTPException(
                    422, f"Message with role '{role}' requires nonblank string content"
                )
            messages.append({"role": role, "content": content})
        elif role == "assistant":
            content = raw.get("content")
            if content is not None and not isinstance(content, str):
                raise HTTPException(422, "assistant message content must be a string or null")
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
            content = raw.get("content")
            if content is None:
                content = ""
            if not isinstance(content, str):
                raise HTTPException(422, "tool message content must be a string")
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
            if (
                "parameters" in fn
                and fn["parameters"] is not None
                and not isinstance(fn["parameters"], dict)
            ):
                raise HTTPException(422, f"tools[{idx}].function.parameters must be a JSON object")
            tool_names.add(fn["name"].strip())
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
) -> JSONResponse:
    suggested_deposit = max(price_stroops * max_new_tokens, price_stroops * 512)
    return JSONResponse(
        status_code=402,
        headers={
            "WWW-Authenticate": (
                f'MPP method="stellar-channel", model_slot="{runtime.model_slot}", '
                f'price_per_token_stroops="{price_stroops}"'
            )
        },
        content={
            "error": error_code,
            "error_code": error_code,
            "mpp_challenge": {
                "protocol": MPP_PROTOCOL_NAME,
                "channel_contract_id": _channel_contract_id(),
                "opml_judge_id": _opml_judge_id(),
                "provider_address": _provider_address(),
                "model_slot": runtime.model_slot,
                "model_id": spec.alias,
                "bedrock_model_id": spec.bedrock_model_id,
                "weights_root": catalog.weights_root,
                "privacy_tier": MPP_PRIVACY_TIER,
                "verification_mode": MPP_VERIFICATION_MODE,
                "supports_opml_dispute": False,
                "price_per_token_stroops": price_stroops,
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
        "model_id": catalog.default_spec.alias if catalog else "",
        "bedrock_model_id": catalog.default_spec.bedrock_model_id if catalog else "",
        "model_count": len(catalog.models) if catalog else 0,
        "model_slot": runtime.model_slot,
        "quant_scheme": 0,
        "hash_scheme": "unverified_relay_sha256",
        "device": (
            f"mock-bedrock ({runtime.region})"
            if runtime.mock_mode
            else f"aws-bedrock ({runtime.region})"
        ),
        "num_layers": 0,
        "d_model": 0,
        "model_weights_root": catalog.weights_root if catalog else "",
        "startup_sec": round(runtime.startup_sec, 2),
    }


@app.get("/api/mpp/info")
def mpp_info() -> Dict[str, Any]:
    catalog = runtime.require_catalog()
    price = _price_per_token_stroops()
    default_spec = catalog.default_spec
    return {
        "protocol": MPP_PROTOCOL_NAME,
        "protocol_version": MPP_PROTOCOL_VERSION,
        "privacy_tier": MPP_PRIVACY_TIER,
        "privacy_note": MPP_PRIVACY_NOTE,
        "verification_mode": MPP_VERIFICATION_MODE,
        "supports_opml_dispute": False,
        "bedrock_region": runtime.region,
        "prompt_caching_enabled": _prompt_caching_enabled(),
        "provider_address": _provider_address(),
        "channel_contract_id": _channel_contract_id(),
        "opml_judge_id": _opml_judge_id(),
        "model_slot": runtime.model_slot,
        "model_id": default_spec.alias,
        "bedrock_model_id": default_spec.bedrock_model_id,
        "models": catalog.list_public_models(price),
        "num_layers": 0,
        "d_model": 0,
        "quant_scheme": 0,
        "weights_root": catalog.weights_root,
        "price_per_token_stroops": price,
        "voucher_cadence_tokens": _voucher_cadence_tokens(),
        "max_new_tokens_cap": _max_new_tokens_cap(),
        "max_model_len": default_spec.max_context_tokens,
        "supports_tools": True,
        "gpu_name": (
            f"Amazon Bedrock Mock ({runtime.region})"
            if runtime.mock_mode
            else f"Amazon Bedrock ({runtime.region})"
        ),
        "device": "mock-bedrock" if runtime.mock_mode else "aws-bedrock",
        "ready": runtime.ready,
        "mock_mode": runtime.mock_mode,
        "ed25519_backend": ED25519_BACKEND,
    }


@app.get("/v1/models")
def list_v1_models() -> Dict[str, Any]:
    catalog = runtime.require_catalog()
    price = _price_per_token_stroops()
    now = int(time.time())
    data: List[Dict[str, Any]] = []
    for entry in catalog.list_public_models(price):
        data.append(
            {
                "id": entry["id"],
                "object": "model",
                "created": now,
                "owned_by": f"starcast-bedrock-{entry['provider'].lower().replace(' ', '-')}",
                "starcast": {
                    "model_slot": runtime.model_slot,
                    "weights_root": catalog.weights_root,
                    "verification_mode": MPP_VERIFICATION_MODE,
                    "privacy_tier": MPP_PRIVACY_TIER,
                    "supports_opml_dispute": False,
                    "bedrock_model_id": entry["bedrock_model_id"],
                    "bedrock_region": runtime.region,
                    "access_type": entry["access_type"],
                    "max_context_tokens": entry["max_context_tokens"],
                    "max_output_tokens": entry["max_output_tokens"],
                    "supports_prompt_caching": entry["supports_prompt_caching"],
                    "price_per_token_stroops": price,
                },
            }
        )
    return {"object": "list", "data": data}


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
async def mpp_topup(req: MppTopUpRequest) -> Dict[str, Any]:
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
    channel.deposit_stroops = max(channel.deposit_stroops, req.new_deposit_stroops)
    return {
        "ok": True,
        "channel_id": channel.channel_id,
        "deposit_stroops": channel.deposit_stroops,
        "remaining_stroops": channel.remaining_stroops,
        "remaining_tokens": channel.remaining_stroops // channel.price_per_token_stroops,
    }


@app.post("/api/mpp/stream/{stream_id}/stop")
async def mpp_stop(stream_id: str) -> Dict[str, Any]:
    state = _get_stream(stream_id)
    if state.channel.active_stream_id == stream_id:
        state.stop_requested = True
        state.cancel_event.set()
        state.voucher_event.set()
    return {"ok": True, "stream_id": stream_id}


@app.post("/api/mpp/stream")
async def mpp_stream(req: MppStreamRequest):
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

    max_model_len = spec.max_context_tokens
    transport_char_cap = max(512_000, max_model_len * 10)
    approx_chars = len(
        json.dumps({"messages": messages, "tools": tools or []}, separators=(",", ":"))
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

    price = req.price_per_token_stroops or _price_per_token_stroops()
    cadence = req.voucher_cadence_tokens
    if req.channel_id is None or not (req.client_ed25519_pk_hex or "").strip():
        return _build_402_response(catalog, spec, price, cadence, req.max_new_tokens)

    pk = _parse_hex_or_400(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")

    channel = MPP_CHANNELS.get((req.channel_id, pk.hex()))
    is_new_channel = channel is None
    if channel is None:
        if price < _price_per_token_stroops():
            raise HTTPException(
                400,
                f"price_per_token_stroops is below this provider's price ({_price_per_token_stroops()})",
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
            if pv_trace == b"\x00" * 32 or pv_resp == b"\x00" * 32:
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
            preimage = build_voucher_preimage(
                req.channel_id,
                pv.voucher_seq,
                pv.cumulative_tokens,
                pv.cumulative_amount_stroops,
                pv_trace,
                pv_resp,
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
    else:
        if req.price_per_token_stroops and price != channel.price_per_token_stroops:
            raise HTTPException(400, "Channel token price is fixed")
        if channel.active_stream_id:
            raise HTTPException(409, "A turn is still streaming on this channel")
        price = channel.price_per_token_stroops
        channel.deposit_stroops = max(channel.deposit_stroops, req.deposit_stroops or 0)

    if (
        req.expected_prior_channel_tokens is not None
        and req.expected_prior_channel_tokens != channel.cumulative_tokens_delivered
    ):
        raise HTTPException(
            409, "Channel total changed. Check the last receipt before continuing."
        )
    if channel.remaining_stroops < price:
        return _build_402_response(
            catalog, spec, price, cadence, req.max_new_tokens, "insufficient_deposit"
        )

    effective_max_tokens = min(
        req.max_new_tokens,
        channel.remaining_stroops // price,
        max_tokens_cap,
        spec.max_output_tokens,
    )
    est_prompt_tokens = runtime.estimate_prompt_tokens(messages, tools)
    headroom = max_model_len - est_prompt_tokens
    min_headroom = min(effective_max_tokens, MIN_COMPLETION_HEADROOM)
    if headroom < min_headroom or headroom < 1:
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
    effective_max_tokens = min(effective_max_tokens, headroom)

    if req.messages:
        if tools is not None or tool_choice is not None:
            prompt_digest_input = json.dumps(
                {
                    "model": spec.bedrock_model_id,
                    "messages": messages,
                    "tools": tools or [],
                    "tool_choice": tool_choice,
                },
                sort_keys=True,
                separators=(",", ":"),
            )
        else:
            prompt_digest_input = json.dumps(
                {"model": spec.bedrock_model_id, "messages": messages},
                sort_keys=True,
                separators=(",", ":"),
            )
    else:
        prompt_digest_input = req.prompt or ""
    prompt_hash = hashlib.sha256(prompt_digest_input.encode("utf-8")).hexdigest()

    stream_id = uuid.uuid4().hex[:16]
    prior = channel.cumulative_tokens_delivered
    if is_new_channel:
        MPP_CHANNELS[(req.channel_id, pk.hex())] = channel
    channel.turn_count += 1
    channel.stream_ids.append(stream_id)
    channel.active_stream_id = stream_id
    state = MppStreamState(channel, req.channel_id, channel.turn_count, prior)
    MPP_STREAMS[stream_id] = state

    turn = {
        "stream_id": stream_id,
        "channel_id": channel.channel_id,
        "turn_index": state.turn_index,
        "prior_channel_tokens": prior,
        "model_slot": runtime.model_slot,
        "model_id": spec.alias,
        "bedrock_model_id": spec.bedrock_model_id,
        "bedrock_region": runtime.region,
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
        while channel.last_voucher_tokens < required_tokens and not state.stop_requested:
            state.voucher_event.clear()
            await state.voucher_event.wait()

    async def event_generator():
        t0 = time.monotonic()
        chunks: List[str] = []
        emitted_tools: Dict[int, Dict[str, Any]] = {}
        seq = 0

        yield format_sse(
            "meta",
            {
                **turn,
                "protocol": MPP_PROTOCOL_NAME,
                "price_per_token_stroops": price,
                "deposit_stroops": channel.deposit_stroops,
                "voucher_cadence_tokens": cadence,
                "strict_vouchers": req.strict_vouchers,
                "max_new_tokens": effective_max_tokens,
                "privacy_tier": MPP_PRIVACY_TIER,
                "simulate_fraud": False,
            },
        )

        bedrock_usage: Dict[str, int] = {
            "input_tokens": est_prompt_tokens,
            "output_tokens": 0,
            "total_tokens": est_prompt_tokens,
            "cache_read_input_tokens": 0,
            "cache_write_input_tokens": 0,
        }
        bedrock_stop_reason: Optional[str] = None
        upstream_finish_reason: Optional[str] = None
        stream_error_tuple: Optional[Tuple[str, str]] = None

        try:
            async def iter_deltas() -> AsyncIterator[Tuple[str, Optional[Dict[str, Any]]]]:
                nonlocal bedrock_stop_reason, upstream_finish_reason, stream_error_tuple
                emitted = 0

                if runtime.mock_mode:
                    delay_ms = max(0, int(os.environ.get("MPP_MOCK_TOKEN_DELAY_MS", "2") or "2"))
                    mock_tool = should_mock_tool_call(messages, tools, tool_choice)
                    if mock_tool is not None:
                        mock_deltas, mock_finish = mock_stream_tool_deltas(
                            mock_tool, stream_id, effective_max_tokens
                        )
                        for md in mock_deltas:
                            if state.stop_requested or emitted >= effective_max_tokens:
                                break
                            if delay_ms > 0:
                                await asyncio.sleep(delay_ms / 1000.0)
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
                            yield "", md
                        bedrock_stop_reason = "tool_use" if mock_finish == "tool_calls" else "max_tokens"
                        upstream_finish_reason = "stop" if state.stop_requested else mock_finish
                    else:
                        mock_tokens, mock_finish = _mock_stream_tokens(spec, effective_max_tokens)
                        for mock_tok in mock_tokens:
                            if state.stop_requested or emitted >= effective_max_tokens:
                                break
                            if delay_ms > 0:
                                await asyncio.sleep(delay_ms / 1000.0)
                            emitted += 1
                            yield mock_tok, None
                        bedrock_stop_reason = "end_turn" if mock_finish == "stop" else "max_tokens"
                        upstream_finish_reason = "stop" if state.stop_requested else mock_finish

                    bedrock_usage["output_tokens"] = emitted
                    bedrock_usage["total_tokens"] = est_prompt_tokens + emitted
                    if _prompt_caching_enabled() and spec.supports_prompt_caching:
                        bedrock_usage["cache_read_input_tokens"] = max(0, est_prompt_tokens // 2)
                    return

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

                # Map Bedrock `contentBlockIndex` -> contiguous Starcast `tool_call_delta.index` (0, 1, ...)
                block_to_tool_idx: Dict[int, int] = {}
                tool_has_args: Dict[int, bool] = {}
                next_tool_idx = 0
                hit_limit = False

                try:
                    async for ev in runtime.iter_converse_stream_events(
                        converse_kwargs, state.cancel_event
                    ):
                        if state.stop_requested or hit_limit:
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
                                out_delta = {
                                    "index": tc_idx,
                                    "id": tc_id,
                                    "type": "function",
                                    "function": {"name": tc_name},
                                }
                                emitted += 1
                                yield "", out_delta

                        elif "contentBlockDelta" in ev:
                            cbd = ev["contentBlockDelta"]
                            b_idx = int(cbd.get("contentBlockIndex", 0))
                            delta = cbd.get("delta") or {}

                            text_chunk = delta.get("text")
                            if isinstance(text_chunk, str) and text_chunk:
                                if emitted >= effective_max_tokens:
                                    upstream_finish_reason = "length"
                                    hit_limit = True
                                    state.cancel_event.set()
                                    break
                                emitted += 1
                                yield text_chunk, None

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
                                        }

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
                                    yield "", {"index": tc_idx, "function": {"arguments": "{}"}}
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

                except Exception as exc:
                    stream_error_tuple = _classify_bedrock_exception(exc, spec, runtime.region)
                    return

                if bedrock_usage["output_tokens"] == 0 and emitted > 0:
                    bedrock_usage["output_tokens"] = emitted
                    bedrock_usage["total_tokens"] = bedrock_usage["input_tokens"] + emitted

            async for tok, tc_delta in iter_deltas():
                seq += 1
                if tok:
                    chunks.append(tok)
                state.tokens_streamed = seq
                total = prior + seq
                channel.cumulative_tokens_delivered = total
                needs_voucher = seq % cadence == 0
                elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))

                token_event: Dict[str, Any] = {
                    "stream_id": stream_id,
                    "seq": seq,
                    "token_text": tok,
                    "turn_tokens": seq,
                    "cumulative_tokens": total,
                    "cumulative_amount_stroops": total * price,
                    "elapsed_ms": elapsed_ms,
                    "in_think": False,
                    "needs_voucher": needs_voucher,
                }
                if tc_delta is not None:
                    token_event["tool_call_delta"] = tc_delta

                yield format_sse("token", token_event)

                if req.strict_vouchers and needs_voucher:
                    try:
                        await asyncio.wait_for(
                            wait_for_voucher(total), timeout=_voucher_wait_timeout_sec()
                        )
                    except asyncio.TimeoutError:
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
                    state.cancel_event.set()
                    break

            if stream_error_tuple is not None:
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

            tool_calls_list = [emitted_tools[i] for i in sorted(emitted_tools.keys())]
            stream_elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))
            full_text = "".join(chunks).strip()
            tok_per_sec = round(seq / (stream_elapsed_ms / 1000.0), 2) if seq > 0 else 0.0

            response_hash = compute_canonical_response_hash(full_text, tool_calls_list)
            trace_root = _compute_relay_trace_root(
                region=runtime.region,
                bedrock_model_id=spec.bedrock_model_id,
                stream_id=stream_id,
                prompt_hash=prompt_hash,
                response_hash=response_hash,
                turn_tokens=seq,
                bedrock_usage=bedrock_usage,
            )

            for frame in drain_acks():
                yield frame

            total = prior + seq
            if state.stop_requested:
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
                "turn_amount_stroops": seq * price,
                "tokens_streamed": total,
                "channel_cumulative_tokens": total,
                "channel_cumulative_amount_stroops": total * price,
                "cumulative_amount_stroops": total * price,
                "stopped": state.stop_requested,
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
                "think_text": "",
                "answer_text": full_text,
                "privacy_tier": MPP_PRIVACY_TIER,
                "bedrock_stop_reason": bedrock_stop_reason,
                "bedrock_usage": bedrock_usage,
            }
            if tool_calls_list:
                receipt_payload["tool_calls"] = tool_calls_list
            state.receipt = receipt_payload
            yield format_sse("receipt", receipt_payload)

        except Exception as exc:
            yield format_sse(
                "error",
                {"stream_id": stream_id, "error": "stream_failed", "detail": str(exc)},
            )

    class TurnResponse(StreamingResponse):
        async def __call__(self, scope, receive, send):
            try:
                await super().__call__(scope, receive, send)
            finally:
                state.cancel_event.set()
                channel.active_stream_id = None

    return TurnResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
            "X-MPP-Stream-Id": stream_id,
        },
    )


@app.post("/api/mpp/voucher")
async def mpp_voucher(req: MppVoucherRequest) -> Dict[str, Any]:
    state = _get_stream(req.stream_id)
    channel = state.channel
    if req.channel_id != state.channel_id:
        raise HTTPException(
            status_code=400,
            detail=f"channel_id mismatch: expected {state.channel_id}, got {req.channel_id}",
        )

    trace_root_bytes = _parse_hex_or_400(req.trace_root_hex, 32, "trace_root_hex")
    response_hash_bytes = _parse_hex_or_400(req.response_hash_hex, 32, "response_hash_hex")
    sig_bytes = _parse_hex_or_400(req.client_sig_hex, 64, "client_sig_hex")

    if req.cumulative_tokens > channel.cumulative_tokens_delivered:
        raise HTTPException(400, "Voucher exceeds delivered tokens")
    if req.cumulative_amount_stroops > channel.deposit_stroops:
        raise HTTPException(
            status_code=400, detail="cumulative_amount_stroops exceeds channel deposit"
        )
    max_by_tokens = req.cumulative_tokens * channel.price_per_token_stroops
    if req.cumulative_amount_stroops > max_by_tokens:
        raise HTTPException(
            status_code=400, detail="cumulative_amount_stroops exceeds cumulative_tokens * price"
        )

    valid = ed25519_verify_voucher(
        client_pk_bytes=channel.client_ed25519_pk_bytes,
        channel_id=req.channel_id,
        voucher_seq=req.voucher_seq,
        cumulative_tokens=req.cumulative_tokens,
        cumulative_amount=req.cumulative_amount_stroops,
        trace_root_bytes=trace_root_bytes,
        response_hash_bytes=response_hash_bytes,
        sig_bytes=sig_bytes,
    )
    if not valid:
        raise HTTPException(status_code=401, detail="Invalid Ed25519 voucher signature")

    is_final = trace_root_bytes != (b"\x00" * 32)
    ack_payload = {
        "stream_id": req.stream_id,
        "channel_id": req.channel_id,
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
