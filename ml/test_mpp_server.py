#!/usr/bin/env python3
"""Local CPU unit and integration test suite for the Starcast MPP streaming gateway
(`ml/tier_a_vllm_server.py`) running in `MPP_MOCK_MODE=1`.

Verifies:
  1. 120-byte `BTSR_MPP_VOUCH_1` voucher preimage layout (bit-exact with Soroban)
  2. RFC 8032 Ed25519 vectors and Node.js OpenSSL cross-verification
  3. `GET /api/mpp/info` and `HTTP 402 Payment Required` discovery challenge
  4. Multi-turn SSE streaming, cumulative off-chain Ed25519 vouchers, and `/api/mpp/channel/topup`
  5. Strict voucher timeout enforcement when a client stops signing vouchers
  6. Forged signature, non-monotonic sequence, and overspend rejections
  7. Bait-and-switch 5-round bisection `[0..47] -> L29` and independent BN254 Poseidon2
     depth-17 weight, depth-6 trace, and depth-11 output row proof verification.
  8. Signed-only channel status, provider price floor, and per-key channel ownership.
  9. Unified vault mode: two chats on one rolling lease, vault vouchers, and lease release.
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import shutil
import struct
import subprocess
import sys
import threading
import time
import traceback
from types import SimpleNamespace
from typing import Any, Callable, Dict, List, Optional, Tuple
from unittest.mock import patch

os.environ["MPP_MOCK_MODE"] = "1"
os.environ["MPP_MOCK_TOKEN_DELAY_MS"] = "1"
os.environ.setdefault("MPP_CHANNEL_CONTRACT_ID", "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH")

ML_DIR = pathlib.Path(__file__).resolve().parent
if str(ML_DIR) not in sys.path:
    sys.path.insert(0, str(ML_DIR))

from fastapi.testclient import TestClient

import tier_a_vllm_server as srv
from poseidon2_bn254 import p2_leaf, verify_merkle_proof
from test_vault_coordinator import run_gateway_lease_scenario, run_gateway_live_scenario


def _ed_encode_point(pt: Tuple[int, int, int, int]) -> bytes:
    x, y, z, _t = pt
    zinv = pow(z, srv._ED_P - 2, srv._ED_P)
    ax = (x * zinv) % srv._ED_P
    ay = (y * zinv) % srv._ED_P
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
    pk = _ed_encode_point(srv._ed_scalar_mul(a, srv._ED_B))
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
    pk = _ed_encode_point(srv._ed_scalar_mul(a, srv._ED_B))

    r_hash = hashlib.sha512(prefix + message).digest()
    r = int.from_bytes(r_hash, "little") % srv._ED_L
    r_enc = _ed_encode_point(srv._ed_scalar_mul(r, srv._ED_B))

    k_hash = hashlib.sha512(r_enc + pk + message).digest()
    k = int.from_bytes(k_hash, "little") % srv._ED_L
    s = (r + k * a) % srv._ED_L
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
    ver = srv.configured_voucher_version() if voucher_version is None else voucher_version
    passphrase = srv.configured_network_passphrase() if network_passphrase is None else network_passphrase
    contract_id = srv._channel_contract_id() if channel_contract_id is None else channel_contract_id
    preimage = srv.build_voucher_preimage_for_version(
        voucher_version=ver,
        channel_id=channel_id,
        voucher_seq=voucher_seq,
        cumulative_tokens=cumulative_tokens,
        cumulative_amount=cumulative_amount_stroops,
        trace_root_bytes=bytes.fromhex(trace_root_hex),
        response_hash_bytes=bytes.fromhex(response_hash_hex),
        network_id_bytes=srv.network_id_from_passphrase(passphrase),
        channel_contract_id=contract_id,
    )
    assert len(preimage) == (184 if ver == 2 else 120)
    return ed25519_sign(seed32, preimage)


def signed_status(
    client: TestClient, seed32: bytes, pk: bytes, channel_id: int, signed_at: Optional[int] = None
) -> Any:
    ts = int(time.time()) if signed_at is None else signed_at
    sig = ed25519_sign(seed32, srv.MPP_STATUS_DOMAIN_TAG + struct.pack(">QQ", channel_id, ts))
    return client.get(
        f"/api/mpp/channel/{channel_id}",
        headers={"x-mpp-client-pk": pk.hex(), "x-mpp-timestamp": str(ts), "x-mpp-signature": sig.hex()},
    )


def assert_worker_layer_proofs(bundle: dict, num_layers: int) -> None:
    """Every layer needs a proof `worker_commit_mid` accepts, since any layer can be a midpoint."""
    proofs = bundle["worker_layer_proofs"]
    assert len(proofs) == len(bundle["worker_layer_hashes"]) == num_layers
    for i, (leaf, proof) in enumerate(zip(bundle["worker_layer_hashes"], proofs)):
        assert len(proof) == 6
        assert verify_merkle_proof(
            bytes.fromhex(bundle["worker_trace_root"]),
            bytes.fromhex(leaf),
            i,
            [bytes.fromhex(h) for h in proof],
        ), f"layer {i} proof does not match worker_trace_root"
    fp = bundle["fraud_proof"]
    assert proofs[fp["layer_idx"]] == fp["trace_layer_proof"]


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


def test_voucher_preimage_and_ed25519() -> None:
    assert srv.Qwen30BMppRuntime is srv.TierAMppRuntime
    assert isinstance(srv.runtime, srv.TierAMppRuntime)
    assert srv.app.title == "Starcast Tier A vLLM MPP Streaming Provider"
    tr = bytes(range(32))
    rh = bytes(range(32, 64))
    preimage = srv.build_voucher_preimage(42, 7, 64, 64_000, tr, rh)
    assert len(preimage) == 120
    assert preimage[0:16] == b"BTSR_MPP_VOUCH_1"
    assert int.from_bytes(preimage[16:24], "big") == 42
    assert int.from_bytes(preimage[24:32], "big") == 7
    assert int.from_bytes(preimage[32:40], "big") == 64
    assert int.from_bytes(preimage[40:56], "big", signed=True) == 64_000
    assert preimage[56:88] == tr
    assert preimage[88:120] == rh

    # RFC 8032 Section 7.1 vector 1 and 2
    vectors = [
        (
            "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
            "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
            "",
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155"
            "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        ),
        (
            "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
            "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
            "72",
            "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da"
            "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
        ),
    ]
    for seed_hex, pk_hex, msg_hex, sig_hex in vectors:
        _, pk = ed25519_keypair_from_seed(bytes.fromhex(seed_hex))
        assert pk.hex() == pk_hex
        sig = ed25519_sign(bytes.fromhex(seed_hex), bytes.fromhex(msg_hex))
        assert sig.hex() == sig_hex
        assert srv.ed25519_verify(pk, bytes.fromhex(msg_hex), sig) is True
        bad = bytearray(sig)
        bad[0] ^= 1
        assert srv.ed25519_verify(pk, bytes.fromhex(msg_hex), bytes(bad)) is False

    if shutil.which("node"):
        seed = hashlib.sha256(b"starcast-mpp-openssl-parity-test").digest()
        _, pk = ed25519_keypair_from_seed(seed)
        sig = ed25519_sign(seed, preimage)
        js = (
            "const crypto = require('node:crypto');"
            "const pk = Buffer.from(process.argv[1], 'hex');"
            "const msg = Buffer.from(process.argv[2], 'hex');"
            "const sig = Buffer.from(process.argv[3], 'hex');"
            "const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');"
            "const keyObj = crypto.createPublicKey({ key: Buffer.concat([spkiPrefix, pk]), format: 'der', type: 'spki' });"
            "if (!crypto.verify(null, msg, keyObj, sig)) process.exit(2);"
            "console.log('OPENSSL_OK');"
        )
        out = subprocess.check_output(["node", "-e", js, pk.hex(), preimage.hex(), sig.hex()], text=True)
        assert "OPENSSL_OK" in out


def test_info_402_multiturn_and_fraud_proof(client: TestClient) -> None:
    info = client.get("/api/mpp/info").json()
    assert info["protocol"] == "stellar-mpp-stream-v1"
    assert info["protocol_version"] == 30
    assert info["model_slot"] == 3
    assert info["num_layers"] == 48
    assert info["d_model"] == 2048
    assert info["ready"] is True and info["mock_mode"] is True

    # Real HTTP 402 Payment Required challenge
    r402 = client.post("/api/mpp/stream", json={"prompt": "Probe"})
    assert r402.status_code == 402
    assert 'MPP method="stellar-channel"' in r402.headers.get("www-authenticate", "")
    assert 'model_slot="3"' in r402.headers.get("www-authenticate", "")

    # Multi-turn channel: Turn 1 honest + strict vouchers -> topup -> Turn 2 bait-and-switch L29 R412
    seed, pk = ed25519_keypair_from_seed(hashlib.sha256(b"starcast-multiturn-buyer").digest())
    channel_id = 701
    price = 1000
    deposit = 40_000
    zero32 = "00" * 32
    v_seq = 0
    errors: List[Exception] = []

    def run_turn(messages: List[Dict[str, str]], max_tokens: int, simulate_fraud: bool, expected_prior: int) -> Dict[str, Any]:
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

        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "messages": messages,
                "channel_id": channel_id,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": deposit,
                "expected_prior_channel_tokens": expected_prior,
                "price_per_token_stroops": price,
                "max_new_tokens": max_tokens,
                "voucher_cadence_tokens": 8,
                "strict_vouchers": True,
                "simulate_fraud": simulate_fraud,
                "fraud_layer": 29,
                "fraud_row": 412,
                "fraud_delta_q10": 500,
            },
        ) as resp:
            assert resp.status_code == 200
            events = parse_sse_events(resp, on_event=on_ev)

        for t in threads:
            t.join(timeout=5.0)
        assert not errors, f"Voucher errors: {errors}"
        receipts = [d for e, d in events if e == "receipt"]
        assert len(receipts) == 1
        rec = receipts[0]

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

    ch_missing = signed_status(client, seed, pk, channel_id)
    assert ch_missing.status_code == 200 and ch_missing.json()["exists"] is False

    m1 = [{"role": "user", "content": "Explain Starcast MPP channels."}]
    rec1 = run_turn(m1, max_tokens=16, simulate_fraud=False, expected_prior=0)
    assert rec1["turn_index"] == 1
    assert rec1["channel_cumulative_tokens"] == 16
    assert rec1["finish_reason"] == "length"
    assert rec1["bait_and_switch_tampered"] is False

    ch_after_turn1 = signed_status(client, seed, pk, channel_id)
    assert ch_after_turn1.status_code == 200
    ch_snap = ch_after_turn1.json()
    assert ch_snap["exists"] is True
    assert ch_snap["last_voucher_tokens"] == 16
    assert ch_snap["latest_voucher"]["verified_ed25519"] is True
    assert ch_snap["latest_voucher"]["is_final_settlement_voucher"] is True

    # Simulate gateway restart clearing in-memory MPP_CHANNELS and rehydrating via verified prior_voucher
    saved_prior = ch_snap["latest_voucher"]
    srv.MPP_CHANNELS.pop((channel_id, pk.hex()))
    assert signed_status(client, seed, pk, channel_id).json()["exists"] is False
    bad_sig_resp = client.post(
        "/api/mpp/stream",
        json={
            "messages": m1,
            "channel_id": channel_id,
            "client_ed25519_pk_hex": pk.hex(),
            "deposit_stroops": deposit,
            "expected_prior_channel_tokens": 16,
            "price_per_token_stroops": price,
            "max_new_tokens": 4,
            "prior_voucher": {
                "voucher_seq": saved_prior["voucher_seq"],
                "cumulative_tokens": saved_prior["cumulative_tokens"],
                "cumulative_amount_stroops": saved_prior["cumulative_amount_stroops"],
                "trace_root_hex": saved_prior["trace_root_hex"],
                "response_hash_hex": saved_prior["response_hash_hex"],
                "client_sig_hex": "00" * 64,
            },
        },
    )
    assert bad_sig_resp.status_code == 400
    with client.stream(
        "POST",
        "/api/mpp/stream",
        json={
            "messages": m1,
            "channel_id": channel_id,
            "client_ed25519_pk_hex": pk.hex(),
            "deposit_stroops": deposit,
            "expected_prior_channel_tokens": 16,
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
    ) as restored_stream:
        assert restored_stream.status_code == 200
        restored_events = parse_sse_events(restored_stream)
    restored_rec = [d for e, d in restored_events if e == "receipt"][0]
    assert restored_rec["channel_cumulative_tokens"] == 20
    v_seq += 1
    restored_sig = sign_mpp_voucher(
        seed,
        channel_id,
        v_seq,
        20,
        20 * price,
        restored_rec["trace_root"],
        restored_rec["response_hash"],
    )
    r_ack = client.post(
        "/api/mpp/voucher",
        json={
            "stream_id": restored_rec["stream_id"],
            "channel_id": channel_id,
            "voucher_seq": v_seq,
            "cumulative_tokens": 20,
            "cumulative_amount_stroops": 20 * price,
            "trace_root_hex": restored_rec["trace_root"],
            "response_hash_hex": restored_rec["response_hash"],
            "client_sig_hex": restored_sig.hex(),
        },
    )
    assert r_ack.status_code == 200 and r_ack.json()["is_final_settlement_voucher"] is True
    # Reset expected_prior for Turn 2 below to 20 (16 + 4 from restored turn)
    expected_turn2_prior = 20

    # Top-up deposit on channel
    deposit += 20_000_000
    topup = client.post("/api/mpp/channel/topup", json={"channel_id": channel_id, "new_deposit_stroops": deposit})
    assert topup.status_code == 200 and topup.json()["deposit_stroops"] == deposit

    # Turn 2 tampered at L29 R412 (max_tokens=64 exceeds 41-token mock body -> finish_reason="stop")
    m2 = m1 + [
        {"role": "assistant", "content": rec1["full_text"]},
        {"role": "user", "content": "Simulate bait-and-switch at L29."},
    ]
    rec2 = run_turn(m2, max_tokens=64, simulate_fraud=True, expected_prior=expected_turn2_prior)
    assert rec2["turn_index"] == 3
    assert rec2["turn_tokens"] == 41
    assert rec2["channel_cumulative_tokens"] == 61
    assert rec2["finish_reason"] == "stop"
    assert rec2["bait_and_switch_tampered"] is True

    # Verify 5-round bisection converges to L29 and all 3 BN254 Poseidon2 proofs validate
    bundle = client.get(f"/api/mpp/dispute-bundle/{rec2['stream_id']}").json()
    lo, hi, rounds = 0, 47, 0
    while lo < hi:
        mid = (lo + hi) // 2
        rounds += 1
        if bundle["worker_layer_hashes"][mid] == bundle["honest_layer_hashes"][mid]:
            lo = mid + 1
        else:
            hi = mid
    assert lo == 29 and rounds <= 6
    assert_worker_layer_proofs(bundle, 48)

    fp = bundle["fraud_proof"]
    assert len(fp["weight_proof"]) == 17
    assert len(fp["trace_layer_proof"]) == 6
    assert len(fp["output_row_proof"]) == 11
    w_bytes = bytes.fromhex(fp["weight_row_hex"])
    x_bytes = bytes.fromhex(fp["input_qx_hex"])
    weight_leaf = p2_leaf(struct.pack("<HHHBi", 29, 412, 2048, 1, fp["eff_scale"]) + w_bytes)
    assert verify_merkle_proof(
        bytes.fromhex(bundle["weights_root"]),
        weight_leaf,
        29 * 2048 + 412,
        [bytes.fromhex(h) for h in fp["weight_proof"]],
    )
    in_hash = p2_leaf(struct.pack("<Hi", 29, fp["input_max_abs_q10"]) + x_bytes)
    out_root = bytes.fromhex(fp["output_rows_root"])
    trace_leaf = p2_leaf(struct.pack("<H", 29) + in_hash + out_root)
    assert verify_merkle_proof(
        bytes.fromhex(bundle["worker_trace_root"]),
        trace_leaf,
        29,
        [bytes.fromhex(h) for h in fp["trace_layer_proof"]],
    )
    out_leaf = p2_leaf(struct.pack("<Hi", 412, fp["claimed_y_q10"]))
    assert verify_merkle_proof(
        out_root,
        out_leaf,
        412,
        [bytes.fromhex(h) for h in fp["output_row_proof"]],
    )
    assert fp["claimed_y_q10"] - fp["computed_y_q10"] == 500


def test_timeout_and_security_rejections(client: TestClient) -> None:
    os.environ["MPP_VOUCHER_TIMEOUT_SEC"] = "0.2"
    try:
        seed, pk = ed25519_keypair_from_seed(hashlib.sha256(b"starcast-timeout-buyer").digest())
        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "prompt": "Will not sign voucher.",
                "channel_id": 702,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": 32_000,
                "max_new_tokens": 16,
                "voucher_cadence_tokens": 8,
                "strict_vouchers": True,
            },
        ) as resp:
            events = parse_sse_events(resp)
        errs = [d for e, d in events if e == "error"]
        assert len(errs) == 1 and errs[0]["error"] == "voucher_timeout"

        # Forged signature rejected with 401
        sid = next(d["stream_id"] for e, d in events if e == "meta")
        bad_sig = "00" * 64
        r_bad = client.post(
            "/api/mpp/voucher",
            json={
                "stream_id": sid,
                "channel_id": 702,
                "voucher_seq": 1,
                "cumulative_tokens": 8,
                "cumulative_amount_stroops": 8000,
                "trace_root_hex": "00" * 32,
                "response_hash_hex": "00" * 32,
                "client_sig_hex": bad_sig,
            },
        )
        assert r_bad.status_code == 401
    finally:
        os.environ.pop("MPP_VOUCHER_TIMEOUT_SEC", None)


def test_channel_status_price_and_ownership(client: TestClient) -> None:
    owner_seed, owner_pk = ed25519_keypair_from_seed(hashlib.sha256(b"starcast-owner").digest())
    other_seed, other_pk = ed25519_keypair_from_seed(hashlib.sha256(b"starcast-stranger").digest())
    channel_id = 703

    def open_stream(pk: bytes, **extra: Any) -> Any:
        return client.post(
            "/api/mpp/stream",
            json={
                "prompt": "Hi",
                "channel_id": channel_id,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": 50_000,
                "max_new_tokens": 4,
                **extra,
            },
        )

    # A stranger streaming first on a sequential ID must not lock out the funding key.
    assert open_stream(other_pk).status_code == 200
    assert open_stream(owner_pk).status_code == 200

    # Unsigned callers learn only that the channel exists.
    public = client.get(f"/api/mpp/channel/{channel_id}").json()
    assert public == {
        "ok": True, "exists": True, "channel_id": channel_id, "redacted": True, "latest_voucher": None,
    }

    own = signed_status(client, owner_seed, owner_pk, channel_id)
    assert own.status_code == 200 and own.json()["cumulative_tokens"] == 4
    assert own.json()["active_stream"] is False
    # Signing with one key while claiming another, or replaying an old signature, is refused.
    assert signed_status(client, other_seed, owner_pk, channel_id).status_code == 401
    stale = int(time.time()) - srv.MPP_STATUS_MAX_SKEW_SEC - 60
    assert signed_status(client, owner_seed, owner_pk, channel_id, stale).status_code == 401

    # Top-ups sharing an ID must name the key, and only touch that key's channel.
    body = {"channel_id": channel_id, "new_deposit_stroops": 90_000}
    assert client.post("/api/mpp/channel/topup", json=body).status_code == 400
    topped = client.post("/api/mpp/channel/topup", json={**body, "client_ed25519_pk_hex": owner_pk.hex()})
    assert topped.status_code == 200 and topped.json()["deposit_stroops"] == 90_000
    assert signed_status(client, other_seed, other_pk, channel_id).json()["deposit_stroops"] == 50_000

    # Buyers cannot set a price below the provider's.
    channel_id = 704
    assert open_stream(owner_pk, price_per_token_stroops=1).status_code == 400
    assert signed_status(client, owner_seed, owner_pk, channel_id).json()["exists"] is False


def test_vllm_exact_limit_separate_stop_frame(client: TestClient) -> None:
    """Verify live vLLM SSE branch preserves a trailing finish_reason='stop' frame at exact max_new_tokens."""
    payloads: List[Dict[str, Any]] = []

    class FakeStream:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        def raise_for_status(self) -> None:
            return None

        async def aiter_lines(self):
            for item in payloads:
                yield "data: " + json.dumps({"choices": [item]})
            yield "data: [DONE]"

    class FakeAsyncClient:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        def stream(self, method: str, url: str, json: Dict[str, Any]):
            assert method == "POST" and url.endswith("/chat/completions")
            return FakeStream()

    orig_capture = srv.runtime.capture_real_48l_activations

    async def cpu_capture(messages: List[Dict[str, str]]):
        srv.runtime.mock_mode = True
        return await orig_capture(messages)

    cases = [
        (801, 2, [{"delta": {"content": "one"}, "finish_reason": None}, {"delta": {"content": " two"}, "finish_reason": "stop"}], "stop", 2),
        (802, 3, [{"delta": {"content": "one"}, "finish_reason": None}, {"delta": {"content": " two"}, "finish_reason": None}, {"delta": {}, "finish_reason": "stop"}], "stop", 2),
        (803, 2, [{"delta": {"content": "one"}, "finish_reason": None}, {"delta": {"content": " two"}, "finish_reason": None}, {"delta": {}, "finish_reason": "stop"}], "stop", 2),
        (804, 2, [{"delta": {"content": "one"}, "finish_reason": None}, {"delta": {"content": " two"}, "finish_reason": None}, {"delta": {"content": " three"}, "finish_reason": None}], "length", 2),
    ]

    with patch.dict(
        os.environ, {"MPP_VERIFY_ONCHAIN": "0", "MPP_ALLOW_UNSTRICT_VOUCHERS": "1"}
    ), patch.object(srv.runtime, "capture_real_48l_activations", cpu_capture), patch.object(
        srv, "httpx", SimpleNamespace(AsyncClient=FakeAsyncClient, Timeout=lambda *a, **kw: None)
    ):
        try:
            for ch_id, limit, frames, expected_reason, expected_tokens in cases:
                srv.runtime.mock_mode = False
                payloads[:] = frames
                with client.stream(
                    "POST",
                    "/api/mpp/stream",
                    json={
                        "channel_id": ch_id,
                        "prompt": "Hi",
                        "max_new_tokens": limit,
                        "client_ed25519_pk_hex": "ac" * 32,
                        "deposit_stroops": 100_000,
                    },
                ) as resp:
                    assert resp.status_code == 200
                    events = parse_sse_events(resp)
                receipts = [d for e, d in events if e == "receipt"]
                assert len(receipts) == 1
                rec = receipts[0]
                assert rec["turn_tokens"] == expected_tokens, f"ch {ch_id}: {rec['turn_tokens']} != {expected_tokens}"
                assert rec["finish_reason"] == expected_reason, (
                    f"ch {ch_id} (limit={limit}): expected finish_reason={expected_reason}, got {rec['finish_reason']}"
                )
        finally:
            srv.runtime.mock_mode = True


def test_tool_calling_context_and_canonical_hash(client: TestClient) -> None:
    """Verify mock tool-call streaming, STARCAST_RESP_V2 hashing, sampling validation, and 400 context overflow."""
    info = client.get("/api/mpp/info").json()
    assert info["supports_tools"] is True
    assert info["max_new_tokens_cap"] == 4096
    assert info["max_model_len"] == 65536

    # Canonical response_hash domain separation: plain UTF-8 text cannot collide with \xffSTARCAST_RESP_V2\x00
    assert srv.compute_canonical_response_hash("hello", []) == hashlib.sha256(b"hello").hexdigest()
    tc_sample = [{"id": "call_1", "type": "function", "function": {"name": "read", "arguments": '{"path":"a.ts"}'}}]
    h_tc = srv.compute_canonical_response_hash("hello", tc_sample)
    assert h_tc != hashlib.sha256(b"hello").hexdigest()
    assert h_tc != srv.compute_canonical_response_hash("hello", [{**tc_sample[0], "function": {"name": "read", "arguments": '{"path":"b.ts"}'}}])

    tools = [
        {
            "type": "function",
            "function": {
                "name": "edit",
                "description": "Edit a file",
                "parameters": {"type": "object", "required": ["filePath"], "properties": {"filePath": {"type": "string"}}},
            },
        },
        {
            "type": "function",
            "function": {
                "name": "read",
                "description": "Read a file",
                "parameters": {"type": "object", "required": ["filePath"], "properties": {"filePath": {"type": "string"}}},
                "strict": False,
            },
        },
    ]

    seed, pk_bytes = ed25519_keypair_from_seed(bytes([0x5a]) * 32)
    pk_hex = pk_bytes.hex()
    ch_id = 901

    # Turn 1: tools supplied -> mock gateway streams schema-valid tool_call_delta + STARCAST_RESP_V2 receipt
    with client.stream(
        "POST",
        "/api/mpp/stream",
        json={
            "channel_id": ch_id,
            "client_ed25519_pk_hex": pk_hex,
            "deposit_stroops": 500_000,
            "max_new_tokens": 64,
            "temperature": 0.2,
            "top_p": 0.9,
            "stop": ["END"],
            "tools": tools,
            "tool_choice": "auto",
            "parallel_tool_calls": True,
            "messages": [
                {"role": "developer", "content": "You are a coding assistant."},
                {"role": "user", "content": "Inspect README.md"},
            ],
        },
    ) as resp:
        assert resp.status_code == 200
        events = parse_sse_events(resp)
    meta = [d for e, d in events if e == "meta"][0]
    assert meta["prompt_tokens"] > 0
    tok_events = [d for e, d in events if e == "token"]
    assert len(tok_events) >= 2
    assert all("tool_call_delta" in t for t in tok_events)
    rec1 = [d for e, d in events if e == "receipt"][0]
    assert rec1["finish_reason"] == "tool_calls"
    assert len(rec1["tool_calls"]) == 1
    tc1 = rec1["tool_calls"][0]
    assert tc1["function"]["name"] == "read"
    parsed_args = json.loads(tc1["function"]["arguments"])
    assert isinstance(parsed_args.get("filePath"), str) and parsed_args["filePath"]
    assert rec1["response_hash"] == srv.compute_canonical_response_hash("", rec1["tool_calls"])

    # Dispute bundle preserves exact STARCAST_RESP_V2 response_hash
    bundle1 = client.get(f"/api/mpp/dispute-bundle/{rec1['stream_id']}").json()
    assert bundle1["response_hash"] == rec1["response_hash"]

    # Sign and post final voucher for Turn 1
    sig1 = sign_mpp_voucher(
        seed,
        ch_id,
        1,
        rec1["channel_cumulative_tokens"],
        rec1["channel_cumulative_amount_stroops"],
        rec1["trace_root"],
        rec1["response_hash"],
    )
    v1 = client.post(
        "/api/mpp/voucher",
        json={
            "stream_id": rec1["stream_id"],
            "channel_id": ch_id,
            "voucher_seq": 1,
            "cumulative_tokens": rec1["channel_cumulative_tokens"],
            "cumulative_amount_stroops": rec1["channel_cumulative_amount_stroops"],
            "trace_root_hex": rec1["trace_root"],
            "response_hash_hex": rec1["response_hash"],
            "client_sig_hex": sig1.hex(),
        },
    )
    assert v1.status_code == 200

    # Turn 2: assistant tool_calls (content: null) + role: "tool" result -> text answer
    with client.stream(
        "POST",
        "/api/mpp/stream",
        json={
            "channel_id": ch_id,
            "client_ed25519_pk_hex": pk_hex,
            "deposit_stroops": 500_000,
            "max_new_tokens": 16,
            "tools": tools,
            "messages": [
                {"role": "system", "content": "You are a coding assistant."},
                {"role": "user", "content": "Inspect README.md"},
                {"role": "assistant", "content": None, "tool_calls": rec1["tool_calls"]},
                {"role": "tool", "tool_call_id": tc1["id"], "name": "read", "content": "# Starcast\n"},
            ],
        },
    ) as resp:
        assert resp.status_code == 200
        events2 = parse_sse_events(resp)
    rec2 = [d for e, d in events2 if e == "receipt"][0]
    assert rec2["finish_reason"] in ("stop", "length")
    assert "tool_calls" not in rec2
    assert rec2["response_hash"] == hashlib.sha256(rec2["full_text"].encode("utf-8")).hexdigest()

    # Turn 3: new user message after previous tool result triggers a second tool call
    with client.stream(
        "POST",
        "/api/mpp/stream",
        json={
            "channel_id": ch_id,
            "client_ed25519_pk_hex": pk_hex,
            "deposit_stroops": 500_000,
            "max_new_tokens": 64,
            "tools": tools,
            "tool_choice": {"type": "function", "function": {"name": "edit"}},
            "messages": [
                {"role": "user", "content": "Inspect README.md"},
                {"role": "assistant", "content": None, "tool_calls": rec1["tool_calls"]},
                {"role": "tool", "tool_call_id": tc1["id"], "content": "# Starcast\n"},
                {"role": "assistant", "content": rec2["full_text"]},
                {"role": "user", "content": "Now edit it"},
            ],
        },
    ) as resp:
        assert resp.status_code == 200
        events3 = parse_sse_events(resp)
    rec3 = [d for e, d in events3 if e == "receipt"][0]
    assert rec3["finish_reason"] == "tool_calls"
    assert rec3["tool_calls"][0]["function"]["name"] == "edit"

    # Sampling validation rejects out-of-range options with 422
    bad_temp = client.post(
        "/api/mpp/stream",
        json={"channel_id": ch_id, "client_ed25519_pk_hex": pk_hex, "prompt": "hi", "temperature": 3.5},
    )
    assert bad_temp.status_code == 422

    # Context overflow returns HTTP 400 context_length_exceeded without mutating turn counters
    orig_mock_max = os.environ.get("MPP_MOCK_MAX_MODEL_LEN")
    os.environ["MPP_MOCK_MAX_MODEL_LEN"] = "80"
    try:
        before_turns = srv.MPP_CHANNELS[(ch_id, pk_hex)].turn_count
        ovf = client.post(
            "/api/mpp/stream",
            json={
                "channel_id": ch_id,
                "client_ed25519_pk_hex": pk_hex,
                "deposit_stroops": 500_000,
                "max_new_tokens": 64,
                "messages": [{"role": "user", "content": "word " * 200}],
            },
        )
        assert ovf.status_code == 400
        ovf_body = ovf.json()
        assert ovf_body["error"] == "context_length_exceeded"
        assert srv.MPP_CHANNELS[(ch_id, pk_hex)].turn_count == before_turns
    finally:
        if orig_mock_max is None:
            os.environ.pop("MPP_MOCK_MAX_MODEL_LEN", None)
        else:
            os.environ["MPP_MOCK_MAX_MODEL_LEN"] = orig_mock_max


def test_vllm_tool_call_streaming_metadata_and_overflow(client: TestClient) -> None:
    """Verify live vLLM SSE tool parsing: metadata buffering, fallback id, parallel calls, truncation, and 400 overflow."""
    captured_payloads: List[Dict[str, Any]] = []
    frames_to_send: List[Dict[str, Any]] = []
    fake_status = {"code": 200, "err_body": ""}

    class FakeStream:
        def __init__(self) -> None:
            self.status_code = fake_status["code"]

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        async def aread(self) -> bytes:
            return fake_status["err_body"].encode("utf-8")

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                raise RuntimeError(f"HTTP {self.status_code}")

        async def aiter_lines(self):
            for item in frames_to_send:
                yield "data: " + json.dumps({"choices": [item]})
            yield "data: [DONE]"

    class FakeAsyncClient:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        def stream(self, method: str, url: str, json: Dict[str, Any]):
            captured_payloads.append(json)
            return FakeStream()

    orig_capture = srv.runtime.capture_real_48l_activations

    async def cpu_capture(messages: List[Dict[str, Any]], tools: Optional[List[Dict[str, Any]]] = None):
        srv.runtime.mock_mode = True
        return await orig_capture(messages, tools=tools)

    tools = [{"type": "function", "function": {"name": "read", "parameters": {"type": "object"}}}]

    with patch.dict(
        os.environ, {"MPP_VERIFY_ONCHAIN": "0", "MPP_ALLOW_UNSTRICT_VOUCHERS": "1"}
    ), patch.object(srv.runtime, "capture_real_48l_activations", cpu_capture), patch.object(
        srv.runtime, "tools_confirmed", True
    ), patch.object(
        srv, "httpx", SimpleNamespace(AsyncClient=FakeAsyncClient, Timeout=lambda *a, **kw: None)
    ):
        try:
            # Case 1: Metadata-only chunk buffered (0 billed), parallel calls (index 1 missing id -> fallback),
            # un-emitted index 2 discarded on EOF, mixed text + tool_calls with raw unstripped arguments.
            srv.runtime.mock_mode = False
            fake_status.update(code=200, err_body="")
            frames_to_send[:] = [
                {"delta": {"content": "Checking files.\n"}, "finish_reason": None},
                {"delta": {"tool_calls": [{"index": 0, "id": "call_live_0", "type": "function", "function": {"name": "", "arguments": ""}}]}, "finish_reason": None},
                {"delta": {"tool_calls": [{"index": 0, "function": {"name": "read", "arguments": ""}}]}, "finish_reason": None},
                {"delta": {"tool_calls": [{"index": 0, "function": {"arguments": ' {"path":"a.ts"} '}}]}, "finish_reason": None},
                {"delta": {"tool_calls": [{"index": 1, "function": {"name": "read", "arguments": '{"path":"b.ts"}'}}]}, "finish_reason": None},
                {"delta": {"tool_calls": [{"index": 2, "id": "call_orphan", "type": "function", "function": {"name": "", "arguments": ""}}]}, "finish_reason": None},
                {"delta": {}, "finish_reason": "tool_calls"},
            ]
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={
                    "channel_id": 911,
                    "client_ed25519_pk_hex": "bb" * 32,
                    "deposit_stroops": 100_000,
                    "max_new_tokens": 16,
                    "temperature": 0.1,
                    "top_p": 0.95,
                    "stop": "DONE",
                    "tools": tools,
                    "tool_choice": "auto",
                    "messages": [{"role": "user", "content": "Read a and b"}],
                },
            ) as resp:
                assert resp.status_code == 200
                ev1 = parse_sse_events(resp)
            toks1 = [d for e, d in ev1 if e == "token"]
            assert len(toks1) == 4  # 1 text + 2 chunks for idx 0 + 1 chunk for idx 1 (metadata-only chunks NOT billed)
            assert toks1[1]["tool_call_delta"]["function"] == {"name": "read", "arguments": ""}  # clients append it
            rec1 = [d for e, d in ev1 if e == "receipt"][0]
            assert rec1["finish_reason"] == "tool_calls"
            assert rec1["full_text"] == "Checking files."
            assert len(rec1["tool_calls"]) == 2  # orphan idx 2 discarded
            assert rec1["tool_calls"][0]["id"] == "call_live_0"
            assert rec1["tool_calls"][0]["function"]["arguments"] == ' {"path":"a.ts"} '  # unstripped
            assert rec1["tool_calls"][1]["id"] == f"call_{rec1['stream_id']}_1"
            assert rec1["response_hash"] == srv.compute_canonical_response_hash("Checking files.", rec1["tool_calls"])
            assert captured_payloads[-1]["temperature"] == 0.1
            assert captured_payloads[-1]["top_p"] == 0.95
            assert captured_payloads[-1]["stop"] == "DONE"
            assert captured_payloads[-1]["tools"] == tools

            # Case 2: Truncated malformed JSON on finish_reason="length" + empty tools omitted from vLLM payload
            srv.runtime.mock_mode = False
            frames_to_send[:] = [
                {"delta": {"tool_calls": [{"index": 0, "id": "call_trunc", "type": "function", "function": {"name": "edit", "arguments": '{"path":"x'}}]}, "finish_reason": "length"},
            ]
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={
                    "channel_id": 912,
                    "client_ed25519_pk_hex": "bb" * 32,
                    "deposit_stroops": 100_000,
                    "max_new_tokens": 1,
                    "tools": [],
                    "messages": [{"role": "user", "content": "Edit x"}],
                },
            ) as resp:
                assert resp.status_code == 200
                ev2 = parse_sse_events(resp)
            rec2 = [d for e, d in ev2 if e == "receipt"][0]
            assert rec2["finish_reason"] == "length"
            assert "tools" not in captured_payloads[-1]

            # Case 3: Upstream vLLM 400 context overflow emits SSE error="context_length_exceeded"
            srv.runtime.mock_mode = False
            fake_status.update(
                code=400,
                err_body='{"error":{"message":"This model\'s maximum context length is 65536 tokens."}}',
            )
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={
                    "channel_id": 913,
                    "client_ed25519_pk_hex": "bb" * 32,
                    "deposit_stroops": 100_000,
                    "max_new_tokens": 16,
                    "messages": [{"role": "user", "content": "Hi"}],
                },
            ) as resp:
                assert resp.status_code == 200
                ev3 = parse_sse_events(resp)
            errs3 = [d for e, d in ev3 if e == "error"]
            assert len(errs3) == 1 and errs3[0]["error"] == "context_length_exceeded"

            # Case 4: Orphan metadata-only raw index 0 followed by promoted raw index 1 remaps contiguously to index 0
            srv.runtime.mock_mode = False
            fake_status.update(code=200, err_body="")
            frames_to_send[:] = [
                {"delta": {"tool_calls": [{"index": 0, "id": "call_empty_0", "type": "function", "function": {"name": "", "arguments": ""}}]}, "finish_reason": None},
                {"delta": {"tool_calls": [{"index": 1, "function": {"name": "read", "arguments": '{"path":"z.ts"}'}}]}, "finish_reason": None},
                {"delta": {}, "finish_reason": "tool_calls"},
            ]
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={
                    "channel_id": 914,
                    "client_ed25519_pk_hex": "bb" * 32,
                    "deposit_stroops": 100_000,
                    "max_new_tokens": 16,
                    "tools": tools,
                    "messages": [{"role": "user", "content": "Read z.ts"}],
                },
            ) as resp:
                assert resp.status_code == 200
                ev4 = parse_sse_events(resp)
            toks4 = [d for e, d in ev4 if e == "token"]
            assert len(toks4) == 1
            assert toks4[0]["tool_call_delta"]["index"] == 0
            rec4 = [d for e, d in ev4 if e == "receipt"][0]
            assert len(rec4["tool_calls"]) == 1
            assert rec4["tool_calls"][0]["id"] == f"call_{rec4['stream_id']}_0"
            assert rec4["tool_calls"][0]["function"]["name"] == "read"
            assert rec4["response_hash"] == srv.compute_canonical_response_hash("", rec4["tool_calls"])

            # Case 5: vLLM restarted without the tool flags: not billed, and no longer advertised as supported
            srv.runtime.mock_mode = False
            fake_status.update(
                code=400,
                err_body='{"message":"\\"auto\\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set"}',
            )
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={
                    "channel_id": 915,
                    "client_ed25519_pk_hex": "bb" * 32,
                    "deposit_stroops": 100_000,
                    "max_new_tokens": 16,
                    "tools": tools,
                    "messages": [{"role": "user", "content": "Read z.ts"}],
                },
            ) as resp:
                assert resp.status_code == 200
                ev5 = parse_sse_events(resp)
            assert [d["error"] for e, d in ev5 if e == "error"] == ["stream_failed"]
            assert not [d for e, d in ev5 if e == "token"]
            assert srv.runtime.tools_confirmed is False
        finally:
            srv.runtime.mock_mode = True


def test_concurrent_channel_admission_and_validation_fixes(client: TestClient) -> None:
    """Verify atomic channel admission (no TOCTOU across count_prompt_tokens) and strict tool/sampling validation."""
    import asyncio
    import httpx

    # Strict validation: tool_choice against empty/missing tools, unknown function name, non-object parameters, bool temp/top_p
    valid_tools = [{"type": "function", "function": {"name": "read", "parameters": {"type": "object"}}}]
    base_req = {
        "channel_id": 920,
        "client_ed25519_pk_hex": "cc" * 32,
        "deposit_stroops": 100_000,
        "max_new_tokens": 8,
        "messages": [{"role": "user", "content": "Hi"}],
    }
    for bad_fields in [
        {"tool_choice": "required"},
        {"tools": [], "tool_choice": "required"},
        {"tools": [], "tool_choice": {"type": "function", "function": {"name": "read"}}},
        {"tools": valid_tools, "tool_choice": {"type": "function", "function": {"name": "nonexistent"}}},
        {"tools": [{"type": "function", "function": {"name": "read", "parameters": []}}]},
        {"tools": [{"type": "function", "function": {"name": "read", "parameters": "bad"}}]},
        {"temperature": True},
        {"top_p": False},
    ]:
        r = client.post("/api/mpp/stream", json={**base_req, **bad_fields})
        assert r.status_code == 422, f"Expected 422 for {bad_fields}, got {r.status_code}: {r.text}"

    # Concurrent channel admission: 4 simultaneous requests for the SAME new channel and existing channel
    # while count_prompt_tokens_sync yields to the thread pool -> strictly 1 admitted, 3 rejected with 409!
    orig_count = srv.runtime.count_prompt_tokens_sync

    def slow_count(messages: List[Dict[str, Any]], tools: Optional[List[Dict[str, Any]]] = None) -> int:
        time.sleep(0.05)
        return orig_count(messages, tools)

    async def race_streams(ch_id: int) -> List[int]:
        payload = {
            "channel_id": ch_id,
            "client_ed25519_pk_hex": "cd" * 32,
            "deposit_stroops": 8_000,
            "max_new_tokens": 4,
            "messages": [{"role": "user", "content": "Race test"}],
        }
        transport = httpx.ASGITransport(app=srv.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
            async def invoke() -> int:
                async with ac.stream("POST", "/api/mpp/stream", json=payload) as resp:
                    await resp.aread()
                    return resp.status_code

            return list(await asyncio.gather(*(invoke() for _ in range(4))))

    with patch.object(srv.runtime, "count_prompt_tokens_sync", slow_count):
        # Round 1: brand-new channel
        codes1 = asyncio.run(race_streams(921))
        assert codes1.count(200) == 1, f"New-channel race admitted != 1 stream: {codes1}"
        assert codes1.count(409) == 3, f"New-channel race did not reject 3 contenders with 409: {codes1}"
        ch = srv.MPP_CHANNELS[(921, "cd" * 32)]
        assert ch.cumulative_tokens_delivered == 4

        # Round 2: existing channel with 4 tokens remaining in deposit (8,000 stroops / 1,000 stroops/tok)
        codes2 = asyncio.run(race_streams(921))
        assert codes2.count(200) == 1, f"Existing-channel race admitted != 1 stream: {codes2}"
        assert codes2.count(409) == 3, f"Existing-channel race did not reject 3 contenders with 409: {codes2}"
        assert ch.cumulative_tokens_delivered == 8
        assert ch.remaining_stroops == 0


def test_tool_support_probe(client: TestClient) -> None:
    """supports_tools follows what vLLM accepts, and tool requests are refused unpaid until it does."""
    vllm = {"status": 400, "probes": 0}

    class FakeResponse:
        def __init__(self) -> None:
            self.status_code = vllm["status"]

        def __enter__(self):
            return self

        def __exit__(self, *args: Any) -> None:
            return None

    def fake_stream(method: str, url: str, json: Dict[str, Any], timeout: float):
        assert method == "POST" and url.endswith("/v1/chat/completions")
        assert json["tools"] and json["tool_choice"] == "auto" and json["stream"] is True
        vllm["probes"] += 1
        if vllm["status"] == 0:
            raise ConnectionError("vLLM is still loading")
        return FakeResponse()

    body = {
        "tools": [{"type": "function", "function": {"name": "read", "parameters": {"type": "object"}}}],
        "messages": [{"role": "user", "content": "Read a"}],
        "max_new_tokens": 8,
    }

    def retry_now() -> None:
        srv.runtime._tools_probed_at = float("-inf")

    rt = srv.runtime
    with patch.object(srv, "httpx", SimpleNamespace(stream=fake_stream)), patch.object(
        rt, "mock_mode", False
    ), patch.object(rt, "tools_confirmed", False), patch.object(rt, "_tools_probed_at", float("-inf")):
        # vLLM still loading, then running without the tool flags: not advertised, refused before payment
        for status in (0, 400):
            vllm["status"] = status
            retry_now()
            assert client.get("/api/mpp/info").json()["supports_tools"] is False
            refused = client.post("/api/mpp/stream", json=body)
            assert refused.status_code == 400 and refused.json()["error_code"] == "tools_unsupported"
            assert "--tool-call-parser" in refused.json()["detail"]
        assert vllm["probes"] == 2, "a failed probe must not be repeated on every request"
        assert client.post("/api/mpp/stream", json={**body, "tool_choice": "none"}).status_code == 402

        # vLLM restarted with the flags: picked up without restarting the gateway, then not probed again
        vllm["status"] = 200
        retry_now()
        assert client.get("/api/mpp/info").json()["supports_tools"] is True
        assert client.post("/api/mpp/stream", json=body).status_code == 402
        retry_now()
        assert client.get("/api/mpp/info").json()["supports_tools"] is True
        assert vllm["probes"] == 3
    assert client.get("/api/mpp/info").json()["supports_tools"] is True  # mock mode


def test_context_check_before_payment(client: TestClient) -> None:
    """An unpaid probe learns that a prompt is too long, and non-Latin text is not counted as escapes."""
    unpaid = client.post("/api/mpp/stream", json={"prompt": "word " * 60_000, "max_new_tokens": 64})
    assert unpaid.status_code == 400, unpaid.text[:200]
    assert unpaid.json()["error_code"] == "context_length_exceeded"
    assert unpaid.json()["prompt_tokens"] > 65_536

    russian = ("Платёжный канал позволяет оплачивать каждый токен вне блокчейна. " * 2_100)[:130_000]
    for payload in ({"prompt": russian}, {"messages": [{"role": "user", "content": russian}]}):
        assert client.post("/api/mpp/stream", json={**payload, "max_new_tokens": 64}).status_code == 402


def test_zero_stroop_and_final_voucher_integrity(client: TestClient) -> None:
    """Verify underpaid/zero-stroop vouchers, forged final hashes, and superseded stream_ids are rejected."""
    seed, pk = ed25519_keypair_from_seed(hashlib.sha256(b"starcast-zero-stroop-test").digest())
    ch_id = 950
    price = 1000
    zero32 = "00" * 32

    # 1. Underpaid voucher (0 stroops for 8 tokens) must be rejected with HTTP 400 and never unblock wait_for_voucher
    os.environ["MPP_VOUCHER_TIMEOUT_SEC"] = "0.25"
    underpaid_statuses: List[int] = []
    threads: List[threading.Thread] = []

    def send_underpaid_on_cadence(ev_name: str, data: Dict[str, Any]) -> None:
        if ev_name == "token" and data.get("needs_voucher"):
            sid = data["stream_id"]
            ctok = data["cumulative_tokens"]

            def _post() -> None:
                sig = sign_mpp_voucher(seed, ch_id, 1, ctok, 0, zero32, zero32)
                r = client.post(
                    "/api/mpp/voucher",
                    json={
                        "stream_id": sid,
                        "channel_id": ch_id,
                        "voucher_seq": 1,
                        "cumulative_tokens": ctok,
                        "cumulative_amount_stroops": 0,
                        "trace_root_hex": zero32,
                        "response_hash_hex": zero32,
                        "client_sig_hex": sig.hex(),
                    },
                )
                underpaid_statuses.append(r.status_code)

            t = threading.Thread(target=_post)
            t.start()
            threads.append(t)

    try:
        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "prompt": "Try zero stroop voucher",
                "channel_id": ch_id,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": 50_000,
                "price_per_token_stroops": price,
                "max_new_tokens": 16,
                "voucher_cadence_tokens": 8,
                "strict_vouchers": True,
            },
        ) as resp:
            assert resp.status_code == 200
            ev = parse_sse_events(resp, on_event=send_underpaid_on_cadence)
        for t in threads:
            t.join(timeout=5.0)
        assert underpaid_statuses == [400], f"Expected 400 for 0-stroop voucher, got {underpaid_statuses}"
        assert [d["error"] for e, d in ev if e == "error"] == ["voucher_timeout"]
    finally:
        os.environ.pop("MPP_VOUCHER_TIMEOUT_SEC", None)

    # 2. Final voucher commitment checks: wrong trace_root, wrong response_hash, wrong cumulative_tokens, superseded stream
    ch_id2 = 951
    with client.stream(
        "POST",
        "/api/mpp/stream",
        json={
            "prompt": "Turn 1",
            "channel_id": ch_id2,
            "client_ed25519_pk_hex": pk.hex(),
            "deposit_stroops": 100_000,
            "price_per_token_stroops": price,
            "max_new_tokens": 6,
        },
    ) as resp:
        ev1 = parse_sse_events(resp)
    rec1 = [d for e, d in ev1 if e == "receipt"][0]
    sid1 = rec1["stream_id"]
    tr1 = rec1["trace_root"]
    rh1 = rec1["response_hash"]
    ctok1 = rec1["channel_cumulative_tokens"]
    camt1 = rec1["channel_cumulative_amount_stroops"]

    # Forged trace_root rejected with 400
    fake_tr = "11" * 32
    r_bad_tr = client.post(
        "/api/mpp/voucher",
        json={
            "stream_id": sid1,
            "channel_id": ch_id2,
            "voucher_seq": 1,
            "cumulative_tokens": ctok1,
            "cumulative_amount_stroops": camt1,
            "trace_root_hex": fake_tr,
            "response_hash_hex": rh1,
            "client_sig_hex": sign_mpp_voucher(seed, ch_id2, 1, ctok1, camt1, fake_tr, rh1).hex(),
        },
    )
    assert r_bad_tr.status_code == 400

    # Forged response_hash rejected with 400
    fake_rh = "22" * 32
    r_bad_rh = client.post(
        "/api/mpp/voucher",
        json={
            "stream_id": sid1,
            "channel_id": ch_id2,
            "voucher_seq": 1,
            "cumulative_tokens": ctok1,
            "cumulative_amount_stroops": camt1,
            "trace_root_hex": tr1,
            "response_hash_hex": fake_rh,
            "client_sig_hex": sign_mpp_voucher(seed, ch_id2, 1, ctok1, camt1, tr1, fake_rh).hex(),
        },
    )
    assert r_bad_rh.status_code == 400

    # Mismatched cumulative_tokens on final voucher rejected with 400
    r_bad_tok = client.post(
        "/api/mpp/voucher",
        json={
            "stream_id": sid1,
            "channel_id": ch_id2,
            "voucher_seq": 1,
            "cumulative_tokens": ctok1 - 1,
            "cumulative_amount_stroops": (ctok1 - 1) * price,
            "trace_root_hex": tr1,
            "response_hash_hex": rh1,
            "client_sig_hex": sign_mpp_voucher(seed, ch_id2, 1, ctok1 - 1, (ctok1 - 1) * price, tr1, rh1).hex(),
        },
    )
    assert r_bad_tok.status_code == 400

    # Valid final voucher accepted
    r_ok = client.post(
        "/api/mpp/voucher",
        json={
            "stream_id": sid1,
            "channel_id": ch_id2,
            "voucher_seq": 1,
            "cumulative_tokens": ctok1,
            "cumulative_amount_stroops": camt1,
            "trace_root_hex": tr1,
            "response_hash_hex": rh1,
            "client_sig_hex": sign_mpp_voucher(seed, ch_id2, 1, ctok1, camt1, tr1, rh1).hex(),
        },
    )
    assert r_ok.status_code == 200 and r_ok.json()["is_final_settlement_voucher"] is True

    # Start Turn 2 -> Turn 1's stream_id is superseded and must reject further vouchers with 400
    with client.stream(
        "POST",
        "/api/mpp/stream",
        json={
            "prompt": "Turn 2",
            "channel_id": ch_id2,
            "client_ed25519_pk_hex": pk.hex(),
            "deposit_stroops": 100_000,
            "max_new_tokens": 4,
        },
    ) as resp:
        ev2 = parse_sse_events(resp)
    rec2 = [d for e, d in ev2 if e == "receipt"][0]
    r_old_sid = client.post(
        "/api/mpp/voucher",
        json={
            "stream_id": sid1,
            "channel_id": ch_id2,
            "voucher_seq": 2,
            "cumulative_tokens": rec2["channel_cumulative_tokens"],
            "cumulative_amount_stroops": rec2["channel_cumulative_amount_stroops"],
            "trace_root_hex": tr1,
            "response_hash_hex": rh1,
            "client_sig_hex": sign_mpp_voucher(
                seed, ch_id2, 2, rec2["channel_cumulative_tokens"], rec2["channel_cumulative_amount_stroops"], tr1, rh1
            ).hex(),
        },
    )
    assert r_old_sid.status_code == 400

    # Overflow channel_id >= 2**64 rejected by Pydantic with 422
    r_u64 = client.post(
        "/api/mpp/voucher",
        json={
            "stream_id": rec2["stream_id"],
            "channel_id": 2**64,
            "voucher_seq": 2,
            "cumulative_tokens": rec2["channel_cumulative_tokens"],
            "cumulative_amount_stroops": rec2["channel_cumulative_amount_stroops"],
            "trace_root_hex": zero32,
            "response_hash_hex": zero32,
            "client_sig_hex": "00" * 64,
        },
    )
    assert r_u64.status_code == 422


def test_live_mode_onchain_admission_strict_cadence_and_signed_topup(client: TestClient) -> None:
    """Verify fail-closed live defaults: on-chain admission, forced strict vouchers, cadence clamp, and signed topup."""
    import mpp_wire as wire

    seed, pk = ed25519_keypair_from_seed(hashlib.sha256(b"starcast-live-failclosed").digest())
    other_seed, _ = ed25519_keypair_from_seed(hashlib.sha256(b"starcast-other-key").digest())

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

    class FakeStream:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        def raise_for_status(self) -> None:
            return None

        async def aiter_lines(self):
            for i in range(12):
                yield "data: " + json.dumps({"choices": [{"delta": {"content": f" t{i}"}, "finish_reason": None}]})
            yield "data: " + json.dumps({"choices": [{"delta": {}, "finish_reason": "stop"}]})
            yield "data: [DONE]"

    class FakeAsyncClient:
        def __init__(self, **_kwargs: Any) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        def stream(self, method: str, url: str, json: Dict[str, Any]):
            return FakeStream()

    orig_capture = srv.runtime.capture_real_48l_activations

    async def cpu_capture(messages: List[Dict[str, Any]], tools: Optional[List[Dict[str, Any]]] = None):
        was_mock = srv.runtime.mock_mode
        srv.runtime.mock_mode = True
        try:
            return await orig_capture(messages, tools=tools)
        finally:
            srv.runtime.mock_mode = was_mock

    with patch.object(srv.runtime, "channel_verifier", fake_verifier), patch.object(
        srv.runtime, "capture_real_48l_activations", cpu_capture
    ), patch.object(
        srv, "httpx", SimpleNamespace(AsyncClient=FakeAsyncClient, Timeout=lambda *a, **kw: None)
    ), patch.dict(os.environ, {"MPP_VOUCHER_TIMEOUT_SEC": "0.2"}):
        try:
            srv.runtime.mock_mode = False

            # Missing on-chain channel -> HTTP 402
            fake_verifier.error = wire.OnChainVerificationError(402, "Channel not found on-chain")
            r402 = client.post(
                "/api/mpp/stream",
                json={
                    "prompt": "Hi",
                    "channel_id": 960,
                    "client_ed25519_pk_hex": pk.hex(),
                    "deposit_stroops": 99_999_999,
                    "max_new_tokens": 12,
                },
            )
            assert r402.status_code == 402

            # Closed / wrong-key / RPC-unavailable errors propagate cleanly
            for code in (400, 401, 503):
                fake_verifier.error = wire.OnChainVerificationError(code, f"err-{code}")
                r_err = client.post(
                    "/api/mpp/stream",
                    json={
                        "prompt": "Hi",
                        "channel_id": 960,
                        "client_ed25519_pk_hex": pk.hex(),
                        "max_new_tokens": 12,
                    },
                )
                assert r_err.status_code == code

            # Verified Open on-chain channel: client requests strict_vouchers=False & cadence=1000,
            # but live gateway MUST force strict_vouchers=True, clamp cadence to 8, and use on-chain deposit!
            fake_verifier.error = None
            fake_verifier.record = wire.OnChainChannelRecord(
                channel_id=961,
                client="GCLIENT",
                client_ed25519_pk_hex=pk.hex(),
                provider=srv._provider_address(),
                model_slot=3,
                deposit_stroops=20_000,
                price_per_token_stroops=1000,
                status="Open",
                expiry_ledger=9_999_999,
                latest_ledger=1_000,
            )
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={
                    "prompt": "Live strict test",
                    "channel_id": 961,
                    "client_ed25519_pk_hex": pk.hex(),
                    "deposit_stroops": 99_999_999,  # ignored; on-chain 20_000 used
                    "max_new_tokens": 12,
                    "voucher_cadence_tokens": 64,  # clamped to server default 8
                    "strict_vouchers": False,  # forced True in live mode
                },
            ) as resp:
                assert resp.status_code == 200
                ev = parse_sse_events(resp)
            meta = [d for e, d in ev if e == "meta"][0]
            assert meta["voucher_cadence_tokens"] == 8
            assert meta["strict_vouchers"] is True
            assert [d["error"] for e, d in ev if e == "error"] == ["voucher_timeout"]
            assert srv.MPP_CHANNELS[(961, pk.hex())].deposit_stroops == 20_000

            # Inflated topup claim exceeding on-chain deposit is rejected with 400
            r_inflated = client.post(
                "/api/mpp/channel/topup",
                json={"channel_id": 961, "new_deposit_stroops": 50_000, "client_ed25519_pk_hex": pk.hex()},
            )
            assert r_inflated.status_code == 400

            # On-chain deposit increases to 35_000 -> bad signature rejected (401), valid claim accepted (200)
            fake_verifier.record = wire.OnChainChannelRecord(
                channel_id=961,
                client="GCLIENT",
                client_ed25519_pk_hex=pk.hex(),
                provider=srv._provider_address(),
                model_slot=3,
                deposit_stroops=35_000,
                price_per_token_stroops=1000,
                status="Open",
                expiry_ledger=9_999_999,
                latest_ledger=1_000,
            )
            now_ts = int(time.time())
            bad_sig = ed25519_sign(other_seed, wire.build_topup_preimage(961, now_ts, 35_000))
            r_bad_sig = client.post(
                "/api/mpp/channel/topup",
                json={"channel_id": 961, "new_deposit_stroops": 35_000, "client_ed25519_pk_hex": pk.hex()},
                headers={"x-mpp-client-pk": pk.hex(), "x-mpp-timestamp": str(now_ts), "x-mpp-signature": bad_sig.hex()},
            )
            assert r_bad_sig.status_code == 401

            good_sig = ed25519_sign(seed, wire.build_topup_preimage(961, now_ts, 35_000))
            r_topup = client.post(
                "/api/mpp/channel/topup",
                json={"channel_id": 961, "new_deposit_stroops": 35_000, "client_ed25519_pk_hex": pk.hex()},
                headers={"x-mpp-client-pk": pk.hex(), "x-mpp-timestamp": str(now_ts), "x-mpp-signature": good_sig.hex()},
            )
            assert r_topup.status_code == 200
            assert r_topup.json()["deposit_stroops"] == 35_000

            # With MPP_VERIFY_ONCHAIN=0 in live mode, signed top-up headers are strictly mandatory (401 if unsigned)
            with patch.dict(os.environ, {"MPP_VERIFY_ONCHAIN": "0"}):
                r_unauth = client.post(
                    "/api/mpp/channel/topup",
                    json={"channel_id": 961, "new_deposit_stroops": 60_000, "client_ed25519_pk_hex": pk.hex()},
                )
                assert r_unauth.status_code == 401
                sig60 = ed25519_sign(seed, wire.build_topup_preimage(961, now_ts, 60_000))
                r_signed60 = client.post(
                    "/api/mpp/channel/topup",
                    json={"channel_id": 961, "new_deposit_stroops": 60_000, "client_ed25519_pk_hex": pk.hex()},
                    headers={"x-mpp-client-pk": pk.hex(), "x-mpp-timestamp": str(now_ts), "x-mpp-signature": sig60.hex()},
                )
                assert r_signed60.status_code == 200 and r_signed60.json()["deposit_stroops"] == 60_000
        finally:
            srv.runtime.mock_mode = True


def test_body_size_limit_bounded_registry_cors_and_sanitization(client: TestClient) -> None:
    """Verify HTTP 413 ASGI body cap, BoundedRegistry eviction/pinning, CORS, sanitization, and content arrays."""
    import mpp_wire as wire

    # 1. HTTP 413 payload limit enforced before Pydantic parses JSON
    with patch.dict(os.environ, {"MPP_MAX_BODY_BYTES": "512"}):
        big = client.post("/api/mpp/stream", json={"prompt": "A" * 1024})
        assert big.status_code == 413
        assert big.json()["error_code"] == "payload_too_large"

    # 2. BoundedRegistry LRU eviction + active-item pinning
    reg: wire.BoundedRegistry[str, Dict[str, Any]] = wire.BoundedRegistry(
        max_entries=2,
        ttl_sec=60.0,
        can_evict=lambda _k, v: not v["active"],
    )
    reg["pinned"] = {"active": True}
    reg["idle1"] = {"active": False}
    reg["idle2"] = {"active": False}  # evicts idle1, NOT pinned
    assert "pinned" in reg and "idle2" in reg and "idle1" not in reg

    # 3. CORS allows localhost and rejects arbitrary remote origins
    r_ok_cors = client.options(
        "/api/mpp/info",
        headers={"Origin": "http://localhost:5173", "Access-Control-Request-Method": "GET"},
    )
    assert r_ok_cors.headers.get("access-control-allow-origin") == "http://localhost:5173"
    r_bad_cors = client.options(
        "/api/mpp/info",
        headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "GET"},
    )
    assert "access-control-allow-origin" not in r_bad_cors.headers

    # 4. Error sanitization strips ARNs, project IDs, paths, and loopback URLs
    dirty = (
        "ClientError on arn:aws:iam::123456789012:role/MySecretRole "
        "calling http://127.0.0.1:8000/v1/chat from /Users/alice/secret/app.py"
    )
    clean = wire.sanitize_public_error(dirty)
    assert "123456789012" not in clean
    assert "arn:aws:" not in clean
    assert "127.0.0.1" not in clean
    assert "/Users/alice" not in clean

    # 5. OpenAI text-part content array accepted
    r_parts = client.post(
        "/api/mpp/stream",
        json={"messages": [{"role": "user", "content": [{"type": "text", "text": "Hello parts"}]}]},
    )
    assert r_parts.status_code == 402


def test_q31_no_int64_overflow_and_bs_vllm_ext_path_confinement(_client: TestClient) -> None:
    """Verify Q31 fixed-point scaling avoids int64 overflow and bs_vllm_ext confines output paths."""
    import numpy as np
    import bs_vllm_ext

    # 1. Exact Q31 arithmetic shift near i32 boundary (|prod| = 4.0e18), matching Rust i128
    acc_vec = np.array([20_000_000, -20_000_000, 0, 12_345_678, -9_876_543], dtype=np.int64)
    max_abs_q10 = 100_000
    eff_scale = 2_000_000
    scales_vec = np.full(acc_vec.shape, eff_scale, dtype=np.int64)
    exact_out = srv._scale_q31_exact_vec(acc_vec, max_abs_q10, scales_vec)
    half = 1 << (srv.SCALE_SHIFT_Q31 - 1)
    for idx, acc in enumerate(acc_vec.tolist()):
        num = acc * max_abs_q10 * eff_scale
        expected = (num + half) >> srv.SCALE_SHIFT_Q31
        assert int(exact_out[idx]) == expected, f"Mismatch at {idx}: {exact_out[idx]} != {expected}"

    # 2. Intermediate product > 2**63 - 1 (1.2e19) must raise OverflowError instead of silently wrapping int64
    try:
        srv._scale_q31_exact_vec(
            np.array([30_000_000], dtype=np.int64),
            200_000,
            np.array([2_000_000], dtype=np.int64),
        )
        raise AssertionError("Expected OverflowError for i32/int64-overflowing Q31 product")
    except OverflowError:
        pass

    # Verify bs_vllm_ext rejects path traversal & absolute escape paths
    for bad in ("../escape.npz", "/tmp/outside.npz", "/etc/passwd", "sub/dir.npz", "bad.txt", ""):
        try:
            bs_vllm_ext._resolve_safe_out_path(bad)
            raise AssertionError(f"Expected ValueError for unsafe path: {bad!r}")
        except ValueError:
            pass
    safe = bs_vllm_ext._resolve_safe_out_path("smoke_test_acts.npz")
    assert safe.name == "smoke_test_acts.npz"
    assert safe.parent == bs_vllm_ext._acts_dir()


def test_v2_voucher_vector_domain_separation_and_tier_enforcement(client: TestClient) -> None:
    """Verify exact 184B BTSR_MPP_VOUCH_2 vector parity, cross-network/contract rejection, v1 fallback, and tier guard."""
    import mpp_wire as wire

    # 1. Verbatim byte-for-byte parity with contracts/mpp-stream-channel Wave 2 Rust test vector (#67)
    net_id = wire.network_id_from_passphrase("Test SDF Network ; September 2015")
    assert net_id.hex() == "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472"
    contract_32 = wire.decode_stellar_contract_id_32("CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH")
    assert contract_32.hex() == "a7809101bc78cf174cc9905fe27ffeb0bd61fc3f19a0a0d34a9720550b1b5b77"
    preimage_v2 = wire.build_voucher_preimage_v2(
        network_id_bytes=net_id,
        channel_contract_id_32=contract_32,
        channel_id=7,
        voucher_seq=42,
        cumulative_tokens=128,
        cumulative_amount=25_600_000,
        trace_root_bytes=bytes([0xAA]) * 32,
        response_hash_bytes=bytes([0x55]) * 32,
    )
    assert len(preimage_v2) == 184
    expected_hex = (
        "425453525f4d50505f564f5543485f32"
        "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472"
        "a7809101bc78cf174cc9905fe27ffeb0bd61fc3f19a0a0d34a9720550b1b5b77"
        "0000000000000007000000000000002a00000000000000800000000000000000000000000186a000"
        + ("aa" * 32)
        + ("55" * 32)
    )
    assert preimage_v2.hex() == expected_hex

    # 2. /api/mpp/info and 402 advertise voucher_version=2, network_id_hex, channel_tier, settlement_mode
    info = client.get("/api/mpp/info").json()
    assert info["voucher_version"] == 2
    assert info["network_passphrase"] == "Test SDF Network ; September 2015"
    assert info["network_id_hex"] == net_id.hex()
    assert info["channel_tier"] == "opml_verified"
    assert info["settlement_mode"] == "opml_judge_v2"
    r402 = client.post("/api/mpp/stream", json={"prompt": "Probe v2"})
    assert r402.status_code == 402
    assert 'voucher_version="2"' in r402.headers.get("www-authenticate", "")
    ch402 = r402.json()["mpp_challenge"]
    assert ch402["voucher_version"] == 2
    assert ch402["network_id_hex"] == net_id.hex()
    assert ch402["channel_tier"] == "opml_verified"
    assert ch402["settlement_mode"] == "opml_judge_v2"

    # 3. Cross-version (v1), cross-network (Mainnet), and cross-contract vouchers rejected with 401
    seed, pk = ed25519_keypair_from_seed(hashlib.sha256(b"starcast-v2-domain-sep").digest())
    ch_id = 970
    with client.stream(
        "POST",
        "/api/mpp/stream",
        json={
            "prompt": "Domain sep test",
            "channel_id": ch_id,
            "client_ed25519_pk_hex": pk.hex(),
            "deposit_stroops": 50_000,
            "max_new_tokens": 6,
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
    # v1 (120B) signature rejected by v2 gateway
    sig_v1 = sign_mpp_voucher(seed, ch_id, 1, base_v["cumulative_tokens"], base_v["cumulative_amount_stroops"], rec["trace_root"], rec["response_hash"], voucher_version=1)
    assert client.post("/api/mpp/voucher", json={**base_v, "client_sig_hex": sig_v1.hex()}).status_code == 401
    # Mainnet v2 signature rejected by Testnet gateway
    sig_mainnet = sign_mpp_voucher(seed, ch_id, 1, base_v["cumulative_tokens"], base_v["cumulative_amount_stroops"], rec["trace_root"], rec["response_hash"], voucher_version=2, network_passphrase="Public Global Stellar Network ; September 2015")
    assert client.post("/api/mpp/voucher", json={**base_v, "client_sig_hex": sig_mainnet.hex()}).status_code == 401
    # Wrong contract v2 signature rejected
    sig_wrong_contract = sign_mpp_voucher(seed, ch_id, 1, base_v["cumulative_tokens"], base_v["cumulative_amount_stroops"], rec["trace_root"], rec["response_hash"], voucher_version=2, channel_contract_id="CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2")
    assert client.post("/api/mpp/voucher", json={**base_v, "client_sig_hex": sig_wrong_contract.hex()}).status_code == 401
    # Matching Testnet v2 signature accepted
    sig_v2_ok = sign_mpp_voucher(seed, ch_id, 1, base_v["cumulative_tokens"], base_v["cumulative_amount_stroops"], rec["trace_root"], rec["response_hash"], voucher_version=2)
    r_ok = client.post("/api/mpp/voucher", json={**base_v, "client_sig_hex": sig_v2_ok.hex()})
    assert r_ok.status_code == 200 and r_ok.json()["voucher_version"] == 2

    # 4. MPP_VOUCHER_VERSION=1 backward compatibility: rejects v2, accepts v1
    with patch.dict(os.environ, {"MPP_VOUCHER_VERSION": "1"}):
        assert client.get("/api/mpp/info").json()["voucher_version"] == 1
        ch_id_v1 = 971
        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "prompt": "v1 compat",
                "channel_id": ch_id_v1,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": 50_000,
                "max_new_tokens": 4,
            },
        ) as resp:
            ev1 = parse_sse_events(resp)
        rec1 = [d for e, d in ev1 if e == "receipt"][0]
        b1 = {
            "stream_id": rec1["stream_id"],
            "channel_id": ch_id_v1,
            "voucher_seq": 1,
            "cumulative_tokens": rec1["channel_cumulative_tokens"],
            "cumulative_amount_stroops": rec1["channel_cumulative_amount_stroops"],
            "trace_root_hex": rec1["trace_root"],
            "response_hash_hex": rec1["response_hash"],
        }
        s_v2 = sign_mpp_voucher(seed, ch_id_v1, 1, b1["cumulative_tokens"], b1["cumulative_amount_stroops"], rec1["trace_root"], rec1["response_hash"], voucher_version=2)
        assert client.post("/api/mpp/voucher", json={**b1, "client_sig_hex": s_v2.hex()}).status_code == 401
        s_v1 = sign_mpp_voucher(seed, ch_id_v1, 1, b1["cumulative_tokens"], b1["cumulative_amount_stroops"], rec1["trace_root"], rec1["response_hash"], voucher_version=1)
        r1_ok = client.post("/api/mpp/voucher", json={**b1, "client_sig_hex": s_v1.hex()})
        assert r1_ok.status_code == 200 and r1_ok.json()["voucher_version"] == 1

    # 5. Tier A on-chain verifier rejects UnverifiedRelay channels (HTTP 400)
    relay_record = wire.OnChainChannelRecord(
        channel_id=972,
        client="GCLIENT",
        client_ed25519_pk_hex=pk.hex(),
        provider=srv._provider_address(),
        model_slot=3,
        deposit_stroops=50_000,
        price_per_token_stroops=1000,
        status="Open",
        expiry_ledger=9_999_999,
        latest_ledger=1_000,
        tier=wire.CHANNEL_TIER_UNVERIFIED_RELAY,
    )
    verifier = wire.SorobanChannelVerifier(fetch_fn=lambda _cid, _c: relay_record)
    try:
        verifier.get_verified_channel(
            channel_id=972,
            contract_id=srv._channel_contract_id(),
            expected_provider=srv._provider_address(),
            expected_client_pk_hex=pk.hex(),
            min_price_per_token=1000,
            expected_model_slot=3,
            expected_tier=wire.CHANNEL_TIER_OPML_VERIFIED,
        )
        raise AssertionError("Expected Tier A verifier to reject UnverifiedRelay channel")
    except wire.OnChainVerificationError as exc:
        assert exc.status_code == 400 and "tier" in exc.detail.lower()


def test_live_trace_tree_proofs_match_mock_tree(_: TestClient) -> None:
    """The GPU path builds its trace tree with other functions than the mock path tested above."""
    for num_layers in (48, 40):
        leaves = [p2_leaf(struct.pack("<H", i)) for i in range(num_layers)]
        # No pool: a trace tree is far below the size where hashing is spread over processes.
        levels, empties = srv.build_parallel_merkle_levels(leaves, 6, None)
        root = levels[6][0]
        assert root == srv._SparseZeroPoseidonTree(dict(enumerate(leaves)), 6, empties).root
        for i, leaf in enumerate(leaves):
            proof = srv.get_proof_from_levels(levels, 6, empties, i)
            assert len(proof) == 6 and verify_merkle_proof(root, leaf, i, proof)


def test_slot4_multimodel_gateway_and_supervisor(client: TestClient) -> None:
    """Verify Slot #4 (40L x d=5120, non-power-of-2 depth 18/6/13) Poseidon2 proofs and Colab supervisor config."""
    import importlib.util
    import numpy as np

    # 1. resolve_tier_a_model_config resolves Slot #4 preset and custom env overrides
    s4 = srv.resolve_tier_a_model_config({"MPP_MODEL_SLOT": "4"})
    assert s4.model_slot == 4
    assert s4.display_model_id == "huihui-ai/Huihui-Qwen3-14B-abliterated-v2"
    assert s4.num_layers == 40 and s4.d_model == 5120
    assert s4.weight_tree_depth == 18 and s4.trace_tree_depth == 6 and s4.output_tree_depth == 13
    assert s4.expected_weights_root == "2dd563e5cf6298205f59848903db243fed782f40f549ae329137ce926c619347"

    custom = srv.resolve_tier_a_model_config({
        "MPP_MODEL_SLOT": "7",
        "MPP_MODEL_ID": "org/custom-8b",
        "MPP_NUM_LAYERS": "32",
        "MPP_D_MODEL": "4096",
        "MPP_QUANT_SCHEME": "2",
        "MPP_WEIGHTS_ROOT": "ab" * 32,
    })
    assert custom.model_slot == 7 and custom.num_layers == 32 and custom.d_model == 4096
    assert custom.weight_tree_depth == 17 and custom.trace_tree_depth == 5 and custom.output_tree_depth == 12

    # 2. Verify _hash_trace_layer_worker pads non-power-of-2 d_model=5120 to exact depth 13
    out_empties = srv._compute_empty_hashes(13)
    y_vec = np.arange(5120, dtype=np.int32)
    qx = np.ones(5120, dtype=np.int8)
    l_idx, in_h, out_root, l_leaf = srv._hash_trace_layer_worker((12, 1024, qx.tobytes(), y_vec, 13, out_empties))
    assert l_idx == 12 and len(in_h) == 32 and len(out_root) == 32 and len(l_leaf) == 32

    # 3. Live runtime reconfigure to Slot #4 -> /api/mpp/info + tampered 40L x 5120 dispute bundle at L29 R4120
    orig_cfg = srv.runtime.model_cfg
    try:
        srv.runtime.reconfigure(s4)
        info4 = client.get("/api/mpp/info").json()
        assert info4["model_slot"] == 4
        assert info4["model_id"] == "huihui-ai/Huihui-Qwen3-14B-abliterated-v2"
        assert info4["num_layers"] == 40 and info4["d_model"] == 5120

        _, pk = ed25519_keypair_from_seed(hashlib.sha256(b"starcast-slot4-buyer").digest())
        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "prompt": "Slot 4 fraud proof test",
                "channel_id": 980,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": 50_000,
                "max_new_tokens": 4,
                "simulate_fraud": True,
                "fraud_layer": 29,
                "fraud_row": 4120,
                "fraud_delta_q10": 500,
            },
        ) as resp:
            assert resp.status_code == 200
            ev = parse_sse_events(resp)
        rec = [d for e, d in ev if e == "receipt"][0]
        assert rec["model_slot"] == 4
        bundle = client.get(f"/api/mpp/dispute-bundle/{rec['stream_id']}").json()
        assert bundle["num_layers"] == 40 and bundle["d_model"] == 5120
        assert_worker_layer_proofs(bundle, 40)
        fp = bundle["fraud_proof"]
        assert len(fp["weight_proof"]) == 18
        assert len(fp["trace_layer_proof"]) == 6
        assert len(fp["output_row_proof"]) == 13
        w_bytes = bytes.fromhex(fp["weight_row_hex"])
        x_bytes = bytes.fromhex(fp["input_qx_hex"])
        assert len(w_bytes) == 5120 and len(x_bytes) == 5120
        weight_leaf = p2_leaf(struct.pack("<HHHBi", 29, 4120, 5120, 1, fp["eff_scale"]) + w_bytes)
        assert verify_merkle_proof(
            bytes.fromhex(bundle["weights_root"]),
            weight_leaf,
            29 * 5120 + 4120,
            [bytes.fromhex(h) for h in fp["weight_proof"]],
        )
        out_root_b = bytes.fromhex(fp["output_rows_root"])
        out_leaf = p2_leaf(struct.pack("<Hi", 4120, fp["claimed_y_q10"]))
        assert verify_merkle_proof(
            out_root_b,
            out_leaf,
            4120,
            [bytes.fromhex(h) for h in fp["output_row_proof"]],
        )
    finally:
        srv.runtime.reconfigure(orig_cfg)

    # 4. Verify scripts/colab_gpu_gateway.py resolves Slot #4 preset and compiles generated scripts
    gw_script = ML_DIR.parent / "scripts" / "colab_gpu_gateway.py"
    spec = importlib.util.spec_from_file_location("colab_gpu_gateway_slot4", gw_script)
    assert spec and spec.loader
    gw_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gw_mod)
    parsed = gw_mod.build_parser().parse_args(["up", "--model-slot", "4", "--gpu", "A100", "--no-supervise"])
    cfg4 = gw_mod.resolve_slot_settings(parsed)
    assert cfg4["model_slot"] == 4 and cfg4["num_layers"] == 40 and cfg4["d_model"] == 5120
    assert cfg4["cache_prefix"] == "qwen14b"
    setup_src = gw_mod._build_setup_and_cache_script(
        cfg4["model_id"], cfg4["expected_root"],
        num_layers=cfg4["num_layers"], d_model=cfg4["d_model"], cache_prefix=cfg4["cache_prefix"],
    )
    compile(setup_src, "<slot4_setup>", "exec")
    assert "WEIGHT_TREE_DEPTH = 18" in setup_src
    boot_src = gw_mod._build_boot_script(
        model_id=cfg4["model_id"], max_model_len=32768, tool_call_parser="hermes",
        use_named_tunnel=True, channel_contract_id=gw_mod.DEFAULT_CHANNEL_CONTRACT_ID,
        opml_judge_v2_id=gw_mod.DEFAULT_OPML_JUDGE_V2_ID, provider_address=gw_mod.DEFAULT_PROVIDER_ADDRESS,
        price_stroops="1000", model_slot=4, display_model_id=cfg4["display_model_id"],
        num_layers=40, d_model=5120, cache_prefix="qwen14b", expected_root=cfg4["expected_root"],
    )
    compile(boot_src, "<slot4_boot>", "exec")
    assert 'env["MPP_MODEL_SLOT"] = str(4)' in boot_src
    assert 'env["MPP_VOUCHER_VERSION"]' in boot_src


def test_slot5_glm47_flash_preset_reasoning_and_mla_hook(client: TestClient) -> None:
    """Verify Slot #5 (GLM-4.7-Flash, 47L x d=2048 MLA-MoE) proofs, reasoning SSE, and MLA hook."""
    import bs_vllm_ext

    # 1. Preset resolution + disable_thinking toggle
    s5 = srv.resolve_tier_a_model_config({"MPP_MODEL_SLOT": "5"})
    assert s5.model_slot == 5
    assert s5.display_model_id == "zai-org/GLM-4.7-Flash"
    assert s5.vllm_model_id == "cyankiwi/GLM-4.7-Flash-AWQ-4bit"
    assert s5.num_layers == 47 and s5.d_model == 2048
    assert s5.weight_tree_depth == 17 and s5.trace_tree_depth == 6 and s5.output_tree_depth == 11
    assert s5.cache_prefix == "glm47flash"
    assert s5.weight_probe_kind == "mla_shared_mlp"
    assert s5.supports_reasoning is True
    assert s5.expected_weights_root == ""

    s5_nothink = srv.resolve_tier_a_model_config({"MPP_MODEL_SLOT": "5", "STARCAST_DISABLE_THINKING": "1"})
    assert s5_nothink.disable_thinking is True and s5_nothink.supports_reasoning is False

    # 2. Reconfigure runtime to Slot #5 -> /api/mpp/info + tampered 47L x 2048 dispute bundle at L46 R1900
    orig_cfg = srv.runtime.model_cfg
    try:
        srv.runtime.reconfigure(s5)
        info5 = client.get("/api/mpp/info").json()
        assert info5["model_slot"] == 5
        assert info5["model_id"] == "zai-org/GLM-4.7-Flash"
        assert info5["num_layers"] == 47 and info5["d_model"] == 2048
        assert info5["weight_probe_kind"] == "mla_shared_mlp"
        assert info5["supports_reasoning"] is True

        _, pk = ed25519_keypair_from_seed(hashlib.sha256(b"starcast-slot5-buyer").digest())
        with client.stream(
            "POST",
            "/api/mpp/stream",
            json={
                "prompt": "Slot 5 GLM-4.7-Flash fraud proof test",
                "channel_id": 985,
                "client_ed25519_pk_hex": pk.hex(),
                "deposit_stroops": 50_000,
                "max_new_tokens": 4,
                "simulate_fraud": True,
                "fraud_layer": 46,
                "fraud_row": 1900,
                "fraud_delta_q10": 500,
            },
        ) as resp:
            assert resp.status_code == 200
            ev = parse_sse_events(resp)
        rec = [d for e, d in ev if e == "receipt"][0]
        assert rec["model_slot"] == 5
        bundle = client.get(f"/api/mpp/dispute-bundle/{rec['stream_id']}").json()
        assert bundle["num_layers"] == 47 and bundle["d_model"] == 2048
        assert_worker_layer_proofs(bundle, 47)
        fp = bundle["fraud_proof"]
        assert len(fp["weight_proof"]) == 17
        assert len(fp["trace_layer_proof"]) == 6
        assert len(fp["output_row_proof"]) == 11
        w_bytes = bytes.fromhex(fp["weight_row_hex"])
        x_bytes = bytes.fromhex(fp["input_qx_hex"])
        assert len(w_bytes) == 2048 and len(x_bytes) == 2048
        weight_leaf = p2_leaf(struct.pack("<HHHBi", 46, 1900, 2048, 1, fp["eff_scale"]) + w_bytes)
        assert verify_merkle_proof(
            bytes.fromhex(bundle["weights_root"]),
            weight_leaf,
            46 * 2048 + 1900,
            [bytes.fromhex(h) for h in fp["weight_proof"]],
        )
        out_leaf = p2_leaf(struct.pack("<Hi", 1900, fp["claimed_y_q10"]))
        assert verify_merkle_proof(
            bytes.fromhex(fp["output_rows_root"]),
            out_leaf,
            1900,
            [bytes.fromhex(h) for h in fp["output_row_proof"]],
        )

        # 3. Live vLLM SSE reasoning_content + content streaming -> in_think, think_text, answer_text, response_hash
        class FakeReasoningStream:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args: Any) -> None:
                return None

            def raise_for_status(self) -> None:
                return None

            async def aiter_lines(self):
                chunks = [
                    {"choices": [{"delta": {"reasoning_content": "Step 1. "}, "finish_reason": None}]},
                    {"choices": [{"delta": {"reasoning": "Step 2."}, "finish_reason": None}]},
                    {"choices": [{"delta": {"content": "Final answer."}, "finish_reason": None}]},
                    {"choices": [{"delta": {}, "finish_reason": "stop"}]},
                ]
                for c in chunks:
                    yield "data: " + json.dumps(c)
                yield "data: [DONE]"

        class FakeReasoningClient:
            def __init__(self, **_kwargs: Any) -> None:
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args: Any) -> None:
                return None

            def stream(self, _method: str, _url: str, json: Dict[str, Any]):
                return FakeReasoningStream()

        capture, prove = srv.runtime.capture_real_48l_activations, srv.runtime.build_48l_poseidon2_trace

        async def cpu_capture(*args: Any, **kwargs: Any) -> Any:
            with patch.object(srv.runtime, "mock_mode", True):
                return await capture(*args, **kwargs)

        def cpu_prove(*args: Any, **kwargs: Any) -> Any:
            with patch.object(srv.runtime, "mock_mode", True):
                return prove(*args, **kwargs)

        with patch.object(srv.runtime, "mock_mode", False), patch.object(
            srv.runtime, "capture_real_48l_activations", cpu_capture
        ), patch.object(srv.runtime, "build_48l_poseidon2_trace", cpu_prove), patch.object(
            srv, "httpx", SimpleNamespace(AsyncClient=FakeReasoningClient, Timeout=lambda *a, **kw: None)
        ), patch.dict(os.environ, {"MPP_VERIFY_ONCHAIN": "0"}):
            with client.stream(
                "POST",
                "/api/mpp/stream",
                json={
                    "prompt": "Think then answer",
                    "channel_id": 986,
                    "client_ed25519_pk_hex": pk.hex(),
                    "deposit_stroops": 50_000,
                    "max_new_tokens": 16,
                    "strict_vouchers": False,
                },
            ) as resp:
                assert resp.status_code == 200
                ev_r = parse_sse_events(resp)
        toks = [d for e, d in ev_r if e == "token"]
        assert [(t["token_text"], t["in_think"]) for t in toks] == [
            ("Step 1. ", True),
            ("Step 2.", True),
            ("Final answer.", False),
        ]
        rec_r = [d for e, d in ev_r if e == "receipt"][0]
        assert rec_r["think_text"] == "Step 1. Step 2."
        assert rec_r["answer_text"] == "Final answer."
        assert rec_r["full_text"] == "Step 1. Step 2.Final answer."
        assert rec_r["response_hash"] == srv.compute_canonical_response_hash(rec_r["full_text"], [])
    finally:
        srv.runtime.reconfigure(orig_cfg)

    # 4. Verify bs_vllm_ext MLA detection (and full synthetic PyTorch MLA trace if torch is present)
    mla_layer = SimpleNamespace(self_attn=SimpleNamespace(fused_qkv_a_proj=object()))
    gqa_layer = SimpleNamespace(self_attn=SimpleNamespace(qkv_proj=object()))
    assert bs_vllm_ext._is_mla_layer(mla_layer) is True
    assert bs_vllm_ext._is_mla_layer(gqa_layer) is False
    if bs_vllm_ext.torch is not None:
        import tempfile
        import numpy as np
        torch = bs_vllm_ext.torch

        class DummyLinear(torch.nn.Module):
            def __init__(self, in_f: int, out_f: int) -> None:
                super().__init__()
                self.lin = torch.nn.Linear(in_f, out_f, bias=False)

            def forward(self, x):
                return self.lin(x), None

        class DummyNorm(torch.nn.Module):
            def forward(self, x, residual=None):
                if residual is None:
                    return x
                h = x + residual
                return h, h

        class DummyRotary:
            def __call__(self, _positions, q_pe, k_pe):
                return q_pe, k_pe

        class DummyMlaAttn(torch.nn.Module):
            def __init__(self, d: int = 8) -> None:
                super().__init__()
                self.q_lora_rank = 4
                self.kv_lora_rank = 4
                self.qk_nope_head_dim = 2
                self.qk_rope_head_dim = 2
                self.qk_head_dim = 4
                self.v_head_dim = 4
                self.num_heads = 2
                self.num_local_heads = 2
                self.scaling = 4 ** -0.5
                self.fused_qkv_a_proj = DummyLinear(d, 4 + 4 + 2)
                self.q_a_layernorm = DummyNorm()
                self.q_b_proj = DummyLinear(4, 2 * 4)
                self.kv_a_layernorm = DummyNorm()
                self.kv_b_proj = DummyLinear(4, 2 * (2 + 4))
                self.rotary_emb = DummyRotary()
                self.o_proj = DummyLinear(2 * 4, d)

        class DummyDenseMlp(torch.nn.Module):
            def __init__(self, d: int = 8) -> None:
                super().__init__()
                self.gate_up_proj = DummyLinear(d, d * 2)
                self.down_proj = DummyLinear(d, d)

            def forward(self, x):
                gu, _ = self.gate_up_proj(x)
                return self.down_proj(gu[:, : x.shape[-1]])[0]

        class DummyLayer(torch.nn.Module):
            def __init__(self, d: int = 8) -> None:
                super().__init__()
                self.input_layernorm = DummyNorm()
                self.self_attn = DummyMlaAttn(d)
                self.post_attention_layernorm = DummyNorm()
                self.mlp = DummyDenseMlp(d)

        class DummyMlaModel(torch.nn.Module):
            def __init__(self, d: int = 8) -> None:
                super().__init__()
                self.embed_tokens = torch.nn.Embedding(16, d)
                self.layers = torch.nn.ModuleList([DummyLayer(d), DummyLayer(d)])

        ext = bs_vllm_ext.BitSorobanHookExtension()
        ext.model_runner = SimpleNamespace(model=SimpleNamespace(model=DummyMlaModel(8)))
        ext.vllm_config = None
        ping = ext.bitsoroban_ping()
        assert ping["probe_kind"] == "mla_shared_mlp" and ping["num_layers"] == 2
        with tempfile.TemporaryDirectory() as td, patch.dict(os.environ, {"STARCAST_ACTS_DIR": td}):
            res = ext.bitsoroban_trace_48l([1, 2, 3], "mla_smoke.npz")
            assert res["ok"] is True and res["probe_kind"] == "mla_shared_mlp" and res["shape"] == [2, 8]
            with np.load(os.path.join(td, "mla_smoke.npz")) as npz:
                x_layers = npz["x_layers"]
                gpu_q0 = npz["gpu_q0_sample"]
                assert x_layers.shape == (2, 8) and gpu_q0.shape == (8,)
                expected_q0 = ext.model_runner.model.model.layers[0].mlp.gate_up_proj(
                    torch.tensor(x_layers[0:1])
                )[0][0, :8].detach().numpy()
                assert np.allclose(gpu_q0, expected_q0, atol=1e-5)


def test_vault_rolling_lease_across_chats(_client: TestClient) -> None:
    run_gateway_lease_scenario(srv, srv.MPP_CHANNEL_TIER)


def test_vault_live_mode(_client: TestClient) -> None:
    """Vault mode through the real vLLM streaming branch, with only the vLLM process and model weights faked."""

    class FakeStream:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args: Any) -> None:
            return None

        def raise_for_status(self) -> None:
            return None

        async def aiter_lines(self):
            for i in range(12):
                yield "data: " + json.dumps({"choices": [{"delta": {"content": f" t{i}"}, "finish_reason": None}]})
            yield "data: " + json.dumps({"choices": [{"delta": {}, "finish_reason": "stop"}]})
            yield "data: [DONE]"

    class FakeAsyncClient(FakeStream):
        def __init__(self, **_kwargs: Any) -> None:
            pass

        def stream(self, method: str, url: str, json: Dict[str, Any]):
            return FakeStream()

    capture, prove = srv.runtime.capture_real_48l_activations, srv.runtime.build_48l_poseidon2_trace

    async def cpu_capture(*args: Any, **kwargs: Any) -> Any:
        with patch.object(srv.runtime, "mock_mode", True):
            return await capture(*args, **kwargs)

    def cpu_prove(*args: Any, **kwargs: Any) -> Any:
        with patch.object(srv.runtime, "mock_mode", True):
            return prove(*args, **kwargs)

    with patch.object(srv.runtime, "capture_real_48l_activations", cpu_capture), patch.object(
        srv.runtime, "build_48l_poseidon2_trace", cpu_prove
    ), patch.object(srv, "httpx", SimpleNamespace(AsyncClient=FakeAsyncClient, Timeout=lambda *a, **kw: None)):
        run_gateway_live_scenario(srv, srv.MPP_CHANNEL_TIER)


def test_vault_dispute_bundle(client: TestClient) -> None:
    """A Tier A turn paid from a vault lease can be disputed like any other."""
    import test_vault_coordinator as tv

    with tv.clean_env(**tv.GATEWAY_ENV), tv.serve(srv.app) as url:
        buyer = tv.LeaseBuyer(url, tv.lease_ticket(srv.MPP_CHANNEL_TIER, 77, 100_000))
        receipt = buyer.chat(price=1000, max_tokens=8, simulate_fraud=True, fraud_delta_q10=500)["receipt"][0]
    bundle = client.post("/api/mpp/dispute-bundle", json={"stream_id": receipt["stream_id"]})
    assert bundle.status_code == 200, bundle.text
    assert bundle.json()["worker_trace_root"] == receipt["trace_root"]
    assert bundle.json()["latest_voucher"]["is_final_settlement_voucher"] is True
    assert_worker_layer_proofs(bundle.json(), srv.runtime.num_layers)


def main() -> int:
    tests = [
        ("voucher_preimage_and_ed25519", lambda _c: test_voucher_preimage_and_ed25519()),
        ("info_402_multiturn_and_fraud_proof", test_info_402_multiturn_and_fraud_proof),
        ("timeout_and_security_rejections", test_timeout_and_security_rejections),
        ("channel_status_price_and_ownership", test_channel_status_price_and_ownership),
        ("vllm_exact_limit_separate_stop_frame", test_vllm_exact_limit_separate_stop_frame),
        ("tool_calling_context_and_canonical_hash", test_tool_calling_context_and_canonical_hash),
        ("vllm_tool_call_streaming_metadata_and_overflow", test_vllm_tool_call_streaming_metadata_and_overflow),
        ("concurrent_channel_admission_and_validation_fixes", test_concurrent_channel_admission_and_validation_fixes),
        ("tool_support_probe", test_tool_support_probe),
        ("context_check_before_payment", test_context_check_before_payment),
        ("zero_stroop_and_final_voucher_integrity", test_zero_stroop_and_final_voucher_integrity),
        ("live_mode_onchain_admission_strict_cadence_and_signed_topup", test_live_mode_onchain_admission_strict_cadence_and_signed_topup),
        ("body_size_limit_bounded_registry_cors_and_sanitization", test_body_size_limit_bounded_registry_cors_and_sanitization),
        ("q31_no_int64_overflow_and_bs_vllm_ext_path_confinement", test_q31_no_int64_overflow_and_bs_vllm_ext_path_confinement),
        ("v2_voucher_vector_domain_separation_and_tier_enforcement", test_v2_voucher_vector_domain_separation_and_tier_enforcement),
        ("live_trace_tree_proofs_match_mock_tree", test_live_trace_tree_proofs_match_mock_tree),
        ("slot4_multimodel_gateway_and_supervisor", test_slot4_multimodel_gateway_and_supervisor),
        ("slot5_glm47_flash_preset_reasoning_and_mla_hook", test_slot5_glm47_flash_preset_reasoning_and_mla_hook),
        ("vault_rolling_lease_across_chats", test_vault_rolling_lease_across_chats),
        ("vault_live_mode", test_vault_live_mode),
        ("vault_dispute_bundle", test_vault_dispute_bundle),
    ]
    with TestClient(srv.app) as client:
        for name, fn in tests:
            try:
                fn(client)
                print(f"[PASS] {name}")
            except Exception:
                print(f"[FAIL] {name}")
                traceback.print_exc()
                return 1
    print("\nAll Starcast MPP gateway CPU tests passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
