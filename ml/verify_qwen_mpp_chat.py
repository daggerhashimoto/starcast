"""Live gateway check. Run with Python + httpx + cryptography and a provider base URL.

Uses an isolated gateway session. No Stellar accounts or on-chain transactions.
"""
import hashlib
import json
import secrets
import struct
import sys
import time

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from mpp_wire import (
    DEFAULT_NETWORK_PASSPHRASE,
    build_voucher_preimage_for_version,
    network_id_from_passphrase,
)
from poseidon2_bn254 import p2_leaf, p2_node, verify_merkle_proof

ROOT = "1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87"


def verify_bundle(bundle, receipt):
    assert bundle["stream_id"] == receipt["stream_id"]
    assert bundle["trace_root"] == receipt["trace_root"]
    assert bundle["weights_root"] == receipt["weights_root"] == ROOT
    assert bundle["response_hash"] == receipt["response_hash"]
    assert len(receipt["layer_hashes"]) == 48
    leaves = [bytes.fromhex(h) for h in receipt["layer_hashes"]] + [bytes(32)] * 16
    while len(leaves) > 1:
        leaves = [p2_node(a, b) for a, b in zip(leaves[::2], leaves[1::2])]
    assert leaves[0].hex() == receipt["trace_root"]
    proof = bundle["fraud_proof"]
    layer, row = proof["layer_idx"], proof["row_idx"]
    assert (layer, row) == (29, 412)
    x = bytes.fromhex(proof["input_qx_hex"])
    w = bytes.fromhex(proof["weight_row_hex"])
    maximum, scale = proof["input_max_abs_q10"], proof["eff_scale"]
    claimed = proof["claimed_y_q10"]
    output = bytes.fromhex(proof["output_rows_root"])
    weight = p2_leaf(struct.pack("<HHHBi", layer, row, 2048, 1, scale) + w)
    inp = p2_leaf(struct.pack("<Hi", layer, maximum) + x)
    trace = p2_leaf(struct.pack("<H", layer) + inp + output)
    scalar = p2_leaf(struct.pack("<Hi", row, claimed))
    for root, leaf, index, key, depth in [
        (bytes.fromhex(ROOT), weight, layer * 2048 + row, "weight_proof", 17),
        (leaves[0], trace, layer, "trace_layer_proof", 6),
        (output, scalar, row, "output_row_proof", 11),
    ]:
        siblings = [bytes.fromhex(h) for h in proof[key]]
        assert len(siblings) == depth and verify_merkle_proof(root, leaf, index, siblings)
    dot = sum(a*b for a, b in zip(struct.unpack("2048b", w), struct.unpack("2048b", x)))
    computed = (dot * maximum * scale + (1 << 30)) >> 31
    assert computed == proof["computed_y_q10"]
    assert claimed - computed == (500 if receipt["bait_and_switch_tampered"] else 0)
    print(f'T{receipt["turn_index"]} Poseidon2 48L + 17/6/11 proofs OK, L{layer} R{row} claimed={claimed} computed={computed}')


def run(client):
    info = client.get("info").raise_for_status().json()
    assert info["ready"] and not info["mock_mode"] and info["weights_root"] == ROOT
    challenge = client.post("stream", json={"prompt": "Probe"})
    assert challenge.status_code == 402 and challenge.headers["www-authenticate"].startswith("MPP ")
    assert info["model_slot"] == 3 and info["num_layers"] == 48 and info["protocol_version"] == 30
    assert challenge.json()["mpp_challenge"]["weights_root"] == ROOT
    print("HTTP 402", challenge.headers["www-authenticate"], info["gpu_name"])
    price = info["price_per_token_stroops"]
    channel = secrets.randbits(48) + 2**48
    key = Ed25519PrivateKey.generate()
    deposit = price * 128
    params = dict(channel_id=channel, client_ed25519_pk_hex=key.public_key().public_bytes_raw().hex(),
                  max_new_tokens=64, voucher_cadence_tokens=32, deposit_stroops=deposit)
    print(f"Gateway channel {channel} deposit={deposit} stroops")
    if price > 1:  # at the lowest price, any deposit covers a token
        assert client.post("stream", json={**params, "prompt": "Probe", "deposit_stroops": price-1}).json()["error_code"] == "insufficient_deposit"
    assert client.post("stream", json={"messages": [{"role": "other", "content": "bad role"}]}).status_code == 422
    messages, receipts = [], []
    total = seq = 0

    voucher_version = int(info.get("voucher_version") or 1)
    channel_contract_id = info.get("channel_contract_id") or ""
    network_id_bytes = (
        bytes.fromhex(info["network_id_hex"])
        if info.get("network_id_hex")
        else network_id_from_passphrase(info.get("network_passphrase") or DEFAULT_NETWORK_PASSPHRASE)
    )

    def voucher(stream, root="00"*32, response="00"*32):
        nonlocal seq
        seq += 1
        message = build_voucher_preimage_for_version(
            voucher_version=voucher_version,
            channel_id=channel,
            voucher_seq=seq,
            cumulative_tokens=total,
            cumulative_amount=total * price,
            trace_root_bytes=bytes.fromhex(root),
            response_hash_bytes=bytes.fromhex(response),
            network_id_bytes=network_id_bytes,
            channel_contract_id=channel_contract_id,
        )
        assert len(message) == (184 if voucher_version == 2 else 120)
        data = dict(stream_id=stream, channel_id=channel, voucher_seq=seq, cumulative_tokens=total,
                    cumulative_amount_stroops=total*price, trace_root_hex=root,
                    response_hash_hex=response, client_sig_hex=key.sign(message).hex())
        if seq == 1:
            assert client.post("voucher", json={**data, "client_sig_hex": "00"*64}).status_code == 401
        ack = client.post("voucher", json=data).raise_for_status().json()
        assert ack["verified_ed25519"] and ack["voucher_seq"] == seq and ack["cumulative_tokens"] == total
        return data

    word = "ORBIT-" + secrets.token_hex(3).upper()
    for i, prompt in enumerate([
        f"Remember my launch code {word}. Reply only with a ten word sentence confirming you will remember.",
        "What was my launch code? Begin with that exact code and explain a launch in two sentences.",
        "Repeat my exact launch code first. Then describe a rocket in four sentences.",
    ], 1):
        messages.append({"role": "user", "content": prompt})
        before, first = total, seq + 1
        payload = dict(params, messages=messages, simulate_fraud=i == 3, expected_prior_channel_tokens=before)
        count = 0
        receipt = None
        text = ""
        with client.stream("POST", "stream", json=payload) as res:
            res.raise_for_status()
            for line in res.iter_lines():
                if line.startswith("event: "):
                    event = line[7:]
                if not line.startswith("data: "):
                    continue
                data = json.loads(line[6:])
                if event == "meta":
                    assert data["channel_id"] == channel and data["turn_index"] == i
                    assert data["prior_channel_tokens"] == before and data["deposit_stroops"] == deposit
                    stream, cadence = data["stream_id"], data["voucher_cadence_tokens"]
                elif event == "token":
                    count += 1
                    total += 1
                    text += data["token_text"]
                    assert data["turn_tokens"] == count and data["cumulative_tokens"] == total
                    assert data["cumulative_amount_stroops"] == total * price
                    assert data["needs_voucher"] == (count % cadence == 0)
                    if data["needs_voucher"]:
                        voucher(stream)
                elif event == "receipt":
                    receipt = data
                elif event == "error":
                    raise RuntimeError(data)
        assert receipt and receipt["stream_id"] == stream and receipt["turn_tokens"] == count
        assert receipt["channel_id"] == channel and receipt["turn_index"] == i
        context = json.dumps(messages, sort_keys=True, separators=(",", ":"))
        assert receipt["prompt_hash"] == hashlib.sha256(context.encode()).hexdigest()
        assert receipt["channel_cumulative_tokens"] == receipt["tokens_streamed"] == total
        assert receipt["channel_cumulative_amount_stroops"] == receipt["cumulative_amount_stroops"] == total*price
        assert receipt["turn_amount_stroops"] == count*price
        assert receipt["bait_and_switch_tampered"] == (i == 3)
        assert hashlib.sha256(text.strip().encode()).hexdigest() == receipt["response_hash"]
        final = voucher(stream, receipt["trace_root"], receipt["response_hash"])
        print(f'T{i} {receipt["tok_per_sec"]} tok/s +{count} = {total} tok, {total*price} stroops, '
              f'vouchers {first}..{seq}, trace {receipt["trace_root"][:12]}, {text[:70]!r}')
        assert i == 1 or word in text.upper()
        receipts.append(receipt)
        messages.append({"role": "assistant", "content": text.strip()})
        if i == 2:
            deposit += 20_000_000
            topup_ts = int(time.time())
            topup_preimage = (
                b"BTSR_MPP_TOPUP01"
                + struct.pack(">QQ", channel, topup_ts)
                + deposit.to_bytes(16, "big", signed=True)
            )
            sync = client.post(
                "channel/topup",
                json={
                    "channel_id": channel,
                    "new_deposit_stroops": deposit,
                    "client_ed25519_pk_hex": params["client_ed25519_pk_hex"],
                },
                headers={
                    "x-mpp-client-pk": params["client_ed25519_pk_hex"],
                    "x-mpp-timestamp": str(topup_ts),
                    "x-mpp-signature": key.sign(topup_preimage).hex(),
                },
            )
            result = sync.raise_for_status().json()
            assert result["ok"] and result["deposit_stroops"] == deposit and result["channel_id"] == channel
            assert result["remaining_stroops"] == deposit-total*price and result["remaining_tokens"] == deposit//price-total
            print("Top-up", result)
            assert client.post("voucher", json={**final, "stream_id": receipts[0]["stream_id"]}).status_code == 400
            # Channels are keyed by (channel_id, pk); another key cannot hijack the owner's channel
            # and fails expected_prior_channel_tokens (!= 0) with HTTP 409.
            assert client.post("stream", json={**payload, "client_ed25519_pk_hex": "00"*32}).status_code == 409
            print("Cross-turn replay and per-key isolation verified")
    for receipt in receipts:
        bundle = client.get("dispute-bundle/" + receipt["stream_id"]).raise_for_status().json()
        verify_bundle(bundle, receipt)


if __name__ == "__main__":
    with httpx.Client(base_url=sys.argv[1].rstrip("/") + "/api/mpp/", timeout=90) as client:
        run(client)
