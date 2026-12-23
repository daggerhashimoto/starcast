#!/usr/bin/env python3
"""Offline unit and live-local-HTTP integration suite for Starcast Tier B pluggable direct-API
upstreams (`ml/relay_upstreams.py`, `ml/bedrock_catalog.py`, `ml/bedrock_relay_server.py`).

Exercises:
  1. SSRF URL validation (blocks cloud metadata, link-local, non-HTTP(S), embedded creds,
     query/fragment, unapproved local/HTTP endpoints) and secret scrubbing.
  2. Direct-API env-key auto-discovery (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `XAI_API_KEY`,
     `DEEPSEEK_API_KEY`, `GEMINI_API_KEY`), hybrid mode with Bedrock (30 collision-free models),
     custom OpenAI-compatible self-hosted endpoints, and JSON raw-`api_key` rejection.
  3. Payload translation parity: OpenAI GPT-6 `max_completion_tokens` + sampling omission,
     DeepSeek `developer` -> `system`, Anthropic `2026-10-21` sampling omission + `cache_control`
     + turn merging + `2023-06-01` fallback.
  4. Real local HTTP/SSE integration tests through `bedrock_relay_server.app` with `MPP_MOCK_MODE=0`
     (zero AWS credentials / zero boto3 client initialized):
       - OpenAI-compat (`deepseek-flash`): reasoning_content, content, cached tokens, strict Ed25519 voucher.
       - OpenAI-compat multi-tool + zero-arg tool calling and `STARCAST_RESP_V2` canonical hash parity.
       - Anthropic (`claude-sonnet-5.5`): `anthropic-version: 2026-10-21`, `Authorization: Bearer`,
         `thinking_delta`, `text_delta`, `tool_use` + zero-arg `content_block_stop`, prompt cache metrics.
       - Mixed-lab multi-turn streaming (OpenAI -> Anthropic -> DeepSeek) on ONE Unified Vault lease,
         verified with `STARCAST_VLT_VC1` vouchers and `STARCAST_VLT_RL1` lease release.
       - HTTP 401 API-key redaction, HTTP 429 rate-limit mapping, HTTP 302 SSRF redirect refusal,
         mid-stream `/stop` cancellation, and public-endpoint secret/URL non-leakage.
  5. USDC settlement for direct-API models: per-model prices (minimum 1 unit), the token named in
     `/api/mpp/info` and in 402 challenges, and refusal of channels and vaults in another token.
"""

from __future__ import annotations

import contextlib
import json
import os
import pathlib
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, Iterator, List, Optional, Tuple
from unittest.mock import patch

ML_DIR = pathlib.Path(__file__).resolve().parent
if str(ML_DIR) not in sys.path:
    sys.path.insert(0, str(ML_DIR))

from fastapi.testclient import TestClient

import bedrock_catalog as cat
import bedrock_relay_server as brs
import mpp_wire as wire
import relay_upstreams as up
import test_vault_coordinator as tvc
import tier_b_relay_server
from test_bedrock_relay_server import (
    ed25519_keypair_from_seed,
    parse_sse_events,
    sign_mpp_voucher,
)


# ---------------------------------------------------------------------------
# Local Stub Upstream HTTP Server (OpenAI-compat + Anthropic SSE + Error Routes)
# ---------------------------------------------------------------------------


class _UpstreamRecorder:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.requests: List[Dict[str, Any]] = []
        self.slow_release = threading.Event()
        self.slow_aborted = threading.Event()

    def record(self, path: str, headers: Dict[str, str], body: Dict[str, Any]) -> None:
        with self.lock:
            self.requests.append({"path": path, "headers": dict(headers), "body": body})

    def last(self) -> Dict[str, Any]:
        with self.lock:
            assert self.requests, "No upstream requests recorded"
            return self.requests[-1]


def _start_stub_upstream_server() -> Tuple[ThreadingHTTPServer, str, _UpstreamRecorder]:
    recorder = _UpstreamRecorder()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _read_json(self) -> Dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                return json.loads(raw.decode("utf-8"))
            except Exception:
                return {}

        def _send_json_error(self, status: int, body: Dict[str, Any]) -> None:
            raw = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)

        def _begin_sse(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()

        def _write_sse(self, text: str) -> None:
            self.wfile.write(text.encode("utf-8"))
            self.wfile.flush()

        def do_POST(self) -> None:  # noqa: N802
            body = self._read_json()
            headers_lower = {k.lower(): v for k, v in self.headers.items()}
            recorder.record(self.path, headers_lower, body)

            # Explicit error/redirect simulation routes
            if self.path.startswith("/err401/"):
                auth_val = headers_lower.get("authorization", "")
                self._send_json_error(
                    401,
                    {"error": {"message": f"Invalid key provided: {auth_val}", "type": "auth_error"}},
                )
                return

            if self.path.startswith("/err429/"):
                self._send_json_error(
                    429,
                    {"error": {"message": "Rate limit exceeded for org", "type": "rate_limit_error"}},
                )
                return

            if self.path.startswith("/err302/"):
                self.send_response(302)
                self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()
                return

            if self.path.startswith("/slow/"):
                self._begin_sse()
                try:
                    for i in range(40):
                        chunk = {
                            "id": "chatcmpl-slow",
                            "choices": [{"index": 0, "delta": {"content": f" tok{i}"}, "finish_reason": None}],
                        }
                        self._write_sse(f"data: {json.dumps(chunk)}\n\n")
                        time.sleep(0.03)
                    self._write_sse("data: [DONE]\n\n")
                except (BrokenPipeError, ConnectionResetError, OSError):
                    recorder.slow_aborted.set()
                return

            if self.path == "/v1/chat/completions":
                model = str(body.get("model") or "")
                tools = body.get("tools") or []
                self._begin_sse()

                if tools:
                    # Stream two tool calls: one with chunked args, one zero-argument tool call.
                    chunks = [
                        {
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {
                                        "tool_calls": [
                                            {
                                                "index": 0,
                                                "id": "call_weather_1",
                                                "type": "function",
                                                "function": {"name": "get_weather", "arguments": ""},
                                            }
                                        ]
                                    },
                                    "finish_reason": None,
                                }
                            ]
                        },
                        {
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {
                                        "tool_calls": [
                                            {"index": 0, "function": {"arguments": '{"city":'}}
                                        ]
                                    },
                                    "finish_reason": None,
                                }
                            ]
                        },
                        {
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {
                                        "tool_calls": [
                                            {"index": 0, "function": {"arguments": '"Istanbul"}'}}
                                        ]
                                    },
                                    "finish_reason": None,
                                }
                            ]
                        },
                        {
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {
                                        "tool_calls": [
                                            {
                                                "index": 1,
                                                "id": "call_time_2",
                                                "type": "function",
                                                "function": {"name": "get_time", "arguments": ""},
                                            }
                                        ]
                                    },
                                    "finish_reason": None,
                                }
                            ]
                        },
                        {
                            "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                            "usage": {
                                "prompt_tokens": 35,
                                "completion_tokens": 5,
                                "total_tokens": 40,
                                "prompt_tokens_details": {"cached_tokens": 12},
                            },
                        },
                    ]
                    for ch in chunks:
                        self._write_sse(f"data: {json.dumps(ch)}\n\n")
                    self._write_sse("data: [DONE]\n\n")
                    return

                if model == "deepseek-flash":
                    chunks = [
                        {"choices": [{"index": 0, "delta": {"reasoning_content": "Thinking "}, "finish_reason": None}]},
                        {"choices": [{"index": 0, "delta": {"reasoning_content": "carefully."}, "finish_reason": None}]},
                        {"choices": [{"index": 0, "delta": {"content": "DeepSeek"}, "finish_reason": None}]},
                        {"choices": [{"index": 0, "delta": {"content": " answer!"}, "finish_reason": None}]},
                        {
                            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                            "usage": {
                                "prompt_tokens": 42,
                                "completion_tokens": 4,
                                "total_tokens": 46,
                                "prompt_cache_hit_tokens": 20,
                            },
                        },
                    ]
                    for ch in chunks:
                        self._write_sse(f"data: {json.dumps(ch)}\n\n")
                    self._write_sse("data: [DONE]\n\n")
                    return

                # Default OpenAI-compat response (e.g. gpt-6.2-sol)
                chunks = [
                    {"choices": [{"index": 0, "delta": {"content": f"[{model}]"}, "finish_reason": None}]},
                    {"choices": [{"index": 0, "delta": {"content": " Hello"}, "finish_reason": None}]},
                    {"choices": [{"index": 0, "delta": {"content": " frontier"}, "finish_reason": None}]},
                    {"choices": [{"index": 0, "delta": {"content": " world."}, "finish_reason": None}]},
                    {
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                        "usage": {
                            "prompt_tokens": 18,
                            "completion_tokens": 4,
                            "total_tokens": 22,
                            "prompt_tokens_details": {"cached_tokens": 8},
                        },
                    },
                ]
                for ch in chunks:
                    self._write_sse(f"data: {json.dumps(ch)}\n\n")
                self._write_sse("data: [DONE]\n\n")
                return

            if self.path == "/v1/responses":
                model = str(body.get("model") or "")
                tools = body.get("tools") or []
                self._begin_sse()
                if tools:
                    evs = [
                        (
                            "response.output_item.added",
                            {
                                "type": "response.output_item.added",
                                "output_index": 0,
                                "item": {
                                    "type": "function_call",
                                    "id": "fc_weather_1",
                                    "call_id": "call_weather_1",
                                    "name": "get_weather",
                                    "arguments": "",
                                },
                            },
                        ),
                        (
                            "response.function_call_arguments.delta",
                            {
                                "type": "response.function_call_arguments.delta",
                                "item_id": "fc_weather_1",
                                "output_index": 0,
                                "delta": '{"city":',
                            },
                        ),
                        (
                            "response.function_call_arguments.delta",
                            {
                                "type": "response.function_call_arguments.delta",
                                "item_id": "fc_weather_1",
                                "output_index": 0,
                                "delta": '"Istanbul"}',
                            },
                        ),
                        (
                            "response.function_call_arguments.done",
                            {
                                "type": "response.function_call_arguments.done",
                                "item_id": "fc_weather_1",
                                "output_index": 0,
                                "arguments": '{"city":"Istanbul"}',
                            },
                        ),
                        (
                            "response.output_item.added",
                            {
                                "type": "response.output_item.added",
                                "output_index": 1,
                                "item": {
                                    "type": "function_call",
                                    "id": "fc_time_2",
                                    "call_id": "call_time_2",
                                    "name": "get_time",
                                    "arguments": "",
                                },
                            },
                        ),
                        (
                            "response.output_item.done",
                            {
                                "type": "response.output_item.done",
                                "output_index": 1,
                                "item": {
                                    "type": "function_call",
                                    "id": "fc_time_2",
                                    "call_id": "call_time_2",
                                    "name": "get_time",
                                    "arguments": "",
                                },
                            },
                        ),
                        (
                            "response.completed",
                            {
                                "type": "response.completed",
                                "response": {
                                    "status": "completed",
                                    "output": [
                                        {"type": "function_call", "id": "fc_weather_1"},
                                        {"type": "function_call", "id": "fc_time_2"},
                                    ],
                                    "usage": {
                                        "input_tokens": 35,
                                        "output_tokens": 5,
                                        "total_tokens": 40,
                                        "input_tokens_details": {"cached_tokens": 12},
                                    },
                                },
                            },
                        ),
                    ]
                else:
                    evs = [
                        (
                            "response.reasoning_summary_text.delta",
                            {
                                "type": "response.reasoning_summary_text.delta",
                                "delta": "Checking greeting.",
                            },
                        ),
                        (
                            "response.output_text.delta",
                            {"type": "response.output_text.delta", "delta": f"[{model}]"},
                        ),
                        (
                            "response.output_text.delta",
                            {"type": "response.output_text.delta", "delta": " Hello"},
                        ),
                        (
                            "response.output_text.delta",
                            {"type": "response.output_text.delta", "delta": " frontier"},
                        ),
                        (
                            "response.output_text.delta",
                            {"type": "response.output_text.delta", "delta": " world."},
                        ),
                        (
                            "response.completed",
                            {
                                "type": "response.completed",
                                "response": {
                                    "status": "completed",
                                    "output": [{"type": "message"}],
                                    "usage": {
                                        "input_tokens": 18,
                                        "output_tokens": 5,
                                        "total_tokens": 23,
                                        "input_tokens_details": {"cached_tokens": 8},
                                    },
                                },
                            },
                        ),
                    ]
                for ev_name, payload in evs:
                    self._write_sse(f"event: {ev_name}\ndata: {json.dumps(payload)}\n\n")
                return

            if self.path == "/v1/messages":
                tools = body.get("tools") or []
                self._begin_sse()
                events: List[Tuple[str, Dict[str, Any]]] = [
                    (
                        "message_start",
                        {
                            "type": "message_start",
                            "message": {
                                "id": "msg_test_1",
                                "role": "assistant",
                                "usage": {
                                    "input_tokens": 60,
                                    "cache_read_input_tokens": 25,
                                    "cache_creation_input_tokens": 10,
                                },
                            },
                        },
                    ),
                    (
                        "content_block_start",
                        {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}},
                    ),
                    (
                        "content_block_delta",
                        {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "Plan step 1."}},
                    ),
                    (
                        "content_block_delta",
                        {"type": "content_block_delta", "index": 0, "delta": {"type": "signature_delta", "signature": "sig_ignored"}},
                    ),
                    ("content_block_stop", {"type": "content_block_stop", "index": 0}),
                    (
                        "content_block_start",
                        {"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}},
                    ),
                    (
                        "content_block_delta",
                        {"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": "Claude "}},
                    ),
                    (
                        "content_block_delta",
                        {"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": "direct!"}},
                    ),
                    ("content_block_stop", {"type": "content_block_stop", "index": 1}),
                ]
                if tools:
                    events.extend(
                        [
                            (
                                "content_block_start",
                                {
                                    "type": "content_block_start",
                                    "index": 2,
                                    "content_block": {
                                        "type": "tool_use",
                                        "id": "toolu_calc_1",
                                        "name": "calc",
                                        "input": {},
                                    },
                                },
                            ),
                            (
                                "content_block_delta",
                                {
                                    "type": "content_block_delta",
                                    "index": 2,
                                    "delta": {"type": "input_json_delta", "partial_json": '{"x": 7}'},
                                },
                            ),
                            ("content_block_stop", {"type": "content_block_stop", "index": 2}),
                            (
                                "content_block_start",
                                {
                                    "type": "content_block_start",
                                    "index": 3,
                                    "content_block": {
                                        "type": "tool_use",
                                        "id": "toolu_ping_2",
                                        "name": "ping",
                                        "input": {},
                                    },
                                },
                            ),
                            ("content_block_stop", {"type": "content_block_stop", "index": 3}),
                            (
                                "message_delta",
                                {
                                    "type": "message_delta",
                                    "delta": {"stop_reason": "tool_use"},
                                    "usage": {"output_tokens": 7, "output_tokens_details": {"thinking_tokens": 4}},
                                },
                            ),
                        ]
                    )
                else:
                    events.append(
                        (
                            "message_delta",
                            {
                                "type": "message_delta",
                                "delta": {"stop_reason": "end_turn"},
                                "usage": {"output_tokens": 3},
                            },
                        )
                    )
                events.append(("message_stop", {"type": "message_stop"}))

                for ev_name, payload in events:
                    self._write_sse(f"event: {ev_name}\ndata: {json.dumps(payload)}\n\n")
                return

            self._send_json_error(404, {"error": {"message": f"Unknown route {self.path}"}})

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}", recorder


# ---------------------------------------------------------------------------
# Unit Tests: SSRF Validation, Secret Scrubbing, Catalog Auto-Discovery, Payloads
# ---------------------------------------------------------------------------


def test_ssrf_url_validation_and_secret_scrubbing() -> None:
    # Cloud metadata endpoints MUST ALWAYS be blocked, even when allow_local=True.
    always_blocked = [
        "http://169.254.169.254/latest/meta-data",
        "http://[::ffff:169.254.169.254]/latest",
        "https://metadata.google.internal/computeMetadata/v1",
        "http://[fd00:ec2::254]/v1",
        "file:///etc/passwd",
        "ftp://api.openai.com/v1",
        "https://user:pass@api.openai.com/v1",
        "https://api.openai.com/v1?key=secret",
        "https://api.openai.com/v1#frag",
        "",
    ]
    for bad in always_blocked:
        try:
            up.validate_upstream_base_url(bad, allow_local=True, allow_insecure_http=True)
        except up.UpstreamConfigError:
            pass
        else:
            raise AssertionError(f"Expected UpstreamConfigError for {bad!r}")

    # Localhost blocked by default, allowed with explicit allow_local=True.
    for local_url in ("http://127.0.0.1:8000/v1", "http://localhost:8000/v1", "http://10.0.0.5:8000/v1"):
        try:
            up.validate_upstream_base_url(local_url, allow_local=False)
        except up.UpstreamConfigError:
            pass
        else:
            raise AssertionError(f"Expected local URL blocked by default: {local_url}")
        assert up.validate_upstream_base_url(local_url, allow_local=True) == local_url

    # Non-local plain HTTP blocked unless allow_insecure_http=True.
    try:
        up.validate_upstream_base_url("http://api.openai.com/v1", allow_local=False, allow_insecure_http=False)
    except up.UpstreamConfigError:
        pass
    else:
        raise AssertionError("Non-local http:// should be rejected by default")

    # Standard HTTPS lab endpoints pass cleanly.
    assert up.validate_upstream_base_url("https://api.openai.com/v1/", allow_local=False) == "https://api.openai.com/v1"
    assert up.validate_upstream_base_url("https://api.anthropic.com/v1", allow_local=False) == "https://api.anthropic.com/v1"

    # Secret scrubbing strips explicit secret + standard API-key patterns.
    secret = "sk-proj-supersecret1234567890"
    scrubbed = up.sanitize_upstream_error(
        f"Auth failed for Bearer {secret} and AIzaSyDTestSecretKey1234567890",
        secret=secret,
    )
    assert secret not in scrubbed
    assert "AIzaSyD" not in scrubbed
    assert "[REDACTED]" in scrubbed


def test_catalog_auto_discovery_hybrid_custom_and_json_security() -> None:
    clean_env = {
        "STARCAST_BEDROCK_REGION": "eu-north-1",
    }
    # 1. No direct keys -> exact 17 Bedrock models (backward compatible).
    with patch.dict(os.environ, clean_env, clear=True):
        c_bedrock = cat.load_catalog_from_env()
        assert len(c_bedrock.models) == 17
        assert c_bedrock.backends == ("bedrock",)
        assert c_bedrock.default_spec.alias == "gpt-oss-120b"
        assert c_bedrock.has_bedrock_models and not c_bedrock.has_direct_models

    # 2. All 5 direct lab keys -> 13 direct-API models, Bedrock skipped automatically!
    direct_env = {
        **clean_env,
        "OPENAI_API_KEY": "sk-test-openai",
        "ANTHROPIC_API_KEY": "sk-ant-test-anthropic",
        "XAI_API_KEY": "xai-test-key",
        "DEEPSEEK_API_KEY": "sk-test-deepseek",
        "GEMINI_API_KEY": "AIzaTestGeminiKey123456789",
    }
    with patch.dict(os.environ, direct_env, clear=True):
        c_direct = cat.load_catalog_from_env()
        assert len(c_direct.models) == 13
        assert not c_direct.has_bedrock_models
        assert c_direct.has_direct_models
        assert c_direct.default_spec.alias == "gpt-6.2-sol"
        assert c_direct.resolve("claude-opus-5.5").upstream_model_id == "claude-opus-5-5"
        assert c_direct.resolve("claude-opus-5-5").alias == "claude-opus-5.5"
        assert c_direct.resolve("gpt-6.3-astra").uses_max_completion_tokens is True
        assert c_direct.resolve("grok-4.7").upstream_provider_id == "xai"
        assert c_direct.resolve("deepseek-flash").upstream_provider_id == "deepseek"
        assert c_direct.resolve("gemini-4-carbon").upstream_provider_id == "gemini"
        pub = c_direct.list_public_models(None)
        for item in pub:
            assert "api_key" not in item
            assert "api_key_env" not in item
            assert "upstream_base_url" not in item
            assert item["region"] == "direct"

    # 3. Hybrid mode (`STARCAST_BEDROCK_ENABLED=1`) -> all 30 models with zero alias/ID collisions!
    with patch.dict(os.environ, {**direct_env, "STARCAST_BEDROCK_ENABLED": "1"}, clear=True):
        c_hybrid = cat.load_catalog_from_env()
        assert len(c_hybrid.models) == 30
        assert c_hybrid.has_bedrock_models and c_hybrid.has_direct_models
        assert set(c_hybrid.backends) == {"openai_responses", "openai_compat", "anthropic", "bedrock"}

    # 4. `STARCAST_DIRECT_PROVIDERS=none` suppresses ambient shell keys.
    with patch.dict(os.environ, {**direct_env, "STARCAST_DIRECT_PROVIDERS": "none"}, clear=True):
        c_suppressed = cat.load_catalog_from_env()
        assert len(c_suppressed.models) == 17
        assert c_suppressed.backends == ("bedrock",)

    # 5. Custom self-hosted OpenAI-compatible server via env vars.
    custom_env = {
        **clean_env,
        "STARCAST_CUSTOM_OPENAI_BASE_URL": "https://gpu.example.com/v1",
        "STARCAST_CUSTOM_OPENAI_MODELS": "my-qwen=Qwen/Qwen3-Coder-Next,llama-4",
        "STARCAST_CUSTOM_OPENAI_PROVIDER": "SelfHosted",
        "STARCAST_CUSTOM_OPENAI_INPUT_USD": "0.10",
        "STARCAST_CUSTOM_OPENAI_OUTPUT_USD": "0.40",
    }
    with patch.dict(os.environ, custom_env, clear=True):
        c_custom = cat.load_catalog_from_env()
        assert len(c_custom.models) == 2
        spec_q = c_custom.resolve("my-qwen")
        assert spec_q.upstream_model_id == "Qwen/Qwen3-Coder-Next"
        assert spec_q.api_key_env is None
        assert spec_q.provider == "SelfHosted"

    # 6. JSON catalog file MUST reject raw `"api_key"` fields.
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
        json.dump(
            [
                {
                    "alias": "bad-model",
                    "upstream_model_id": "gpt-6.2-sol",
                    "backend": "openai_compat",
                    "upstream_base_url": "https://api.openai.com/v1",
                    "api_key": "sk-raw-secret-should-fail",
                }
            ],
            tf,
        )
        bad_path = tf.name
    try:
        with patch.dict(os.environ, {"STARCAST_RELAY_MODELS_FILE": bad_path}, clear=True):
            try:
                cat.load_catalog_from_env()
            except ValueError as exc:
                assert "api_key_env" in str(exc)
            else:
                raise AssertionError("Expected ValueError rejecting raw api_key in JSON")
    finally:
        os.unlink(bad_path)


def test_payload_translations() -> None:
    # OpenAI GPT-6 (`/v1/responses`): uses input, max_output_tokens, store=False, strict=False tools, omits sampling.
    gpt_spec = cat.DIRECT_PROVIDER_CATALOGS["openai"][1]  # gpt-6.3-astra
    assert gpt_spec.backend == cat.BACKEND_OPENAI_RESPONSES
    gpt_resp_payload = up.translate_openai_responses_payload(
        spec=gpt_spec,
        messages=[
            {"role": "developer", "content": "Be concise."},
            {"role": "user", "content": "Call weather."},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "get_weather", "arguments": '{"city":"Istanbul"}'},
                    }
                ],
            },
            {"role": "tool", "tool_call_id": "call_1", "content": "14C"},
        ],
        max_tokens=256,
        tools=[
            {
                "type": "function",
                "function": {
                    "name": "get_weather",
                    "description": "Weather lookup",
                    "parameters": {"type": "object", "properties": {"city": {"type": "string"}}},
                },
            }
        ],
        tool_choice={"type": "function", "function": {"name": "get_weather"}},
        temperature=0.7,
        top_p=0.9,
        reasoning_effort="max",
    )
    assert gpt_resp_payload["max_output_tokens"] == 256
    assert gpt_resp_payload["store"] is False
    assert gpt_resp_payload["reasoning"] == {"summary": "auto", "effort": "xhigh"}
    # The system prompt leads `input`: OpenAI never caches the top-level `instructions` field.
    assert "instructions" not in gpt_resp_payload
    assert gpt_resp_payload["input"][:2] == [
        {"role": "developer", "content": "Be concise."},
        {"role": "user", "content": "Call weather."},
    ]
    try:
        up.translate_openai_responses_payload(
            spec=gpt_spec, messages=[{"role": "system", "content": "Only a system prompt."}], max_tokens=16
        )
    except up.UpstreamTranslationError as exc:
        assert "non-system message" in str(exc)
    else:
        raise AssertionError("Expected a request with only a system prompt to be refused")
    assert "temperature" not in gpt_resp_payload
    assert "top_p" not in gpt_resp_payload
    assert gpt_resp_payload["tools"][0] == {
        "type": "function",
        "name": "get_weather",
        "description": "Weather lookup",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}},
        "strict": False,
    }
    assert gpt_resp_payload["tool_choice"] == {"type": "function", "name": "get_weather"}
    assert [it.get("type") or it.get("role") for it in gpt_resp_payload["input"]] == [
        "developer",
        "user",
        "function_call",
        "function_call_output",
    ]

    # OpenAI-compat with uses_max_completion_tokens=True: uses max_completion_tokens, omits temp/top_p.
    gpt_compat_payload = up.translate_openai_compat_payload(
        spec=gpt_spec,
        messages=[
            {"role": "developer", "content": "Be concise."},
            {"role": "user", "content": "Hi"},
        ],
        max_tokens=256,
        temperature=0.7,
        top_p=0.9,
        stop="STOP",
    )
    assert gpt_compat_payload["max_completion_tokens"] == 256
    assert "max_tokens" not in gpt_compat_payload
    assert "temperature" not in gpt_compat_payload
    assert "top_p" not in gpt_compat_payload
    assert gpt_compat_payload["messages"][0]["role"] == "developer"
    assert gpt_compat_payload["stream_options"] == {"include_usage": True}
    assert gpt_compat_payload["stop"] == ["STOP"]

    # DeepSeek: maps developer -> system, sends max_tokens + temperature/top_p.
    ds_spec = cat.DIRECT_PROVIDER_CATALOGS["deepseek"][0]  # deepseek-flash
    ds_payload = up.translate_openai_compat_payload(
        spec=ds_spec,
        messages=[
            {"role": "developer", "content": "Sys."},
            {"role": "user", "content": "Hi"},
        ],
        max_tokens=128,
        temperature=0.3,
        top_p=0.95,
        reasoning_effort="low",
    )
    assert ds_payload["max_tokens"] == 128
    assert ds_payload["reasoning_effort"] == "low"
    assert ds_payload["messages"][0]["role"] == "system"
    assert ds_payload["temperature"] == 0.3
    assert ds_payload["top_p"] == 0.95

    # Anthropic 2026-10-21: merges consecutive user/tool turns, caches large system prompt, omits temp/top_p.
    claude_spec = cat.DIRECT_PROVIDER_CATALOGS["anthropic"][0]  # claude-sonnet-5.5
    long_sys = "You are a helpful coding assistant. " * 200  # > 4096 chars
    anth_payload = up.translate_openai_to_anthropic_messages(
        spec=claude_spec,
        messages=[
            {"role": "system", "content": long_sys},
            {"role": "user", "content": "Call a tool"},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "calc", "arguments": '{"x": 2}'},
                    }
                ],
            },
            {"role": "tool", "tool_call_id": "call_1", "content": "4"},
            {"role": "user", "content": "Now explain."},
        ],
        max_tokens=512,
        tools=[
            {
                "type": "function",
                "function": {
                    "name": "calc",
                    "description": "Compute",
                    "parameters": {"type": "object", "properties": {"x": {"type": "number"}}},
                },
            }
        ],
        tool_choice={"type": "function", "function": {"name": "calc"}},
        temperature=0.5,
        top_p=0.8,
        stop=["END"],
        enable_prompt_caching=True,
        anthropic_version="2026-10-21",
        reasoning_effort="high",
    )
    assert anth_payload["model"] == "claude-sonnet-5-5"
    assert anth_payload["thinking"] == {"type": "adaptive"}
    assert anth_payload["output_config"] == {"effort": "high"}
    assert "temperature" not in anth_payload
    assert "top_p" not in anth_payload
    assert anth_payload["system"][-1]["cache_control"] == {"type": "ephemeral"}
    assert anth_payload["tool_choice"] == {"type": "tool", "name": "calc"}
    assert anth_payload["stop_sequences"] == ["END"]
    # Tool result + following user message must be merged into one user turn (alternating roles).
    assert [m["role"] for m in anth_payload["messages"]] == ["user", "assistant", "user"]
    assert anth_payload["messages"][2]["content"][0]["type"] == "tool_result"
    assert anth_payload["messages"][2]["content"][1]["type"] == "text"

    # Legacy Anthropic 2023-06-01 with supports_custom_sampling=True preserves temperature.
    legacy_spec = cat.BedrockModelSpec(
        alias="claude-legacy",
        bedrock_model_id="claude-3-5-sonnet",
        provider="Anthropic",
        access_type="direct_api",
        max_context_tokens=200_000,
        max_output_tokens=8_192,
        supports_custom_sampling=True,
        supports_both_temp_and_top_p=False,
        backend=cat.BACKEND_ANTHROPIC,
        upstream_provider_id="anthropic",
        upstream_base_url="https://api.anthropic.com/v1",
        api_key_env="ANTHROPIC_API_KEY",
    )
    legacy_payload = up.translate_openai_to_anthropic_messages(
        spec=legacy_spec,
        messages=[{"role": "user", "content": "Hi"}],
        max_tokens=100,
        temperature=0.4,
        top_p=0.9,
        anthropic_version="2023-06-01",
    )
    assert legacy_payload["temperature"] == 0.4
    assert "top_p" not in legacy_payload


# ---------------------------------------------------------------------------
# Live Local HTTP / SSE Integration Tests (`MPP_MOCK_MODE=0`, Zero AWS Creds)
# ---------------------------------------------------------------------------


def _run_paid_channel_turn(
    client: TestClient,
    *,
    seed32: bytes,
    pk: bytes,
    channel_id: int,
    price: int,
    deposit: int,
    model: str,
    messages: List[Dict[str, Any]],
    tools: Optional[List[Dict[str, Any]]] = None,
    prior_seq: int = 0,
    max_new_tokens: int = 64,
    extra_body: Optional[Dict[str, Any]] = None,
) -> Tuple[List[Tuple[str, Dict[str, Any]]], int]:
    vseq = prior_seq

    def on_event(ev: str, data: Dict[str, Any]) -> None:
        nonlocal vseq
        if ev == "token" and data.get("needs_voucher"):
            vseq += 1
            ct = int(data["cumulative_tokens"])
            ca = int(data["cumulative_amount_stroops"])
            sig = sign_mpp_voucher(seed32, channel_id, vseq, ct, ca, "00" * 32, "00" * 32)
            r = client.post(
                "/api/mpp/voucher",
                json={
                    "stream_id": data["stream_id"],
                    "channel_id": channel_id,
                    "voucher_seq": vseq,
                    "cumulative_tokens": ct,
                    "cumulative_amount_stroops": ca,
                    "trace_root_hex": "00" * 32,
                    "response_hash_hex": "00" * 32,
                    "client_sig_hex": sig.hex(),
                },
            )
            assert r.status_code == 200, f"voucher failed: {r.status_code} {r.text}"

    req_body: Dict[str, Any] = {
        "model": model,
        "messages": messages,
        "max_new_tokens": max_new_tokens,
        "channel_id": channel_id,
        "client_ed25519_pk_hex": pk.hex(),
        "price_per_token_stroops": price,
        "deposit_stroops": deposit,
        "voucher_cadence_tokens": 2,
        "strict_vouchers": True,
    }
    if tools is not None:
        req_body["tools"] = tools
    if extra_body:
        req_body.update(extra_body)

    with client.stream("POST", "/api/mpp/stream", json=req_body) as resp:
        assert resp.status_code == 200, f"stream failed: {resp.status_code} {resp.read()}"
        events = parse_sse_events(resp, on_event=on_event)

    receipts = [d for e, d in events if e == "receipt"]
    if receipts:
        rec = receipts[0]
        vseq += 1
        ct = int(rec["channel_cumulative_tokens"])
        ca = int(rec["channel_cumulative_amount_stroops"])
        sig = sign_mpp_voucher(seed32, channel_id, vseq, ct, ca, rec["trace_root"], rec["response_hash"])
        r = client.post(
            "/api/mpp/voucher",
            json={
                "stream_id": rec["stream_id"],
                "channel_id": channel_id,
                "voucher_seq": vseq,
                "cumulative_tokens": ct,
                "cumulative_amount_stroops": ca,
                "trace_root_hex": rec["trace_root"],
                "response_hash_hex": rec["response_hash"],
                "client_sig_hex": sig.hex(),
            },
        )
        assert r.status_code == 200, f"final voucher failed: {r.status_code} {r.text}"
        assert r.json()["is_final_settlement_voucher"] is True

    return events, vseq


def test_live_local_direct_api_streaming_and_vault_e2e() -> None:
    server, base_url, recorder = _start_stub_upstream_server()
    secret_openai = "sk-test-openai-live-secret-99999"
    secret_anthropic = "sk-ant-test-live-secret-88888"
    secret_deepseek = "sk-test-deepseek-live-secret-77777"

    env = {
        "MPP_MOCK_MODE": "0",
        "MPP_VERIFY_ONCHAIN": "0",
        "MPP_PRICE_PER_TOKEN_STROOPS": "100",
        "STARCAST_ALLOW_LOCAL_UPSTREAMS": "1",
        "STARCAST_DIRECT_PROVIDERS": "all",
        "STARCAST_BEDROCK_ENABLED": "0",
        "STARCAST_BEDROCK_PROMPT_CACHING": "1",
        "OPENAI_API_KEY": secret_openai,
        "OPENAI_BASE_URL": f"{base_url}/v1",
        "ANTHROPIC_API_KEY": secret_anthropic,
        "ANTHROPIC_BASE_URL": f"{base_url}/v1",
        "DEEPSEEK_API_KEY": secret_deepseek,
        "DEEPSEEK_BASE_URL": f"{base_url}/v1",
    }

    try:
        brs.MPP_CHANNELS.clear()
        brs.MPP_STREAMS.clear()
        with patch.dict(os.environ, env, clear=False):
            with TestClient(brs.app) as client:
                # Verify zero boto3 client was created in pure direct-API mode!
                assert brs.runtime.bedrock_client is None
                assert not brs.runtime.catalog.has_bedrock_models

                # 1. Verify public endpoints expose backends/providers and NEVER leak secrets or private base URLs.
                health = client.get("/api/opml/health").json()
                info = client.get("/api/mpp/info").json()
                v1_models = client.get("/v1/models").json()
                challenge_402 = client.post(
                    "/api/mpp/stream",
                    json={"model": "claude-sonnet-5.5", "messages": [{"role": "user", "content": "hi"}]},
                )
                assert challenge_402.status_code == 402
                combined_public = json.dumps([health, info, v1_models, challenge_402.json()])
                for secret_val in (secret_openai, secret_anthropic, secret_deepseek, base_url):
                    assert secret_val not in combined_public, f"Leaked {secret_val!r} in public payload!"
                assert health["device"] == "direct-api"
                assert info["backends"] == ["openai_responses", "anthropic", "openai_compat"]
                assert info["upstream_providers"] == ["openai", "anthropic", "deepseek"]
                assert challenge_402.json()["mpp_challenge"]["backend"] == "anthropic"

                seed32, pk = ed25519_keypair_from_seed(bytes([0x41]) * 32)
                channel_id = 7001

                # 2. DeepSeek reasoning + content + prompt cache + strict Ed25519 voucher.
                events_ds, vseq = _run_paid_channel_turn(
                    client,
                    seed32=seed32,
                    pk=pk,
                    channel_id=channel_id,
                    price=100,
                    deposit=50_000,
                    model="deepseek-flash",
                    messages=[{"role": "user", "content": "Think and answer"}],
                )
                rec_ds = [d for e, d in events_ds if e == "receipt"][0]
                assert rec_ds["backend"] == "openai_compat"
                assert rec_ds["upstream_provider_id"] == "deepseek"
                assert rec_ds["think_text"] == "Thinking carefully."
                assert rec_ds["answer_text"] == "DeepSeek answer!"
                assert rec_ds["full_text"] == "Thinking carefully.DeepSeek answer!"
                assert rec_ds["bedrock_usage"]["cache_read_input_tokens"] == 20
                assert rec_ds["bedrock_usage"]["reasoning_chunks"] == 2
                assert rec_ds["response_hash"] == wire.compute_canonical_response_hash(rec_ds["full_text"], None)
                last_ds_req = recorder.last()
                assert last_ds_req["headers"]["authorization"] == f"Bearer {secret_deepseek}"
                assert last_ds_req["headers"]["user-agent"] == up.RELAY_USER_AGENT

                # 3. OpenAI-compat multi-tool + zero-arg tool call parity (`STARCAST_RESP_V2`).
                tool_defs = [
                    {
                        "type": "function",
                        "function": {
                            "name": "get_weather",
                            "parameters": {"type": "object", "properties": {"city": {"type": "string"}}},
                        },
                    },
                    {
                        "type": "function",
                        "function": {"name": "get_time", "parameters": {"type": "object", "properties": {}}},
                    },
                ]
                events_oai_tools, vseq = _run_paid_channel_turn(
                    client,
                    seed32=seed32,
                    pk=pk,
                    channel_id=channel_id,
                    price=100,
                    deposit=50_000,
                    model="gpt-6.2-sol",
                    messages=[{"role": "user", "content": "Weather and time?"}],
                    tools=tool_defs,
                    prior_seq=vseq,
                )
                rec_oai = [d for e, d in events_oai_tools if e == "receipt"][0]
                assert rec_oai["finish_reason"] == "tool_calls"
                tcs = rec_oai["tool_calls"]
                assert len(tcs) == 2
                assert tcs[0]["function"] == {"name": "get_weather", "arguments": '{"city":"Istanbul"}'}
                assert tcs[1]["function"] == {"name": "get_time", "arguments": "{}"}
                assert rec_oai["response_hash"] == wire.compute_canonical_response_hash(rec_oai["full_text"], tcs)
                last_oai_req = recorder.last()
                assert last_oai_req["path"] == "/v1/responses"
                assert last_oai_req["body"]["store"] is False
                assert "max_output_tokens" in last_oai_req["body"]
                assert last_oai_req["body"]["tools"][0]["strict"] is False
                assert "temperature" not in last_oai_req["body"]

                # 4. Anthropic Messages API: 2026-10-21 Bearer auth, thinking + text + tool_use + zero-arg tool!
                events_anth, vseq = _run_paid_channel_turn(
                    client,
                    seed32=seed32,
                    pk=pk,
                    channel_id=channel_id,
                    price=100,
                    deposit=50_000,
                    model="claude-sonnet-5.5",
                    messages=[{"role": "user", "content": "Think, answer, and call calc + ping"}],
                    tools=[
                        {"type": "function", "function": {"name": "calc", "parameters": {"type": "object"}}},
                        {"type": "function", "function": {"name": "ping", "parameters": {"type": "object"}}},
                    ],
                    prior_seq=vseq,
                    extra_body={"temperature": 0.8},
                )
                rec_anth = [d for e, d in events_anth if e == "receipt"][0]
                assert rec_anth["backend"] == "anthropic"
                assert rec_anth["think_text"] == "Plan step 1."
                assert rec_anth["answer_text"] == "Claude direct!"
                assert rec_anth["finish_reason"] == "tool_calls"
                assert len(rec_anth["tool_calls"]) == 2
                assert rec_anth["tool_calls"][0]["function"] == {"name": "calc", "arguments": '{"x": 7}'}
                assert rec_anth["tool_calls"][1]["function"] == {"name": "ping", "arguments": "{}"}
                assert rec_anth["bedrock_usage"]["input_tokens"] == 60
                assert rec_anth["bedrock_usage"]["cache_read_input_tokens"] == 25
                assert rec_anth["bedrock_usage"]["reasoning_tokens"] == 4
                assert rec_anth["bedrock_usage"]["cache_creation_input_tokens" if False else "cache_write_input_tokens"] == 10
                assert rec_anth["response_hash"] == wire.compute_canonical_response_hash(
                    rec_anth["full_text"], rec_anth["tool_calls"]
                )
                last_anth_req = recorder.last()
                assert last_anth_req["headers"]["anthropic-version"] == "2026-10-21"
                assert last_anth_req["headers"]["authorization"] == f"Bearer {secret_anthropic}"
                assert "temperature" not in last_anth_req["body"]

        # 5. Mixed-lab Unified Vault E2E (OpenAI -> Anthropic -> DeepSeek on ONE rolling live lease!).
        ledger = 5 * tvc.MOCK_LEDGER
        chain = tvc.FakeChain(tvc.make_vault(), ledger)
        brs.MPP_CHANNELS.clear()
        brs.MPP_STREAMS.clear()
        brs.VAULT_LEASES.clear()
        brs.vault_gate.verifier.clear_cache()

        vault_env = {
            **env,
            **tvc.GATEWAY_ENV,
            "VAULT_CONTRACT_ID": tvc.CONTRACT,
            "MPP_ALLOW_UNSTRICT_VOUCHERS": "0",
        }
        with patch.dict(os.environ, vault_env, clear=False), patch.object(
            brs.vault_gate.verifier, "fetch_fn", chain
        ), tvc.serve(brs.app, lifespan="on") as gw_url:
            ticket = tvc.lease_ticket(
                wire.CHANNEL_TIER_UNVERIFIED_RELAY,
                lease_id=91,
                cap=50_000,
                expiry_ledger=ledger + 300,
            )
            buyer = tvc.LeaseBuyer(gw_url, ticket)
            prev_cum_tokens = 0
            prev_cum_amount = 0
            for model_alias in ("gpt-6.2-sol", "claude-sonnet-5.5", "deepseek-flash"):
                grouped = buyer.chat(
                    price=100,
                    max_tokens=32,
                    model=model_alias,
                    messages=[{"role": "user", "content": f"Hello {model_alias}"}],
                    voucher_cadence_tokens=2,
                    strict_vouchers=True,
                )
                rec = grouped["receipt"][0]
                assert rec["model_id"] == model_alias
                ct = int(rec["lease_cumulative_tokens"])
                ca = int(rec["lease_cumulative_amount_stroops"])
                assert ct > prev_cum_tokens
                assert ca > prev_cum_amount
                prev_cum_tokens = ct
                prev_cum_amount = ca

            # Release the lease and verify signed STARCAST_VLT_RL1 payload covers all 3 labs' turns.
            rel_resp = buyer.release()
            assert rel_resp.status_code == 200, rel_resp.text
            rel_json = rel_resp.json()
            assert int(rel_json["final_amount_stroops"]) == prev_cum_amount
            assert tvc.verify_release_signature(rel_json) is True

        # 6. Error classification (401 secret redaction, 429 throttle, 302 redirect refusal) & mid-stream /stop!
        err_models = [
            {
                "alias": "err-401",
                "upstream_model_id": "m401",
                "backend": "openai_compat",
                "provider": "OpenAI",
                "upstream_provider_id": "openai",
                "upstream_base_url": f"{base_url}/err401",
                "api_key_env": "OPENAI_API_KEY",
            },
            {
                "alias": "err-429",
                "upstream_model_id": "m429",
                "backend": "openai_compat",
                "provider": "OpenAI",
                "upstream_provider_id": "openai",
                "upstream_base_url": f"{base_url}/err429",
                "api_key_env": "OPENAI_API_KEY",
            },
            {
                "alias": "err-302",
                "upstream_model_id": "m302",
                "backend": "openai_compat",
                "provider": "OpenAI",
                "upstream_provider_id": "openai",
                "upstream_base_url": f"{base_url}/err302",
                "api_key_env": "OPENAI_API_KEY",
            },
            {
                "alias": "slow-stream",
                "upstream_model_id": "mslow",
                "backend": "openai_compat",
                "provider": "OpenAI",
                "upstream_provider_id": "openai",
                "upstream_base_url": f"{base_url}/slow",
                "api_key_env": "OPENAI_API_KEY",
            },
        ]
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(err_models, tf)
            err_json_path = tf.name

        try:
            err_env = {
                **env,
                "STARCAST_RELAY_MODELS_FILE": err_json_path,
            }
            brs.MPP_CHANNELS.clear()
            brs.MPP_STREAMS.clear()
            with patch.dict(os.environ, err_env, clear=False):
                with TestClient(brs.app) as client:
                    seed32, pk = ed25519_keypair_from_seed(bytes([0x61]) * 32)

                    # HTTP 401 -> upstream_auth_error & zero API key leakage!
                    evs_401, _ = _run_paid_channel_turn(
                        client,
                        seed32=seed32,
                        pk=pk,
                        channel_id=8001,
                        price=100,
                        deposit=10_000,
                        model="err-401",
                        messages=[{"role": "user", "content": "hi"}],
                    )
                    err_401 = [d for e, d in evs_401 if e == "error"][0]
                    assert err_401["error"] == "upstream_auth_error"
                    assert secret_openai not in json.dumps(err_401)

                    # HTTP 429 -> upstream_throttled
                    evs_429, _ = _run_paid_channel_turn(
                        client,
                        seed32=seed32,
                        pk=pk,
                        channel_id=8002,
                        price=100,
                        deposit=10_000,
                        model="err-429",
                        messages=[{"role": "user", "content": "hi"}],
                    )
                    err_429 = [d for e, d in evs_429 if e == "error"][0]
                    assert err_429["error"] == "upstream_throttled"

                    # HTTP 302 redirect to IMDS -> blocked cleanly (`follow_redirects=False`)
                    evs_302, _ = _run_paid_channel_turn(
                        client,
                        seed32=seed32,
                        pk=pk,
                        channel_id=8003,
                        price=100,
                        deposit=10_000,
                        model="err-302",
                        messages=[{"role": "user", "content": "hi"}],
                    )
                    err_302 = [d for e, d in evs_302 if e == "error"][0]
                    assert err_302["error"] == "upstream_unavailable"
                    assert "redirect" in err_302["detail"].lower()

                    # Mid-stream `/stop` aborts slow SSE stream cleanly and emits partial receipt!
                    stop_sent = False

                    def on_slow_event(ev: str, data: Dict[str, Any]) -> None:
                        nonlocal stop_sent
                        if ev == "token" and not stop_sent and int(data["turn_tokens"]) >= 2:
                            stop_sent = True
                            sr = client.post(f"/api/mpp/stream/{data['stream_id']}/stop")
                            assert sr.status_code == 200

                    with client.stream(
                        "POST",
                        "/api/mpp/stream",
                        json={
                            "model": "slow-stream",
                            "messages": [{"role": "user", "content": "count slowly"}],
                            "max_new_tokens": 40,
                            "channel_id": 8004,
                            "client_ed25519_pk_hex": pk.hex(),
                            "price_per_token_stroops": 100,
                            "deposit_stroops": 10_000,
                            "voucher_cadence_tokens": 100,
                            "strict_vouchers": False,
                        },
                    ) as resp:
                        assert resp.status_code == 200
                        evs_slow = parse_sse_events(resp, on_event=on_slow_event)
                    rec_slow = [d for e, d in evs_slow if e == "receipt"][0]
                    assert rec_slow["stopped"] is True
                    assert 2 <= int(rec_slow["turn_tokens"]) < 20
        finally:
            os.unlink(err_json_path)

    finally:
        server.shutdown()
        server.server_close()


# Units of 1e-7 USDC per token: ceil(usd_per_1m * 1.10 * 10), at least 1.
DIRECT_PRICES = {
    "gpt-6.2-sol": 110,  # $10.00
    "gpt-6-luna": 6,  # $0.50: 5.5 rounds up
    "claude-opus-5.5": 220,  # $20.00
    "deepseek-flash": 7,  # $0.60: 6.6 rounds up
    "deepseek-v4-pro": 22,  # $1.98: 21.78 rounds up
    "house-tiny": 1,  # $0.02: 0.22 is lifted to the minimum
}


@contextlib.contextmanager
def _usdc_relay(**extra: str) -> Iterator[TestClient]:
    """The relay through its `tier_b_relay_server` entrypoint: direct APIs only, per-model prices."""
    ambient = ("MPP_", "VAULT_", "STARCAST_", "OPENAI_", "ANTHROPIC_", "XAI_", "DEEPSEEK_", "GEMINI_")
    kept = {k: v for k, v in os.environ.items() if not k.startswith(ambient)}
    env = {
        "MPP_MOCK_MODE": "0",
        "OPENAI_API_KEY": "sk-test-openai",
        "ANTHROPIC_API_KEY": "sk-ant-test-anthropic",
        "DEEPSEEK_API_KEY": "sk-test-deepseek",
        "STARCAST_CUSTOM_OPENAI_BASE_URL": "https://gpu.example.com/v1",
        "STARCAST_CUSTOM_OPENAI_MODELS": "house-tiny=house/tiny",
        "STARCAST_CUSTOM_OPENAI_INPUT_USD": "0.01",
        "STARCAST_CUSTOM_OPENAI_OUTPUT_USD": "0.02",
        **extra,
    }
    brs.MPP_CHANNELS.clear()
    brs.MPP_STREAMS.clear()
    with patch.dict(os.environ, {**kept, **env}, clear=True), TestClient(tier_b_relay_server.app) as client:
        assert not brs.runtime.catalog.has_bedrock_models
        yield client


def _challenge(client: TestClient, model: str) -> Dict[str, Any]:
    resp = client.post("/api/mpp/stream", json={"model": model, "prompt": "Unpaid"})
    assert resp.status_code == 402, resp.text
    return resp.json()["mpp_challenge"]


def test_direct_models_are_priced_in_usdc() -> None:
    with _usdc_relay() as client:
        info = client.get("/api/mpp/info").json()
        listed = {m["id"]: m for m in info["models"]}
        v1 = {m["id"]: m["starcast"] for m in client.get("/v1/models").json()["data"]}
        for alias, price in DIRECT_PRICES.items():
            challenge = _challenge(client, alias)
            seen = (
                listed[alias]["price_per_token_stroops"],
                v1[alias]["price_per_token_stroops"],
                challenge["price_per_token_stroops"],
                challenge["model_pricing"]["output_price_per_token_stroops"],
            )
            assert seen == (price,) * 4, f"{alias}: {seen}, expected {price}"
        assert info["price_per_token_stroops"] == DIRECT_PRICES["gpt-6.2-sol"]
        assert "xlm" not in json.dumps([info, v1, _challenge(client, "gpt-6.2-sol")]).lower()


def test_direct_models_advertise_the_payment_token() -> None:
    usdc, xlm = wire.DEFAULT_PAYMENT_TOKEN_ID, tvc.SDK_VAULT_ENTRY_TOKEN
    with _usdc_relay() as client:
        info = client.get("/api/mpp/info").json()
        assert (info.get("token_contract_id"), info.get("asset_code")) == (usdc, "USDC"), "/api/mpp/info"
        for alias in DIRECT_PRICES:
            challenge = _challenge(client, alias)
            assert (challenge.get("token_contract_id"), challenge.get("asset_code")) == (usdc, "USDC"), alias
    with _usdc_relay(MPP_ALLOWED_TOKENS=xlm, MPP_ASSET_CODE="OTHER") as client:
        for body in (client.get("/api/mpp/info").json(), _challenge(client, "claude-opus-5.5")):
            assert (body["token_contract_id"], body["asset_code"]) == (xlm, "OTHER")


def test_direct_models_refuse_other_tokens() -> None:
    """A channel or vault in another token is refused before the relay calls a provider."""
    usdc, xlm = wire.DEFAULT_PAYMENT_TOKEN_ID, tvc.SDK_VAULT_ENTRY_TOKEN
    model, price = "claude-opus-5.5", DIRECT_PRICES["claude-opus-5.5"]
    server, base_url, recorder = _start_stub_upstream_server()
    upstream = {"ANTHROPIC_BASE_URL": f"{base_url}/v1", "STARCAST_ALLOW_LOCAL_UPSTREAMS": "1"}
    _seed, pk = ed25519_keypair_from_seed(bytes([0x71]) * 32)

    def channel(client: TestClient, token: str, channel_id: int) -> Any:
        record = wire.OnChainChannelRecord(
            channel_id=channel_id,
            client="GCLIENT",
            client_ed25519_pk_hex=pk.hex(),
            provider=brs._provider_address(),
            token=token,
            model_slot=brs.runtime.model_slot,
            deposit_stroops=1_000_000,
            price_per_token_stroops=price,
            status="Open",
            expiry_ledger=9_999_999,
            latest_ledger=1_000,
            tier=wire.CHANNEL_TIER_UNVERIFIED_RELAY,
        )
        verifier = wire.SorobanChannelVerifier(fetch_fn=lambda _cid, _contract: record)
        body = {
            "model": model,
            "prompt": "Hi",
            "channel_id": channel_id,
            "client_ed25519_pk_hex": pk.hex(),
            "max_new_tokens": 1,
        }
        with patch.object(brs.runtime, "channel_verifier", verifier):
            return client.post("/api/mpp/stream", json=body)

    def lease(token: str, lease_id: int) -> Tuple[int, Any]:
        ledger = 5 * tvc.MOCK_LEDGER
        brs.VAULT_LEASES.clear()
        brs.vault_gate.verifier.clear_cache()
        chain = tvc.FakeChain(tvc.make_vault(token=token), ledger)
        ticket = tvc.lease_ticket(
            wire.CHANNEL_TIER_UNVERIFIED_RELAY, lease_id=lease_id, cap=1_000_000, expiry_ledger=ledger + 300
        )
        with patch.object(brs.vault_gate.verifier, "fetch_fn", chain), tvc.serve(brs.app) as url:
            return tvc.LeaseBuyer(url, ticket).stream(price=price, max_tokens=1, model=model)

    try:
        with _usdc_relay(**upstream, **tvc.GATEWAY_ENV, VAULT_CONTRACT_ID=tvc.CONTRACT) as client:
            refused = channel(client, xlm, 9001)
            assert refused.status_code == 400 and "does not accept" in refused.text, refused.text[:300]
            status, body = lease(xlm, 1)
            assert (status, body["error_code"] if status != 200 else "streamed") == (400, "vault_token_not_allowed")
            assert not recorder.requests, "a refused payment must not reach the provider"

            # The same requests in USDC are served, so the token is what was refused.
            accepted = channel(client, usdc, 9002)
            assert accepted.status_code == 200, accepted.text[:300]
            status, _events = lease(usdc, 2)
            assert status == 200, _events
            assert len(recorder.requests) == 2
    finally:
        server.shutdown()
        server.server_close()


def test_turn_cost_counts_each_input_token_once() -> None:
    """Usage below is what the providers reported for one small OpenCode task on 2026-12-22."""
    specs = {m.alias: m for group in cat.DIRECT_PROVIDER_CATALOGS.values() for m in group}

    def units(alias: str, inp: int, out: int, read: int = 0, write: int = 0) -> int:
        return specs[alias].estimate_turn_cost_stroops(
            input_tokens=inp, output_tokens=out, cache_read_tokens=read, cache_write_tokens=write
        )

    # OpenAI and DeepSeek count cached tokens inside the input total.
    # 16_091 x $2.00 + 2_301 x $2.50 + 75 x $10.00 per 1M = $0.0386845, x 1.10 = 425_529.5 units
    assert units("gpt-6.2-sol", 18_392, 75, write=2_301) == 425_530
    # 200 x $0.15 + 18_688 x $0.003 + 121 x $0.60 per 1M = $0.000158664, x 1.10 = 1_745.304 units
    assert units("deepseek-flash", 18_888, 121, read=18_688) == 1_746
    # Anthropic reports them next to it: 60 x $2.00 + 25 x $0.10 + 10 x $2.50 + 5 x $10.00 per 1M
    assert units("claude-sonnet-5.5", 60, 5, read=25, write=10) == 2_173
    assert specs["gpt-6.2-sol"].split_input_tokens(10, 20, 0) == (0, 20, 0)  # never negative

    # Past the threshold the whole request costs more, and cached tokens count toward it.
    for alias, last_normal, input_x, output_x in (
        ("gpt-6.2-sol", 272_000, 2, 1.5),
        ("gpt-6.3-astra", 272_000, 2, 1.5),
        ("gpt-6-luna", 272_000, 2, 1.5),
        ("grok-4.7", 199_999, 2, 2),
    ):
        spec, cached = specs[alias], 150_000
        for prompt, ix, ox in ((last_normal, 1, 1), (last_normal + 1, input_x, output_x)):
            usd = (
                (prompt - cached) * spec.input_usd_per_1m + cached * spec.effective_cache_read_usd_per_1m
            ) * ix + 1_000 * spec.output_usd_per_1m * ox
            assert abs(units(alias, prompt, 1_000, read=cached) - usd * 11) <= 1, (alias, prompt)
    haiku = specs["claude-haiku-5.5"]
    assert not haiku.is_long_prompt(100_000) and haiku.is_long_prompt(100_001)
    # 1 x $0.50 + 100_000 x $0.05 + 1_000 x $2.50 per 1M = $0.0075005, x 1.10 = 82_505.5 units
    assert units("claude-haiku-5.5", 1, 1_000, read=100_000) == 82_506
    assert haiku.to_public_dict(None, "direct")["long_prompt"] == {
        "over_tokens": 100_000, "input_multiplier": 5.0, "output_multiplier": 5.0,
    }
    assert specs["deepseek-flash"].to_public_dict(None, "direct")["long_prompt"] is None

    entry = {"alias": "x", "upstream_model_id": "x", "backend": "anthropic", "long_prompt_over_tokens": 1_000}
    assert cat._spec_from_json({**entry, "long_prompt_input_multiplier": 2}).long_prompt_input_multiplier == 2.0
    for bad in ({"long_prompt_input_multiplier": 0.5}, {"long_prompt_over_tokens": 0}):
        try:
            cat._spec_from_json({**entry, **bad})
        except ValueError as exc:
            assert "long-prompt" in str(exc)
        else:
            raise AssertionError(f"Expected {bad} to be refused")


def main() -> None:
    tests = [
        ("ssrf_url_validation_and_secret_scrubbing", test_ssrf_url_validation_and_secret_scrubbing),
        ("catalog_auto_discovery_hybrid_custom_and_json_security", test_catalog_auto_discovery_hybrid_custom_and_json_security),
        ("payload_translations", test_payload_translations),
        ("turn_cost_counts_each_input_token_once", test_turn_cost_counts_each_input_token_once),
        ("live_local_direct_api_streaming_and_vault_e2e", test_live_local_direct_api_streaming_and_vault_e2e),
        ("direct_models_are_priced_in_usdc", test_direct_models_are_priced_in_usdc),
        ("direct_models_advertise_the_payment_token", test_direct_models_advertise_the_payment_token),
        ("direct_models_refuse_other_tokens", test_direct_models_refuse_other_tokens),
    ]
    failed = 0
    for name, fn in tests:
        t0 = time.monotonic()
        try:
            fn()
            print(f"[PASS] {name} ({(time.monotonic() - t0) * 1000:.0f} ms)")
        except Exception as exc:
            failed += 1
            print(f"[FAIL] {name}: {exc}")
            traceback.print_exc()

    print(f"\nSummary: {len(tests) - failed}/{len(tests)} relay upstream tests passed.")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
