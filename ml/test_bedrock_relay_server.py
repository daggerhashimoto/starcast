#!/usr/bin/env python3
"""Offline unit and integration test suite for the Starcast Tier B Amazon Bedrock
MPP streaming relay (`ml/bedrock_relay_server.py`, `ml/bedrock_catalog.py`, `ml/mpp_wire.py`).

Verifies:
  1. The exact bytes of the 120-byte voucher and of the response hash
  2. Curated `eu-north-1` model catalog allowlist, alias/ID resolution, env/JSON overrides
  3. OpenAI -> Bedrock Converse translation (role merging, tools, Anthropic temp/topP guard,
     explicit maxTokens clamping, opt-in prompt caching thresholds)
  4. Tier B HTTP endpoints (`GET /api/mpp/info`, `GET /v1/models`, `HTTP 402`, unknown-model
     rejection, `simulate_fraud` rejection, `/api/mpp/dispute-bundle` rejection)
  5. Multi-turn, multi-model streaming on one channel with strict Ed25519 vouchers,
     `prior_voucher` restart rehydration, top-up, timeout, and forged signature checks
  6. Mocked boto3 `converse_stream` event-stream handling: contiguous tool-call indexing after
     text blocks, zero-argument tool calls, `bedrock_usage` / prompt cache metrics, mid-stream
     `/stop` cancellation, and typed `ClientError` classification.
  7. Unified vault mode: two chats on one rolling lease, vault vouchers, and lease release.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import io
import json
import os
import pathlib
import struct
import sys
import tempfile
import threading
import time
import traceback
from dataclasses import replace
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple
from unittest.mock import patch

os.environ["MPP_MOCK_MODE"] = "1"
os.environ["MPP_MOCK_TOKEN_DELAY_MS"] = "1"
os.environ.setdefault("STARCAST_BEDROCK_REGION", "eu-north-1")
os.environ["STARCAST_DIRECT_PROVIDERS"] = "none"

ML_DIR = pathlib.Path(__file__).resolve().parent
if str(ML_DIR) not in sys.path:
    sys.path.insert(0, str(ML_DIR))

from botocore.exceptions import ClientError
from fastapi.testclient import TestClient

import bedrock_catalog as cat
import bedrock_relay_server as brs
import mpp_wire as wire
from vault_test_kit import run_gateway_lease_scenario, run_gateway_live_scenario


# ---------------------------------------------------------------------------
# Pure-Python Ed25519 Signing Helpers (matching `test_mpp_server.py`)
# ---------------------------------------------------------------------------


def _ed_encode_point(pt: Tuple[int, int, int, int]) -> bytes:
    x, y, z, _t = pt
    zinv = pow(z, wire._ED_P - 2, wire._ED_P)
    ax = (x * zinv) % wire._ED_P
    ay = (y * zinv) % wire._ED_P
    encoded = ay | ((ax & 1) << 255)
    return encoded.to_bytes(32, "little")


def ed25519_keypair_from_seed(seed32: bytes) -> Tuple[bytes, bytes]:
    assert len(seed32) == 32
    h = hashlib.sha512(seed32).digest()
    a_bytes = bytearray(h[:32])
    a_bytes[0] &= 248
    a_bytes[31] &= 127
    a_bytes[31] |= 64
    a = int.from_bytes(a_bytes, "little")
    pk = _ed_encode_point(wire._ed_scalar_mul(a, wire._ED_B))
    return seed32, pk


def ed25519_sign(seed32: bytes, message: bytes) -> bytes:
    assert len(seed32) == 32
    h = hashlib.sha512(seed32).digest()
    a_bytes = bytearray(h[:32])
    a_bytes[0] &= 248
    a_bytes[31] &= 127
    a_bytes[31] |= 64
    a = int.from_bytes(a_bytes, "little")
    prefix = h[32:]
    pk = _ed_encode_point(wire._ed_scalar_mul(a, wire._ED_B))

    r_hash = hashlib.sha512(prefix + message).digest()
    r = int.from_bytes(r_hash, "little") % wire._ED_L
    r_enc = _ed_encode_point(wire._ed_scalar_mul(r, wire._ED_B))

    k_hash = hashlib.sha512(r_enc + pk + message).digest()
    k = int.from_bytes(k_hash, "little") % wire._ED_L
    s = (r + k * a) % wire._ED_L
    return r_enc + s.to_bytes(32, "little")


def sign_mpp_voucher(
    seed32: bytes,
    channel_id: int,
    voucher_seq: int,
    cumulative_tokens: int,
    cumulative_amount_stroops: int,
    trace_root_hex: str,
    response_hash_hex: str,
    *,
    voucher_version: Optional[int] = None,
    network_passphrase: Optional[str] = None,
    channel_contract_id: Optional[str] = None,
) -> bytes:
    ver = wire.configured_voucher_version() if voucher_version is None else voucher_version
    passphrase = wire.configured_network_passphrase() if network_passphrase is None else network_passphrase
    contract_id = brs._channel_contract_id() if channel_contract_id is None else channel_contract_id
    preimage = wire.build_voucher_preimage_for_version(
        voucher_version=ver,
        channel_id=channel_id,
        voucher_seq=voucher_seq,
        cumulative_tokens=cumulative_tokens,
        cumulative_amount=cumulative_amount_stroops,
        trace_root_bytes=bytes.fromhex(trace_root_hex),
        response_hash_bytes=bytes.fromhex(response_hash_hex),
        network_id_bytes=wire.network_id_from_passphrase(passphrase),
        channel_contract_id=contract_id,
    )
    assert len(preimage) == (184 if ver == 2 else 120)
    return ed25519_sign(seed32, preimage)


def signed_status(
    client: TestClient,
    seed32: bytes,
    pk: bytes,
    channel_id: int,
    signed_at: Optional[int] = None,
) -> Any:
    ts = int(time.time()) if signed_at is None else signed_at
    sig = ed25519_sign(seed32, wire.MPP_STATUS_DOMAIN_TAG + struct.pack(">QQ", channel_id, ts))
    return client.get(
        f"/api/mpp/channel/{channel_id}",
        headers={
            "x-mpp-client-pk": pk.hex(),
            "x-mpp-timestamp": str(ts),
            "x-mpp-signature": sig.hex(),
        },
    )


def parse_sse_events(
    resp: Any,
    on_event: Optional[Callable[[str, Dict[str, Any]], None]] = None,
) -> List[Tuple[str, Dict[str, Any]]]:
    events: List[Tuple[str, Dict[str, Any]]] = []
    cur_event: Optional[str] = None
    data_lines: List[str] = []

    for raw_line in resp.iter_lines():
        line = raw_line if isinstance(raw_line, str) else raw_line.decode("utf-8")
        if line == "":
            if cur_event is not None and data_lines:
                payload = json.loads("\n".join(data_lines))
                events.append((cur_event, payload))
                if on_event is not None:
                    on_event(cur_event, payload)
            cur_event = None
            data_lines = []
            continue
        if line.startswith("event:"):
            cur_event = line[len("event:") :].strip()
        elif line.startswith("data:"):
            data_lines.append(line[len("data:") :].strip())

    if cur_event is not None and data_lines:
        payload = json.loads("\n".join(data_lines))
        events.append((cur_event, payload))
        if on_event is not None:
            on_event(cur_event, payload)
    return events


# ---------------------------------------------------------------------------
# Test 1: Voucher and Response Hash Bytes
# ---------------------------------------------------------------------------


def test_voucher_and_hash_bytes() -> None:
    tr = bytes(range(32))
    rh = bytes(range(32, 64))
    p_wire = wire.build_voucher_preimage(99, 12, 128, 128_000, tr, rh)
    assert p_wire.hex() == (
        "425453525f4d50505f564f5543485f31"  # BTSR_MPP_VOUCH_1
        "0000000000000063000000000000000c00000000000000800000000000000000000000000001f400" + tr.hex() + rh.hex()
    )

    tc = [
        {
            "id": "call_1",
            "type": "function",
            "function": {"name": "read", "arguments": '{"path":"README.md"}'},
        }
    ]
    # What the v1 gateway, CLI and web app computed too.
    assert wire.compute_canonical_response_hash("hello") == hashlib.sha256(b"hello").hexdigest()
    assert wire.compute_canonical_response_hash("hello", tc) == (
        "c3a81e2cbc1fc5c3f08c07ca3acb11b80c92d19f22cb15f0b844bfcc9e5bde08"
    )

    seed, pk = ed25519_keypair_from_seed(hashlib.sha256(b"bedrock-wire-parity").digest())
    sig = ed25519_sign(seed, p_wire)
    assert wire.ed25519_verify_voucher(pk, 99, 12, 128, 128_000, tr, rh, sig) is True
    assert wire._ed25519_verify_pure(pk, p_wire, sig) is True
    bad = bytearray(sig)
    bad[5] ^= 0x40
    assert wire.ed25519_verify_voucher(pk, 99, 12, 128, 128_000, tr, rh, bytes(bad)) is False


# ---------------------------------------------------------------------------
# Test 2: Catalog Allowlist, Resolution & Overrides
# ---------------------------------------------------------------------------


def test_catalog_resolution_and_overrides() -> None:
    catalog = cat.BedrockModelCatalog(cat.DEFAULT_EU_NORTH_1_MODELS, region="eu-north-1", model_slot=3)
    assert catalog.default_spec.alias == "gpt-oss-120b"
    assert catalog.default_spec.bedrock_model_id == "openai.gpt-oss-120b-1:0"
    assert len(catalog.weights_root) == 64

    # Default, None, empty, and "starcast" all resolve to default
    assert catalog.resolve(None) == catalog.default_spec
    assert catalog.resolve("") == catalog.default_spec
    assert catalog.resolve("starcast") == catalog.default_spec

    # Alias and raw Bedrock ID resolution (case-insensitive)
    assert catalog.resolve("glm-5").bedrock_model_id == "zai.glm-5"
    assert catalog.resolve("ZAI.GLM-5").alias == "glm-5"
    assert catalog.resolve("claude-sonnet-4-6").bedrock_model_id == "eu.anthropic.claude-sonnet-4-6"
    assert catalog.resolve("eu.anthropic.claude-haiku-4-5-20251001-v1:0").alias == "claude-haiku-4-5"
    assert catalog.resolve("claude-opus-4-6").bedrock_model_id == "eu.anthropic.claude-opus-4-6-v1"
    assert catalog.resolve("pixtral-large").bedrock_model_id == "eu.mistral.pixtral-large-2502-v1:0"
    assert catalog.resolve("kimi-k2.5").bedrock_model_id == "moonshotai.kimi-k2.5"

    # Retired legacy and Sales-gated models strictly refused in default allowlist
    for blocked in ("deepseek.v3.2", "global.openai.gpt-6.3-astra", "eu.anthropic.claude-opus-5-5"):
        try:
            catalog.resolve(blocked)
            raise AssertionError(f"Expected UnknownBedrockModelError for disallowed model {blocked}")
        except cat.UnknownBedrockModelError as exc:
            assert blocked in str(exc)

    # Env subset filtering & custom default
    old_models = os.environ.get("STARCAST_BEDROCK_MODELS")
    old_default = os.environ.get("STARCAST_BEDROCK_DEFAULT_MODEL")
    old_file = os.environ.get("STARCAST_BEDROCK_MODELS_FILE")
    try:
        os.environ["STARCAST_BEDROCK_MODELS"] = "glm-5,nova-lite"
        os.environ["STARCAST_BEDROCK_DEFAULT_MODEL"] = "nova-lite"
        os.environ.pop("STARCAST_BEDROCK_MODELS_FILE", None)
        filtered = cat.load_catalog_from_env(region="eu-north-1")
        assert filtered.aliases == ["glm-5", "nova-lite"]
        assert filtered.default_spec.alias == "nova-lite"
        assert filtered.weights_root != catalog.weights_root

        # JSON file override
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(
                [
                    {
                        "alias": "custom-nova",
                        "bedrock_model_id": "eu.amazon.nova-2-lite-v1:0",
                        "provider": "Amazon",
                        "access_type": "inference_profile_eu",
                        "max_context_tokens": 300000,
                        "max_output_tokens": 4096,
                        "supports_prompt_caching": True,
                        "cache_min_tokens": 1024,
                    }
                ],
                tf,
            )
            tf_path = tf.name
        try:
            os.environ["STARCAST_BEDROCK_MODELS_FILE"] = tf_path
            os.environ.pop("STARCAST_BEDROCK_MODELS", None)
            os.environ.pop("STARCAST_BEDROCK_DEFAULT_MODEL", None)
            custom_cat = cat.load_catalog_from_env(region="eu-north-1")
            assert custom_cat.aliases == ["custom-nova"]
            assert custom_cat.default_spec.bedrock_model_id == "eu.amazon.nova-2-lite-v1:0"
        finally:
            os.unlink(tf_path)
    finally:
        for k, v in (
            ("STARCAST_BEDROCK_MODELS", old_models),
            ("STARCAST_BEDROCK_DEFAULT_MODEL", old_default),
            ("STARCAST_BEDROCK_MODELS_FILE", old_file),
        ):
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


# ---------------------------------------------------------------------------
# Test 3: OpenAI -> Bedrock Converse Translation
# ---------------------------------------------------------------------------


def test_openai_to_bedrock_translation() -> None:
    catalog = cat.BedrockModelCatalog(cat.DEFAULT_EU_NORTH_1_MODELS, region="eu-north-1")
    claude_spec = catalog.resolve("claude-sonnet-4-6")
    oss_spec = catalog.resolve("gpt-oss-120b")

    tools = [
        {
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a workspace file",
                "parameters": {
                    "type": "object",
                    "required": ["path"],
                    "properties": {"path": {"type": "string"}},
                },
                "strict": True,
            },
        }
    ]
    messages = [
        {"role": "developer", "content": "Be concise."},
        {"role": "system", "content": "Follow security rules."},
        {"role": "user", "content": "First question."},
        {"role": "user", "content": "Second consecutive user message."},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call_a",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": '{"path":"a.py"}'},
                },
                {
                    "id": "call_b",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": '{"path":"b.py"}'},
                },
            ],
        },
        {"role": "tool", "tool_call_id": "call_a", "content": "content a"},
        {"role": "tool", "tool_call_id": "call_b", "content": "content b"},
    ]

    # Anthropic Claude: temperature + top_p -> topP dropped, explicit maxTokens clamped, tools translated
    payload = brs.translate_openai_to_bedrock_converse(
        spec=claude_spec,
        messages=messages,
        max_tokens=500_000,
        tools=tools,
        tool_choice={"type": "function", "function": {"name": "read_file"}},
        temperature=0.3,
        top_p=0.9,
        stop=["STOP1", "STOP2"],
        enable_prompt_caching=True,  # prefix is tiny (< 512 tok) -> no cachePoint injected
    )
    assert payload["modelId"] == "eu.anthropic.claude-sonnet-4-6"
    assert len(payload["system"]) == 2
    assert all("cachePoint" not in b for b in payload["system"])
    assert payload["inferenceConfig"]["maxTokens"] == claude_spec.max_output_tokens
    assert payload["inferenceConfig"]["temperature"] == 0.3
    assert "topP" not in payload["inferenceConfig"]
    assert payload["inferenceConfig"]["stopSequences"] == ["STOP1", "STOP2"]
    assert payload["toolConfig"]["toolChoice"] == {"tool": {"name": "read_file"}}
    assert len(payload["messages"]) == 3  # merged user, assistant(2 toolUse), merged user(2 toolResult)
    assert payload["messages"][0]["role"] == "user" and len(payload["messages"][0]["content"]) == 2
    assert payload["messages"][1]["role"] == "assistant" and len(payload["messages"][1]["content"]) == 2
    assert payload["messages"][2]["role"] == "user" and len(payload["messages"][2]["content"]) == 2
    assert payload["messages"][2]["content"][0]["toolResult"]["toolUseId"] == "call_a"
    assert payload["messages"][2]["content"][1]["toolResult"]["toolUseId"] == "call_b"

    # Anthropic Claude with ONLY top_p -> topP preserved
    top_p_only = brs.translate_openai_to_bedrock_converse(
        spec=claude_spec,
        messages=[{"role": "user", "content": "Hi"}],
        max_tokens=128,
        temperature=None,
        top_p=0.85,
    )
    assert top_p_only["inferenceConfig"] == {"maxTokens": 128, "topP": 0.85}

    # Custom model with supports_custom_sampling=False omits temperature/top_p cleanly (e.g., Fable 5.2 via JSON override)
    fixed_sampling_spec = cat.BedrockModelSpec(
        alias="custom-fixed-sampling",
        bedrock_model_id="global.anthropic.claude-fable-5-2",
        provider="Anthropic",
        access_type="inference_profile_global",
        max_context_tokens=1_000_000,
        max_output_tokens=128_000,
        supports_both_temp_and_top_p=False,
        supports_custom_sampling=False,
        supports_assistant_prefill=False,
    )
    fixed_payload = brs.translate_openai_to_bedrock_converse(
        spec=fixed_sampling_spec,
        messages=[{"role": "user", "content": "Hi"}],
        max_tokens=256,
        temperature=0.7,
        top_p=0.9,
    )
    assert fixed_payload["inferenceConfig"] == {"maxTokens": 256}

    # Prompt caching enabled with large system prompt (>= 2048 tokens -> > 8200 chars)
    big_sys = "X" * 9_000
    cached_payload = brs.translate_openai_to_bedrock_converse(
        spec=claude_spec,
        messages=[{"role": "system", "content": big_sys}, {"role": "user", "content": "Hi"}],
        max_tokens=64,
        tools=tools,
        enable_prompt_caching=True,
    )
    assert cached_payload["system"][-1] == {"cachePoint": {"type": "default"}}
    assert cached_payload["toolConfig"]["tools"][-1] == {"cachePoint": {"type": "default"}}

    # Unsupported model (`gpt-oss-120b`) never gets cachePoint even on huge prompt, AND allows both temp + topP
    oss_payload = brs.translate_openai_to_bedrock_converse(
        spec=oss_spec,
        messages=[{"role": "system", "content": big_sys}, {"role": "user", "content": "Hi"}],
        max_tokens=64,
        temperature=0.5,
        top_p=0.95,
        enable_prompt_caching=True,
    )
    assert all("cachePoint" not in b for b in oss_payload["system"])
    assert oss_payload["inferenceConfig"]["temperature"] == 0.5
    assert oss_payload["inferenceConfig"]["topP"] == 0.95

    # tool_choice="none" with historical tool turns -> omits toolConfig and safely converts tool history to text
    no_tool_payload = brs.translate_openai_to_bedrock_converse(
        spec=oss_spec,
        messages=messages,
        max_tokens=64,
        tools=tools,
        tool_choice="none",
    )
    assert "toolConfig" not in no_tool_payload
    for msg in no_tool_payload["messages"]:
        for blk in msg["content"]:
            assert "toolUse" not in blk and "toolResult" not in blk and "text" in blk


# ---------------------------------------------------------------------------
# Test 4 & 5: Tier B Endpoints, Multi-Model Channel, Strict Vouchers & Security
# ---------------------------------------------------------------------------


def test_tier_b_endpoints_and_multimodel_channel(client: TestClient) -> None:
    info = client.get("/api/mpp/info").json()
    assert info["protocol"] == "stellar-mpp-stream-v1"
    assert info["protocol_version"] == 30
    assert info["privacy_tier"] == "UNVERIFIED_RELAY"
    assert info["verification_mode"] == "unverified_relay"
    assert info["supports_opml_dispute"] is False
    assert info["bedrock_region"] == "eu-north-1"
    assert info["model_id"] == "gpt-oss-120b"
    assert info["bedrock_model_id"] == "openai.gpt-oss-120b-1:0"
    assert info["ready"] is True and info["mock_mode"] is True
    assert isinstance(info["models"], list) and len(info["models"]) >= 16

    health = client.get("/api/opml/health").json()
    assert health["status"] == "ok" and health["supports_opml_dispute"] is False

    v1_models = client.get("/v1/models").json()
    assert v1_models["object"] == "list"
    ids = [m["id"] for m in v1_models["data"]]
    assert "gpt-oss-120b" in ids and "glm-5" in ids and "claude-sonnet-4-6" in ids

    # HTTP 402 discovery (default and explicit model)
    r402 = client.post("/api/mpp/stream", json={"prompt": "Probe", "model": "glm-5"})
    assert r402.status_code == 402
    assert 'MPP method="stellar-channel"' in r402.headers.get("www-authenticate", "")
    ch = r402.json()["mpp_challenge"]
    assert ch["model_id"] == "glm-5"
    assert ch["bedrock_model_id"] == "zai.glm-5"
    assert ch["privacy_tier"] == "UNVERIFIED_RELAY"
    assert ch["supports_opml_dispute"] is False

    # Unknown model rejected with HTTP 400
    r_bad_model = client.post("/api/mpp/stream", json={"prompt": "Hi", "model": "nonexistent-9000"})
    assert r_bad_model.status_code == 400
    assert r_bad_model.json()["error_code"] == "unknown_model"

    # simulate_fraud strictly rejected on Tier B
    r_fraud = client.post("/api/mpp/stream", json={"prompt": "Hi", "simulate_fraud": True})
    assert r_fraud.status_code == 400
    assert r_fraud.json()["error_code"] == "unverified_relay"

    # Input validation hardening (parity with Tier A PR #4 review findings)
    assert client.post("/api/mpp/stream", json={"prompt": "Hi", "temperature": True}).status_code == 422
    assert client.post("/api/mpp/stream", json={"prompt": "Hi", "top_p": False}).status_code == 422
    assert (
        client.post(
            "/api/mpp/stream",
            json={
                "prompt": "Hi",
                "tools": [{"type": "function", "function": {"name": "read", "parameters": ["bad"]}}],
            },
        ).status_code
        == 422
    )
    assert (
        client.post("/api/mpp/stream", json={"prompt": "Hi", "tool_choice": "required"}).status_code
        == 422
    )
    assert (
        client.post(
            "/api/mpp/stream",
            json={
                "prompt": "Hi",
                "tools": [{"type": "function", "function": {"name": "read", "parameters": {}}}],
                "tool_choice": {"type": "function", "function": {"name": "undeclared"}},
            },
        ).status_code
        == 422
    )

    # Multi-turn, multi-model session on ONE payment channel with strict vouchers
    seed, pk = ed25519_keypair_from_seed(hashlib.sha256(b"bedrock-multimodel-buyer").digest())
    channel_id = 1201
    price = 1000
    deposit = 100_000
    zero32 = "00" * 32
    v_seq = 0
    errors: List[Exception] = []

    def run_turn(
        model: Optional[str],
        messages: List[Dict[str, Any]],
        max_tokens: int,
        expected_prior: int,
        tools: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        nonlocal v_seq
        threads: List[threading.Thread] = []

        def on_ev(ev_name: str, data: Dict[str, Any]) -> None:
            nonlocal v_seq
            if ev_name == "token" and data.get("needs_voucher"):
                v_seq += 1
                seq_num = v_seq
                ctok = data["cumulative_tokens"]
                camt = data["cumulative_amount_stroops"]
                sid = data["stream_id"]

                def _send() -> None:
                    try:
                        sig = sign_mpp_voucher(seed, channel_id, seq_num, ctok, camt, zero32, zero32)
                        vr = client.post(
                            "/api/mpp/voucher",
                            json={
                                "stream_id": sid,
                                "channel_id": channel_id,
                                "voucher_seq": seq_num,
                                "cumulative_tokens": ctok,
                                "cumulative_amount_stroops": camt,
                                "trace_root_hex": zero32,
                                "response_hash_hex": zero32,
                                "client_sig_hex": sig.hex(),
                            },
                        )
                        assert vr.status_code == 200, vr.text
                    except Exception as exc:
                        errors.append(exc)

                t = threading.Thread(target=_send)
                t.start()
                threads.append(t)

        body: Dict[str, Any] = {
            "messages": messages,
            "channel_id": channel_id,
            "client_ed25519_pk_hex": pk.hex(),
            "deposit_stroops": deposit,
            "expected_prior_channel_tokens": expected_prior,
            "price_per_token_stroops": price,
            "max_new_tokens": max_tokens,
            "voucher_cadence_tokens": 8,
            "strict_vouchers": True,
        }
        if model is not None:
            body["model"] = model
        if tools is not None:
            body["tools"] = tools

        with client.stream("POST", "/api/mpp/stream", json=body) as resp:
            assert resp.status_code == 200, resp.text
            events = parse_sse_events(resp, on_event=on_ev)

        for t in threads:
            t.join(timeout=5.0)
        assert not errors, f"Voucher errors: {errors}"
        rec = [d for e, d in events if e == "receipt"][0]

        v_seq += 1
        final_sig = sign_mpp_voucher(
            seed,
            channel_id,
            v_seq,
            rec["channel_cumulative_tokens"],
            rec["channel_cumulative_amount_stroops"],
            rec["trace_root"],
            rec["response_hash"],
        )
        fr = client.post(
            "/api/mpp/voucher",
            json={
                "stream_id": rec["stream_id"],
                "channel_id": channel_id,
                "voucher_seq": v_seq,
                "cumulative_tokens": rec["channel_cumulative_tokens"],
                "cumulative_amount_stroops": rec["channel_cumulative_amount_stroops"],
                "trace_root_hex": rec["trace_root"],
                "response_hash_hex": rec["response_hash"],
                "client_sig_hex": final_sig.hex(),
            },
        )
        assert fr.status_code == 200 and fr.json()["is_final_settlement_voucher"] is True
        return rec

    # Turn 1: default model (`gpt-oss-120b`)
    rec1 = run_turn(None, [{"role": "user", "content": "Turn 1"}], max_tokens=16, expected_prior=0)
    assert rec1["model_id"] == "gpt-oss-120b"
    assert rec1["bedrock_model_id"] == "openai.gpt-oss-120b-1:0"
    assert rec1["verification_mode"] == "unverified_relay"
    assert rec1["turn_tokens"] == 16
    assert rec1["channel_cumulative_tokens"] == 16
    assert rec1["response_hash"] == wire.compute_canonical_response_hash(rec1["full_text"])
    assert rec1["trace_root"] != zero32

    # Dispute bundle rejected on completed Tier B stream
    db_get = client.get(f"/api/mpp/dispute-bundle/{rec1['stream_id']}")
    assert db_get.status_code == 400 and db_get.json()["error_code"] == "unverified_relay"
    db_post = client.post("/api/mpp/dispute-bundle", json={"stream_id": rec1["stream_id"]})
    assert db_post.status_code == 400 and db_post.json()["error_code"] == "unverified_relay"

    # Turn 2: switch to `glm-5` on the SAME channel
    rec2 = run_turn(
        "glm-5",
        [{"role": "user", "content": "Turn 2 on GLM-5"}],
        max_tokens=32,
        expected_prior=16,
    )
    assert rec2["model_id"] == "glm-5"
    assert rec2["bedrock_model_id"] == "zai.glm-5"
    assert rec2["finish_reason"] == "stop"
    assert rec2["channel_cumulative_tokens"] == 16 + rec2["turn_tokens"]

    # Turn 3: switch to `claude-sonnet-4-6` with tools on the SAME channel
    tools = [
        {
            "type": "function",
            "function": {
                "name": "read",
                "description": "Read a file",
                "parameters": {
                    "type": "object",
                    "required": ["filePath"],
                    "properties": {"filePath": {"type": "string"}},
                },
            },
        }
    ]
    rec3 = run_turn(
        "claude-sonnet-4-6",
        [{"role": "user", "content": "Read README.md"}],
        max_tokens=32,
        expected_prior=rec2["channel_cumulative_tokens"],
        tools=tools,
    )
    assert rec3["model_id"] == "claude-sonnet-4-6"
    assert rec3["finish_reason"] == "tool_calls"
    assert len(rec3["tool_calls"]) == 1
    assert rec3["response_hash"] == wire.compute_canonical_response_hash("", rec3["tool_calls"])

    # Signed status + restart rehydration via verified prior_voucher
    st = signed_status(client, seed, pk, channel_id).json()
    assert st["exists"] is True and st["cumulative_tokens"] == rec3["channel_cumulative_tokens"]
    saved_prior = st["latest_voucher"]
    brs.MPP_CHANNELS.pop((channel_id, pk.hex()))
    assert signed_status(client, seed, pk, channel_id).json()["exists"] is False

    with client.stream(
        "POST",
        "/api/mpp/stream",
        json={
            "model": "nova-lite",
            "prompt": "After restart",
            "channel_id": channel_id,
            "client_ed25519_pk_hex": pk.hex(),
            "deposit_stroops": deposit,
            "expected_prior_channel_tokens": saved_prior["cumulative_tokens"],
            "price_per_token_stroops": price,
            "max_new_tokens": 4,
            "prior_voucher": {
                "voucher_seq": saved_prior["voucher_seq"],
                "cumulative_tokens": saved_prior["cumulative_tokens"],
                "cumulative_amount_stroops": saved_prior["cumulative_amount_stroops"],
                "trace_root_hex": saved_prior["trace_root_hex"],
                "response_hash_hex": saved_prior["response_hash_hex"],
                "client_sig_hex": saved_prior["client_sig_hex"],
            },
        },
    ) as resp:
        assert resp.status_code == 200
        ev_re = parse_sse_events(resp)
    rec_re = [d for e, d in ev_re if e == "receipt"][0]
    assert rec_re["model_id"] == "nova-lite"
    assert rec_re["channel_cumulative_tokens"] == saved_prior["cumulative_tokens"] + 4

    # Top-up & security checks (forged signature -> 401, non-monotonic seq -> 400)
    topup = client.post(
        "/api/mpp/channel/topup",
        json={"channel_id": channel_id, "new_deposit_stroops": deposit + 50_000, "client_ed25519_pk_hex": pk.hex()},
    )
    assert topup.status_code == 200 and topup.json()["deposit_stroops"] == deposit + 50_000

    bad_v = client.post(
        "/api/mpp/voucher",
        json={
            "stream_id": rec_re["stream_id"],
            "channel_id": channel_id,
            "voucher_seq": v_seq + 1,
            "cumulative_tokens": rec_re["channel_cumulative_tokens"],
            "cumulative_amount_stroops": rec_re["channel_cumulative_amount_stroops"],
            "trace_root_hex": rec_re["trace_root"],
            "response_hash_hex": rec_re["response_hash"],
            "client_sig_hex": "00" * 64,
        },
    )
    assert bad_v.status_code == 401

    stale_sig = sign_mpp_voucher(
        seed,
        channel_id,
        v_seq,  # non-monotonic (equal to last_voucher_seq)
        rec_re["channel_cumulative_tokens"],
        rec_re["channel_cumulative_amount_stroops"],
        rec_re["trace_root"],
        rec_re["response_hash"],
    )
    stale_v = client.post(
        "/api/mpp/voucher",
        json={
            "stream_id": rec_re["stream_id"],
            "channel_id": channel_id,
            "voucher_seq": v_seq,
            "cumulative_tokens": rec_re["channel_cumulative_tokens"],
            "cumulative_amount_stroops": rec_re["channel_cumulative_amount_stroops"],
            "trace_root_hex": rec_re["trace_root"],
            "response_hash_hex": rec_re["response_hash"],
            "client_sig_hex": stale_sig.hex(),
        },
    )
    assert stale_v.status_code == 400

    # Strict voucher timeout enforcement when buyer stops signing vouchers
    os.environ["MPP_VOUCHER_TIMEOUT_SEC"] = "0.2"
    try:
        t_seed, t_pk = ed25519_keypair_from_seed(hashlib.sha256(b"bedrock-timeout-buyer").digest())
        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "model": "gpt-oss-120b",
                "prompt": "Will not sign voucher.",
                "channel_id": 1209,
                "client_ed25519_pk_hex": t_pk.hex(),
                "deposit_stroops": 32_000,
                "max_new_tokens": 16,
                "voucher_cadence_tokens": 8,
                "strict_vouchers": True,
            },
        ) as resp:
            assert resp.status_code == 200
            timeout_ev = parse_sse_events(resp)
        errs = [d for e, d in timeout_ev if e == "error"]
        assert len(errs) == 1 and errs[0]["error"] == "voucher_timeout"
    finally:
        os.environ.pop("MPP_VOUCHER_TIMEOUT_SEC", None)


# ---------------------------------------------------------------------------
# Test 6: Mocked Live `boto3` ConverseStream Path (Tools, Usage, Stop, Errors)
# ---------------------------------------------------------------------------


class _FakeBedrockStream:
    def __init__(self, events: List[Dict[str, Any]], delay_sec: float = 0.0) -> None:
        self._events = events
        self._delay_sec = delay_sec
        self.closed = False

    def __iter__(self) -> Iterator[Dict[str, Any]]:
        for ev in self._events:
            if self.closed:
                break
            if self._delay_sec > 0:
                time.sleep(self._delay_sec)
            if isinstance(ev, Exception):
                raise ev
            yield ev

    def close(self) -> None:
        self.closed = True


class _FakeBedrockClient:
    def __init__(self) -> None:
        self.calls: List[Dict[str, Any]] = []
        self.next_events: List[Any] = []
        self.next_exception: Optional[Exception] = None
        self.delay_sec: float = 0.0
        self.last_stream: Optional[_FakeBedrockStream] = None

    def converse_stream(self, **kwargs: Any) -> Dict[str, Any]:
        self.calls.append(kwargs)
        if self.next_exception is not None:
            exc = self.next_exception
            self.next_exception = None
            raise exc
        stream = _FakeBedrockStream(list(self.next_events), delay_sec=self.delay_sec)
        self.last_stream = stream
        return {"stream": stream}


def test_mocked_boto3_converse_stream_events_and_errors(client: TestClient) -> None:
    fake_client = _FakeBedrockClient()
    orig_mock = brs.runtime.mock_mode
    orig_client = brs.runtime.bedrock_client
    brs.runtime.mock_mode = False
    brs.runtime.bedrock_client = fake_client

    seed, pk = ed25519_keypair_from_seed(hashlib.sha256(b"bedrock-live-mock-buyer").digest())
    with patch.dict(
        os.environ, {"MPP_VERIFY_ONCHAIN": "0", "MPP_ALLOW_UNSTRICT_VOUCHERS": "1"}
    ):
      try:
        # 6a. Mixed text (contentBlockIndex=0) + multi-chunk toolUse (contentBlockIndex=1)
        #     + zero-arg toolUse (contentBlockIndex=2) + metadata prompt cache metrics!
        fake_client.next_events = [
            {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "Checking files."}}},
            {
                "contentBlockStart": {
                    "contentBlockIndex": 1,
                    "start": {"toolUse": {"toolUseId": "tu_1", "name": "read_file"}},
                }
            },
            {"contentBlockDelta": {"contentBlockIndex": 1, "delta": {"toolUse": {"input": '{"path":'}}}},
            {"contentBlockDelta": {"contentBlockIndex": 1, "delta": {"toolUse": {"input": '"main.py"}'}}}},
            {"contentBlockStop": {"contentBlockIndex": 1}},
            {
                "contentBlockStart": {
                    "contentBlockIndex": 2,
                    "start": {"toolUse": {"toolUseId": "tu_2", "name": "get_pwd"}},
                }
            },
            # Zero-arg tool: no contentBlockDelta before contentBlockStop -> gateway emits `{}`
            {"contentBlockStop": {"contentBlockIndex": 2}},
            {"messageStop": {"stopReason": "tool_use"}},
            {
                "metadata": {
                    "usage": {
                        "inputTokens": 3200,
                        "outputTokens": 6,
                        "totalTokens": 3206,
                        "cacheReadInputTokens": 2400,
                        "cacheWriteInputTokens": 0,
                    },
                    "metrics": {"latencyMs": 145},
                }
            },
        ]

        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "model": "claude-sonnet-4-6",
                "channel_id": 1301,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": 100_000,
                "max_new_tokens": 32,
                "temperature": 0.2,
                "top_p": 0.9,
                "tools": [
                    {"type": "function", "function": {"name": "read_file", "parameters": {"type": "object"}}},
                    {"type": "function", "function": {"name": "get_pwd", "parameters": {"type": "object"}}},
                ],
                "messages": [{"role": "user", "content": "Check main.py and cwd"}],
            },
        ) as resp:
            assert resp.status_code == 200
            events = parse_sse_events(resp)

        # Verify Bedrock call dropped topP for Claude and used EU inference profile ID
        assert fake_client.calls[-1]["modelId"] == "eu.anthropic.claude-sonnet-4-6"
        assert "topP" not in fake_client.calls[-1]["inferenceConfig"]

        tok_events = [d for e, d in events if e == "token"]
        assert len(tok_events) == 6  # 1 text + (name + 2 arg chunks) + (name + `{}`)
        # Verify contiguous tool_call_delta indices (0 and 1, NOT raw Bedrock 1 and 2!)
        tc_indices = [t["tool_call_delta"]["index"] for t in tok_events if "tool_call_delta" in t]
        assert tc_indices == [0, 0, 0, 1, 1]
        # Verify initial toolUse start delta always includes empty "arguments" string (OpenAI/CLI parity)
        assert tok_events[1]["tool_call_delta"]["function"] == {"name": "read_file", "arguments": ""}
        assert tok_events[4]["tool_call_delta"]["function"] == {"name": "get_pwd", "arguments": ""}

        rec = [d for e, d in events if e == "receipt"][0]
        assert rec["finish_reason"] == "tool_calls"
        assert rec["full_text"] == "Checking files."
        assert rec["tool_calls"] == [
            {"id": "tu_1", "type": "function", "function": {"name": "read_file", "arguments": '{"path":"main.py"}'}},
            {"id": "tu_2", "type": "function", "function": {"name": "get_pwd", "arguments": "{}"}},
        ]
        assert rec["response_hash"] == wire.compute_canonical_response_hash(rec["full_text"], rec["tool_calls"])
        assert rec["prompt_tokens"] == 3200
        assert rec["bedrock_usage"]["cache_read_input_tokens"] == 2400
        assert rec["bedrock_stop_reason"] == "tool_use"

        # 6b. Typed Bedrock ClientError -> clean Starcast SSE error codes
        error_cases = [
            ("ThrottlingException", "Too many tokens", "gpt-oss-120b", "rate_limit_exceeded"),
            ("ValidationException", "Input is too long for requested model", "gpt-oss-120b", "context_length_exceeded"),
            ("ResourceNotFoundException", "Model use case details have not been submitted", "claude-haiku-4-5", "model_access_denied"),
            ("ServiceUnavailableException", "Upstream overloaded", "glm-5", "upstream_unavailable"),
        ]
        for idx, (boto_code, boto_msg, model_alias, expected_err) in enumerate(error_cases):
            fake_client.next_exception = ClientError(
                {"Error": {"Code": boto_code, "Message": boto_msg}},
                "ConverseStream",
            )
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={
                    "model": model_alias,
                    "channel_id": 1310 + idx,
                    "client_ed25519_pk_hex": pk.hex(),
                    "deposit_stroops": 100_000,
                    "max_new_tokens": 16,
                    "prompt": "Trigger error",
                },
            ) as resp:
                assert resp.status_code == 200
                ev_err = parse_sse_events(resp)
            errs = [d for e, d in ev_err if e == "error"]
            assert len(errs) == 1 and errs[0]["error"] == expected_err, f"got {errs}"
            if expected_err == "model_access_denied":
                assert "Anthropic" in errs[0]["detail"]

        # 6c. Mid-stream `/api/mpp/stream/{id}/stop` cancels upstream and emits clean partial receipt
        fake_client.delay_sec = 0.03
        fake_client.next_events = [
            {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": f" chunk{i}"}}}
            for i in range(40)
        ] + [{"messageStop": {"stopReason": "end_turn"}}]

        stopped_called = False
        stop_threads: List[threading.Thread] = []

        def stop_after_3(ev_name: str, data: Dict[str, Any]) -> None:
            nonlocal stopped_called
            if ev_name == "token" and data.get("seq") == 3 and not stopped_called:
                stopped_called = True
                sid = data["stream_id"]
                t = threading.Thread(target=lambda: client.post(f"/api/mpp/stream/{sid}/stop"))
                t.start()
                stop_threads.append(t)

        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "model": "gpt-oss-120b",
                "channel_id": 1350,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": 100_000,
                "max_new_tokens": 40,
                "prompt": "Stop early",
            },
        ) as resp:
            assert resp.status_code == 200
            ev_stop = parse_sse_events(resp, on_event=stop_after_3)

        for t in stop_threads:
            t.join(timeout=5.0)
        # Wait briefly for daemon worker thread finally block to close fake stream
        deadline = time.monotonic() + 2.0
        while fake_client.last_stream is not None and not fake_client.last_stream.closed and time.monotonic() < deadline:
            time.sleep(0.01)

        rec_stop = [d for e, d in ev_stop if e == "receipt"][0]
        assert rec_stop["stopped"] is True
        assert rec_stop["finish_reason"] == "stop"
        assert 3 <= rec_stop["turn_tokens"] < 40
        assert fake_client.last_stream is not None and fake_client.last_stream.closed is True

      finally:
        brs.runtime.mock_mode = orig_mock
        brs.runtime.bedrock_client = orig_client


# ---------------------------------------------------------------------------
# Test 7: Soroban XDR Channel Key & StreamChannel Entry Roundtrip
# ---------------------------------------------------------------------------


def test_soroban_xdr_channel_encoding_and_decoding() -> None:
    import base64

    # Exact bit-for-bit parity with `@stellar/stellar-sdk` xdr.LedgerKey.contractData(...)
    contract_id = "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH"
    key_b64 = wire.encode_channel_ledger_key_xdr(contract_id, 42)
    assert key_b64 == (
        "AAAABgAAAAGngJEBvHjPF0zJkF/if/6wvWH8PxmgoNNKlyBVCxtbdwAAABAAAAABAAAAAgAAAA8AAAAHQ2hhbm5lbAAAAAAFAAAAAAAAACoAAAAB"
    )

    # Construct a valid Soroban LedgerEntryData::ContractData XDR for StreamChannel
    def _xdr_str(s: str) -> bytes:
        b = s.encode("ascii")
        pad = (4 - (len(b) % 4)) % 4
        return struct.pack(">I", len(b)) + b + (b"\x00" * pad)

    def _scv_sym(s: str) -> bytes:
        return struct.pack(">I", 15) + _xdr_str(s)

    def _scv_u32(v: int) -> bytes:
        return struct.pack(">II", 3, v)

    def _scv_u64(v: int) -> bytes:
        return struct.pack(">IQ", 5, v)

    def _scv_i128(v: int) -> bytes:
        hi = v >> 64
        lo = v & ((1 << 64) - 1)
        return struct.pack(">IqQ", 10, hi, lo)

    def _scv_bytes(b: bytes) -> bytes:
        pad = (4 - (len(b) % 4)) % 4
        return struct.pack(">II", 13, len(b)) + b + (b"\x00" * pad)

    def _scv_account_addr(raw32: bytes) -> bytes:
        return struct.pack(">III", 18, 0, 0) + raw32

    def _scv_contract_addr(raw32: bytes) -> bytes:
        return struct.pack(">II", 18, 1) + raw32

    def _scv_vec(items: List[bytes]) -> bytes:
        return struct.pack(">III", 16, 1, len(items)) + b"".join(items)

    client_pk = bytes(range(32))
    provider_raw = bytes([0x22] * 32)
    client_raw = bytes([0x11] * 32)
    token_raw = bytes([0x33] * 32)
    provider_str = wire.encode_strkey(wire._STRKEY_VERSION_ED25519, provider_raw)
    client_str = wire.encode_strkey(wire._STRKEY_VERSION_ED25519, client_raw)
    token_str = wire.encode_strkey(wire._STRKEY_VERSION_CONTRACT, token_raw)

    entries = [
        (_scv_sym("channel_id"), _scv_u64(42)),
        (_scv_sym("client"), _scv_account_addr(client_raw)),
        (_scv_sym("client_ed25519_pk"), _scv_bytes(client_pk)),
        (_scv_sym("deposit"), _scv_i128(50_000_000)),
        (_scv_sym("expiry_ledger"), _scv_u32(888_888)),
        (_scv_sym("model_slot"), _scv_u32(3)),
        (_scv_sym("price_per_token"), _scv_i128(1_500)),
        (_scv_sym("provider"), _scv_account_addr(provider_raw)),
        (_scv_sym("status"), _scv_vec([_scv_sym("Open")])),
        (_scv_sym("token"), _scv_contract_addr(token_raw)),
    ]
    sc_map = struct.pack(">III", 17, 1, len(entries)) + b"".join(k + v for k, v in entries)
    key_xdr = base64.b64decode(key_b64)
    # Strip LedgerKeyType::CONTRACT_DATA (4 bytes) to build ContractDataEntry: ext(0) + contract + key + durability + val
    contract_data_entry = struct.pack(">I", 6) + struct.pack(">I", 0) + key_xdr[4:] + sc_map
    decoded = wire.decode_stream_channel_xdr(base64.b64encode(contract_data_entry).decode("ascii"), latest_ledger=100)
    assert decoded.channel_id == 42
    assert decoded.client == client_str
    assert decoded.provider == provider_str
    assert decoded.client_ed25519_pk_hex == client_pk.hex()
    assert decoded.deposit_stroops == 50_000_000
    assert decoded.price_per_token_stroops == 1_500
    assert decoded.model_slot == 3
    assert decoded.expiry_ledger == 888_888
    assert decoded.status == "Open"
    assert decoded.tier == wire.CHANNEL_TIER_OPML_VERIFIED  # legacy v1 entry lacking tier defaults to opml_verified
    assert decoded.token == token_str

    # A record without `token` cannot be checked against the allowlist, so decoding fails closed.
    no_token_map = struct.pack(">III", 17, 1, len(entries) - 1) + b"".join(k + v for k, v in entries[:-1])
    no_token_entry = struct.pack(">I", 6) + struct.pack(">I", 0) + key_xdr[4:] + no_token_map
    try:
        wire.decode_stream_channel_xdr(base64.b64encode(no_token_entry).decode("ascii"), latest_ledger=100)
        raise AssertionError("Expected a StreamChannel without token to be rejected")
    except ValueError as exc:
        assert "token" in str(exc)

    # Wave 2 StreamChannel with `tier` = ChannelTier::UnverifiedRelay (ScVal::U32(1)) and status = ScVal::U32(0)
    v2_entries = [
        (_scv_sym("channel_id"), _scv_u64(43)),
        (_scv_sym("client"), _scv_account_addr(client_raw)),
        (_scv_sym("client_ed25519_pk"), _scv_bytes(client_pk)),
        (_scv_sym("deposit"), _scv_i128(50_000_000)),
        (_scv_sym("expiry_ledger"), _scv_u32(888_888)),
        (_scv_sym("model_slot"), _scv_u32(3)),
        (_scv_sym("price_per_token"), _scv_i128(1_500)),
        (_scv_sym("provider"), _scv_account_addr(provider_raw)),
        (_scv_sym("status"), _scv_u32(0)),
        (_scv_sym("tier"), _scv_u32(1)),
        (_scv_sym("token"), _scv_contract_addr(token_raw)),
    ]
    v2_map = struct.pack(">III", 17, 1, len(v2_entries)) + b"".join(k + v for k, v in v2_entries)
    v2_entry = struct.pack(">I", 6) + struct.pack(">I", 0) + key_xdr[4:] + v2_map
    decoded_v2 = wire.decode_stream_channel_xdr(base64.b64encode(v2_entry).decode("ascii"), latest_ledger=100)
    assert decoded_v2.channel_id == 43
    assert decoded_v2.status == "Open"
    assert decoded_v2.tier == wire.CHANNEL_TIER_UNVERIFIED_RELAY


# ---------------------------------------------------------------------------
# Test 8: Nova Caching, Claude 4.6/5.5 Prefill, Region Hygiene & PR4 Parity
# ---------------------------------------------------------------------------


def test_bedrock_hardening_nova_cache_prefill_region_and_validation(client: TestClient) -> None:
    catalog = cat.BedrockModelCatalog(cat.DEFAULT_EU_NORTH_1_MODELS, region="eu-north-1")
    nova_lite = catalog.resolve("nova-lite")
    nova_micro = catalog.resolve("nova-micro")
    claude_46 = catalog.resolve("claude-opus-4-6")

    # Nova caching minimums = 1536 and NO tool cachePoint; Claude HAS tool cachePoint
    assert nova_lite.cache_min_tokens == 1_536
    assert nova_micro.cache_min_tokens == 1_536
    assert nova_lite.supports_tool_cache_point is False
    assert claude_46.supports_tool_cache_point is True
    assert claude_46.supports_assistant_prefill is False

    tools = [{"type": "function", "function": {"name": "read_file", "parameters": {"type": "object"}}}]
    # 5,000 chars (~1,250 tokens): below Nova's 1,536 threshold -> NO cachePoint
    mid_sys = "A" * 5_000
    nova_mid = brs.translate_openai_to_bedrock_converse(
        spec=nova_lite,
        messages=[{"role": "system", "content": mid_sys}, {"role": "user", "content": "Hi"}],
        max_tokens=64,
        tools=tools,
        enable_prompt_caching=True,
    )
    assert all("cachePoint" not in b for b in nova_mid["system"])
    assert all("cachePoint" not in t for t in nova_mid["toolConfig"]["tools"])

    # 8,000 chars (~2,000 tokens): >= 1,536 -> cachePoint on system ONLY, NEVER in toolConfig.tools for Nova
    big_sys = "A" * 8_000
    nova_big = brs.translate_openai_to_bedrock_converse(
        spec=nova_lite,
        messages=[{"role": "system", "content": big_sys}, {"role": "user", "content": "Hi"}],
        max_tokens=64,
        tools=tools,
        enable_prompt_caching=True,
    )
    assert nova_big["system"][-1] == {"cachePoint": {"type": "default"}}
    assert all("cachePoint" not in t for t in nova_big["toolConfig"]["tools"])

    # Claude 4.6 rejects trailing assistant prefill BEFORE HTTP 402
    r_prefill = client.post(
        "/api/mpp/stream",
        json={
            "model": "claude-opus-4-6",
            "messages": [
                {"role": "user", "content": "Start JSON"},
                {"role": "assistant", "content": "{"},
            ],
        },
    )
    assert r_prefill.status_code == 400
    assert r_prefill.json()["error_code"] == "invalid_request"

    # Invalid Bedrock tool name and invalid tool_call_id rejected with 422
    assert (
        client.post(
            "/api/mpp/stream",
            json={
                "prompt": "Hi",
                "tools": [{"type": "function", "function": {"name": "bad.tool", "parameters": {"type": "object"}}}],
            },
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/api/mpp/stream",
            json={
                "messages": [
                    {"role": "user", "content": "Hi"},
                    {"role": "tool", "tool_call_id": "bad id!", "content": "x"},
                ]
            },
        ).status_code
        == 422
    )

    # Single-Region hygiene: loading catalog for us-east-1 drops all eu.* profiles; IN_REGION_ONLY drops profiles
    us_cat = cat.load_catalog_from_env(region="us-east-1")
    assert len(us_cat.models) > 0
    assert all(not s.bedrock_model_id.startswith("eu.") for s in us_cat.models)
    with patch.dict(os.environ, {"STARCAST_BEDROCK_IN_REGION_ONLY": "1"}):
        in_reg_cat = cat.load_catalog_from_env(region="eu-north-1")
        assert all(s.access_type == "on_demand" for s in in_reg_cat.models)

    # PR #4 parity on Tier B: pre-402 context overflow, ensure_ascii=False Cyrillic, mock tool delta arguments=""
    r_ovf = client.post(
        "/api/mpp/stream",
        json={"model": "gpt-oss-120b", "prompt": "word " * 140_000, "max_new_tokens": 64},
    )
    assert r_ovf.status_code == 400 and r_ovf.json()["error_code"] == "context_length_exceeded"

    cyrillic = "Платёжный канал работает. " * 4_000  # ~104k chars, ~30k tokens (< 128k)
    assert client.post("/api/mpp/stream", json={"model": "gpt-oss-120b", "prompt": cyrillic}).status_code == 402

    # OpenAI content array accepted
    assert (
        client.post(
            "/api/mpp/stream",
            json={"messages": [{"role": "user", "content": [{"type": "text", "text": "Part 1"}]}]},
        ).status_code
        == 402
    )


# ---------------------------------------------------------------------------
# Test 9: reasoningContent Streaming & Per-Model USDC Margin Pricing
# ---------------------------------------------------------------------------


def test_reasoning_content_dynamic_pricing_and_multi_model_floor(client: TestClient) -> None:
    fake_client = _FakeBedrockClient()
    orig_mock = brs.runtime.mock_mode
    orig_client = brs.runtime.bedrock_client
    seed, pk = ed25519_keypair_from_seed(hashlib.sha256(b"bedrock-reasoning-pricing").digest())

    # 9a. reasoningContent + redactedContent + dynamic pricing receipt metadata
    fake_client.next_events = [
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"reasoningContent": {"text": "Step 1. "}}}},
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"reasoningContent": {"redactedContent": b"opaque"}}}},
        {"contentBlockDelta": {"contentBlockIndex": 1, "delta": {"text": "Final answer."}}},
        {"messageStop": {"stopReason": "end_turn"}},
        {
            "metadata": {
                "usage": {
                    "inputTokens": 1000,
                    "outputTokens": 25,
                    "totalTokens": 1025,
                    "cacheReadInputTokens": 500,
                    "cacheWriteInputTokens": 0,
                },
                "metrics": {"latencyMs": 95},
            }
        },
    ]

    with patch.dict(os.environ, {"MPP_DYNAMIC_PRICING": "0"}):
        assert client.get("/api/mpp/info").json()["price_per_token_stroops"] == 10  # flat default: $1.00 per 1M tokens

    with patch.dict(
        os.environ,
        {
            "MPP_VERIFY_ONCHAIN": "0",
            "MPP_ALLOW_UNSTRICT_VOUCHERS": "1",
            "MPP_DYNAMIC_PRICING": "1",
            "MPP_MARGIN_MULTIPLIER": "1.10",
        },
    ):
        # Verify per-model pricing exposed in /api/mpp/info and /v1/models
        info = client.get("/api/mpp/info").json()
        models_by_alias = {m["alias"]: m for m in info["models"]}
        opus_price = models_by_alias["claude-opus-4-6"]["output_price_per_token_stroops"]
        micro_price = models_by_alias["nova-micro"]["output_price_per_token_stroops"]
        # USDC units per token = ceil(usd_per_1m * margin * 10): opus $27.50 -> ceil(302.5) = 303, nova-micro $0.152 -> ceil(1.672) = 2
        assert opus_price == 303 and micro_price == 2 and opus_price > micro_price
        assert "xlm_usd_rate" not in info and all("xlm_usd_rate" not in m for m in info["models"])
        assert (info["token_contract_id"], info["asset_code"]) == (wire.DEFAULT_PAYMENT_TOKEN_ID, "USDC")
        challenge = client.post("/api/mpp/stream", json={"prompt": "Unpaid"}).json()["mpp_challenge"]
        assert (challenge["token_contract_id"], challenge["asset_code"]) == (wire.DEFAULT_PAYMENT_TOKEN_ID, "USDC")
        assert "xlm_usd_rate" not in challenge["model_pricing"]

        # Multi-model underpricing prevention: open channel at nova-micro price (10), then try claude-opus-4-6 -> 400!
        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "model": "nova-micro",
                "channel_id": 1401,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": 50_000,
                "price_per_token_stroops": 10,
                "max_new_tokens": 4,
                "prompt": "Cheap turn",
            },
        ) as resp:
            assert resp.status_code == 200
            parse_sse_events(resp)

        r_arb = client.post(
            "/api/mpp/stream",
            json={
                "model": "claude-opus-4-6",
                "channel_id": 1401,
                "client_ed25519_pk_hex": pk.hex(),
                "max_new_tokens": 4,
                "prompt": "Try expensive model on cheap channel",
            },
        )
        assert r_arb.status_code == 400

        # Live mocked reasoningContent turn
        try:
            brs.runtime.mock_mode = False
            brs.runtime.bedrock_client = fake_client
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={
                    "model": "claude-opus-4-6",
                    "channel_id": 1402,
                    "client_ed25519_pk_hex": pk.hex(),
                    "deposit_stroops": 200_000,
                    "price_per_token_stroops": opus_price,
                    "max_new_tokens": 32,
                    "prompt": "Think step by step",
                },
            ) as resp:
                assert resp.status_code == 200
                ev = parse_sse_events(resp)
            toks = [d for e, d in ev if e == "token"]
            assert len(toks) == 2
            assert toks[0].get("in_think") is True and toks[0]["token_text"] == "Step 1. "
            assert toks[1].get("in_think") is not True and toks[1]["token_text"] == "Final answer."
            rec = [d for e, d in ev if e == "receipt"][0]
            assert rec["think_text"] == "Step 1."
            assert rec["answer_text"] == "Final answer."
            assert rec["bedrock_usage"]["reasoning_chunks"] == 1
            assert rec["bedrock_usage"]["redacted_reasoning_blocks"] == 1
            assert rec["bedrock_usage"]["output_tokens"] == 25
            assert rec["bedrock_usage"]["metadata_usage_received"] is True
            assert rec["bedrock_usage"]["latency_ms"] == 95
            assert rec["bedrock_usage"]["output_token_delta"] == 25 - 2
            assert rec["pricing"]["estimated_cost_stroops"] > 0
            assert rec["response_hash"] == wire.compute_canonical_response_hash(rec["full_text"])
        finally:
            brs.runtime.mock_mode = orig_mock
            brs.runtime.bedrock_client = orig_client


# ---------------------------------------------------------------------------
# Test 10: Voucher Integrity, 413 Cap, On-Chain Fail-Closed & Error Sanitization
# ---------------------------------------------------------------------------


def test_voucher_integrity_413_onchain_and_error_sanitization(client: TestClient) -> None:
    seed, pk = ed25519_keypair_from_seed(hashlib.sha256(b"bedrock-sec-hardening").digest())
    zero32 = "00" * 32

    # 1. HTTP 413 body limit before Pydantic runs
    with patch.dict(os.environ, {"MPP_MAX_BODY_BYTES": "512"}):
        r413 = client.post("/api/mpp/stream", json={"prompt": "Z" * 1024})
        assert r413.status_code == 413 and r413.json()["error_code"] == "payload_too_large"

    # 2. Zero-stroop voucher & forged final hash & superseded stream rejected with 400
    ch_id = 1450
    with client.stream(
        "POST",
        "/api/mpp/stream",
        json={
            "prompt": "Turn 1",
            "channel_id": ch_id,
            "client_ed25519_pk_hex": pk.hex(),
            "deposit_stroops": 100_000,
            "price_per_token_stroops": 1000,
            "max_new_tokens": 6,
        },
    ) as resp:
        ev1 = parse_sse_events(resp)
    rec1 = [d for e, d in ev1 if e == "receipt"][0]
    sid1 = rec1["stream_id"]
    ctok1 = rec1["channel_cumulative_tokens"]
    camt1 = rec1["channel_cumulative_amount_stroops"]

    # Zero-stroop voucher -> 400
    assert (
        client.post(
            "/api/mpp/voucher",
            json={
                "stream_id": sid1,
                "channel_id": ch_id,
                "voucher_seq": 1,
                "cumulative_tokens": ctok1,
                "cumulative_amount_stroops": 0,
                "trace_root_hex": zero32,
                "response_hash_hex": zero32,
                "client_sig_hex": sign_mpp_voucher(seed, ch_id, 1, ctok1, 0, zero32, zero32).hex(),
            },
        ).status_code
        == 400
    )

    # Forged trace_root on final voucher -> 400
    bad_tr = "99" * 32
    assert (
        client.post(
            "/api/mpp/voucher",
            json={
                "stream_id": sid1,
                "channel_id": ch_id,
                "voucher_seq": 1,
                "cumulative_tokens": ctok1,
                "cumulative_amount_stroops": camt1,
                "trace_root_hex": bad_tr,
                "response_hash_hex": rec1["response_hash"],
                "client_sig_hex": sign_mpp_voucher(seed, ch_id, 1, ctok1, camt1, bad_tr, rec1["response_hash"]).hex(),
            },
        ).status_code
        == 400
    )

    # Overflow channel_id >= 2**64 -> 422
    assert (
        client.post(
            "/api/mpp/voucher",
            json={
                "stream_id": sid1,
                "channel_id": 2**64,
                "voucher_seq": 1,
                "cumulative_tokens": ctok1,
                "cumulative_amount_stroops": camt1,
                "trace_root_hex": zero32,
                "response_hash_hex": zero32,
                "client_sig_hex": "00" * 64,
            },
        ).status_code
        == 422
    )

    # 3. Live mode fail-closed on-chain verification + AWS error ARN redaction
    class FakeVerifier:
        def __init__(self) -> None:
            self.record: Optional[wire.OnChainChannelRecord] = None
            self.error: Optional[wire.OnChainVerificationError] = None

        def get_verified_channel(self, **kwargs: Any) -> wire.OnChainChannelRecord:
            if self.error is not None:
                raise self.error
            assert self.record is not None
            return self.record

    fake_verifier = FakeVerifier()
    fake_client = _FakeBedrockClient()
    orig_mock = brs.runtime.mock_mode
    orig_client = brs.runtime.bedrock_client

    with patch.object(brs.runtime, "channel_verifier", fake_verifier):
        try:
            brs.runtime.mock_mode = False
            brs.runtime.bedrock_client = fake_client

            # Missing channel on-chain -> 402
            fake_verifier.error = wire.OnChainVerificationError(402, "Channel not found")
            assert (
                client.post(
                    "/api/mpp/stream",
                    json={"prompt": "Hi", "channel_id": 1460, "client_ed25519_pk_hex": pk.hex()},
                ).status_code
                == 402
            )

            # Verified channel + AWS AccessDeniedException with ARN -> ARN & 12-digit project ID redacted!
            fake_verifier.error = None
            fake_verifier.record = wire.OnChainChannelRecord(
                channel_id=1461,
                client="GCLIENT",
                client_ed25519_pk_hex=pk.hex(),
                provider=brs._provider_address(),
                token=wire.DEFAULT_PAYMENT_TOKEN_ID,
                model_slot=3,
                deposit_stroops=100_000,
                price_per_token_stroops=1000,
                status="Open",
                expiry_ledger=9_999_999,
                latest_ledger=1_000,
                tier=wire.CHANNEL_TIER_UNVERIFIED_RELAY,
            )
            fake_client.next_exception = ClientError(
                {
                    "Error": {
                        "Code": "AccessDeniedException",
                        "Message": (
                            "User: arn:aws:sts::123456789012:assumed-role/StarcastRelay/s1 "
                            "is not authorized to perform bedrock:InvokeModelWithResponseStream"
                        ),
                    }
                },
                "ConverseStream",
            )
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={
                    "model": "gpt-oss-120b",
                    "channel_id": 1461,
                    "client_ed25519_pk_hex": pk.hex(),
                    "max_new_tokens": 16,
                    "prompt": "Trigger access denied",
                },
            ) as resp:
                assert resp.status_code == 200
                ev_ad = parse_sse_events(resp)
            errs = [d for e, d in ev_ad if e == "error"]
            assert len(errs) == 1 and errs[0]["error"] == "model_access_denied"
            assert "123456789012" not in errs[0]["detail"]
            assert "arn:aws:" not in errs[0]["detail"]

            # Inflated topup claim (> on-chain 100_000) rejected with 400; valid topup synced to on-chain 150_000
            assert (
                client.post(
                    "/api/mpp/channel/topup",
                    json={"channel_id": 1461, "new_deposit_stroops": 500_000, "client_ed25519_pk_hex": pk.hex()},
                ).status_code
                == 400
            )
            fake_verifier.record = wire.OnChainChannelRecord(
                channel_id=1461,
                client="GCLIENT",
                client_ed25519_pk_hex=pk.hex(),
                provider=brs._provider_address(),
                token=wire.DEFAULT_PAYMENT_TOKEN_ID,
                model_slot=3,
                deposit_stroops=150_000,
                price_per_token_stroops=1000,
                status="Open",
                expiry_ledger=9_999_999,
                latest_ledger=1_000,
                tier=wire.CHANNEL_TIER_UNVERIFIED_RELAY,
            )
            now_ts = int(time.time())
            sig = ed25519_sign(seed, wire.build_topup_preimage(1461, now_ts, 150_000))
            r_top = client.post(
                "/api/mpp/channel/topup",
                json={"channel_id": 1461, "new_deposit_stroops": 150_000, "client_ed25519_pk_hex": pk.hex()},
                headers={"x-mpp-client-pk": pk.hex(), "x-mpp-timestamp": str(now_ts), "x-mpp-signature": sig.hex()},
            )
            assert r_top.status_code == 200 and r_top.json()["deposit_stroops"] == 150_000

            # With MPP_VERIFY_ONCHAIN=0 in live mode, unsigned top-up is rejected with 401
            with patch.dict(os.environ, {"MPP_VERIFY_ONCHAIN": "0"}):
                assert (
                    client.post(
                        "/api/mpp/channel/topup",
                        json={"channel_id": 1461, "new_deposit_stroops": 200_000, "client_ed25519_pk_hex": pk.hex()},
                    ).status_code
                    == 401
                )
                sig200 = ed25519_sign(seed, wire.build_topup_preimage(1461, now_ts, 200_000))
                r_top2 = client.post(
                    "/api/mpp/channel/topup",
                    json={"channel_id": 1461, "new_deposit_stroops": 200_000, "client_ed25519_pk_hex": pk.hex()},
                    headers={"x-mpp-client-pk": pk.hex(), "x-mpp-timestamp": str(now_ts), "x-mpp-signature": sig200.hex()},
                )
                assert r_top2.status_code == 200 and r_top2.json()["deposit_stroops"] == 200_000
        finally:
            brs.runtime.mock_mode = orig_mock
            brs.runtime.bedrock_client = orig_client


# ---------------------------------------------------------------------------
# Test 11: Wave 2 v2 Vouchers (184B Vector), Tier B Metadata & Tier Guard
# ---------------------------------------------------------------------------


def test_v2_voucher_domain_separation_and_tier_b_settlement(client: TestClient) -> None:
    # 1. Exact 184B vector parity with the v1 channel contract (#67)
    net_id = wire.network_id_from_passphrase("Test SDF Network ; September 2015")
    c32 = wire.decode_stellar_contract_id_32("CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH")
    pre = wire.build_voucher_preimage_v2(
        network_id_bytes=net_id,
        channel_contract_id_32=c32,
        channel_id=7,
        voucher_seq=42,
        cumulative_tokens=128,
        cumulative_amount=25_600_000,
        trace_root_bytes=bytes([0xAA]) * 32,
        response_hash_bytes=bytes([0x55]) * 32,
    )
    assert pre.hex() == (
        "425453525f4d50505f564f5543485f32"
        "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472"
        "a7809101bc78cf174cc9905fe27ffeb0bd61fc3f19a0a0d34a9720550b1b5b77"
        "0000000000000007000000000000002a00000000000000800000000000000000000000000186a000"
        + ("aa" * 32)
        + ("55" * 32)
    )

    # 2. Tier B /api/mpp/info and 402 advertise voucher_version=2, channel_tier="unverified_relay", settlement_mode="unilateral_relay_v2"
    info = client.get("/api/mpp/info").json()
    assert info["voucher_version"] == 2
    assert info["network_id_hex"] == net_id.hex()
    assert info["channel_tier"] == "unverified_relay"
    assert info["settlement_mode"] == "unilateral_relay_v2"
    r402 = client.post("/api/mpp/stream", json={"prompt": "Probe v2 Tier B"})
    assert r402.status_code == 402
    ch402 = r402.json()["mpp_challenge"]
    assert ch402["voucher_version"] == 2
    assert ch402["network_id_hex"] == net_id.hex()
    assert ch402["channel_tier"] == "unverified_relay"
    assert ch402["settlement_mode"] == "unilateral_relay_v2"

    # 3. Cross-version / cross-network / cross-contract vouchers rejected with 401
    seed, pk = ed25519_keypair_from_seed(hashlib.sha256(b"bedrock-v2-domain-sep").digest())
    ch_id = 1480
    with client.stream(
        "POST",
        "/api/mpp/stream",
        json={
            "prompt": "Domain sep Tier B",
            "channel_id": ch_id,
            "client_ed25519_pk_hex": pk.hex(),
            "deposit_stroops": 50_000,
            "max_new_tokens": 4,
        },
    ) as resp:
        ev = parse_sse_events(resp)
    rec = [d for e, d in ev if e == "receipt"][0]
    base_v = {
        "stream_id": rec["stream_id"],
        "channel_id": ch_id,
        "voucher_seq": 1,
        "cumulative_tokens": rec["channel_cumulative_tokens"],
        "cumulative_amount_stroops": rec["channel_cumulative_amount_stroops"],
        "trace_root_hex": rec["trace_root"],
        "response_hash_hex": rec["response_hash"],
    }
    s_v1 = sign_mpp_voucher(seed, ch_id, 1, base_v["cumulative_tokens"], base_v["cumulative_amount_stroops"], rec["trace_root"], rec["response_hash"], voucher_version=1)
    assert client.post("/api/mpp/voucher", json={**base_v, "client_sig_hex": s_v1.hex()}).status_code == 401
    s_main = sign_mpp_voucher(seed, ch_id, 1, base_v["cumulative_tokens"], base_v["cumulative_amount_stroops"], rec["trace_root"], rec["response_hash"], voucher_version=2, network_passphrase="Public Global Stellar Network ; September 2015")
    assert client.post("/api/mpp/voucher", json={**base_v, "client_sig_hex": s_main.hex()}).status_code == 401
    s_other_c = sign_mpp_voucher(seed, ch_id, 1, base_v["cumulative_tokens"], base_v["cumulative_amount_stroops"], rec["trace_root"], rec["response_hash"], voucher_version=2, channel_contract_id="CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2")
    assert client.post("/api/mpp/voucher", json={**base_v, "client_sig_hex": s_other_c.hex()}).status_code == 401
    s_ok = sign_mpp_voucher(seed, ch_id, 1, base_v["cumulative_tokens"], base_v["cumulative_amount_stroops"], rec["trace_root"], rec["response_hash"], voucher_version=2)
    r_ok = client.post("/api/mpp/voucher", json={**base_v, "client_sig_hex": s_ok.hex()})
    assert r_ok.status_code == 200 and r_ok.json()["voucher_version"] == 2

    # 4. Tier B on-chain verifier rejects OpmlVerified channels (400) and accepts UnverifiedRelay
    opml_rec = wire.OnChainChannelRecord(
        channel_id=1481,
        client="GCLIENT",
        client_ed25519_pk_hex=pk.hex(),
        provider=brs._provider_address(),
        token=wire.DEFAULT_PAYMENT_TOKEN_ID,
        model_slot=3,
        deposit_stroops=50_000,
        price_per_token_stroops=1000,
        status="Open",
        expiry_ledger=9_999_999,
        latest_ledger=1_000,
        tier=wire.CHANNEL_TIER_OPML_VERIFIED,
    )
    real_verifier = wire.SorobanChannelVerifier(fetch_fn=lambda _cid, _c: opml_rec)
    orig_mock = brs.runtime.mock_mode
    with patch.object(brs.runtime, "channel_verifier", real_verifier):
        try:
            brs.runtime.mock_mode = False
            r_wrong_tier = client.post(
                "/api/mpp/stream",
                json={"prompt": "Wrong tier", "channel_id": 1481, "client_ed25519_pk_hex": pk.hex()},
            )
            assert r_wrong_tier.status_code == 400
            assert "tier" in r_wrong_tier.text.lower()
        finally:
            brs.runtime.mock_mode = orig_mock


# ---------------------------------------------------------------------------
# Test 11: Unified Vault Leases
# ---------------------------------------------------------------------------


def test_vault_rolling_lease_across_chats(_client: TestClient) -> None:
    run_gateway_lease_scenario(brs, brs.MPP_CHANNEL_TIER)


def test_vault_live_mode(_client: TestClient) -> None:
    """Vault mode through the real ConverseStream branch, with only the Bedrock client faked."""
    fake_client = _FakeBedrockClient()
    fake_client.next_events = [
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": f" chunk{i}"}}} for i in range(12)
    ] + [{"messageStop": {"stopReason": "end_turn"}}]
    with patch.object(brs.runtime, "bedrock_client", fake_client):
        run_gateway_live_scenario(brs, brs.MPP_CHANNEL_TIER)


def test_usdc_unit_pricing() -> None:
    """USDC units (1e-7 USD) per token = ceil(usd_per_1m * margin * 10), at least 1, in exact Decimal math."""
    price = cat.usd_per_1m_to_stroops_per_token
    assert price(1.0, 1.0) == 10  # $1.00 per 1M tokens
    assert price(25.0, 1.10) == 275
    assert price(0.6, 1.10) == 7  # 6.6 rounds up
    assert price(3.0, 1.10) == 33  # float 3.0 * 1.1 * 1e7 / 1e6 is 33.00000000000001 and would round up to 34
    assert price(0.035, 1.10) == 1  # 0.385 hits the $0.10 per 1M floor
    assert price(0.0, 1.10) == 1
    assert price(1.0, 0.5) == 11  # margins below 1.0 fall back to the 1.10 default
    spec = cat.BedrockModelCatalog(cat.DEFAULT_EU_NORTH_1_MODELS, region="eu-north-1").resolve("claude-opus-4-6")
    # 1000 input ($5.50) + 500 output ($27.50) = $0.01925, x 1.10 = $0.021175 = 211_750 units
    assert spec.estimate_turn_cost_stroops(input_tokens=1000, output_tokens=500, margin_multiplier=1.10) == 211_750
    assert not hasattr(cat, "configured_xlm_usd_rate")


# ---------------------------------------------------------------------------
# Test 12: Reply limits and keepalives
# ---------------------------------------------------------------------------


def test_reply_cap_and_sse_keepalive() -> None:
    with patch.dict(os.environ):
        for raw, expected in ((None, 128_000), ("4096", 4096), ("128000", 128_000), ("128001", 128_000), ("x", 128_000)):
            os.environ.pop("MPP_MAX_NEW_TOKENS_CAP", None)
            if raw is not None:
                os.environ["MPP_MAX_NEW_TOKENS_CAP"] = raw
            assert brs._max_new_tokens_cap() == expected, raw
            assert brs.MppStreamRequest(prompt="hi").max_new_tokens == 4096, raw
        os.environ["MPP_MAX_NEW_TOKENS_CAP"] = "300"
        assert brs.MppStreamRequest(prompt="hi").max_new_tokens == 300

    produced: List[str] = []
    closed: List[bool] = []

    async def frames(silence_sec: float):
        try:
            for name in ("meta", "token", "receipt"):
                if name == "token":
                    await asyncio.sleep(silence_sec)
                produced.append(name)
                yield name
        finally:
            closed.append(True)

    async def scenario() -> None:
        assert [f async for f in brs._with_keepalive(frames(0), 5.0)] == ["meta", "token", "receipt"]

        got = [f async for f in brs._with_keepalive(frames(0.35), 0.1)]
        assert [f for f in got if f != ": keepalive\n\n"] == ["meta", "token", "receipt"]
        assert got[1] == ": keepalive\n\n" and 2 <= got.count(": keepalive\n\n") <= 4, got

        # Nothing is produced (and so counted as delivered) before the client takes the last frame.
        produced.clear()
        closed.clear()
        slow_reader = brs._with_keepalive(frames(0), 0.01)
        assert await slow_reader.__anext__() == "meta"
        await asyncio.sleep(0.05)
        assert produced == ["meta"]
        await slow_reader.aclose()
        assert closed == [True]

        # A client that leaves during a silence stops the upstream work.
        closed.clear()
        leaving = brs._with_keepalive(frames(60), 0.01)
        assert await leaving.__anext__() == "meta"
        assert await leaving.__anext__() == ": keepalive\n\n"
        await leaving.aclose()
        await asyncio.sleep(0.01)
        assert closed == [True]

        async def breaking(text: str):
            try:
                yield "meta"
                await asyncio.sleep(60)
            finally:
                raise RuntimeError(text)

        leaving = brs._with_keepalive(breaking("Dear Kim"), 0.01)
        assert [await leaving.__anext__(), await leaving.__anext__()] == ["meta", ": keepalive\n\n"]
        await leaving.aclose()
        await asyncio.sleep(0.01)

        async def failing():
            yield "meta"
            raise RuntimeError("upstream broke")

        seen: List[str] = []
        try:
            async for f in brs._with_keepalive(failing(), 5.0):
                seen.append(f)
        except RuntimeError as exc:
            assert str(exc) == "upstream broke" and seen == ["meta"]
        else:
            raise AssertionError("errors must reach the caller")

    with contextlib.redirect_stderr(io.StringIO()) as log:
        asyncio.run(scenario())
    # Both errors are logged, the normal ends aren't, and what an error says stays out.
    logged = log.getvalue().split("[starcast-bedrock] ")[1:]
    assert ["RuntimeError" in entry for entry in logged] == [True, True], log.getvalue()
    assert "in breaking" in logged[0] and "in failing" in logged[1] and "Kim" not in logged[0], logged


# ---------------------------------------------------------------------------
# Runner
# ---------------------------------------------------------------------------


def test_web_search_info_and_paid_turns_do_not_inject_tool(client: TestClient) -> None:
    info = client.get("/api/mpp/info").json()
    assert "web_search" in info
    assert isinstance(info["web_search"]["enabled"], bool)
    assert info["web_search"]["mode"] in ("tool", "off")

    # Even if search is on and a legacy client sends `web_search: true`,
    # paid turns never inject a server-side `web_search` tool and stay unaffected (HTTP 402
    # without channel/lease, or clean paid stream with channel).
    with patch.dict(os.environ, {"STARCAST_SEARCH_URL": "http://127.0.0.1:8890"}):
        info_on = client.get("/api/mpp/info").json()
        assert info_on["web_search"]["enabled"] is True
        assert info_on["web_search"]["mode"] == "tool"
        resp = client.post(
            "/api/mpp/stream",
            json={"model": info["model_id"], "prompt": "Paid legacy search field", "web_search": True},
        )
        assert resp.status_code == 402, resp.text
        assert "mpp_challenge" in resp.json()

        # Paid stream on an open channel completes normally with zero search tool injection or sources.
        _, pk = ed25519_keypair_from_seed(b"\x55" * 32)
        paid = client.post(
            "/api/mpp/stream",
            json={
                "model": info["model_id"],
                "prompt": "What is the latest version right now?",
                "channel_id": 9991,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": 5_000_000,
                "price_per_token_stroops": info["price_per_token_stroops"],
                "web_search": True,
            },
        )
        assert paid.status_code == 200, paid.text
        ev = parse_sse_events(paid)
        ev_names = [n for n, _ in ev]
        assert "status" not in ev_names and "sources" not in ev_names
        rec = next(p for n, p in ev if n == "receipt")
        assert "sources" not in rec and not rec.get("tool_calls")


def test_search_is_not_eligible_with_attached_files(_client: TestClient) -> None:
    spec = cat.BedrockModelCatalog(cat.DEFAULT_EU_NORTH_1_MODELS, region="eu-north-1", model_slot=3).default_spec
    assert spec.supports_tools
    question = {"role": "user", "content": "What is the latest version right now?"}
    body = "Dana Reyes: diabetes, 2026"
    assert len(body) == 26
    short_file = {"role": "user", "content": f"What is this?\n\n--- Attached file: a.txt ---\n{body}\n--- End of a.txt ---"}
    answer = {"role": "assistant", "content": "Put it below a line like `--- Attached file: a.txt ---`."}

    with patch.dict(os.environ, {"STARCAST_SEARCH_URL": "http://127.0.0.1:8890"}):
        assert brs._search_eligible(spec, [question], None, None) is True
        assert brs._search_eligible(spec, [question, answer, question], None, "auto") is True
        assert brs._search_eligible(spec, [short_file], None, None) is False
        assert brs._search_eligible(spec, [short_file, answer, question], None, "auto") is False
        # What ruled it out before still does.
        assert brs._search_eligible(spec, [question], None, "none") is False
        assert brs._search_eligible(spec, [question], [{"type": "function"}], None) is False
        assert brs._search_eligible(replace(spec, supports_tools=False), [question], None, None) is False
    with patch.dict(os.environ, {"STARCAST_WEB_SEARCH_ENABLED": "0"}):
        assert brs._search_eligible(spec, [question], None, None) is False


def main() -> int:
    tests = [
        ("Voucher and response hash bytes", test_voucher_and_hash_bytes),
        ("Catalog allowlist, resolution & overrides", test_catalog_resolution_and_overrides),
        ("OpenAI -> Bedrock Converse translation", test_openai_to_bedrock_translation),
        ("Soroban XDR channel key & StreamChannel roundtrip", test_soroban_xdr_channel_encoding_and_decoding),
        ("USDC unit pricing", test_usdc_unit_pricing),
        ("Reply cap & SSE keepalive", test_reply_cap_and_sse_keepalive),
    ]
    client_tests = [
        ("Tier B endpoints, multi-model channel & strict vouchers", test_tier_b_endpoints_and_multimodel_channel),
        ("Mocked boto3 converse_stream events, cache metrics, stop & errors", test_mocked_boto3_converse_stream_events_and_errors),
        ("Nova caching, Claude prefill, Region hygiene & PR4 parity", test_bedrock_hardening_nova_cache_prefill_region_and_validation),
        ("reasoningContent streaming, USDC margin pricing & multi-model floor", test_reasoning_content_dynamic_pricing_and_multi_model_floor),
        ("Voucher integrity, 413 cap, on-chain admission & error sanitization", test_voucher_integrity_413_onchain_and_error_sanitization),
        ("Wave 2 v2 vouchers, domain separation & Tier B settlement", test_v2_voucher_domain_separation_and_tier_b_settlement),
        ("Vault rolling lease across chats, vouchers & release", test_vault_rolling_lease_across_chats),
        ("Vault lease on the live ConverseStream path", test_vault_live_mode),
        ("Web search info contract & paid turn non-injection", test_web_search_info_and_paid_turns_do_not_inject_tool),
        ("No web search while a file is attached", test_search_is_not_eligible_with_attached_files),
    ]

    passed = 0
    for name, fn in tests:
        print(f"[RUN]  {name}...")
        fn()
        print(f"[PASS] {name}")
        passed += 1

    with TestClient(brs.app) as client:
        for name, fn in client_tests:
            print(f"[RUN]  {name}...")
            fn(client)
            print(f"[PASS] {name}")
            passed += 1

    print(f"\nALL {passed} BEDROCK RELAY TESTS PASSED!")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
