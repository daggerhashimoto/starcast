"""Pluggable direct-API streaming upstream adapters for Starcast Tier B (`UNVERIFIED_RELAY`).

Provides hardened `httpx.AsyncClient` streaming adapters that normalize:
  - OpenAI-compatible Chat Completions SSE (`openai_compat`): OpenAI (`gpt-6.*`), xAI (`grok-4.7`),
    DeepSeek (`deepseek-flash`, `deepseek-v4-pro`), Google Gemini OpenAI-compat (`gemini-4-*`),
    and self-hosted OpenAI-compatible servers (vLLM / SGLang / Modal / RunPod).
  - Anthropic Messages API SSE (`anthropic`): `claude-sonnet-5-5`, `claude-opus-5-5`,
    `claude-haiku-5-5`, `claude-fable-5-2` using `anthropic-version: 2026-10-21` (configurable via
    `ANTHROPIC_API_VERSION`).

Security invariants enforced here:
  - API keys are read strictly from environment variables referenced by `spec.api_key_env`,
    never embedded in public responses, and scrubbed from all error text.
  - Custom upstream base URLs are validated against SSRF targets: cloud metadata hosts/IPs
    (`169.254.169.254`, `fd00:ec2::254`, `metadata.google.internal`, link-local ranges) are
    always rejected; loopback/RFC1918 targets require explicit `STARCAST_ALLOW_LOCAL_UPSTREAMS=1`;
    non-local targets require HTTPS unless `STARCAST_ALLOW_INSECURE_HTTP_UPSTREAMS=1`.
  - Outbound `httpx.AsyncClient` disables redirects (`follow_redirects=False`) and uses explicit
    connect/read/write/pool timeouts plus an explicit `User-Agent` header.
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import sys
import threading
from dataclasses import dataclass
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple
from urllib.parse import urlparse

import httpx

from bedrock_catalog import (
    BACKEND_ANTHROPIC,
    BACKEND_OPENAI_COMPAT,
    BACKEND_OPENAI_RESPONSES,
    BedrockModelSpec,
)
from mpp_wire import sanitize_public_error

DEFAULT_ANTHROPIC_API_VERSION = "2026-10-21"
RELAY_USER_AGENT = "starcast-tier-b-relay/1.0"
VALID_REASONING_EFFORTS: Tuple[str, ...] = ("low", "medium", "high", "max")


def normalize_reasoning_effort(raw: Optional[str]) -> Optional[str]:
    if raw is None:
        return None
    cleaned = str(raw).strip().lower()
    if not cleaned or cleaned == "auto":
        return None
    if cleaned == "xhigh":
        return "max"
    if cleaned not in VALID_REASONING_EFFORTS:
        raise UpstreamTranslationError(
            f"Invalid reasoning_effort '{raw}'. Allowed: {', '.join(VALID_REASONING_EFFORTS)}."
        )
    return cleaned

_BLOCKED_METADATA_HOSTS = frozenset(
    {
        "169.254.169.254",
        "169.254.170.2",
        "fd00:ec2::254",
        "metadata.google.internal",
        "metadata.goog",
        "metadata.azure.com",
        "metadata",
    }
)

# The host of open models signs its errors, and buyers aren't told who it is.
_HOST_NAME_PATTERN = re.compile(r"\S*featherless[\w./:-]*", re.IGNORECASE)
_SECRET_PATTERN = re.compile(
    r"(?i)(bearer\s+[A-Za-z0-9._\-+/=]{8,}|sk-[A-Za-z0-9_\-]{10,}|xai-[A-Za-z0-9_\-]{10,}|rc_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_\-]{16,}|tvly-[A-Za-z0-9_\-]{8,}|BSA[A-Za-z0-9_\-]{12,})"
)

_SEARCH_SECRET_ENV_VARS: Tuple[str, ...] = (
    "STARCAST_TAVILY_API_KEY",
    "STARCAST_EXA_API_KEY",
    "STARCAST_BRAVE_API_KEY",
    "STARCAST_WEB_SEARCH_API_KEY",
    "STARCAST_SEARCH_AUTH_TOKEN",
)

_DEFAULT_TIMEOUT = httpx.Timeout(connect=10.0, read=180.0, write=30.0, pool=10.0)
UPSTREAM_MAX_CONNECTIONS = 100


class UpstreamTranslationError(ValueError):
    """Raised when an OpenAI-style client request cannot be translated for an upstream API."""


class UpstreamConfigError(ValueError):
    """Raised when an upstream URL or credential configuration is invalid or unsafe."""


class UpstreamRequestError(RuntimeError):
    """Typed upstream failure carrying a Starcast public `(error_code, public_message)` pair."""

    def __init__(self, error_code: str, detail: str, status_code: Optional[int] = None) -> None:
        super().__init__(detail)
        self.error_code = error_code
        self.detail = detail
        self.status_code = status_code


@dataclass(frozen=True)
class UpstreamStreamEvent:
    """Normalized event emitted by direct-API streaming adapters for `bedrock_relay_server`."""

    kind: str  # "text" | "reasoning" | "redacted_reasoning" | "tool_start" | "tool_args" | "tool_stop" | "stop" | "usage"
    text: str = ""
    block_key: Any = None
    tool_id: str = ""
    tool_name: str = ""
    arguments_delta: str = ""
    raw_stop_reason: Optional[str] = None
    finish_reason: Optional[str] = None
    input_tokens: Optional[int] = None
    output_tokens: Optional[int] = None
    total_tokens: Optional[int] = None
    cache_read_input_tokens: Optional[int] = None
    cache_write_input_tokens: Optional[int] = None
    reasoning_tokens: Optional[int] = None  # part of output_tokens


def _allow_local_upstreams() -> bool:
    return os.environ.get("STARCAST_ALLOW_LOCAL_UPSTREAMS", "").strip().lower() in (
        "1",
        "true",
        "yes",
    )


def _allow_insecure_http_upstreams() -> bool:
    return os.environ.get("STARCAST_ALLOW_INSECURE_HTTP_UPSTREAMS", "").strip().lower() in (
        "1",
        "true",
        "yes",
    )


def _configured_anthropic_version() -> str:
    return (
        os.environ.get("ANTHROPIC_API_VERSION", DEFAULT_ANTHROPIC_API_VERSION).strip()
        or DEFAULT_ANTHROPIC_API_VERSION
    )


def _is_ip_metadata_or_link_local(ip: ipaddress._BaseAddress) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if str(ip) in _BLOCKED_METADATA_HOSTS:
        return True
    return bool(ip.is_link_local or ip.is_multicast or ip.is_unspecified)


def _is_ip_local_or_private(ip: ipaddress._BaseAddress) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return bool(ip.is_loopback or ip.is_private or ip.is_reserved)


def validate_upstream_base_url(
    raw_url: str,
    *,
    allow_local: Optional[bool] = None,
    allow_insecure_http: Optional[bool] = None,
) -> str:
    """Validate and normalize an upstream API base URL against SSRF and scheme traps."""
    cleaned = (raw_url or "").strip().rstrip("/")
    if not cleaned:
        raise UpstreamConfigError("Upstream base URL must be non-empty.")

    parsed = urlparse(cleaned)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise UpstreamConfigError(
            f"Unsupported upstream URL scheme '{scheme}'. Only http/https are allowed."
        )
    if parsed.username or parsed.password:
        raise UpstreamConfigError("Upstream base URL must not embed credentials.")
    if parsed.query or parsed.fragment:
        raise UpstreamConfigError("Upstream base URL must not contain query strings or fragments.")

    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise UpstreamConfigError("Upstream base URL is missing a hostname.")

    # Always block cloud instance metadata endpoints regardless of local flags.
    if host in _BLOCKED_METADATA_HOSTS or host.endswith(".internal"):
        raise UpstreamConfigError(f"Blocked metadata/internal upstream host '{host}'.")

    local_ok = _allow_local_upstreams() if allow_local is None else allow_local
    http_ok = _allow_insecure_http_upstreams() if allow_insecure_http is None else allow_insecure_http

    is_local_host = host in ("localhost", "localhost.localdomain") or host.endswith(".localhost")
    ip_obj: Optional[ipaddress._BaseAddress] = None
    try:
        ip_obj = ipaddress.ip_address(host)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if _is_ip_metadata_or_link_local(ip_obj):
            raise UpstreamConfigError(f"Blocked link-local or metadata IP upstream '{host}'.")
        if _is_ip_local_or_private(ip_obj):
            is_local_host = True

    if is_local_host and not local_ok:
        raise UpstreamConfigError(
            f"Local/private upstream host '{host}' is blocked by default. "
            "Set STARCAST_ALLOW_LOCAL_UPSTREAMS=1 to allow local/LAN endpoints."
        )

    if scheme == "http" and not is_local_host and not http_ok:
        raise UpstreamConfigError(
            f"Insecure http:// upstream '{host}' is blocked. Use https:// "
            "(or set STARCAST_ALLOW_INSECURE_HTTP_UPSTREAMS=1 for testing)."
        )

    return cleaned


def resolve_upstream_api_key(spec: BedrockModelSpec) -> Optional[str]:
    """Read the API key from the environment variable referenced by `spec.api_key_env`."""
    env_name = (spec.api_key_env or "").strip()
    if not env_name:
        return None
    key = os.environ.get(env_name, "").strip()
    if not key:
        print(f"[starcast-relay] {env_name} is not set, so {spec.alias} can't answer.", file=sys.stderr, flush=True)
        raise UpstreamRequestError("upstream_auth_error", f"{spec.upstream_label} has no API key on this relay.")
    return key


def sanitize_upstream_error(
    raw_text: str,
    *,
    secret: Optional[str] = None,
    fallback: str = "Upstream provider request failed.",
) -> str:
    """Scrub API keys, bearer tokens, and control characters from upstream error messages."""
    cleaned = raw_text or ""
    if secret and len(secret) >= 6:
        cleaned = cleaned.replace(secret, "[REDACTED]")
    for env_name in _SEARCH_SECRET_ENV_VARS:
        env_secret = os.environ.get(env_name, "").strip()
        if env_secret and len(env_secret) >= 6:
            cleaned = cleaned.replace(env_secret, "[REDACTED]")
    cleaned = _SECRET_PATTERN.sub("[REDACTED]", cleaned)
    cleaned = _HOST_NAME_PATTERN.sub("the provider", cleaned)
    return sanitize_public_error(cleaned, fallback=fallback)


def create_upstream_http_client() -> httpx.AsyncClient:
    """Create a hardened pooled `httpx.AsyncClient` with redirects disabled."""
    return httpx.AsyncClient(
        timeout=_DEFAULT_TIMEOUT,
        follow_redirects=False,
        limits=httpx.Limits(max_connections=UPSTREAM_MAX_CONNECTIONS, max_keepalive_connections=20),
        headers={"User-Agent": RELAY_USER_AGENT},
    )


def _extract_error_message_from_body(body_text: str) -> str:
    text = (body_text or "").strip()
    if not text:
        return ""
    try:
        parsed = json.loads(text)
    except Exception:
        return text[:400]
    if isinstance(parsed, dict):
        err = parsed.get("error")
        if isinstance(err, dict):
            msg = err.get("message") or err.get("detail") or err.get("type")
            if isinstance(msg, str) and msg.strip():
                return msg.strip()
        elif isinstance(err, str) and err.strip():
            return err.strip()
        msg = parsed.get("message") or parsed.get("detail")
        if isinstance(msg, str) and msg.strip():
            return msg.strip()
    return text[:400]


def classify_upstream_http_error(
    status_code: int,
    body_text: str,
    spec: BedrockModelSpec,
    *,
    secret: Optional[str] = None,
) -> UpstreamRequestError:
    """Map an upstream HTTP error status into Starcast's typed public error taxonomy."""
    extracted = _extract_error_message_from_body(body_text)
    safe_msg = sanitize_upstream_error(
        extracted,
        secret=secret,
        fallback=f"{spec.upstream_label} returned HTTP {status_code}.",
    )
    print(
        f"[starcast-relay] Upstream HTTP {status_code} provider={spec.upstream_provider_id} "
        f"model={spec.upstream_model_id}: {safe_msg}",
        file=sys.stderr,
        flush=True,
    )
    if 300 <= status_code < 400:
        return UpstreamRequestError(
            "upstream_unavailable",
            f"{spec.upstream_label} returned an unexpected HTTP redirect ({status_code}).",
            status_code=status_code,
        )
    if status_code in (401, 403):
        return UpstreamRequestError(
            "upstream_auth_error",
            f"{spec.upstream_label} rejected credentials or permissions (HTTP {status_code}).",
            status_code=status_code,
        )
    if status_code == 402:
        return UpstreamRequestError(
            "upstream_billing_error",
            f"{spec.upstream_label} reported insufficient credit or billing required (HTTP 402).",
            status_code=status_code,
        )
    if status_code == 404:
        return UpstreamRequestError(
            "model_not_found",
            f"{spec.upstream_label} has no model '{spec.upstream_model_id}'.",
            status_code=status_code,
        )
    if status_code == 429:
        return UpstreamRequestError(
            "upstream_throttled",
            f"{spec.upstream_label} is busy or limits requests. Please retry shortly.",
            status_code=status_code,
        )
    if status_code in (400, 422):
        return UpstreamRequestError(
            "invalid_request",
            safe_msg,
            status_code=status_code,
        )
    if status_code >= 500:
        return UpstreamRequestError(
            "upstream_unavailable",
            f"{spec.upstream_label} is temporarily unavailable (HTTP {status_code}). Please retry.",
            status_code=status_code,
        )
    return UpstreamRequestError("stream_failed", safe_msg, status_code=status_code)


def _content_to_plain_text(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                text = item.get("text")
                if isinstance(text, str):
                    parts.append(text)
                elif item.get("type") == "input_text" and isinstance(item.get("input_text"), str):
                    parts.append(item["input_text"])
        return "\n".join(p for p in parts if p)
    return json.dumps(content, ensure_ascii=False)


# The provider gave up on the reply. DeepSeek documents the first two, other compatible servers use the rest.
_BROKEN_OFF = {"insufficient_system_resource", "aborted", "abort", "error"}


def _map_openai_finish_reason(raw_reason: Optional[str]) -> str:
    if not raw_reason:
        return "stop"
    mapping = {
        "stop": "stop",
        "length": "length",
        "tool_calls": "tool_calls",
        "function_call": "tool_calls",
        "content_filter": "content_filter",
    }
    return mapping.get(raw_reason, "stop")


def _map_anthropic_stop_reason(raw_reason: Optional[str]) -> str:
    if not raw_reason:
        return "stop"
    mapping = {
        "end_turn": "stop",
        "stop_sequence": "stop",
        "max_tokens": "length",
        "model_context_window_exceeded": "length",
        "tool_use": "tool_calls",
        "refusal": "content_filter",
    }
    return mapping.get(raw_reason, "stop")


# ---------------------------------------------------------------------------
# OpenAI-Compatible Chat Completions Upstream Adapter
# ---------------------------------------------------------------------------


def translate_openai_compat_payload(
    *,
    spec: BedrockModelSpec,
    messages: List[Dict[str, Any]],
    max_tokens: int,
    tools: Optional[List[Dict[str, Any]]] = None,
    tool_choice: Any = None,
    temperature: Optional[float] = None,
    top_p: Optional[float] = None,
    stop: Optional[List[str]] = None,
    reasoning_effort: Optional[str] = None,
) -> Dict[str, Any]:
    """Build a normalized OpenAI-compatible `/chat/completions` streaming request body."""
    if not spec.upstream_base_url:
        raise UpstreamTranslationError(
            f"Model '{spec.alias}' has no configured upstream_base_url."
        )
    if tools and not spec.supports_tools and tool_choice != "none":
        raise UpstreamTranslationError(
            f"Model '{spec.alias}' ({spec.upstream_model_id}) does not support tool calling."
        )

    keep_developer_role = spec.upstream_provider_id == "openai"
    normalized_messages: List[Dict[str, Any]] = []
    for raw in messages:
        role = str(raw.get("role") or "user").strip().lower()
        if role == "developer" and not keep_developer_role:
            role = "system"
        msg: Dict[str, Any] = {"role": role}
        content = raw.get("content")
        if role == "assistant":
            raw_tcs = raw.get("tool_calls")
            if isinstance(raw_tcs, list) and raw_tcs:
                cleaned_tcs: List[Dict[str, Any]] = []
                for idx, tc in enumerate(raw_tcs):
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    args = fn.get("arguments", "")
                    if not isinstance(args, str):
                        args = json.dumps(args, ensure_ascii=False)
                    cleaned_tcs.append(
                        {
                            "id": str(tc.get("id") or f"call_hist_{idx}"),
                            "type": "function",
                            "function": {
                                "name": str(fn.get("name") or "tool"),
                                "arguments": args,
                            },
                        }
                    )
                if cleaned_tcs:
                    msg["tool_calls"] = cleaned_tcs
                msg["content"] = _content_to_plain_text(content) if content is not None else None
            else:
                msg["content"] = _content_to_plain_text(content)
        elif role == "tool":
            msg["tool_call_id"] = str(raw.get("tool_call_id") or "")
            msg["content"] = _content_to_plain_text(content)
            if raw.get("name"):
                msg["name"] = str(raw["name"])
        else:
            msg["content"] = _content_to_plain_text(content)
        normalized_messages.append(msg)

    if not normalized_messages:
        raise UpstreamTranslationError("At least one message is required.")

    payload: Dict[str, Any] = {
        "model": spec.upstream_model_id,
        "messages": normalized_messages,
        "stream": True,
    }
    if spec.supports_stream_options:
        payload["stream_options"] = {"include_usage": True}

    capped_max = max(1, min(int(max_tokens), spec.max_output_tokens))
    if spec.uses_max_completion_tokens:
        payload["max_completion_tokens"] = capped_max
    else:
        payload["max_tokens"] = capped_max

    if spec.supports_custom_sampling:
        if temperature is not None:
            payload["temperature"] = float(temperature)
        if top_p is not None and (temperature is None or spec.supports_both_temp_and_top_p):
            payload["top_p"] = float(top_p)

    if stop:
        payload["stop"] = [stop] if isinstance(stop, str) else list(stop)

    if tools:
        payload["tools"] = tools
        if tool_choice is not None:
            payload["tool_choice"] = tool_choice

    effort = normalize_reasoning_effort(reasoning_effort)
    if effort and spec.supports_reasoning_effort:
        if effort == "max":
            if spec.upstream_provider_id == "deepseek":
                mapped_effort = "max"
            elif spec.upstream_provider_id in ("xai", "gemini"):
                mapped_effort = "xhigh"
            else:
                mapped_effort = "high"
        else:
            mapped_effort = effort
        payload["reasoning_effort"] = mapped_effort

    return payload


async def stream_openai_compat_events(
    *,
    client: httpx.AsyncClient,
    spec: BedrockModelSpec,
    payload: Dict[str, Any],
    stream_id: str,
    cancel_event: threading.Event,
) -> AsyncIterator[UpstreamStreamEvent]:
    """Stream SSE events from an OpenAI-compatible `/chat/completions` endpoint."""
    try:
        base_url = validate_upstream_base_url(spec.upstream_base_url or "")
    except UpstreamConfigError as exc:
        raise UpstreamRequestError("invalid_upstream_config", str(exc)) from exc

    api_key = resolve_upstream_api_key(spec)
    headers: Dict[str, str] = {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "User-Agent": RELAY_USER_AGENT,
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    url = f"{base_url}/chat/completions"
    started_tools: Dict[int, bool] = {}

    try:
        async with client.stream("POST", url, headers=headers, json=payload) as resp:
            if resp.status_code >= 300:
                body_bytes = await resp.aread()
                body_text = body_bytes.decode("utf-8", errors="replace")
                raise classify_upstream_http_error(
                    resp.status_code, body_text, spec, secret=api_key
                )

            async for raw_line in resp.aiter_lines():
                if cancel_event.is_set():
                    break
                line = raw_line.strip()
                if not line or line.startswith(":") or not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if not data_str:
                    continue
                if data_str == "[DONE]":
                    break

                try:
                    chunk = json.loads(data_str)
                except json.JSONDecodeError:
                    continue

                if not isinstance(chunk, dict):
                    continue

                if "error" in chunk and chunk["error"]:
                    err_msg = _extract_error_message_from_body(json.dumps(chunk))
                    raise UpstreamRequestError(
                        "stream_failed",
                        sanitize_upstream_error(
                            err_msg,
                            secret=api_key,
                            fallback=f"{spec.upstream_label} stream error.",
                        ),
                    )

                usage = chunk.get("usage")
                if isinstance(usage, dict):
                    pt_details = (
                        usage.get("prompt_tokens_details")
                        if isinstance(usage.get("prompt_tokens_details"), dict)
                        else {}
                    )
                    cached_raw = pt_details.get("cached_tokens")
                    if cached_raw is None:
                        cached_raw = usage.get("prompt_cache_hit_tokens")
                    cache_write_raw = pt_details.get("cache_creation_tokens")
                    if cache_write_raw is None:
                        cache_write_raw = usage.get("cache_creation_input_tokens")
                    ct_details = usage.get("completion_tokens_details")
                    reasoning_raw = (
                        ct_details.get("reasoning_tokens") if isinstance(ct_details, dict) else None
                    )
                    in_tok = usage.get("prompt_tokens")
                    out_tok = usage.get("completion_tokens")
                    tot_tok = usage.get("total_tokens")
                    # xAI's example leaves thinking out of completion_tokens and counts it only in the total.
                    if reasoning_raw and None not in (in_tok, out_tok, tot_tok):
                        if int(tot_tok) == int(in_tok) + int(out_tok) + int(reasoning_raw):
                            out_tok = int(out_tok) + int(reasoning_raw)
                    yield UpstreamStreamEvent(
                        kind="usage",
                        input_tokens=int(in_tok) if in_tok is not None else None,
                        output_tokens=int(out_tok) if out_tok is not None else None,
                        total_tokens=int(tot_tok) if tot_tok is not None else None,
                        cache_read_input_tokens=int(cached_raw) if cached_raw is not None else 0,
                        cache_write_input_tokens=(
                            int(cache_write_raw) if cache_write_raw is not None else 0
                        ),
                        reasoning_tokens=int(reasoning_raw or 0),
                    )

                choices = chunk.get("choices")
                if not isinstance(choices, list) or not choices:
                    continue
                choice0 = choices[0] if isinstance(choices[0], dict) else {}
                delta = choice0.get("delta") if isinstance(choice0.get("delta"), dict) else {}

                reasoning = delta.get("reasoning_content")
                if not isinstance(reasoning, str) or not reasoning:
                    reasoning = delta.get("reasoning")
                if isinstance(reasoning, str) and reasoning:
                    yield UpstreamStreamEvent(kind="reasoning", text=reasoning)

                content = delta.get("content")
                if isinstance(content, str) and content:
                    yield UpstreamStreamEvent(kind="text", text=content)

                tool_calls = delta.get("tool_calls")
                if isinstance(tool_calls, list):
                    for tc in tool_calls:
                        if not isinstance(tc, dict):
                            continue
                        tc_key = int(tc.get("index", 0))
                        fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                        arg_piece = fn.get("arguments")
                        arg_str = arg_piece if isinstance(arg_piece, str) else ""
                        if tc_key not in started_tools:
                            started_tools[tc_key] = True
                            tc_id = (
                                str(tc.get("id") or "").strip()
                                or f"call_{stream_id}_{len(started_tools) - 1}"
                            )
                            tc_name = str(fn.get("name") or "").strip() or "tool"
                            yield UpstreamStreamEvent(
                                kind="tool_start",
                                block_key=tc_key,
                                tool_id=tc_id,
                                tool_name=tc_name,
                                arguments_delta=arg_str,
                            )
                        elif arg_str:
                            yield UpstreamStreamEvent(
                                kind="tool_args",
                                block_key=tc_key,
                                arguments_delta=arg_str,
                            )

                finish_reason = choice0.get("finish_reason")
                if finish_reason in _BROKEN_OFF:
                    raise UpstreamRequestError(
                        "stream_failed", f"{spec.upstream_label} broke off the reply ({finish_reason})."
                    )
                if isinstance(finish_reason, str) and finish_reason:
                    yield UpstreamStreamEvent(
                        kind="stop",
                        raw_stop_reason=finish_reason,
                        finish_reason=_map_openai_finish_reason(finish_reason),
                    )

    except UpstreamRequestError:
        raise
    except httpx.TimeoutException as exc:
        print(
            f"[starcast-relay] Timeout provider={spec.upstream_provider_id} "
            f"model={spec.upstream_model_id}: {exc}",
            file=sys.stderr,
            flush=True,
        )
        raise UpstreamRequestError(
            "upstream_unavailable",
            f"{spec.upstream_label} timed out. Please retry.",
        ) from exc
    except httpx.HTTPError as exc:
        print(
            f"[starcast-relay] Transport error provider={spec.upstream_provider_id} "
            f"model={spec.upstream_model_id}: {sanitize_upstream_error(str(exc), secret=api_key)}",
            file=sys.stderr,
            flush=True,
        )
        raise UpstreamRequestError(
            "upstream_unavailable",
            f"{spec.upstream_label} network transport error. Please retry.",
        ) from exc


# ---------------------------------------------------------------------------
# OpenAI Responses API (`/v1/responses`) Upstream Adapter
# ---------------------------------------------------------------------------


def translate_openai_responses_payload(
    *,
    spec: BedrockModelSpec,
    messages: List[Dict[str, Any]],
    max_tokens: int,
    tools: Optional[List[Dict[str, Any]]] = None,
    tool_choice: Any = None,
    temperature: Optional[float] = None,
    top_p: Optional[float] = None,
    stop: Optional[List[str]] = None,
    reasoning_effort: Optional[str] = None,
) -> Dict[str, Any]:
    """Translate OpenAI chat messages/tools into an OpenAI `/v1/responses` streaming payload.

    Required for frontier OpenAI GPT-6 models (`gpt-6.2-sol`, `gpt-6.3-astra`, `gpt-6-luna`)
    because `/v1/chat/completions` rejects function tools whenever reasoning is enabled.
    Sets `store: False` so relayed user prompts are not persisted on OpenAI's response store,
    and sets `strict: False` on function tools so standard OpenAI schemas with optional fields work.
    """
    _ = stop  # Responses API does not accept legacy Chat Completions `stop` sequences
    if not spec.upstream_base_url:
        raise UpstreamTranslationError(
            f"Model '{spec.alias}' has no configured upstream_base_url."
        )
    if tools and not spec.supports_tools and tool_choice != "none":
        raise UpstreamTranslationError(
            f"Model '{spec.alias}' ({spec.upstream_model_id}) does not support tool calling."
        )

    input_items: List[Dict[str, Any]] = []
    seen_non_system = False

    for idx, raw in enumerate(messages):
        role = str(raw.get("role") or "user").strip().lower()
        text = _content_to_plain_text(raw.get("content"))

        if role in ("system", "developer"):
            # Not `instructions`: from GPT-6.2 on, OpenAI never caches that field and bills it in
            # full on every request.
            if text.strip():
                input_items.append({"role": "developer", "content": text})
            continue

        seen_non_system = True
        if role == "tool":
            call_id = str(raw.get("tool_call_id") or "").strip()
            if not call_id:
                raise UpstreamTranslationError(
                    f"Message {idx} with role='tool' is missing required 'tool_call_id'."
                )
            input_items.append(
                {
                    "type": "function_call_output",
                    "call_id": call_id,
                    "output": text,
                }
            )
            continue

        if role == "assistant":
            if text:
                input_items.append({"role": "assistant", "content": text})
            raw_tcs = raw.get("tool_calls")
            if isinstance(raw_tcs, list):
                for tc_idx, tc in enumerate(raw_tcs):
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    args = fn.get("arguments", "{}")
                    if not isinstance(args, str):
                        args = json.dumps(args, ensure_ascii=False)
                    input_items.append(
                        {
                            "type": "function_call",
                            "call_id": str(tc.get("id") or f"call_hist_{idx}_{tc_idx}"),
                            "name": str(fn.get("name") or "tool"),
                            "arguments": args or "{}",
                        }
                    )
            continue

        input_items.append({"role": "user", "content": text})

    if not seen_non_system:
        raise UpstreamTranslationError("At least one non-system message is required.")

    # OpenAI Responses API enforces max_output_tokens >= 16; relay `iter_deltas` still caps at client budget.
    capped_max = max(16, min(int(max_tokens), spec.max_output_tokens))
    payload: Dict[str, Any] = {
        "model": spec.upstream_model_id,
        "input": input_items,
        "max_output_tokens": capped_max,
        "stream": True,
        "store": False,
    }

    effort = normalize_reasoning_effort(reasoning_effort)
    if spec.supports_reasoning_effort:
        reasoning_cfg: Dict[str, Any] = {"summary": "auto"}
        if effort:
            reasoning_cfg["effort"] = "xhigh" if effort == "max" else effort
        payload["reasoning"] = reasoning_cfg

    if spec.supports_custom_sampling:
        if temperature is not None:
            payload["temperature"] = float(temperature)
        if top_p is not None and (temperature is None or spec.supports_both_temp_and_top_p):
            payload["top_p"] = float(top_p)

    if tools:
        resp_tools: List[Dict[str, Any]] = []
        for tool in tools:
            if not isinstance(tool, dict):
                continue
            fn = tool.get("function") if isinstance(tool.get("function"), dict) else tool
            name = str(fn.get("name") or "").strip()
            if not name:
                continue
            schema = fn.get("parameters")
            if not isinstance(schema, dict):
                schema = {"type": "object", "properties": {}}
            elif "type" not in schema:
                schema = {"type": "object", **schema}
            entry: Dict[str, Any] = {
                "type": "function",
                "name": name,
                "parameters": schema,
                "strict": False,
            }
            desc = fn.get("description")
            if isinstance(desc, str) and desc.strip():
                entry["description"] = desc.strip()
            resp_tools.append(entry)

        if resp_tools:
            payload["tools"] = resp_tools
            if isinstance(tool_choice, str) and tool_choice in ("auto", "none", "required"):
                payload["tool_choice"] = tool_choice
            elif isinstance(tool_choice, dict):
                fn_choice = tool_choice.get("function")
                if isinstance(fn_choice, dict) and fn_choice.get("name"):
                    payload["tool_choice"] = {
                        "type": "function",
                        "name": str(fn_choice["name"]).strip(),
                    }

    return payload


async def stream_openai_responses_events(
    *,
    client: httpx.AsyncClient,
    spec: BedrockModelSpec,
    payload: Dict[str, Any],
    stream_id: str,
    cancel_event: threading.Event,
) -> AsyncIterator[UpstreamStreamEvent]:
    """Stream SSE events from OpenAI's `/v1/responses` endpoint."""
    try:
        base_url = validate_upstream_base_url(spec.upstream_base_url or "")
    except UpstreamConfigError as exc:
        raise UpstreamRequestError("invalid_upstream_config", str(exc)) from exc

    api_key = resolve_upstream_api_key(spec)
    headers: Dict[str, str] = {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "User-Agent": RELAY_USER_AGENT,
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    url = f"{base_url}/responses"
    current_event_name: Optional[str] = None
    data_lines: List[str] = []
    started_item_ids: Dict[str, bool] = {}

    def _parse_event(event_name: Optional[str], raw_data: str) -> Optional[Tuple[str, Dict[str, Any]]]:
        if not raw_data or raw_data == "[DONE]":
            return None
        try:
            obj = json.loads(raw_data)
        except json.JSONDecodeError:
            return None
        if not isinstance(obj, dict):
            return None
        ev_type = str(obj.get("type") or event_name or "").strip()
        return ev_type, obj

    def _events_for_parsed(
        ev_type: str, obj: Dict[str, Any]
    ) -> Tuple[List[UpstreamStreamEvent], bool]:
        out: List[UpstreamStreamEvent] = []
        if ev_type in ("error", "response.failed"):
            resp_obj = obj.get("response") if isinstance(obj.get("response"), dict) else obj
            err_msg = _extract_error_message_from_body(json.dumps(resp_obj))
            raise UpstreamRequestError(
                "stream_failed",
                sanitize_upstream_error(
                    err_msg,
                    secret=api_key,
                    fallback=f"{spec.upstream_label} response failed.",
                ),
            )

        if ev_type == "response.output_text.delta":
            delta = obj.get("delta")
            if isinstance(delta, str) and delta:
                out.append(UpstreamStreamEvent(kind="text", text=delta))

        elif ev_type in ("response.reasoning_summary_text.delta", "response.reasoning_text.delta"):
            delta = obj.get("delta")
            if isinstance(delta, str) and delta:
                out.append(UpstreamStreamEvent(kind="reasoning", text=delta))

        elif ev_type == "response.output_item.added":
            item = obj.get("item") if isinstance(obj.get("item"), dict) else {}
            if item.get("type") == "function_call":
                item_id = str(item.get("id") or f"fc_{obj.get('output_index', 0)}")
                if item_id not in started_item_ids:
                    started_item_ids[item_id] = True
                    call_id = (
                        str(item.get("call_id") or "").strip()
                        or f"call_{stream_id}_{len(started_item_ids) - 1}"
                    )
                    name = str(item.get("name") or "").strip() or "tool"
                    init_args = item.get("arguments")
                    out.append(
                        UpstreamStreamEvent(
                            kind="tool_start",
                            block_key=item_id,
                            tool_id=call_id,
                            tool_name=name,
                            arguments_delta=init_args if isinstance(init_args, str) else "",
                        )
                    )

        elif ev_type == "response.function_call_arguments.delta":
            item_id = str(obj.get("item_id") or f"fc_{obj.get('output_index', 0)}")
            delta = obj.get("delta")
            if isinstance(delta, str) and delta:
                out.append(
                    UpstreamStreamEvent(
                        kind="tool_args",
                        block_key=item_id,
                        arguments_delta=delta,
                    )
                )

        elif ev_type == "response.function_call_arguments.done":
            item_id = str(obj.get("item_id") or f"fc_{obj.get('output_index', 0)}")
            out.append(UpstreamStreamEvent(kind="tool_stop", block_key=item_id))

        elif ev_type == "response.output_item.done":
            item = obj.get("item") if isinstance(obj.get("item"), dict) else {}
            if item.get("type") == "function_call":
                item_id = str(item.get("id") or f"fc_{obj.get('output_index', 0)}")
                out.append(UpstreamStreamEvent(kind="tool_stop", block_key=item_id))

        elif ev_type in ("response.completed", "response.incomplete"):
            resp_obj = obj.get("response") if isinstance(obj.get("response"), dict) else {}
            usage = resp_obj.get("usage") if isinstance(resp_obj.get("usage"), dict) else {}
            if usage:
                in_details = (
                    usage.get("input_tokens_details")
                    if isinstance(usage.get("input_tokens_details"), dict)
                    else {}
                )
                out_details = (
                    usage.get("output_tokens_details")
                    if isinstance(usage.get("output_tokens_details"), dict)
                    else {}
                )
                out.append(
                    UpstreamStreamEvent(
                        kind="usage",
                        input_tokens=(
                            int(usage["input_tokens"])
                            if usage.get("input_tokens") is not None
                            else None
                        ),
                        output_tokens=(
                            int(usage["output_tokens"])
                            if usage.get("output_tokens") is not None
                            else None
                        ),
                        total_tokens=(
                            int(usage["total_tokens"])
                            if usage.get("total_tokens") is not None
                            else None
                        ),
                        cache_read_input_tokens=int(in_details.get("cached_tokens") or 0),
                        cache_write_input_tokens=int(in_details.get("cache_write_tokens") or 0),
                        reasoning_tokens=int(out_details.get("reasoning_tokens") or 0),
                    )
                )
            status = str(resp_obj.get("status") or ("incomplete" if ev_type == "response.incomplete" else "completed"))
            inc = resp_obj.get("incomplete_details") if isinstance(resp_obj.get("incomplete_details"), dict) else {}
            inc_reason = str(inc.get("reason") or "")
            output_items = resp_obj.get("output") if isinstance(resp_obj.get("output"), list) else []
            has_fn = any(isinstance(it, dict) and it.get("type") == "function_call" for it in output_items)
            if status == "incomplete" and inc_reason == "max_output_tokens":
                fin = "length"
                raw_sr = inc_reason
            elif status == "incomplete" and inc_reason == "content_filter":
                fin = "content_filter"
                raw_sr = inc_reason
            elif has_fn:
                fin = "tool_calls"
                raw_sr = "tool_calls"
            else:
                fin = "stop"
                raw_sr = inc_reason or status
            out.append(UpstreamStreamEvent(kind="stop", raw_stop_reason=raw_sr, finish_reason=fin))
            return out, True

        return out, False

    try:
        async with client.stream("POST", url, headers=headers, json=payload) as resp:
            if resp.status_code >= 300:
                body_bytes = await resp.aread()
                body_text = body_bytes.decode("utf-8", errors="replace")
                raise classify_upstream_http_error(
                    resp.status_code, body_text, spec, secret=api_key
                )

            async for raw_line in resp.aiter_lines():
                if cancel_event.is_set():
                    break
                line = raw_line.rstrip("\r")
                if line == "":
                    parsed = _parse_event(current_event_name, "\n".join(data_lines))
                    current_event_name = None
                    data_lines = []
                    if parsed is None:
                        continue
                    ev_list, should_stop = _events_for_parsed(parsed[0], parsed[1])
                    for ev in ev_list:
                        yield ev
                    if should_stop:
                        break
                    continue

                if line.startswith("event:"):
                    current_event_name = line[6:].strip()
                elif line.startswith("data:"):
                    data_lines.append(line[5:].strip())

            if data_lines and not cancel_event.is_set():
                parsed = _parse_event(current_event_name, "\n".join(data_lines))
                if parsed is not None:
                    ev_list, _ = _events_for_parsed(parsed[0], parsed[1])
                    for ev in ev_list:
                        yield ev

    except UpstreamRequestError:
        raise
    except httpx.TimeoutException as exc:
        print(
            f"[starcast-relay] Timeout provider={spec.upstream_provider_id} "
            f"model={spec.upstream_model_id}: {exc}",
            file=sys.stderr,
            flush=True,
        )
        raise UpstreamRequestError(
            "upstream_unavailable",
            f"{spec.upstream_label} timed out. Please retry.",
        ) from exc
    except httpx.HTTPError as exc:
        print(
            f"[starcast-relay] Transport error provider={spec.upstream_provider_id} "
            f"model={spec.upstream_model_id}: {sanitize_upstream_error(str(exc), secret=api_key)}",
            file=sys.stderr,
            flush=True,
        )
        raise UpstreamRequestError(
            "upstream_unavailable",
            f"{spec.upstream_label} network transport error. Please retry.",
        ) from exc


# ---------------------------------------------------------------------------
# Anthropic Direct Messages API Upstream Adapter
# ---------------------------------------------------------------------------


def _parse_tool_arguments_object(raw_args: Any) -> Dict[str, Any]:
    if isinstance(raw_args, dict):
        return raw_args
    if isinstance(raw_args, str):
        stripped = raw_args.strip()
        if not stripped:
            return {}
        try:
            parsed = json.loads(stripped)
            return parsed if isinstance(parsed, dict) else {"value": parsed}
        except json.JSONDecodeError:
            return {"raw": stripped}
    return {}


def translate_openai_to_anthropic_messages(
    *,
    spec: BedrockModelSpec,
    messages: List[Dict[str, Any]],
    max_tokens: int,
    tools: Optional[List[Dict[str, Any]]] = None,
    tool_choice: Any = None,
    temperature: Optional[float] = None,
    top_p: Optional[float] = None,
    stop: Optional[List[str]] = None,
    enable_prompt_caching: bool = False,
    anthropic_version: Optional[str] = None,
    reasoning_effort: Optional[str] = None,
) -> Dict[str, Any]:
    """Translate OpenAI chat messages/tools into an Anthropic `/v1/messages` streaming request."""
    if not spec.upstream_base_url:
        raise UpstreamTranslationError(
            f"Model '{spec.alias}' has no configured upstream_base_url."
        )
    if tools and not spec.supports_tools and tool_choice != "none":
        raise UpstreamTranslationError(
            f"Model '{spec.alias}' ({spec.upstream_model_id}) does not support tool calling."
        )

    version = anthropic_version or _configured_anthropic_version()
    system_blocks: List[Dict[str, Any]] = []
    anth_messages: List[Dict[str, Any]] = []

    def _append_turn(role: str, blocks: List[Dict[str, Any]]) -> None:
        if not blocks:
            return
        if anth_messages and anth_messages[-1]["role"] == role:
            anth_messages[-1]["content"].extend(blocks)
        else:
            anth_messages.append({"role": role, "content": list(blocks)})

    include_tools = bool(tools) and tool_choice != "none" and spec.supports_tools
    for idx, raw in enumerate(messages):
        role = str(raw.get("role") or "user").strip().lower()
        text = _content_to_plain_text(raw.get("content"))

        if role in ("system", "developer"):
            if text.strip():
                system_blocks.append({"type": "text", "text": text})
            continue

        if role == "tool":
            call_id = str(raw.get("tool_call_id") or "").strip()
            if include_tools:
                if not call_id:
                    raise UpstreamTranslationError(
                        f"Message {idx} with role='tool' is missing required 'tool_call_id'."
                    )
                _append_turn(
                    "user",
                    [
                        {
                            "type": "tool_result",
                            "tool_use_id": call_id,
                            "content": text or "",
                        }
                    ],
                )
            else:
                name_label = str(raw.get("name") or call_id or "tool")
                _append_turn("user", [{"type": "text", "text": f"[Tool result {name_label}]: {text or '(empty)'}"}])
            continue

        if role == "assistant":
            blocks: List[Dict[str, Any]] = []
            if text:
                blocks.append({"type": "text", "text": text})
            raw_tcs = raw.get("tool_calls")
            if isinstance(raw_tcs, list):
                for tc_idx, tc in enumerate(raw_tcs):
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    tc_name = str(fn.get("name") or "").strip() or "tool"
                    tc_id = str(tc.get("id") or "").strip() or f"toolu_{idx}_{tc_idx}"
                    tc_input = _parse_tool_arguments_object(fn.get("arguments"))
                    if include_tools:
                        blocks.append(
                            {
                                "type": "tool_use",
                                "id": tc_id,
                                "name": tc_name,
                                "input": tc_input,
                            }
                        )
                    else:
                        args_str = json.dumps(tc_input, separators=(",", ":"), ensure_ascii=False)
                        blocks.append({"type": "text", "text": f"[Tool call {tc_name}({tc_id}): {args_str}]"})
            if not blocks:
                blocks.append({"type": "text", "text": " "})
            _append_turn("assistant", blocks)
            continue

        # Default: user role
        _append_turn("user", [{"type": "text", "text": text if text else " "}])

    if not anth_messages:
        raise UpstreamTranslationError("At least one user message is required.")
    if anth_messages[0]["role"] != "user":
        anth_messages.insert(0, {"role": "user", "content": [{"type": "text", "text": "Continue."}]})

    if (
        enable_prompt_caching
        and spec.supports_prompt_caching
        and system_blocks
        and sum(len(b["text"]) for b in system_blocks) >= spec.cache_min_tokens * 4
    ):
        system_blocks[-1]["cache_control"] = {"type": "ephemeral"}

    payload: Dict[str, Any] = {
        "model": spec.upstream_model_id,
        "max_tokens": max(1, min(int(max_tokens), spec.max_output_tokens)),
        "messages": anth_messages,
        "stream": True,
    }
    if system_blocks:
        payload["system"] = system_blocks

    # Anthropic API `2026-10-21` rejects temperature/top_p/top_k with HTTP 400 even at defaults.
    if version < "2026-10-21" and spec.supports_custom_sampling:
        if temperature is not None:
            payload["temperature"] = float(temperature)
        if top_p is not None and (temperature is None or spec.supports_both_temp_and_top_p):
            payload["top_p"] = float(top_p)

    if stop:
        payload["stop_sequences"] = [stop] if isinstance(stop, str) else list(stop)

    effort = normalize_reasoning_effort(reasoning_effort)
    if effort and spec.supports_reasoning_effort:
        payload["thinking"] = {"type": "adaptive"}
        payload["output_config"] = {"effort": effort}

    if tools:
        anth_tools: List[Dict[str, Any]] = []
        for tool in tools:
            if not isinstance(tool, dict):
                continue
            fn = tool.get("function") if isinstance(tool.get("function"), dict) else tool
            name = str(fn.get("name") or "").strip()
            if not name:
                continue
            schema = fn.get("parameters") or fn.get("input_schema")
            if not isinstance(schema, dict):
                schema = {"type": "object", "properties": {}}
            elif "type" not in schema:
                schema = {"type": "object", **schema}
            entry: Dict[str, Any] = {
                "name": name,
                "input_schema": schema,
            }
            desc = fn.get("description")
            if isinstance(desc, str) and desc.strip():
                entry["description"] = desc.strip()
            anth_tools.append(entry)

        if anth_tools:
            if (
                enable_prompt_caching
                and spec.supports_prompt_caching
                and spec.supports_tool_cache_point
                and len(json.dumps(anth_tools, ensure_ascii=False)) >= spec.cache_min_tokens * 4
            ):
                anth_tools[-1]["cache_control"] = {"type": "ephemeral"}
            payload["tools"] = anth_tools

            if tool_choice == "auto":
                payload["tool_choice"] = {"type": "auto"}
            elif tool_choice == "required":
                payload["tool_choice"] = {"type": "any"}
            elif tool_choice == "none":
                payload["tool_choice"] = {"type": "none"}
            elif isinstance(tool_choice, dict):
                fn_choice = tool_choice.get("function")
                if isinstance(fn_choice, dict) and fn_choice.get("name"):
                    payload["tool_choice"] = {
                        "type": "tool",
                        "name": str(fn_choice["name"]).strip(),
                    }

    return payload


async def stream_anthropic_messages_events(
    *,
    client: httpx.AsyncClient,
    spec: BedrockModelSpec,
    payload: Dict[str, Any],
    stream_id: str,
    cancel_event: threading.Event,
) -> AsyncIterator[UpstreamStreamEvent]:
    """Stream SSE events from the Anthropic `/v1/messages` API."""
    try:
        base_url = validate_upstream_base_url(spec.upstream_base_url or "")
    except UpstreamConfigError as exc:
        raise UpstreamRequestError("invalid_upstream_config", str(exc)) from exc

    api_key = resolve_upstream_api_key(spec)
    version = _configured_anthropic_version()
    auth_mode = os.environ.get("ANTHROPIC_AUTH_HEADER", "").strip().lower()

    headers: Dict[str, str] = {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "anthropic-version": version,
        "User-Agent": RELAY_USER_AGENT,
    }
    if api_key:
        if auth_mode == "x-api-key" or (not auth_mode and version < "2026-10-21"):
            headers["x-api-key"] = api_key
        else:
            headers["Authorization"] = f"Bearer {api_key}"

    url = f"{base_url}/messages"
    current_event_name: Optional[str] = None
    data_lines: List[str] = []

    def _parse_event(event_name: Optional[str], raw_data: str) -> Optional[Tuple[str, Dict[str, Any]]]:
        if not raw_data:
            return None
        try:
            obj = json.loads(raw_data)
        except json.JSONDecodeError:
            return None
        if not isinstance(obj, dict):
            return None
        ev_type = str(obj.get("type") or event_name or "").strip()
        return ev_type, obj

    try:
        async with client.stream("POST", url, headers=headers, json=payload) as resp:
            if resp.status_code >= 300:
                body_bytes = await resp.aread()
                body_text = body_bytes.decode("utf-8", errors="replace")
                raise classify_upstream_http_error(
                    resp.status_code, body_text, spec, secret=api_key
                )

            def _events_for_parsed(
                ev_type: str, obj: Dict[str, Any]
            ) -> Tuple[List[UpstreamStreamEvent], bool]:
                emitted_evs: List[UpstreamStreamEvent] = []
                if ev_type == "ping":
                    return emitted_evs, False
                if ev_type == "error":
                    err_msg = _extract_error_message_from_body(json.dumps(obj))
                    raise UpstreamRequestError(
                        "stream_failed",
                        sanitize_upstream_error(
                            err_msg,
                            secret=api_key,
                            fallback="Anthropic stream returned an error.",
                        ),
                    )
                if ev_type == "message_start":
                    msg_obj = obj.get("message") if isinstance(obj.get("message"), dict) else {}
                    usage = msg_obj.get("usage") if isinstance(msg_obj.get("usage"), dict) else {}
                    if usage:
                        emitted_evs.append(
                            UpstreamStreamEvent(
                                kind="usage",
                                input_tokens=(
                                    int(usage["input_tokens"])
                                    if usage.get("input_tokens") is not None
                                    else None
                                ),
                                output_tokens=(
                                    int(usage["output_tokens"])
                                    if usage.get("output_tokens") is not None
                                    else None
                                ),
                                cache_read_input_tokens=int(usage.get("cache_read_input_tokens") or 0),
                                cache_write_input_tokens=int(
                                    usage.get("cache_creation_input_tokens") or 0
                                ),
                            )
                        )
                elif ev_type == "content_block_start":
                    b_idx = int(obj.get("index", 0))
                    cb = (
                        obj.get("content_block")
                        if isinstance(obj.get("content_block"), dict)
                        else {}
                    )
                    cb_type = cb.get("type")
                    if cb_type == "tool_use":
                        tc_id = str(cb.get("id") or "").strip() or f"toolu_{stream_id}_{b_idx}"
                        tc_name = str(cb.get("name") or "").strip() or "tool"
                        initial_input = cb.get("input")
                        init_args = (
                            json.dumps(initial_input, ensure_ascii=False)
                            if isinstance(initial_input, dict) and len(initial_input) > 0
                            else ""
                        )
                        emitted_evs.append(
                            UpstreamStreamEvent(
                                kind="tool_start",
                                block_key=b_idx,
                                tool_id=tc_id,
                                tool_name=tc_name,
                                arguments_delta=init_args,
                            )
                        )
                    elif cb_type == "redacted_thinking":
                        emitted_evs.append(UpstreamStreamEvent(kind="redacted_reasoning"))
                elif ev_type == "content_block_delta":
                    b_idx = int(obj.get("index", 0))
                    delta = obj.get("delta") if isinstance(obj.get("delta"), dict) else {}
                    d_type = delta.get("type")
                    if d_type == "text_delta":
                        text_piece = delta.get("text")
                        if isinstance(text_piece, str) and text_piece:
                            emitted_evs.append(UpstreamStreamEvent(kind="text", text=text_piece))
                    elif d_type == "thinking_delta":
                        think_piece = delta.get("thinking")
                        if isinstance(think_piece, str) and think_piece:
                            emitted_evs.append(
                                UpstreamStreamEvent(kind="reasoning", text=think_piece)
                            )
                    elif d_type == "input_json_delta":
                        json_piece = delta.get("partial_json")
                        if isinstance(json_piece, str) and json_piece:
                            emitted_evs.append(
                                UpstreamStreamEvent(
                                    kind="tool_args",
                                    block_key=b_idx,
                                    arguments_delta=json_piece,
                                )
                            )
                elif ev_type == "content_block_stop":
                    b_idx = int(obj.get("index", 0))
                    emitted_evs.append(UpstreamStreamEvent(kind="tool_stop", block_key=b_idx))
                elif ev_type == "message_delta":
                    delta = obj.get("delta") if isinstance(obj.get("delta"), dict) else {}
                    stop_reason = delta.get("stop_reason")
                    if isinstance(stop_reason, str) and stop_reason:
                        emitted_evs.append(
                            UpstreamStreamEvent(
                                kind="stop",
                                raw_stop_reason=stop_reason,
                                finish_reason=_map_anthropic_stop_reason(stop_reason),
                            )
                        )
                    usage = obj.get("usage") if isinstance(obj.get("usage"), dict) else {}
                    if usage:
                        emitted_evs.append(
                            UpstreamStreamEvent(
                                kind="usage",
                                input_tokens=(
                                    int(usage["input_tokens"])
                                    if usage.get("input_tokens") is not None
                                    else None
                                ),
                                output_tokens=(
                                    int(usage["output_tokens"])
                                    if usage.get("output_tokens") is not None
                                    else None
                                ),
                                cache_read_input_tokens=(
                                    int(usage["cache_read_input_tokens"])
                                    if usage.get("cache_read_input_tokens") is not None
                                    else None
                                ),
                                cache_write_input_tokens=(
                                    int(usage["cache_creation_input_tokens"])
                                    if usage.get("cache_creation_input_tokens") is not None
                                    else None
                                ),
                                reasoning_tokens=(usage.get("output_tokens_details") or {}).get("thinking_tokens"),
                            )
                        )
                elif ev_type == "message_stop":
                    return emitted_evs, True
                return emitted_evs, False

            async for raw_line in resp.aiter_lines():
                if cancel_event.is_set():
                    break
                line = raw_line.rstrip("\r")
                if line == "":
                    parsed = _parse_event(current_event_name, "\n".join(data_lines))
                    current_event_name = None
                    data_lines = []
                    if parsed is None:
                        continue
                    ev_list, should_stop = _events_for_parsed(parsed[0], parsed[1])
                    for ev in ev_list:
                        yield ev
                    if should_stop:
                        break
                    continue

                if line.startswith("event:"):
                    current_event_name = line[6:].strip()
                elif line.startswith("data:"):
                    data_lines.append(line[5:].strip())

            # Flush any trailing SSE event if the stream closed at EOF without a final blank line.
            if data_lines and not cancel_event.is_set():
                parsed = _parse_event(current_event_name, "\n".join(data_lines))
                if parsed is not None:
                    ev_list, _ = _events_for_parsed(parsed[0], parsed[1])
                    for ev in ev_list:
                        yield ev

    except UpstreamRequestError:
        raise
    except httpx.TimeoutException as exc:
        print(
            f"[starcast-relay] Timeout provider={spec.upstream_provider_id} "
            f"model={spec.upstream_model_id}: {exc}",
            file=sys.stderr,
            flush=True,
        )
        raise UpstreamRequestError(
            "upstream_unavailable",
            f"{spec.upstream_label} timed out. Please retry.",
        ) from exc
    except httpx.HTTPError as exc:
        print(
            f"[starcast-relay] Transport error provider={spec.upstream_provider_id} "
            f"model={spec.upstream_model_id}: {sanitize_upstream_error(str(exc), secret=api_key)}",
            file=sys.stderr,
            flush=True,
        )
        raise UpstreamRequestError(
            "upstream_unavailable",
            f"{spec.upstream_label} network transport error. Please retry.",
        ) from exc


# ---------------------------------------------------------------------------
# Unified Dispatcher Helpers for Non-Bedrock Backends
# ---------------------------------------------------------------------------


def prepare_direct_upstream_payload(
    *,
    spec: BedrockModelSpec,
    messages: List[Dict[str, Any]],
    max_tokens: int,
    tools: Optional[List[Dict[str, Any]]] = None,
    tool_choice: Any = None,
    temperature: Optional[float] = None,
    top_p: Optional[float] = None,
    stop: Optional[List[str]] = None,
    enable_prompt_caching: bool = False,
    reasoning_effort: Optional[str] = None,
) -> Dict[str, Any]:
    """Validate URL safety and build the translated payload for direct-API backends."""
    try:
        validate_upstream_base_url(spec.upstream_base_url or "")
    except UpstreamConfigError as exc:
        raise UpstreamTranslationError(str(exc)) from exc

    if spec.backend == BACKEND_OPENAI_COMPAT:
        return translate_openai_compat_payload(
            spec=spec,
            messages=messages,
            max_tokens=max_tokens,
            tools=tools,
            tool_choice=tool_choice,
            temperature=temperature,
            top_p=top_p,
            stop=stop,
            reasoning_effort=reasoning_effort,
        )
    if spec.backend == BACKEND_OPENAI_RESPONSES:
        return translate_openai_responses_payload(
            spec=spec,
            messages=messages,
            max_tokens=max_tokens,
            tools=tools,
            tool_choice=tool_choice,
            temperature=temperature,
            top_p=top_p,
            stop=stop,
            reasoning_effort=reasoning_effort,
        )
    if spec.backend == BACKEND_ANTHROPIC:
        return translate_openai_to_anthropic_messages(
            spec=spec,
            messages=messages,
            max_tokens=max_tokens,
            tools=tools,
            tool_choice=tool_choice,
            temperature=temperature,
            top_p=top_p,
            stop=stop,
            enable_prompt_caching=enable_prompt_caching,
            reasoning_effort=reasoning_effort,
        )
    raise UpstreamTranslationError(f"Unsupported direct backend '{spec.backend}'.")


async def iter_direct_upstream_events(
    *,
    client: httpx.AsyncClient,
    spec: BedrockModelSpec,
    payload: Dict[str, Any],
    stream_id: str,
    cancel_event: threading.Event,
) -> AsyncIterator[UpstreamStreamEvent]:
    """Dispatch streaming SSE consumption to the adapter matching `spec.backend`."""
    if spec.backend == BACKEND_OPENAI_COMPAT:
        async for ev in stream_openai_compat_events(
            client=client,
            spec=spec,
            payload=payload,
            stream_id=stream_id,
            cancel_event=cancel_event,
        ):
            yield ev
        return
    if spec.backend == BACKEND_OPENAI_RESPONSES:
        async for ev in stream_openai_responses_events(
            client=client,
            spec=spec,
            payload=payload,
            stream_id=stream_id,
            cancel_event=cancel_event,
        ):
            yield ev
        return
    if spec.backend == BACKEND_ANTHROPIC:
        async for ev in stream_anthropic_messages_events(
            client=client,
            spec=spec,
            payload=payload,
            stream_id=stream_id,
            cancel_event=cancel_event,
        ):
            yield ev
        return
    raise UpstreamRequestError(
        "invalid_upstream_config",
        f"Unsupported direct backend '{spec.backend}' for model '{spec.alias}'.",
    )
