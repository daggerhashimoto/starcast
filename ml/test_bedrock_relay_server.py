#!/usr/bin/env python3
"""Offline unit and integration test suite for the Starcast Tier B Amazon Bedrock
MPP streaming relay (`ml/bedrock_relay_server.py`, `ml/bedrock_catalog.py`, `ml/mpp_wire.py`).

Verifies:
  1. Bit-exact `mpp_wire.py` <-> `colab_qwen30b_vllm_server.py` 120-byte voucher & hash parity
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
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import struct
import sys
import tempfile
import threading
import time
import traceback
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

os.environ["MPP_MOCK_MODE"] = "1"
os.environ["MPP_MOCK_TOKEN_DELAY_MS"] = "1"
os.environ.setdefault("STARCAST_BEDROCK_REGION", "eu-north-1")

ML_DIR = pathlib.Path(__file__).resolve().parent
if str(ML_DIR) not in sys.path:
    sys.path.insert(0, str(ML_DIR))

from botocore.exceptions import ClientError
from fastapi.testclient import TestClient

import bedrock_catalog as cat
import bedrock_relay_server as brs
import colab_qwen30b_vllm_server as qwen_srv
import mpp_wire as wire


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
) -> bytes:
    preimage = wire.build_voucher_preimage(
        channel_id=channel_id,
        voucher_seq=voucher_seq,
        cumulative_tokens=cumulative_tokens,
        cumulative_amount=cumulative_amount_stroops,
        trace_root_bytes=bytes.fromhex(trace_root_hex),
        response_hash_bytes=bytes.fromhex(response_hash_hex),
    )
    assert len(preimage) == 120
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
# Test 1: Wire Parity with `colab_qwen30b_vllm_server.py`
# ---------------------------------------------------------------------------


def test_wire_parity_with_tier_a() -> None:
    tr = bytes(range(32))
    rh = bytes(range(32, 64))
    p_wire = wire.build_voucher_preimage(99, 12, 128, 128_000, tr, rh)
    p_qwen = qwen_srv.build_voucher_preimage(99, 12, 128, 128_000, tr, rh)
    assert p_wire == p_qwen and len(p_wire) == 120

    tc = [
        {
            "id": "call_1",
            "type": "function",
            "function": {"name": "read", "arguments": '{"path":"README.md"}'},
        }
    ]
    assert wire.compute_canonical_response_hash("hello") == qwen_srv.compute_canonical_response_hash("hello")
    assert wire.compute_canonical_response_hash("hello", tc) == qwen_srv.compute_canonical_response_hash("hello", tc)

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
    assert catalog.resolve("deepseek-v3.2").bedrock_model_id == "deepseek.v3.2"
    assert catalog.resolve("DEEPSEEK.V3.2").alias == "deepseek-v3.2"
    assert catalog.resolve("claude-sonnet-5-5").bedrock_model_id == "eu.anthropic.claude-sonnet-5-5"
    assert catalog.resolve("eu.anthropic.claude-haiku-4-5-20251001-v1:0").alias == "claude-haiku-4-5"

    # Unknown model strictly refused
    try:
        catalog.resolve("global.zai.glm-5.4")
        raise AssertionError("Expected UnknownBedrockModelError for disallowed model")
    except cat.UnknownBedrockModelError as exc:
        assert "global.zai.glm-5.4" in str(exc)

    # Env subset filtering & custom default
    old_models = os.environ.get("STARCAST_BEDROCK_MODELS")
    old_default = os.environ.get("STARCAST_BEDROCK_DEFAULT_MODEL")
    old_file = os.environ.get("STARCAST_BEDROCK_MODELS_FILE")
    try:
        os.environ["STARCAST_BEDROCK_MODELS"] = "deepseek-v3.2,nova-lite"
        os.environ["STARCAST_BEDROCK_DEFAULT_MODEL"] = "nova-lite"
        os.environ.pop("STARCAST_BEDROCK_MODELS_FILE", None)
        filtered = cat.load_catalog_from_env(region="eu-north-1")
        assert filtered.aliases == ["deepseek-v3.2", "nova-lite"]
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
    claude_spec = catalog.resolve("claude-sonnet-5-5")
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
        max_tokens=99_999,
        tools=tools,
        tool_choice={"type": "function", "function": {"name": "read_file"}},
        temperature=0.3,
        top_p=0.9,
        stop=["STOP1", "STOP2"],
        enable_prompt_caching=True,  # prefix is tiny (< 2048 tok) -> no cachePoint injected
    )
    assert payload["modelId"] == "eu.anthropic.claude-sonnet-5-5"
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
    assert "gpt-oss-120b" in ids and "deepseek-v3.2" in ids and "claude-sonnet-5-5" in ids

    # HTTP 402 discovery (default and explicit model)
    r402 = client.post("/api/mpp/stream", json={"prompt": "Probe", "model": "deepseek-v3.2"})
    assert r402.status_code == 402
    assert 'MPP method="stellar-channel"' in r402.headers.get("www-authenticate", "")
    ch = r402.json()["mpp_challenge"]
    assert ch["model_id"] == "deepseek-v3.2"
    assert ch["bedrock_model_id"] == "deepseek.v3.2"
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

    # Turn 2: switch to `deepseek-v3.2` on the SAME channel
    rec2 = run_turn(
        "deepseek-v3.2",
        [{"role": "user", "content": "Turn 2 on DeepSeek"}],
        max_tokens=32,
        expected_prior=16,
    )
    assert rec2["model_id"] == "deepseek-v3.2"
    assert rec2["bedrock_model_id"] == "deepseek.v3.2"
    assert rec2["finish_reason"] == "stop"
    assert rec2["channel_cumulative_tokens"] == 16 + rec2["turn_tokens"]

    # Turn 3: switch to `claude-sonnet-5-5` with tools on the SAME channel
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
        "claude-sonnet-5-5",
        [{"role": "user", "content": "Read README.md"}],
        max_tokens=32,
        expected_prior=rec2["channel_cumulative_tokens"],
        tools=tools,
    )
    assert rec3["model_id"] == "claude-sonnet-5-5"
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
                "model": "claude-sonnet-5-5",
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
        assert fake_client.calls[-1]["modelId"] == "eu.anthropic.claude-sonnet-5-5"
        assert "topP" not in fake_client.calls[-1]["inferenceConfig"]

        tok_events = [d for e, d in events if e == "token"]
        assert len(tok_events) == 6  # 1 text + (name + 2 arg chunks) + (name + `{}`)
        # Verify contiguous tool_call_delta indices (0 and 1, NOT raw Bedrock 1 and 2!)
        tc_indices = [t["tool_call_delta"]["index"] for t in tok_events if "tool_call_delta" in t]
        assert tc_indices == [0, 0, 0, 1, 1]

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
            ("ServiceUnavailableException", "Upstream overloaded", "deepseek-v3.2", "upstream_unavailable"),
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
# Runner
# ---------------------------------------------------------------------------


def main() -> int:
    tests = [
        ("Wire parity with Tier A gateway", test_wire_parity_with_tier_a),
        ("Catalog allowlist, resolution & overrides", test_catalog_resolution_and_overrides),
        ("OpenAI -> Bedrock Converse translation", test_openai_to_bedrock_translation),
    ]
    client_tests = [
        ("Tier B endpoints, multi-model channel & strict vouchers", test_tier_b_endpoints_and_multimodel_channel),
        ("Mocked boto3 converse_stream events, cache metrics, stop & errors", test_mocked_boto3_converse_stream_events_and_errors),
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
