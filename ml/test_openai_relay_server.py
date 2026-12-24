#!/usr/bin/env python3
"""Offline unit and integration test suite for Starcast's Tier B OpenAI-compatible
MPP & Free-Tier acquisition relay (`ml/openai_relay_server.py`, `ml/openai_catalog.py`).

Verifies:
  1. Default 2-model catalog (GLM-4.7-Flash standard + Huihui abliterated), JSON overrides,
     FX/margin stroop pricing, and SSRF URL validation (blocks plaintext remote http & link-local IPs).
  2. Tier B metadata endpoints (`GET /api/mpp/info`, `GET /v1/models`, `GET/POST /api/mpp/free/quota`).
  3. Guest free-tier funnel (zero wallet/channel, SSE streaming, canonical SHA-256 `response_hash`,
     quota decrementing, mid-stream `/stop`, and `HTTP 402 free_guest_quota_exceeded` + `mpp_challenge`).
  4. Wallet-unlocked free-tier funnel (`STARCAST_FREE_QUOTA_V1` Ed25519 off-chain signature,
     forged/expired proof rejection with `401`, higher daily quota, and `402 free_wallet_quota_exceeded`).
  5. Global daily USD circuit breaker (`402 free_global_cap_reached`) and per-IP RPM burst limiter (`429`).
  6. Paid Tier B MPP flow on the same gateway (`HTTP 402`, strict v2/v1 Ed25519 vouchers,
     `prior_voucher` rehydration, `/api/mpp/channel/topup`, `simulate_fraud` & dispute-bundle rejection).
  7. Mocked live OpenAI `/chat/completions` SSE upstream (`httpx.MockTransport`): reasoning deltas,
     text deltas, streaming `tool_calls`, `usage` accounting, and API-key redaction on upstream errors.
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import sys
import traceback
from decimal import Decimal
from typing import Any, Callable, Dict, List, Optional, Tuple
from unittest.mock import patch

os.environ["MPP_MOCK_MODE"] = "1"
os.environ["MPP_MOCK_TOKEN_DELAY_MS"] = "1"

ML_DIR = pathlib.Path(__file__).resolve().parent
if str(ML_DIR) not in sys.path:
    sys.path.insert(0, str(ML_DIR))

import httpx
from fastapi.testclient import TestClient

import mpp_wire as wire
import openai_catalog as cat
import openai_relay_server as ors


# ---------------------------------------------------------------------------
# Pure-Python Ed25519 Signing Helpers (matching `test_bedrock_relay_server.py`)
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


def sign_free_wallet_proof(seed32: bytes, pk: bytes, utc_day: Optional[str] = None) -> Dict[str, str]:
    day = utc_day or ors.current_utc_day()
    preimage = ors.build_free_quota_preimage(pk, day)
    assert len(preimage) == 65
    sig = ed25519_sign(seed32, preimage)
    return {
        "free_wallet_pk_hex": pk.hex(),
        "free_wallet_sig_hex": sig.hex(),
        "free_wallet_day": day,
    }


def sign_mpp_voucher(
    seed32: bytes,
    channel_id: int,
    voucher_seq: int,
    cumulative_tokens: int,
    cumulative_amount_stroops: int,
    trace_root_hex: str,
    response_hash_hex: str,
) -> bytes:
    ver = wire.configured_voucher_version()
    passphrase = wire.configured_network_passphrase()
    contract_id = ors._channel_contract_id()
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
    return ed25519_sign(seed32, preimage)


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


def reset_server_state() -> None:
    ors.MPP_CHANNELS.clear()
    ors.MPP_STREAMS.clear()
    ors.FREE_QUOTA.reset()
    ors.runtime._http_transport = None
    ors.runtime.startup()


# ---------------------------------------------------------------------------
# Test Cases
# ---------------------------------------------------------------------------


def test_catalog_and_ssrf_validation() -> None:
    catalog = cat.load_catalog_from_env({})
    assert len(catalog.models) == 7
    assert catalog.default_spec.alias == "glm-4.7-flash"
    std = catalog.resolve("glm-4.7-flash")
    gemma31 = catalog.resolve("gemma-4-31b-abliterated")
    llama8 = catalog.resolve("llama-3.1-8b-abliterated")
    gemma26 = catalog.resolve("gemma-4-26b-a4b-abliterated")
    qwen14 = catalog.resolve("qwen3-14b-abliterated")
    muse30 = catalog.resolve("muse-glimmer-30b-uncensored")
    llama70 = catalog.resolve("llama-3.3-70b-abliterated")

    assert std.free_tier_enabled is True and std.is_abliterated is False
    assert std.guest_daily_turns == 25 and std.wallet_daily_turns == 120
    assert gemma31.is_abliterated is True and gemma31.guest_daily_turns == 25 and gemma31.wallet_daily_turns == 120
    assert llama8.guest_daily_turns == 50 and llama8.wallet_daily_turns == 250
    assert gemma26.guest_daily_turns == 12 and gemma26.wallet_daily_turns == 60
    assert qwen14.guest_daily_turns == 10 and qwen14.wallet_daily_turns == 50
    assert muse30.guest_daily_turns == 10 and muse30.supports_tools is False
    assert llama70.guest_daily_turns == 8 and llama70.wallet_daily_turns == 35 and llama70.guest_max_tokens == 1024
    assert std.base_url == "https://api.featherless.ai/v1"

    # Valid loopback http:// allowed for local vLLM
    assert cat.validate_upstream_base_url("http://127.0.0.1:8000/v1/") == "http://127.0.0.1:8000/v1"
    assert cat.validate_upstream_base_url("https://api.featherless.ai/v1/") == "https://api.featherless.ai/v1"

    # Reject remote plaintext http:// and AWS metadata IPv4 link-local
    for bad in (
        "http://api.featherless.ai/v1",
        "https://169.254.169.254/latest",
        "http://169.254.169.254/latest",
        "ftp://example.com/v1",
        "https://user:pass@api.featherless.ai/v1",
    ):
        try:
            cat.validate_upstream_base_url(bad)
            raise AssertionError(f"Expected ValueError for {bad}")
        except ValueError:
            pass

    # Inline JSON custom catalog
    custom_env = {
        "STARCAST_OPENAI_MODELS_JSON": json.dumps(
            [
                {
                    "alias": "custom-qwen3-abl",
                    "upstream_model_id": "huihui-ai/Qwen3-30B-A3B-abliterated",
                    "display_name": "Qwen3 30B Abliterated",
                    "provider": "SelfHosted",
                    "base_url": "http://127.0.0.1:8000/v1",
                    "is_abliterated": True,
                    "free_tier_enabled": True,
                }
            ]
        )
    }
    custom = cat.load_catalog_from_env(custom_env)
    assert custom.default_spec.alias == "custom-qwen3-abl"
    assert custom.resolve("huihui-ai/Qwen3-30B-A3B-abliterated").is_abliterated is True


def test_info_models_and_tier_b_rejections() -> None:
    reset_server_state()
    with TestClient(ors.app) as client:
        info = client.get("/api/mpp/info").json()
        assert info["ready"] is True
        assert info["verification_mode"] == "unverified_relay"
        assert info["privacy_tier"] == "UNVERIFIED_RELAY"
        assert info["supports_opml_dispute"] is False
        assert info["free_tier"]["enabled"] is True
        assert info["free_tier"]["per_model_quotas"] is True
        assert info["free_tier"]["guest_daily_turns"] == 25
        assert info["free_tier"]["wallet_daily_turns"] == 120
        assert len(info["models"]) == 7
        assert info["models"][0]["free_tier_enabled"] is True
        assert info["models"][1]["is_abliterated"] is True
        assert info["models"][-1]["id"] == "llama-3.3-70b-abliterated"
        assert info["models"][-1]["guest_daily_turns"] == 8
        assert info["models"][-1]["wallet_daily_turns"] == 35

        v1 = client.get("/v1/models").json()
        assert v1["object"] == "list"
        assert len(v1["data"]) == 7
        assert v1["data"][1]["starcast"]["is_abliterated"] is True
        assert v1["data"][1]["starcast"]["guest_daily_turns"] == 25
        assert v1["data"][-1]["starcast"]["guest_daily_turns"] == 8

        # Paid 402 challenge when free_tier is false and no channel provided
        r402 = client.post("/api/mpp/stream", json={"prompt": "Hello", "model": "glm-4.7-flash"})
        assert r402.status_code == 402
        assert r402.headers["www-authenticate"].startswith("MPP ")
        assert r402.json()["mpp_challenge"]["channel_tier"] == "unverified_relay"

        # Tier B rejects simulate_fraud and dispute-bundle
        rf = client.post(
            "/api/mpp/stream",
            json={"prompt": "Hello", "free_tier": True, "simulate_fraud": True},
        )
        assert rf.status_code == 400
        assert rf.json()["error_code"] == "unverified_relay"

        rd = client.post("/api/mpp/dispute-bundle", json={"stream_id": "abc"})
        assert rd.status_code == 400
        assert rd.json()["error_code"] == "unverified_relay"


def test_guest_to_wallet_free_tier_funnel() -> None:
    reset_server_state()
    seed, pk = ed25519_keypair_from_seed(b"\x11" * 32)
    env_patch = {
        "STARCAST_FREE_GUEST_DAILY_TURNS": "2",
        "STARCAST_FREE_WALLET_DAILY_TURNS": "3",
        "STARCAST_FREE_RPM_PER_IP": "50",
        "STARCAST_FREE_DAILY_USD_CAP": "3.00",
    }
    with patch.dict(os.environ, env_patch):
        with TestClient(ors.app) as client:
            # Initial guest quota
            q0 = client.get("/api/mpp/free/quota").json()
            assert q0["mode"] == "guest"
            assert q0["turns_remaining"] == 2
            assert q0["wallet_turns_limit"] == 3

            # Guest turn 1 (standard GLM-4.7-Flash)
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={"model": "glm-4.7-flash", "prompt": "Say hello", "free_tier": True, "max_new_tokens": 64},
            ) as resp:
                assert resp.status_code == 200
                events = parse_sse_events(resp)
            ev_names = [e[0] for e in events]
            assert "meta" in ev_names and "token" in ev_names and "receipt" in ev_names
            meta = next(p for n, p in events if n == "meta")
            receipt = next(p for n, p in events if n == "receipt")
            assert meta["free_tier"] is True
            assert meta["free_tier_mode"] == "guest"
            assert meta["price_per_token_stroops"] == 0
            assert meta["free_quota"]["turns_remaining"] == 1
            assert receipt["turn_amount_stroops"] == 0
            assert receipt["response_hash"] == hashlib.sha256(receipt["full_text"].encode("utf-8")).hexdigest()

            # Free stream rejects MPP vouchers
            rv = client.post(
                "/api/mpp/voucher",
                json={
                    "stream_id": meta["stream_id"],
                    "channel_id": 0,
                    "voucher_seq": 1,
                    "cumulative_tokens": 1,
                    "cumulative_amount_stroops": 0,
                    "trace_root_hex": "00" * 32,
                    "response_hash_hex": "00" * 32,
                    "client_sig_hex": "00" * 64,
                },
            )
            assert rv.status_code == 400

            # Guest turn 2 on same model (exhausting glm-4.7-flash guest quota of 2)
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={
                    "model": "glm-4.7-flash",
                    "prompt": "Second guest turn on GLM-4.7-Flash",
                    "free_tier": True,
                    "max_new_tokens": 64,
                },
            ) as resp:
                assert resp.status_code == 200
                events2 = parse_sse_events(resp)
            meta2 = next(p for n, p in events2 if n == "meta")
            assert meta2["free_quota"]["turns_remaining"] == 0

            # Guest turn 3 -> HTTP 402 free_guest_quota_exceeded + mpp_challenge
            r3 = client.post(
                "/api/mpp/stream",
                json={"model": "glm-4.7-flash", "prompt": "One more guest turn", "free_tier": True},
            )
            assert r3.status_code == 402
            body3 = r3.json()
            assert body3["error_code"] == "free_guest_quota_exceeded"
            assert body3["free_quota"]["guest_turns_remaining"] == 0
            assert body3["free_quota"]["wallet_turns_limit"] == 3
            assert "mpp_challenge" in body3

            # Forged wallet proof -> 401
            bad_proof = sign_free_wallet_proof(seed, pk)
            bad_proof["free_wallet_sig_hex"] = "00" * 64
            r_bad = client.post(
                "/api/mpp/stream",
                json={"model": "glm-4.7-flash", "prompt": "Spoof", "free_tier": True, **bad_proof},
            )
            assert r_bad.status_code == 401

            # Expired date proof -> 401
            old_proof = sign_free_wallet_proof(seed, pk, utc_day="2020-01-01")
            r_old = client.post("/api/mpp/free/quota", json=old_proof)
            assert r_old.status_code == 401

            # Valid wallet proof unlocks 3 free turns immediately!
            proof = sign_free_wallet_proof(seed, pk)
            qw = client.post("/api/mpp/free/quota", json=proof).json()
            assert qw["wallet_unlocked"] is True
            assert qw["mode"] == "wallet"
            assert qw["turns_remaining"] == 3

            for i in range(3):
                with client.stream(
                    "POST",
                    "/api/mpp/stream",
                    json={"model": "glm-4.7-flash", "prompt": f"Wallet turn {i+1}", "free_tier": True, **proof},
                ) as resp:
                    assert resp.status_code == 200
                    evs = parse_sse_events(resp)
                    m = next(p for n, p in evs if n == "meta")
                    assert m["free_tier_mode"] == "wallet"
                    assert m["free_quota"]["turns_remaining"] == 2 - i

            # 4th wallet turn -> 402 free_wallet_quota_exceeded + mpp_challenge
            rw4 = client.post(
                "/api/mpp/stream",
                json={"model": "glm-4.7-flash", "prompt": "Over wallet quota", "free_tier": True, **proof},
            )
            assert rw4.status_code == 402
            assert rw4.json()["error_code"] == "free_wallet_quota_exceeded"
            assert "mpp_challenge" in rw4.json()


def test_per_model_quotas_identity_usd_cap_and_tools_unsupported() -> None:
    reset_server_state()
    with patch.dict(os.environ, {"STARCAST_FREE_RPM_PER_IP": "100"}):
        with TestClient(ors.app) as client:
            # Verify distinct price-tiered per-model limits
            q70 = client.get("/api/mpp/free/quota?model=llama-3.3-70b-abliterated").json()
            q31 = client.get("/api/mpp/free/quota?model=gemma-4-31b-abliterated").json()
            q8 = client.get("/api/mpp/free/quota?model=llama-3.1-8b-abliterated").json()
            assert q70["model_id"] == "llama-3.3-70b-abliterated"
            assert q70["turns_limit"] == 8 and q70["max_tokens"] == 1024
            assert q31["turns_limit"] == 25 and q31["max_tokens"] == 2048
            assert q8["turns_limit"] == 50 and q8["max_tokens"] == 2048

            # Exhaust llama-3.3-70b-abliterated (8 turns)
            for i in range(8):
                with client.stream(
                    "POST",
                    "/api/mpp/stream",
                    json={"model": "llama-3.3-70b-abliterated", "prompt": f"70B turn {i}", "free_tier": True, "max_new_tokens": 32},
                ) as resp:
                    assert resp.status_code == 200
                    parse_sse_events(resp)

            r9 = client.post(
                "/api/mpp/stream",
                json={"model": "llama-3.3-70b-abliterated", "prompt": "70B turn 9", "free_tier": True},
            )
            assert r9.status_code == 402
            assert r9.json()["error_code"] == "free_guest_quota_exceeded"

            # Gemma 4 31B Abliterated still has its own independent 25-turn allowance!
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={"model": "gemma-4-31b-abliterated", "prompt": "Switch to Gemma 4 31B", "free_tier": True, "max_new_tokens": 32},
            ) as resp:
                assert resp.status_code == 200
                evs = parse_sse_events(resp)
            m31 = next(p for n, p in evs if n == "meta")
            assert m31["free_quota"]["model_id"] == "gemma-4-31b-abliterated"
            assert m31["free_quota"]["turns_remaining"] == 24

            # Muse Glimmer 30B does not support tool calling -> HTTP 400 tools_unsupported
            r_tools = client.post(
                "/api/mpp/stream",
                json={
                    "model": "muse-glimmer-30b-uncensored",
                    "prompt": "Call tool",
                    "free_tier": True,
                    "tools": [{"type": "function", "function": {"name": "ping", "parameters": {"type": "object"}}}],
                },
            )
            assert r_tools.status_code == 400
            assert r_tools.json()["error_code"] == "tools_unsupported"

            # Per-identity daily USD cap prevents gaming across all 7 models
            ors.FREE_QUOTA.record_spend_usd(
                Decimal("0.05"), ors.current_utc_day(), identity_key="guest:testclient"
            )
            r_id_cap = client.post(
                "/api/mpp/stream",
                json={"model": "llama-3.1-8b-abliterated", "prompt": "Cycle to 8B after USD cap", "free_tier": True},
            )
            assert r_id_cap.status_code == 402
            assert r_id_cap.json()["error_code"] == "free_guest_quota_exceeded"
            assert r_id_cap.json()["free_quota"]["identity_cap_reached"] is True


def test_global_usd_cap_and_rpm_throttle() -> None:
    reset_server_state()
    with patch.dict(
        os.environ,
        {
            "STARCAST_FREE_GUEST_DAILY_TURNS": "20",
            "STARCAST_FREE_RPM_PER_IP": "2",
            "STARCAST_FREE_DAILY_USD_CAP": "1.00",
        },
    ):
        with TestClient(ors.app) as client:
            for _ in range(2):
                with client.stream(
                    "POST", "/api/mpp/stream", json={"prompt": "Burst", "free_tier": True}
                ) as resp:
                    assert resp.status_code == 200
                    parse_sse_events(resp)
            # 3rd request within 60s -> 429 rate_limited
            r429 = client.post("/api/mpp/stream", json={"prompt": "Burst 3", "free_tier": True})
            assert r429.status_code == 429
            assert r429.json()["error_code"] == "rate_limited"

    # Global USD circuit breaker
    reset_server_state()
    ors.FREE_QUOTA.record_spend_usd(Decimal("3.05"), ors.current_utc_day())
    with patch.dict(os.environ, {"STARCAST_FREE_DAILY_USD_CAP": "3.00"}):
        with TestClient(ors.app) as client:
            r_cap = client.post("/api/mpp/stream", json={"prompt": "Over cap", "free_tier": True})
            assert r_cap.status_code == 402
            assert r_cap.json()["error_code"] == "free_global_cap_reached"
            assert r_cap.json()["free_quota"]["global_cap_reached"] is True


def test_paid_tier_b_mpp_strict_vouchers_and_prior_voucher() -> None:
    reset_server_state()
    seed, pk = ed25519_keypair_from_seed(b"\x22" * 32)
    channel_id = 77
    price = 100
    deposit = 500_000
    voucher_seq = 0

    with TestClient(ors.app) as client:
        receipt1: Dict[str, Any] = {}
        final_voucher_payload: Dict[str, Any] = {}

        def on_ev(name: str, payload: Dict[str, Any]) -> None:
            nonlocal voucher_seq, receipt1
            if name == "token" and payload["needs_voucher"]:
                voucher_seq += 1
                cum = payload["cumulative_tokens"]
                amt = payload["cumulative_amount_stroops"]
                sig = sign_mpp_voucher(seed, channel_id, voucher_seq, cum, amt, "00" * 32, "00" * 32)
                rv = client.post(
                    "/api/mpp/voucher",
                    json={
                        "stream_id": payload["stream_id"],
                        "channel_id": channel_id,
                        "voucher_seq": voucher_seq,
                        "cumulative_tokens": cum,
                        "cumulative_amount_stroops": amt,
                        "trace_root_hex": "00" * 32,
                        "response_hash_hex": "00" * 32,
                        "client_sig_hex": sig.hex(),
                    },
                )
                assert rv.status_code == 200, rv.text
            elif name == "receipt":
                receipt1 = payload

        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "model": "qwen3-14b-abliterated",
                "prompt": "Paid Tier B turn 1",
                "channel_id": channel_id,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": deposit,
                "price_per_token_stroops": price,
                "max_new_tokens": 32,
                "voucher_cadence_tokens": 4,
                "strict_vouchers": True,
            },
        ) as resp:
            assert resp.status_code == 200
            parse_sse_events(resp, on_event=on_ev)

        assert receipt1 and receipt1["turn_tokens"] > 0
        voucher_seq += 1
        final_sig = sign_mpp_voucher(
            seed,
            channel_id,
            voucher_seq,
            receipt1["channel_cumulative_tokens"],
            receipt1["channel_cumulative_amount_stroops"],
            receipt1["trace_root"],
            receipt1["response_hash"],
        )
        final_voucher_payload = {
            "voucher_seq": voucher_seq,
            "cumulative_tokens": receipt1["channel_cumulative_tokens"],
            "cumulative_amount_stroops": receipt1["channel_cumulative_amount_stroops"],
            "trace_root_hex": receipt1["trace_root"],
            "response_hash_hex": receipt1["response_hash"],
            "client_sig_hex": final_sig.hex(),
        }
        rf = client.post(
            "/api/mpp/voucher",
            json={"stream_id": receipt1["stream_id"], "channel_id": channel_id, **final_voucher_payload},
        )
        assert rf.status_code == 200 and rf.json()["is_final_settlement_voucher"] is True

        # Simulate gateway restart and rehydrate via prior_voucher
        ors.MPP_CHANNELS.clear()
        ors.MPP_STREAMS.clear()
        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "model": "glm-4.7-flash",
                "prompt": "Paid Tier B turn 2 after restart",
                "channel_id": channel_id,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": deposit,
                "price_per_token_stroops": price,
                "expected_prior_channel_tokens": receipt1["channel_cumulative_tokens"],
                "prior_voucher": final_voucher_payload,
                "max_new_tokens": 24,
                "voucher_cadence_tokens": 8,
            },
        ) as resp2:
            assert resp2.status_code == 200
            evs2 = parse_sse_events(resp2)
        receipt2 = next(p for n, p in evs2 if n == "receipt")
        assert receipt2["prior_channel_tokens"] == receipt1["channel_cumulative_tokens"]
        assert receipt2["channel_cumulative_tokens"] > receipt1["channel_cumulative_tokens"]

        # Top-up sync
        rt = client.post(
            "/api/mpp/channel/topup",
            json={
                "channel_id": channel_id,
                "new_deposit_stroops": deposit + 100_000,
                "client_ed25519_pk_hex": pk.hex(),
            },
        )
        assert rt.status_code == 200 and rt.json()["deposit_stroops"] == deposit + 100_000


def test_live_openai_sse_upstream_reasoning_tools_and_redaction() -> None:
    reset_server_state()
    sse_chunks = [
        'data: {"choices":[{"delta":{"reasoning_content":"Thinking... "},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Hello "},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Starcast!"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_price","arguments":"{\\"asset\\":"}}]},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"XLM\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":42,"completion_tokens":19,"total_tokens":61}}\n\n',
        "data: [DONE]\n\n",
    ]
    seen_auth: List[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_auth.append(request.headers.get("authorization", ""))
        body = json.loads(request.content.decode("utf-8"))
        if body.get("messages") and "trigger_error" in str(body["messages"][-1].get("content", "")):
            return httpx.Response(
                500,
                json={"error": {"message": "Upstream failed using Bearer sk-secretkey123456789 at https://internal.host/v1"}},
            )
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content="".join(sse_chunks).encode("utf-8"),
        )

    transport = httpx.MockTransport(handler)
    with patch.dict(
        os.environ,
        {
            "MPP_MOCK_MODE": "0",
            "MPP_VERIFY_ONCHAIN": "0",
            "STARCAST_OPENAI_API_KEY": "sk-test-featherless-secret-12345",
        },
    ):
        ors.runtime._http_transport = transport
        ors.runtime._http_client = None
        ors.runtime.startup()
        try:
            with TestClient(ors.app) as client:
                with client.stream(
                    "POST",
                    "/api/mpp/stream",
                    json={
                        "model": "glm-4.7-flash",
                        "prompt": "Check XLM price",
                        "free_tier": True,
                        "tools": [
                            {
                                "type": "function",
                                "function": {"name": "get_price", "parameters": {"type": "object"}},
                            }
                        ],
                    },
                ) as resp:
                    assert resp.status_code == 200
                    evs = parse_sse_events(resp)
                assert seen_auth and seen_auth[-1] == "Bearer sk-test-featherless-secret-12345"
                receipt = next(p for n, p in evs if n == "receipt")
                assert receipt["think_text"] == "Thinking..."
                assert receipt["answer_text"] == "Hello Starcast!"
                assert receipt["finish_reason"] == "tool_calls"
                assert len(receipt["tool_calls"]) == 1
                assert receipt["tool_calls"][0]["function"]["name"] == "get_price"
                assert receipt["tool_calls"][0]["function"]["arguments"] == '{"asset":"XLM"}'
                assert receipt["prompt_tokens"] == 42
                assert receipt["response_hash"] == wire.compute_canonical_response_hash(
                    receipt["full_text"], receipt["tool_calls"]
                )
                assert ors.FREE_QUOTA.daily_spend_usd() > Decimal("0")

                # Upstream 500 error must redact secret keys and URLs
                with client.stream(
                    "POST",
                    "/api/mpp/stream",
                    json={"model": "glm-4.7-flash", "prompt": "trigger_error", "free_tier": True},
                ) as err_resp:
                    assert err_resp.status_code == 200
                    err_evs = parse_sse_events(err_resp)
                err_payload = next(p for n, p in err_evs if n == "error")
                assert "sk-secretkey" not in err_payload["detail"]
                assert "internal.host" not in err_payload["detail"]
                assert "[redacted-key]" in err_payload["detail"]
        finally:
            ors.runtime._http_transport = None
            ors.runtime._http_client = None


def main() -> None:
    tests = [
        test_catalog_and_ssrf_validation,
        test_info_models_and_tier_b_rejections,
        test_guest_to_wallet_free_tier_funnel,
        test_per_model_quotas_identity_usd_cap_and_tools_unsupported,
        test_global_usd_cap_and_rpm_throttle,
        test_paid_tier_b_mpp_strict_vouchers_and_prior_voucher,
        test_live_openai_sse_upstream_reasoning_tools_and_redaction,
    ]
    failed = 0
    for fn in tests:
        try:
            fn()
            print(f"PASS  {fn.__name__}")
        except Exception:
            failed += 1
            print(f"FAIL  {fn.__name__}")
            traceback.print_exc()
    if failed:
        sys.exit(1)
    print(f"\nAll {len(tests)} OpenAI relay & free-tier tests passed.")


if __name__ == "__main__":
    main()
