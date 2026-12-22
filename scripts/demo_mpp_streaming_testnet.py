#!/usr/bin/env python3
"""Live Stellar Testnet End-to-End Proof for Starcast:
Verifiable Pay-Per-Token AI Streaming over Stellar MPP Payment Channels
(`contracts/mpp-stream-channel` + `contracts/opml-judge` v2 + Qwen3-30B-A3B vLLM MoE).

Proves both flows live on Stellar Testnet:
  Flow 1 - Honest Pay-Per-Token Streaming:
    1. Unpaid probe -> real HTTP 402 Payment Required + MPP challenge header
    2. Open 1-way MPP Channel (2.0 USDC deposit, 1000 units of 1e-7 USDC/token) on Testnet
    3. Stream real Qwen3-30B-A3B-Instruct-2507 SSE tokens, signing off-chain
       cumulative Ed25519 vouchers every 32 tokens (0 gas per token)
    4. Sign final settlement voucher binding (trace_root, response_hash)
    5. Execute `cooperative_close` on Stellar Testnet -> exact per-token payout
       to provider + automatic unspent refund to buyer in 1 tx

  Flow 2 - Model Bait-and-Switch Fraud Proof & 100% Channel Refund:
    1. Open Channel #2 (2.0 USDC deposit) on Testnet
    2. Stream live Qwen3-30B-A3B with `simulate_fraud=True` (tampered L29 R412)
       signing cumulative off-chain Ed25519 vouchers mid-stream
    3. Provider submits tampered 48-layer Poseidon2 trace to `opml-judge` v2
       (10.0 USDC bond) & attempts cash-out via `mpp-stream-channel::initiate_close`
    4. Buyer opens dispute -> 5-round interactive bisection ([00..47] -> [29..29])
       -> native Protocol 25 Poseidon2 + 2,048-weight INT8 `resolve_single_row_fraud`
       slashes provider's 10.0 USDC bond
    5. Permissionless `mpp-stream-channel::settle_channel` reads `JobStatus::Slashed`,
       emits `ChannelFraudRefunded` (`VoidedFraudRefund`), pays 0 to provider, and
       refunds 100% of buyer's 2.0 USDC deposit.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import pathlib
import struct
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request


class NodeEd25519Signer:
    """Zero-dependency RFC 8032 Ed25519 signer backed by Node's built-in OpenSSL crypto."""

    def __init__(self) -> None:
        out = subprocess.check_output(
            [
                "node",
                "-e",
                (
                    "const c=require('crypto');"
                    "const {publicKey,privateKey}=c.generateKeyPairSync('ed25519');"
                    "const pk=publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('hex');"
                    "const skPem=privateKey.export({type:'pkcs8',format:'pem'});"
                    "process.stdout.write(JSON.stringify({pk,skPem}));"
                ),
            ],
            text=True,
        )
        data = json.loads(out)
        self.pk_hex: str = data["pk"]
        self._sk_pem: str = data["skPem"]

    def sign_hex(self, msg: bytes) -> str:
        sig = subprocess.check_output(
            [
                "node",
                "-e",
                (
                    "const c=require('crypto');"
                    "const inp=JSON.parse(require('fs').readFileSync(0,'utf8'));"
                    "const s=c.sign(null,Buffer.from(inp.msg,'hex'),inp.skPem);"
                    "process.stdout.write(s.toString('hex'));"
                ),
            ],
            input=json.dumps({"msg": msg.hex(), "skPem": self._sk_pem}),
            text=True,
        ).strip()
        assert len(sig) == 128
        return sig

MPP_CHANNEL_ID = "CCS4YM2WB4MY3Q6HICSYKR6FQNZRNIBCPWY3RSDZY5Y6Y7PMWN74ZGNZ"
JUDGE_V2_ID = "CBBLMFOS4RBM6EQLGM5FFHCVUIXERIVB4TEQDA2EDODOHPGU2OXLKRGD"
USDC_TOKEN_ID = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"  # Testnet USDC SAC
DEFAULT_WORKER_URL = os.environ.get("MPP_PROVIDER_URL", "https://starcast-gateway.0ai.run")
MODEL_SLOT = 3
FRAUD_LAYER = 29
IDENTITY = os.environ.get("STELLAR_IDENTITY", "bitsoroban-deployer")
NETWORK = os.environ.get("STELLAR_NETWORK", "testnet")
OWNER = os.environ.get(
    "STELLAR_OWNER_ADDRESS", "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV"
)
DEFAULT_CLIENT = os.environ.get("STELLAR_CLIENT_ADDRESS", OWNER)
DEFAULT_PROVIDER = os.environ.get("STELLAR_PROVIDER_ADDRESS", OWNER)
PRICE_PER_TOKEN = 1000  # 1,000 units = 0.0001 USDC/token
DEPOSIT_STROOPS = 20_000_000  # 2.0 USDC


NETWORK_PASSPHRASE = os.environ.get(
    "STELLAR_NETWORK_PASSPHRASE", "Test SDF Network ; September 2015"
)


def _decode_contract_id_32(contract_id: str) -> bytes:
    raw = base64.b32decode(contract_id.strip().upper())
    assert len(raw) == 35 and raw[0] == (2 << 3), f"Invalid Soroban contract ID: {contract_id}"
    return raw[1:33]


def build_voucher_preimage(
    channel_id: int,
    voucher_seq: int,
    cumulative_tokens: int,
    cumulative_amount: int,
    trace_root_hex: str,
    response_hash_hex: str,
    *,
    voucher_version: int = 1,
    network_id_bytes: bytes | None = None,
    channel_contract_id: str = MPP_CHANNEL_ID,
) -> bytes:
    tail = (
        channel_id.to_bytes(8, "big", signed=False)
        + voucher_seq.to_bytes(8, "big", signed=False)
        + cumulative_tokens.to_bytes(8, "big", signed=False)
        + cumulative_amount.to_bytes(16, "big", signed=True)
        + bytes.fromhex(trace_root_hex)
        + bytes.fromhex(response_hash_hex)
    )
    if voucher_version == 2:
        net_id = (
            network_id_bytes
            if network_id_bytes is not None
            else hashlib.sha256(NETWORK_PASSPHRASE.encode("utf-8")).digest()
        )
        return b"BTSR_MPP_VOUCH_2" + net_id + _decode_contract_id_32(channel_contract_id) + tail
    return b"BTSR_MPP_VOUCH_1" + tail


def sign_voucher(
    signer: NodeEd25519Signer,
    channel_id: int,
    voucher_seq: int,
    cumulative_tokens: int,
    cumulative_amount: int,
    trace_root_hex: str,
    response_hash_hex: str,
    *,
    voucher_version: int = 1,
    network_id_bytes: bytes | None = None,
    channel_contract_id: str = MPP_CHANNEL_ID,
) -> str:
    preimage = build_voucher_preimage(
        channel_id,
        voucher_seq,
        cumulative_tokens,
        cumulative_amount,
        trace_root_hex,
        response_hash_hex,
        voucher_version=voucher_version,
        network_id_bytes=network_id_bytes,
        channel_contract_id=channel_contract_id,
    )
    assert len(preimage) == (184 if voucher_version == 2 else 120)
    return signer.sign_hex(preimage)


def invoke(contract_id: str, fn_args: list[str], cost: bool = False) -> str:
    env = os.environ.copy()
    cargo_bin = pathlib.Path.home() / ".cargo" / "bin"
    if cargo_bin.is_dir():
        env["PATH"] = f"{cargo_bin}:{env.get('PATH', '')}"
    cmd = [
        "stellar",
        "contract",
        "invoke",
        "--id",
        contract_id,
        "--source-account",
        IDENTITY,
        "--network",
        NETWORK,
        "--send=yes",
    ]
    if cost:
        cmd.append("--cost")
    cmd.append("--")
    cmd.extend(fn_args)
    res = subprocess.run(cmd, text=True, capture_output=True, env=env)
    if res.stderr:
        for line in res.stderr.splitlines():
            if any(
                tok in line
                for tok in (
                    "https://stellar.expert",
                    "Fee Charged:",
                    "Non-Refundable Charged:",
                    "Event:",
                    "Signing transaction:",
                    "error:",
                )
            ):
                print("  ", line)
    if res.returncode != 0:
        print(res.stderr, file=sys.stderr)
        print(res.stdout, file=sys.stderr)
        raise SystemExit(res.returncode)
    return res.stdout.strip()


def post_json(url: str, payload: dict, timeout: int = 60) -> tuple[int, dict, dict]:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers.items()), json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(body)
        except Exception:
            parsed = {"raw": body}
        return err.code, dict(err.headers.items()), parsed


def stream_mpp_inference(
    worker_url: str,
    channel_id: int,
    sk: NodeEd25519Signer,
    pk_hex: str,
    prompt: str,
    max_new_tokens: int,
    simulate_fraud: bool,
    *,
    voucher_version: int = 1,
    network_id_bytes: bytes | None = None,
    channel_contract_id: str = MPP_CHANNEL_ID,
) -> tuple[dict, dict]:
    """Stream SSE tokens from Colab L4 Qwen3-30B-A3B, signing off-chain Ed25519 vouchers mid-stream."""
    req = urllib.request.Request(
        f"{worker_url}/api/mpp/stream",
        data=json.dumps(
            {
                "prompt": prompt,
                "channel_id": channel_id,
                "client_ed25519_pk_hex": pk_hex,
                "deposit_stroops": DEPOSIT_STROOPS,
                "price_per_token_stroops": PRICE_PER_TOKEN,
                "max_new_tokens": max_new_tokens,
                "simulate_fraud": simulate_fraud,
                "fraud_layer": FRAUD_LAYER,
                "fraud_row": 412,
                "fraud_delta_q10": 500,
                "voucher_cadence_tokens": 32,
                "strict_vouchers": True,
            }
        ).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "text/event-stream"},
        method="POST",
    )

    stream_id = None
    voucher_seq = 0
    vouchers_acked = 0
    receipt = None
    event_name = None
    streamed_chunks: list[str] = []
    zero32 = "00" * 32

    print("  [SSE] Streaming live Qwen3-30B-A3B tokens:")
    sys.stdout.write("    ")
    sys.stdout.flush()

    with urllib.request.urlopen(req, timeout=240) as resp:
        assert resp.status == 200, f"Expected 200 SSE, got {resp.status}"
        for raw_line in resp:
            line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
            if not line or line.startswith(":"):
                continue
            if line.startswith("event:"):
                event_name = line.split(":", 1)[1].strip()
                continue
            if line.startswith("data:"):
                payload = json.loads(line.split(":", 1)[1].strip())
                if event_name == "meta":
                    stream_id = payload["stream_id"]
                elif event_name == "error":
                    raise RuntimeError(f"Gateway SSE error: {payload}")
                elif event_name == "token":
                    raw_tok = payload.get("token_text", "")
                    streamed_chunks.append(raw_tok)
                    tok = raw_tok.replace("\n", " ")
                    sys.stdout.write(tok)
                    sys.stdout.flush()
                    if payload.get("needs_voucher") and stream_id:
                        voucher_seq += 1
                        ctok = int(payload["cumulative_tokens"])
                        camt = int(payload["cumulative_amount_stroops"])
                        sig_hex = sign_voucher(
                            sk,
                            channel_id,
                            voucher_seq,
                            ctok,
                            camt,
                            zero32,
                            zero32,
                            voucher_version=voucher_version,
                            network_id_bytes=network_id_bytes,
                            channel_contract_id=channel_contract_id,
                        )
                        st, _, ack = post_json(
                            f"{worker_url}/api/mpp/voucher",
                            {
                                "stream_id": stream_id,
                                "channel_id": channel_id,
                                "voucher_seq": voucher_seq,
                                "cumulative_tokens": ctok,
                                "cumulative_amount_stroops": camt,
                                "trace_root_hex": zero32,
                                "response_hash_hex": zero32,
                                "client_sig_hex": sig_hex,
                            },
                        )
                        assert st == 200 and ack.get("verified_ed25519") is True, f"Voucher rejected: {st} {ack}"
                        vouchers_acked += 1
                elif event_name == "receipt":
                    receipt = payload

    print("\n")
    assert receipt is not None, "Stream ended without receipt event!"

    # Verify streamed text hash against receipt before signing the final voucher
    observed_text = "".join(streamed_chunks).strip()
    observed_hash = hashlib.sha256(observed_text.encode("utf-8")).hexdigest()
    assert observed_hash == receipt["response_hash"], (
        f"Response hash mismatch: observed={observed_hash} != receipt={receipt['response_hash']}"
    )

    # Sign the FINAL settlement voucher binding (trace_root, response_hash)
    voucher_seq += 1
    total_tokens = int(receipt["tokens_streamed"])
    total_amount = int(receipt["cumulative_amount_stroops"])
    trace_root = receipt["trace_root"]
    response_hash = receipt["response_hash"]
    final_sig = sign_voucher(
        sk,
        channel_id,
        voucher_seq,
        total_tokens,
        total_amount,
        trace_root,
        response_hash,
        voucher_version=voucher_version,
        network_id_bytes=network_id_bytes,
        channel_contract_id=channel_contract_id,
    )
    st, _, ack = post_json(
        f"{worker_url}/api/mpp/voucher",
        {
            "stream_id": receipt["stream_id"],
            "channel_id": channel_id,
            "voucher_seq": voucher_seq,
            "cumulative_tokens": total_tokens,
            "cumulative_amount_stroops": total_amount,
            "trace_root_hex": trace_root,
            "response_hash_hex": response_hash,
            "client_sig_hex": final_sig,
        },
    )
    assert st == 200 and ack.get("is_final_settlement_voucher") is True, f"Final voucher rejected: {st} {ack}"
    final_voucher = {
        "voucher_seq": voucher_seq,
        "cumulative_tokens": total_tokens,
        "cumulative_amount": total_amount,
        "trace_root": trace_root,
        "response_hash": response_hash,
        "client_sig": final_sig,
        "mid_stream_vouchers_signed": vouchers_acked,
    }
    print(
        f"  [MPP] Tokens={total_tokens} | Cost={total_amount} stroops ({total_amount/1e7:.6f} USDC) | "
        f"Mid-stream Ed25519 vouchers={vouchers_acked} (0 gas!) | tok/s={receipt['tok_per_sec']}"
    )
    return receipt, final_voucher


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--worker", default=DEFAULT_WORKER_URL)
    parser.add_argument("--max-tokens", type=int, default=160)
    parser.add_argument("--client", default=DEFAULT_CLIENT)
    parser.add_argument("--provider", default=DEFAULT_PROVIDER)
    args = parser.parse_args()
    worker_url = args.worker.rstrip("/")
    client_addr = args.client
    provider_addr = args.provider

    # Ephemeral Ed25519 voucher keypair for the buyer
    sk = NodeEd25519Signer()
    pk_hex = sk.pk_hex

    print("=== 0. Verifying Live MPP Provider Info & Real HTTP 402 Payment Required ===")
    with urllib.request.urlopen(f"{worker_url}/api/mpp/info", timeout=30) as resp:
        info = json.loads(resp.read().decode("utf-8"))
    voucher_version = int(info.get("voucher_version") or 1)
    network_id_bytes = (
        bytes.fromhex(info["network_id_hex"])
        if info.get("network_id_hex")
        else hashlib.sha256(NETWORK_PASSPHRASE.encode("utf-8")).digest()
    )
    channel_contract_id = info.get("channel_contract_id") or MPP_CHANNEL_ID
    print(f"  Model        : {info['model_id']} (slot={info['model_slot']}, {info['num_layers']}L, d={info['d_model']})")
    print(f"  Weights Root : {info['weights_root']} | voucher_version=v{voucher_version}")
    print(f"  Privacy Tier : {info['privacy_tier']} | Ed25519={info['ed25519_backend']} | GPU={info['gpu_name']}")

    status402, hdrs402, body402 = post_json(
        f"{worker_url}/api/mpp/stream",
        {"prompt": "Unpaid probe test"},
    )
    assert status402 == 402, f"Expected HTTP 402, got {status402}: {body402}"
    print(f"  HTTP 402 OK  : status={status402} | WWW-Authenticate={hdrs402.get('www-authenticate', hdrs402.get('WWW-Authenticate'))}")

    # =========================================================================
    # FLOW 1: HONEST PAY-PER-TOKEN STREAM + COOPERATIVE CLOSE (EXACT REFUND)
    # =========================================================================
    print("\n=== FLOW 1: Honest Pay-Per-Token Streaming + Cooperative Close on Stellar Testnet ===")
    ch1_out = invoke(
        MPP_CHANNEL_ID,
        [
            "open_channel",
            "--client", client_addr,
            "--client_ed25519_pk", pk_hex,
            "--provider", provider_addr,
            "--token", USDC_TOKEN_ID,
            "--model_slot", str(MODEL_SLOT),
            "--deposit", str(DEPOSIT_STROOPS),
            "--price_per_token", str(PRICE_PER_TOKEN),
            "--challenge_window_ledgers", "10",
            "--ttl_ledgers", "5000",
        ],
        cost=True,
    )
    ch1_id = int(json.loads(ch1_out))
    print(f"  -> Opened MPP Channel #{ch1_id} (2.0 USDC deposit, 1000 units/token)")

    receipt1, v1 = stream_mpp_inference(
        worker_url,
        ch1_id,
        sk,
        pk_hex,
        prompt="In two crisp sentences, explain how Stellar payment channels eliminate per-token gas fees.",
        max_new_tokens=args.max_tokens,
        simulate_fraud=False,
        voucher_version=voucher_version,
        network_id_bytes=network_id_bytes,
        channel_contract_id=channel_contract_id,
    )

    settled1 = json.loads(
        invoke(
            MPP_CHANNEL_ID,
            [
                "cooperative_close",
                "--channel_id", str(ch1_id),
                "--voucher_seq", str(v1["voucher_seq"]),
                "--cumulative_tokens", str(v1["cumulative_tokens"]),
                "--cumulative_amount", str(v1["cumulative_amount"]),
                "--trace_root", v1["trace_root"],
                "--response_hash", v1["response_hash"],
                "--client_sig", v1["client_sig"],
            ],
            cost=True,
        )
    )
    assert settled1["status"] in (2, "SettledHonest"), f"Unexpected status: {settled1}"
    refund1 = DEPOSIT_STROOPS - v1["cumulative_amount"]
    print(
        f"  [PASS] FLOW 1 PASSED: Channel #{ch1_id} SettledHonest! "
        f"Provider paid {v1['cumulative_amount']} stroops ({v1['cumulative_tokens']} tokens); "
        f"Buyer auto-refunded {refund1} stroops ({refund1/1e7:.6f} USDC) in 1 tx!"
    )

    # =========================================================================
    # FLOW 2: BAIT-AND-SWITCH FRAUD -> 5-ROUND POSEIDON2 SLASH -> 100% REFUND
    # =========================================================================
    print("\n=== FLOW 2: Model Bait-and-Switch -> 5-Round Poseidon2 Slashing -> 100% Channel Refund ===")
    ch2_out = invoke(
        MPP_CHANNEL_ID,
        [
            "open_channel",
            "--client", client_addr,
            "--client_ed25519_pk", pk_hex,
            "--provider", provider_addr,
            "--token", USDC_TOKEN_ID,
            "--model_slot", str(MODEL_SLOT),
            "--deposit", str(DEPOSIT_STROOPS),
            "--price_per_token", str(PRICE_PER_TOKEN),
            "--challenge_window_ledgers", "100",
            "--ttl_ledgers", "5000",
        ],
    )
    ch2_id = int(json.loads(ch2_out))
    print(f"  -> Opened MPP Channel #{ch2_id} (2.0 USDC deposit)")

    receipt2, v2 = stream_mpp_inference(
        worker_url,
        ch2_id,
        sk,
        pk_hex,
        prompt="Give a concise 2-sentence explanation of why Soroban bans floating-point WASM opcodes.",
        max_new_tokens=args.max_tokens,
        simulate_fraud=True,
        voucher_version=voucher_version,
        network_id_bytes=network_id_bytes,
        channel_contract_id=channel_contract_id,
    )

    status_bundle, _, bundle = post_json(
        f"{worker_url}/api/mpp/dispute-bundle", {"stream_id": receipt2["stream_id"]}
    )
    assert status_bundle == 200, f"Dispute bundle fetch failed: {status_bundle} {bundle}"
    fp = bundle["fraud_proof"]
    assert bundle["tampered"] is True
    print(f"  -> Dispute bundle fetched: tampered L{fp['layer_idx']} R{fp['row_idx']} (claimed={fp['claimed_y_q10']} vs computed={fp['computed_y_q10']})")

    # Provider registers tampered 48-layer trace on opml-judge v2 (10.0 USDC bond)
    job_out = invoke(
        JUDGE_V2_ID,
        [
            "submit_inference",
            "--worker", provider_addr,
            "--model_slot", str(MODEL_SLOT),
            "--prompt_hash", bundle["prompt_hash"],
            "--response_hash", bundle["response_hash"],
            "--trace_root", bundle["worker_trace_root"],
            "--stake", "100000000",
        ],
    )
    job_id = int(json.loads(job_out))
    print(f"  -> Provider submitted tampered trace to opml-judge v2 as Job #{job_id} (10.0 USDC bond)")

    # Provider attempts to cash out the buyer's signed off-chain voucher via initiate_close
    closing2 = json.loads(
        invoke(
            MPP_CHANNEL_ID,
            [
                "initiate_close",
                "--channel_id", str(ch2_id),
                "--voucher_seq", str(v2["voucher_seq"]),
                "--cumulative_tokens", str(v2["cumulative_tokens"]),
                "--cumulative_amount", str(v2["cumulative_amount"]),
                "--trace_root", v2["trace_root"],
                "--response_hash", v2["response_hash"],
                "--client_sig", v2["client_sig"],
                "--opml_job_id", str(job_id),
            ],
            cost=True,
        )
    )
    assert closing2["status"] in (1, "ClosingPending")
    print(f"  -> Provider called initiate_close on Channel #{ch2_id} (now ClosingPending, bound to Job #{job_id})")

    # Buyer opens dispute & runs 5-round interactive bisection over all 48 layers
    dispute = json.loads(invoke(JUDGE_V2_ID, ["open_dispute", "--challenger", client_addr, "--job_id", str(job_id)]))
    honest_layers = bundle["honest_layer_hashes"]
    worker_layers = bundle["worker_layer_hashes"]
    while dispute["lo"] < dispute["hi"]:
        lo, hi = dispute["lo"], dispute["hi"]
        mid = (lo + hi) // 2
        worker_mid = worker_layers[mid]
        agrees = worker_mid == honest_layers[mid]
        print(f"     Bisection R{dispute['round'] + 1}: [{lo:02d}..{hi:02d}] mid={mid:02d} agrees={agrees}")
        commit_args = ["worker_commit_mid", "--job_id", str(job_id), "--mid_layer_hash", worker_mid]
        # Only judges with turn deadlines take a midpoint proof; the older one rejects the argument.
        if "turn_deadline_ledger" in dispute:
            commit_args += ["--mid_layer_proof", json.dumps(bundle["worker_layer_proofs"][mid])]
        invoke(JUDGE_V2_ID, commit_args)
        dispute = json.loads(
            invoke(
                JUDGE_V2_ID,
                ["challenger_select_half", "--job_id", str(job_id), "--agrees_with_mid", "true" if agrees else "false"],
            )
        )
    assert dispute["lo"] == fp["layer_idx"]

    with tempfile.TemporaryDirectory() as td:
        qx_path = pathlib.Path(td) / "input_qx.bin"
        w_path = pathlib.Path(td) / "weight_row.bin"
        qx_path.write_bytes(bytes.fromhex(fp["input_qx_hex"]))
        w_path.write_bytes(bytes.fromhex(fp["weight_row_hex"]))
        verdict = json.loads(
            invoke(
                JUDGE_V2_ID,
                [
                    "resolve_single_row_fraud",
                    "--job_id", str(job_id),
                    "--layer_idx", str(fp["layer_idx"]),
                    "--row_idx", str(fp["row_idx"]),
                    "--input_max_abs_q10", str(fp["input_max_abs_q10"]),
                    "--input_qx-file-path", str(qx_path),
                    "--weight_row-file-path", str(w_path),
                    "--eff_scale", str(fp["eff_scale"]),
                    "--claimed_y_q10", str(fp["claimed_y_q10"]),
                    "--weight_proof", json.dumps(fp["weight_proof"]),
                    "--trace_layer_proof", json.dumps(fp["trace_layer_proof"]),
                    "--output_row_proof", json.dumps(fp["output_row_proof"]),
                    "--output_rows_root", fp["output_rows_root"],
                ],
                cost=True,
            )
        )
    assert verdict["fraud_proven"] is True
    print(f"  [SLASHED] Protocol 25 Poseidon2 SLASHED provider 10.0 USDC bond (computed={verdict['computed_y_q10']} != claimed={verdict['claimed_y_q10']})")

    # Permissionless settle_channel reads JobStatus::Slashed -> voids voucher & refunds 100% of 2.0 USDC!
    settled2 = json.loads(invoke(MPP_CHANNEL_ID, ["settle_channel", "--channel_id", str(ch2_id)], cost=True))
    assert settled2["status"] in (3, "VoidedFraudRefund"), f"Unexpected status: {settled2}"
    print(
        f"  [PASS] FLOW 2 PASSED: Channel #{ch2_id} VoidedFraudRefund! "
        f"Cheating provider paid 0 stroops (+ 10.0 USDC bond slashed); Buyer refunded 100% ({DEPOSIT_STROOPS} stroops = 2.0 USDC)!"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
