#!/usr/bin/env python3
"""Replicable End-to-End Live GPU + Stellar Testnet Verification Suite for Starcast.

Exercises every Starcast layer against a live Tier A GPU gateway (e.g. Colab L4 Qwen3-30B-A3B)
and a freshly deployed Stellar Testnet 3-contract stack (`scripts/deploy_testnet_stack.py`):

  Phases (`--phases all` or comma-separated subset):
    gateway  : Live GPU `/api/mpp/info` (`ready`, `supports_tools`, `supports_vault`, `weights_root`) + HTTP 402
    channels : Tier A v2 184B multi-turn + `verify_voucher_readonly` + `cooperative_close`;
               Tier A bait-and-switch 5-round Poseidon2 bisection (`mid_layer_proof`) -> `VoidedFraudRefund`;
               Tier B `open_relay_channel` + `cooperative_close`;
               Tier B settlement for a host without a USDC trustline: the buyer is refunded at once and
               the host's share waits for `claim_unpaid_payout`
    vault    : CLI `v1-vault open/status/topup`; CLI `v1-proxy --vault` 0-tx multi-chat + real `hermes` tool calling +
               0-tx Tier A <-> Tier B cross-tier switch; exact 80% `lease_renew_suggested` boundary +
               `verify_lease_voucher_readonly` + `cooperative_lease_settle`;
               Tier A Vault 5-round Poseidon2 fraud proof -> immediate `VoidedFraudRefund`;
               CLI `v1-vault withdraw` (live `/api/mpp/lease/release` + Testnet `withdraw_instant`)
    web      : Real Chromium Playwright browser -> untrusted link-override guard -> "Fund 5 USDC & send"
               (Friendbot + Testnet `open_vault` + live GPU reply) -> Vault Pill + Drawer -> 1-click Withdraw
    admin    : Isolated `starcast-admin` live Soroban RPC vault decoding (`source: "live_rpc"`),
               live HTTPS GPU gateway probe, and WASM 0-float audit (skipped if `--admin-repo` absent)
    rotation : Testnet `rotate_lease_signer` + CLI trustless `v1-vault exit` (`request_exit`)

All deposits, stakes, bonds and payouts are in USDC (`deployment.json` `token_contract_id`, kept as
`sac_id` too); `deploy_testnet_stack.py` gives every account a trustline and its USDC. XLM pays fees.

Local companion daemons (Lease Coordinator, Tier B Relay, Vite Web, isolated Admin) are started on
ephemeral/configured local ports and ALWAYS torn down cleanly on exit.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
ML_DIR = REPO_ROOT / "ml"
CLI_DIR = REPO_ROOT / "cli"
WEB_DIR = REPO_ROOT / "web"
MULTIAUTH_HELPER = REPO_ROOT / "scripts" / "soroban_multiauth.mjs"
DEFAULT_STATE_DIR = pathlib.Path.home() / ".starcast" / "live-e2e"
DEFAULT_TIER_A_URL = "https://starcast-gateway.0ai.run"
ALL_PHASES = ("gateway", "channels", "vault", "web", "admin", "rotation")

_TRANSIENT_RPC_NEEDLES = (
    "preflight queue full",
    "retry later",
    "try again",
    "503",
    "502",
    "429",
    "timeout",
)


def parse_phases(raw: str) -> List[str]:
    cleaned = [p.strip().lower() for p in raw.split(",") if p.strip()]
    if not cleaned or "all" in cleaned:
        return list(ALL_PHASES)
    unknown = [p for p in cleaned if p not in ALL_PHASES]
    if unknown:
        raise ValueError(f"Unknown phases: {', '.join(unknown)}. Valid: {', '.join(ALL_PHASES)}, all")
    # Preserve canonical execution order (rotation always runs after web/admin so Router key stays active).
    return [p for p in ALL_PHASES if p in cleaned]


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_http(url: str, *, timeout_sec: float = 30.0) -> None:
    import httpx

    deadline = time.monotonic() + timeout_sec
    last_err: Optional[Exception] = None
    while time.monotonic() < deadline:
        try:
            r = httpx.get(url, timeout=3.0)
            if r.status_code < 500:
                return
        except Exception as exc:
            last_err = exc
        time.sleep(0.35)
    raise RuntimeError(f"Timed out waiting for {url}: {last_err}")


def _probe_bedrock_unthrottled(aws_profile: str, aws_region: str, model_id: str = "openai.gpt-oss-120b-1:0") -> Tuple[bool, str]:
    """Probe whether live AWS Bedrock Converse works without Free-Tier throttling."""
    try:
        import boto3
    except ImportError:
        return False, "boto3 not installed"
    try:
        sess = boto3.Session(profile_name=aws_profile or None, region_name=aws_region)
        client = sess.client("bedrock-runtime", region_name=aws_region)
        client.converse(
            modelId=model_id,
            messages=[{"role": "user", "content": [{"text": "Say OK"}]}],
            inferenceConfig={"maxTokens": 4},
        )
        return True, f"live AWS Bedrock ({aws_region}, {model_id})"
    except Exception as exc:
        return False, f"{type(exc).__name__}: {str(exc)[:140]}"


class ManagedDaemons:
    """Starts local companion daemons for the E2E run and terminates all of them on exit."""

    def __init__(self) -> None:
        self._procs: List[Tuple[str, subprocess.Popen[Any], Any]] = []
        self._tempdirs: List[tempfile.TemporaryDirectory[str]] = []

    def spawn(self, name: str, cmd: List[str], *, cwd: pathlib.Path, env: Dict[str, str], log_path: pathlib.Path) -> subprocess.Popen[Any]:
        lf = open(log_path, "wb")
        proc = subprocess.Popen(cmd, cwd=str(cwd), env=env, stdout=lf, stderr=subprocess.STDOUT)
        self._procs.append((name, proc, lf))
        return proc

    def mkdtemp(self, prefix: str) -> pathlib.Path:
        td = tempfile.TemporaryDirectory(prefix=prefix)
        self._tempdirs.append(td)
        return pathlib.Path(td.name)

    def close(self) -> None:
        for name, proc, lf in reversed(self._procs):
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
            try:
                lf.close()
            except Exception:
                pass
        self._procs.clear()
        for td in reversed(self._tempdirs):
            try:
                td.cleanup()
            except Exception:
                pass
        self._tempdirs.clear()

    def __enter__(self) -> "ManagedDaemons":
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.close()


class LiveE2ERunner:
    def __init__(
        self,
        *,
        state_dir: pathlib.Path,
        tier_a_url: str,
        phases: Sequence[str],
        tier_b_mode: str,
        aws_profile: str,
        aws_region: str,
        web_port: int,
        admin_repo: Optional[pathlib.Path],
        report_out: Optional[pathlib.Path],
    ) -> None:
        sys.path.insert(0, str(ML_DIR))
        import httpx  # noqa: F401
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from mpp_wire import decode_stellar_contract_id_32, network_id_from_passphrase

        self.state_dir = state_dir
        self.tier_a_url = tier_a_url.rstrip("/")
        self.phases = list(phases)
        self.tier_b_mode = tier_b_mode
        self.aws_profile = aws_profile
        self.aws_region = aws_region
        self.web_port = web_port
        self.admin_repo = admin_repo
        self.report_out = report_out

        self.dep: Dict[str, Any] = json.loads((state_dir / "deployment.json").read_text(encoding="utf-8"))
        self.sec: Dict[str, Any] = json.loads((state_dir / "secrets.json").read_text(encoding="utf-8"))
        self.net_id = network_id_from_passphrase(self.dep["network_passphrase"])
        self.vault_contract_32 = decode_stellar_contract_id_32(self.dep["mpp_vault_id"])
        self.buyer_sk = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(self.sec["buyer"]["seed_hex"]))
        self.buyer_seed = bytes.fromhex(self.sec["buyer"]["seed_hex"])
        self.buyer_pk_hex: str = self.sec["buyer"]["pk_hex"]
        self.buyer_addr: str = self.dep["buyer_address"]
        self.provider_addr: str = self.dep["admin_provider_address"]
        self.tier_b_addr: str = self.dep["tier_b_address"]
        self.weights_root: str = self.dep["weights_root"]
        self.model_slot: int = int(self.dep.get("model_slot", 3))
        self.token_id: str = self.dep.get("token_contract_id") or self.dep["sac_id"]
        self.cli_bin = CLI_DIR / "dist" / "index.js"

        self.coord_url = ""
        self.tier_b_url = ""
        self.tier_b_live_aws = False
        self.tier_b_note = ""
        self.results: List[Dict[str, Any]] = []
        self.vault1_id: Optional[int] = None

    def record(self, name: str, details: Dict[str, Any]) -> None:
        entry = {"test": name, "status": "PASS", **details}
        self.results.append(entry)
        print(f"\n[PASS] {name}: {json.dumps(details)}", flush=True)

    def stellar_invoke(self, contract_id: str, args: List[str], *, signer: str = "provider", readonly: bool = False) -> Any:
        env = os.environ.copy()
        if signer == "provider":
            source_flag = ["--source", self.dep.get("provider_stellar_identity", "bitsoroban-deployer")]
        elif signer == "buyer":
            env["STELLAR_ACCOUNT"] = self.sec["buyer"]["secret"]
            source_flag = []
        elif signer in ("tier_b", "payout_host"):
            env["STELLAR_ACCOUNT"] = self.sec[signer]["secret"]
            source_flag = []
        else:
            raise ValueError(f"Unknown signer: {signer}")

        env.setdefault("STELLAR_INCLUSION_FEE", "100000")  # a limit, not the price: outbid others when Testnet is busy
        cmd = ["stellar", "contract", "invoke", "--id", contract_id, *source_flag, "--network", "testnet"]
        if readonly:
            cmd.append("--send=no")
        cmd += ["--", *args]
        last_err = ""
        for attempt in range(5):
            res = subprocess.run(cmd, env=env, capture_output=True, text=True)
            if res.returncode == 0:
                out = res.stdout.strip()
                if not out:
                    return None
                try:
                    return json.loads(out)
                except json.JSONDecodeError:
                    return out
            last_err = f"STDOUT: {res.stdout}\nSTDERR: {res.stderr}"
            if any(tok in last_err.lower() for tok in _TRANSIENT_RPC_NEEDLES) and attempt < 4:
                wait_s = 2.5 * (attempt + 1)
                print(f"    [rpc-retry] {args[0]} transient error (attempt {attempt + 1}/5); retrying in {wait_s:.1f}s...", flush=True)
                time.sleep(wait_s)
                continue
            break
        raise RuntimeError(f"stellar invoke {args[0]} failed:\n{last_err}")

    def soroban_coop(
        self,
        contract_id: str,
        method: str,
        args: List[Dict[str, Any]],
        *,
        source: str = "buyer",
        signers: Optional[List[str]] = None,
        readonly: bool = False,
    ) -> Dict[str, Any]:
        payload = {
            "contract_id": contract_id,
            "method": method,
            "args": args,
            "source": source,
            "signers": signers or ["buyer", "provider"],
            "readonly": readonly,
        }
        last_err = ""
        for attempt in range(5):
            res = subprocess.run(
                ["node", str(MULTIAUTH_HELPER), "--state-dir", str(self.state_dir)],
                input=json.dumps(payload),
                capture_output=True,
                text=True,
            )
            if res.returncode == 0:
                return json.loads(res.stdout.strip())
            last_err = f"STDOUT: {res.stdout}\nSTDERR: {res.stderr}"
            if any(tok in last_err.lower() for tok in _TRANSIENT_RPC_NEEDLES) and attempt < 4:
                wait_s = 2.5 * (attempt + 1)
                print(f"    [rpc-retry] coop {method} transient error (attempt {attempt + 1}/5); retrying in {wait_s:.1f}s...", flush=True)
                time.sleep(wait_s)
                continue
            break
        raise RuntimeError(f"soroban_multiauth {method} failed:\n{last_err}")

    def usdc_balance(self, addr: str) -> int:
        return int(self.stellar_invoke(self.token_id, ["balance", "--id", addr], readonly=True))

    def sign_v2_channel_voucher(
        self,
        channel_id: int,
        voucher_seq: int,
        cumulative_tokens: int,
        cumulative_amount: int,
        trace_root_hex: str,
        response_hash_hex: str,
    ) -> str:
        from mpp_wire import build_voucher_preimage_for_version

        pre = build_voucher_preimage_for_version(
            voucher_version=2,
            channel_id=channel_id,
            voucher_seq=voucher_seq,
            cumulative_tokens=cumulative_tokens,
            cumulative_amount=cumulative_amount,
            trace_root_bytes=bytes.fromhex(trace_root_hex),
            response_hash_bytes=bytes.fromhex(response_hash_hex),
            network_id_bytes=self.net_id,
            channel_contract_id=self.dep["mpp_channel_id"],
        )
        return self.buyer_sk.sign(pre).hex()

    def sign_vault_voucher(
        self,
        vault_id: int,
        provider: str,
        lease_id: int,
        tier_u32: int,
        model_slot: int,
        voucher_seq: int,
        cumulative_amount: int,
        trace_root_hex: str,
        response_hash_hex: str,
    ) -> str:
        from mpp_wire import build_vault_voucher_preimage

        pre = build_vault_voucher_preimage(
            network_id_bytes=self.net_id,
            vault_contract_id_32=self.vault_contract_32,
            vault_id=vault_id,
            provider=provider,
            lease_id=lease_id,
            tier=tier_u32,
            model_slot=model_slot,
            voucher_seq=voucher_seq,
            cumulative_amount=cumulative_amount,
            trace_root_bytes=bytes.fromhex(trace_root_hex),
            response_hash_bytes=bytes.fromhex(response_hash_hex),
        )
        return self.buyer_sk.sign(pre).hex()

    def coord_request(self, method: str, path: str, body: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        import httpx
        from mpp_wire import sign_vault_auth_headers

        raw = json.dumps(body, separators=(",", ":")).encode("utf-8") if body is not None else b""
        headers = sign_vault_auth_headers(self.buyer_seed, method, path, raw)
        if body is not None:
            headers["Content-Type"] = "application/json"
        with httpx.Client(timeout=30.0) as client:
            r = client.request(method, f"{self.coord_url}{path}", content=raw, headers=headers)
            if r.status_code != 200:
                raise RuntimeError(f"Coordinator {method} {path} failed ({r.status_code}): {r.text}")
            return r.json()

    def stream_channel_turn(
        self,
        base_url: str,
        channel_id: int,
        *,
        prompt: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
        model: Optional[str] = None,
        max_new_tokens: int = 48,
        simulate_fraud: bool = False,
        voucher_seq_start: int = 1,
        prior_voucher: Optional[Dict[str, Any]] = None,
    ) -> Tuple[str, Dict[str, Any], Dict[str, Any]]:
        import httpx

        body: Dict[str, Any] = {
            "channel_id": channel_id,
            "client_ed25519_pk_hex": self.buyer_pk_hex,
            "max_new_tokens": max_new_tokens,
            "temperature": 0.0,
            "simulate_fraud": simulate_fraud,
            "voucher_version": 2,
        }
        if messages is not None:
            body["messages"] = messages
        else:
            body["prompt"] = prompt or "Reply in one short sentence."
        if model:
            body["model"] = model
        if prior_voucher:
            body["prior_voucher"] = prior_voucher

        stream_id = ""
        text_parts: List[str] = []
        receipt: Optional[Dict[str, Any]] = None
        last_voucher: Optional[Dict[str, Any]] = None
        seq = voucher_seq_start

        with httpx.Client(timeout=180.0) as client:
            with client.stream("POST", f"{base_url}/api/mpp/stream", json=body) as resp:
                if resp.status_code != 200:
                    raise RuntimeError(f"Stream failed ({resp.status_code}): {resp.read().decode(errors='ignore')}")
                ev_name = None
                for line in resp.iter_lines():
                    if not line:
                        ev_name = None
                        continue
                    if line.startswith("event:"):
                        ev_name = line.split(":", 1)[1].strip()
                    elif line.startswith("data:"):
                        data = json.loads(line.split(":", 1)[1].strip())
                        if ev_name == "meta":
                            stream_id = data["stream_id"]
                        elif ev_name == "token":
                            text_parts.append(data.get("token") or data.get("delta") or data.get("text") or "")
                            if data.get("needs_voucher"):
                                ctok = int(data.get("cumulative_tokens") or data["tokens_streamed"])
                                camt = int(data["cumulative_amount_stroops"])
                                sig = self.sign_v2_channel_voucher(channel_id, seq, ctok, camt, "00" * 32, "00" * 32)
                                vr = client.post(
                                    f"{base_url}/api/mpp/voucher",
                                    json={
                                        "stream_id": stream_id,
                                        "channel_id": channel_id,
                                        "voucher_seq": seq,
                                        "cumulative_tokens": ctok,
                                        "cumulative_amount_stroops": camt,
                                        "trace_root_hex": "00" * 32,
                                        "response_hash_hex": "00" * 32,
                                        "client_sig_hex": sig,
                                        "voucher_version": 2,
                                    },
                                )
                                assert vr.status_code == 200, f"Interim voucher failed: {vr.status_code} {vr.text}"
                                seq += 1
                        elif ev_name == "receipt":
                            receipt = data
                            ctok = int(receipt.get("cumulative_tokens") or receipt["tokens_streamed"])
                            camt = int(receipt["cumulative_amount_stroops"])
                            sig = self.sign_v2_channel_voucher(
                                channel_id, seq, ctok, camt, receipt["trace_root"], receipt["response_hash"]
                            )
                            vr = client.post(
                                f"{base_url}/api/mpp/voucher",
                                json={
                                    "stream_id": stream_id,
                                    "channel_id": channel_id,
                                    "voucher_seq": seq,
                                    "cumulative_tokens": ctok,
                                    "cumulative_amount_stroops": camt,
                                    "trace_root_hex": receipt["trace_root"],
                                    "response_hash_hex": receipt["response_hash"],
                                    "client_sig_hex": sig,
                                    "voucher_version": 2,
                                },
                            )
                            assert vr.status_code == 200, f"Final voucher failed: {vr.status_code} {vr.text}"
                            last_voucher = {
                                "voucher_seq": seq,
                                "cumulative_tokens": ctok,
                                "cumulative_amount_stroops": camt,
                                "trace_root_hex": receipt["trace_root"],
                                "response_hash_hex": receipt["response_hash"],
                                "client_sig_hex": sig,
                            }
                            seq += 1
                        elif ev_name == "error":
                            raise RuntimeError(f"SSE error event: {data}")

        assert receipt is not None and last_voucher is not None
        return ("".join(text_parts) or receipt.get("full_text", "")), receipt, last_voucher

    def stream_vault_turn(
        self,
        base_url: str,
        lease: Dict[str, Any],
        *,
        prompt: str,
        max_new_tokens: int = 48,
        simulate_fraud: bool = False,
        voucher_seq_start: int = 1,
        model: Optional[str] = None,
    ) -> Tuple[str, Dict[str, Any], Dict[str, Any], List[Dict[str, Any]]]:
        import httpx

        body: Dict[str, Any] = {
            "vault_lease": lease,
            "client_ed25519_pk_hex": self.buyer_pk_hex,
            "prompt": prompt,
            "max_new_tokens": max_new_tokens,
            "temperature": 0.0,
            "simulate_fraud": simulate_fraud,
            "voucher_version": 2,
        }
        if model:
            body["model"] = model

        stream_id = ""
        model_slot = self.model_slot
        text_parts: List[str] = []
        receipt: Optional[Dict[str, Any]] = None
        last_voucher: Optional[Dict[str, Any]] = None
        acks: List[Dict[str, Any]] = []
        seq = voucher_seq_start

        with httpx.Client(timeout=180.0) as client:
            with client.stream("POST", f"{base_url}/api/mpp/stream", json=body) as resp:
                if resp.status_code != 200:
                    raise RuntimeError(f"Vault stream failed ({resp.status_code}): {resp.read().decode(errors='ignore')}")
                ev_name = None
                for line in resp.iter_lines():
                    if not line:
                        ev_name = None
                        continue
                    if line.startswith("event:"):
                        ev_name = line.split(":", 1)[1].strip()
                    elif line.startswith("data:"):
                        data = json.loads(line.split(":", 1)[1].strip())
                        if ev_name == "meta":
                            stream_id = data["stream_id"]
                            model_slot = int(data.get("model_slot", model_slot))
                        elif ev_name == "token":
                            text_parts.append(data.get("token") or data.get("delta") or data.get("text") or "")
                            if data.get("needs_voucher"):
                                camt = int(data["cumulative_amount_stroops"])
                                sig = self.sign_vault_voucher(
                                    int(lease["vault_id"]),
                                    lease["provider"],
                                    int(lease["lease_id"]),
                                    int(lease["tier_u32"]),
                                    model_slot,
                                    seq,
                                    camt,
                                    "00" * 32,
                                    "00" * 32,
                                )
                                vr = client.post(
                                    f"{base_url}/api/mpp/voucher",
                                    json={
                                        "stream_id": stream_id,
                                        "vault_id": int(lease["vault_id"]),
                                        "lease_id": int(lease["lease_id"]),
                                        "model_slot": model_slot,
                                        "voucher_seq": seq,
                                        "cumulative_amount_stroops": camt,
                                        "trace_root_hex": "00" * 32,
                                        "response_hash_hex": "00" * 32,
                                        "client_sig_hex": sig,
                                    },
                                )
                                assert vr.status_code == 200, f"Vault interim voucher failed: {vr.status_code} {vr.text}"
                                acks.append(vr.json())
                                seq += 1
                        elif ev_name == "receipt":
                            receipt = data
                            camt = int(receipt["cumulative_amount_stroops"])
                            sig = self.sign_vault_voucher(
                                int(lease["vault_id"]),
                                lease["provider"],
                                int(lease["lease_id"]),
                                int(lease["tier_u32"]),
                                model_slot,
                                seq,
                                camt,
                                receipt["trace_root"],
                                receipt["response_hash"],
                            )
                            vr = client.post(
                                f"{base_url}/api/mpp/voucher",
                                json={
                                    "stream_id": stream_id,
                                    "vault_id": int(lease["vault_id"]),
                                    "lease_id": int(lease["lease_id"]),
                                    "model_slot": model_slot,
                                    "voucher_seq": seq,
                                    "cumulative_amount_stroops": camt,
                                    "trace_root_hex": receipt["trace_root"],
                                    "response_hash_hex": receipt["response_hash"],
                                    "client_sig_hex": sig,
                                },
                            )
                            assert vr.status_code == 200, f"Vault final voucher failed: {vr.status_code} {vr.text}"
                            acks.append(vr.json())
                            last_voucher = {
                                "model_slot": model_slot,
                                "voucher_seq": seq,
                                "cumulative_amount_stroops": camt,
                                "trace_root_hex": receipt["trace_root"],
                                "response_hash_hex": receipt["response_hash"],
                                "client_sig_hex": sig,
                            }
                            seq += 1
                        elif ev_name == "error":
                            raise RuntimeError(f"Vault SSE error: {data}")

        assert receipt is not None and last_voucher is not None
        return ("".join(text_parts) or receipt.get("full_text", "")), receipt, last_voucher, acks

    def verify_poseidon2_bundle(self, bundle: Dict[str, Any], receipt: Dict[str, Any]) -> None:
        from poseidon2_bn254 import p2_leaf, verify_merkle_proof

        assert bundle["trace_root"] == receipt["trace_root"]
        assert bundle["weights_root"] == receipt["weights_root"] == self.weights_root
        assert len(bundle["worker_layer_hashes"]) == 48
        assert len(bundle["worker_layer_proofs"]) == 48
        fp = bundle["fraud_proof"]
        layer, row = int(fp["layer_idx"]), int(fp["row_idx"])
        x = bytes.fromhex(fp["input_qx_hex"])
        w = bytes.fromhex(fp["weight_row_hex"])
        maximum, scale = int(fp["input_max_abs_q10"]), int(fp["eff_scale"])
        claimed = int(fp["claimed_y_q10"])
        output = bytes.fromhex(fp["output_rows_root"])
        weight = p2_leaf(struct.pack("<HHHBi", layer, row, 2048, 1, scale) + w)
        inp = p2_leaf(struct.pack("<Hi", layer, maximum) + x)
        trace = p2_leaf(struct.pack("<H", layer) + inp + output)
        scalar = p2_leaf(struct.pack("<Hi", row, claimed))
        for root, leaf, index, key, depth in [
            (bytes.fromhex(self.weights_root), weight, layer * 2048 + row, "weight_proof", 17),
            (bytes.fromhex(bundle["worker_trace_root"]), trace, layer, "trace_layer_proof", 6),
            (output, scalar, row, "output_row_proof", 11),
        ]:
            siblings = [bytes.fromhex(h) for h in fp[key]]
            assert len(siblings) == depth and verify_merkle_proof(root, leaf, index, siblings), f"Bad Merkle proof: {key}"
        dot = sum(a * b for a, b in zip(struct.unpack("2048b", w), struct.unpack("2048b", x)))
        computed = (dot * maximum * scale + (1 << 30)) >> 31
        assert computed == int(fp["computed_y_q10"]) and claimed != computed

    def run_5round_poseidon2_slash(self, job_id: int, bundle: Dict[str, Any]) -> Dict[str, Any]:
        fp = bundle["fraud_proof"]
        honest_layers = bundle["honest_layer_hashes"]
        worker_layers = bundle["worker_layer_hashes"]
        worker_proofs = bundle["worker_layer_proofs"]

        dispute = self.stellar_invoke(
            self.dep["opml_judge_id"],
            ["open_dispute", "--challenger", self.buyer_addr, "--job_id", str(job_id)],
            signer="buyer",
        )
        rounds = 0
        while int(dispute["lo"]) < int(dispute["hi"]):
            lo, hi = int(dispute["lo"]), int(dispute["hi"])
            mid = (lo + hi) // 2
            worker_mid = worker_layers[mid]
            agrees = worker_mid == honest_layers[mid]
            rounds += 1
            print(f"    [bisect] R{rounds}: [{lo:02d}..{hi:02d}] mid={mid:02d} agrees={agrees}", flush=True)
            self.stellar_invoke(
                self.dep["opml_judge_id"],
                [
                    "worker_commit_mid",
                    "--job_id", str(job_id),
                    "--mid_layer_hash", worker_mid,
                    "--mid_layer_proof", json.dumps(worker_proofs[mid]),
                ],
                signer="provider",
            )
            dispute = self.stellar_invoke(
                self.dep["opml_judge_id"],
                [
                    "challenger_select_half",
                    "--job_id", str(job_id),
                    "--agrees_with_mid", "true" if agrees else "false",
                ],
                signer="buyer",
            )
        assert int(dispute["lo"]) == int(fp["layer_idx"])

        with tempfile.TemporaryDirectory() as td:
            qx_path = pathlib.Path(td) / "input_qx.bin"
            w_path = pathlib.Path(td) / "weight_row.bin"
            qx_path.write_bytes(bytes.fromhex(fp["input_qx_hex"]))
            w_path.write_bytes(bytes.fromhex(fp["weight_row_hex"]))
            verdict = self.stellar_invoke(
                self.dep["opml_judge_id"],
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
                signer="buyer",
            )
        assert verdict["fraud_proven"] is True
        return {"rounds": rounds, "verdict": verdict}

    def run_cli(self, args: List[str], *, cli_home: pathlib.Path) -> str:
        env = os.environ.copy()
        env.update({
            "STARCAST_WALLET_SECRET": self.sec["buyer"]["secret"],
            "STARCAST_RPC_URL": self.dep["rpc_url"],
            "STARCAST_NETWORK_PASSPHRASE": self.dep["network_passphrase"],
            "VAULT_CONTRACT_ID": self.dep["mpp_vault_id"],
            "MPP_CHANNEL_CONTRACT_ID": self.dep["mpp_channel_id"],
            "OPML_JUDGE_V2_ID": self.dep["opml_judge_id"],
            "VAULT_COORDINATOR_URL": self.coord_url,
            "HOME": str(cli_home),
        })
        res = subprocess.run(["node", str(self.cli_bin), *args], env=env, capture_output=True, text=True)
        if res.returncode != 0:
            raise RuntimeError(f"CLI {args} failed ({res.returncode}):\nSTDOUT: {res.stdout}\nSTDERR: {res.stderr}")
        return res.stdout + "\n" + res.stderr

    def _start_local_services(self, daemons: ManagedDaemons, workdir: pathlib.Path) -> None:
        need_tier_b = bool({"channels", "vault"} & set(self.phases))
        need_coord = bool({"vault", "web", "rotation"} & set(self.phases))

        if need_tier_b:
            if self.tier_b_mode == "live":
                use_mock = False
                self.tier_b_live_aws = True
                self.tier_b_note = f"forced live AWS Bedrock ({self.aws_region})"
            elif self.tier_b_mode == "mock":
                use_mock = True
                self.tier_b_live_aws = False
                self.tier_b_note = "forced local mock text with live Testnet RPC verification"
            else:
                ok, note = _probe_bedrock_unthrottled(self.aws_profile, self.aws_region)
                self.tier_b_live_aws = ok
                use_mock = not ok
                self.tier_b_note = note if ok else f"fallback to Testnet-verified local text ({note})"
            print(f"[setup] Tier B relay mode: {self.tier_b_note}", flush=True)

            tb_port = pick_free_port()
            self.tier_b_url = f"http://127.0.0.1:{tb_port}"
            tb_env = os.environ.copy()
            if self.aws_profile:
                tb_env["AWS_PROFILE"] = self.aws_profile
            tb_env.update({
                "PYTHONPATH": str(ML_DIR),
                "STARCAST_BEDROCK_REGION": self.aws_region,
                "MPP_MOCK_MODE": "1" if use_mock else "0",
                "MPP_VERIFY_ONCHAIN": "1",
                "VAULT_VERIFY_ONCHAIN": "1",
                "MPP_CHANNEL_CONTRACT_ID": self.dep["mpp_channel_id"],
                "OPML_JUDGE_V2_ID": self.dep["opml_judge_id"],
                "MPP_PROVIDER_ADDRESS": self.tier_b_addr,
                "MPP_ALLOWED_TOKENS": self.token_id,
                "MPP_VOUCHER_VERSION": "2",
                "MPP_NETWORK_PASSPHRASE": self.dep["network_passphrase"],
                "MPP_SOROBAN_RPC_URL": self.dep["rpc_url"],
                "VAULT_CONTRACT_ID": self.dep["mpp_vault_id"],
                "VAULT_LEASE_SIGNER_PK_HEX": self.dep["router_pk_hex"],
                "VAULT_PROVIDER_SIGNER_SECRET_HEX": self.sec["tier_b"]["seed_hex"],
                "VAULT_COORDINATOR_TOKEN": self.sec["coord_token"],
                "VAULT_JUDGE_CHALLENGE_WINDOW_LEDGERS": str(self.dep["judge_challenge_window_ledgers"]),
                "MPP_CORS_ALLOW_ORIGINS": self.dep.get("cors_origins", ""),
            })
            daemons.spawn(
                "tier_b_relay",
                [sys.executable, "-m", "uvicorn", "bedrock_relay_server:app", "--host", "127.0.0.1", "--port", str(tb_port)],
                cwd=ML_DIR,
                env=tb_env,
                log_path=workdir / "tier_b.log",
            )
            wait_for_http(f"{self.tier_b_url}/api/mpp/info")

        if need_coord:
            coord_port = pick_free_port()
            self.coord_url = f"http://127.0.0.1:{coord_port}"
            trusted = [self.provider_addr]
            urls = [f"{self.provider_addr}={self.tier_a_url}"]
            if self.tier_b_url:
                trusted.append(self.tier_b_addr)
                urls.append(f"{self.tier_b_addr}={self.tier_b_url}")
            c_env = os.environ.copy()
            c_env.update({
                "PYTHONPATH": str(ML_DIR),
                "VAULT_CONTRACT_ID": self.dep["mpp_vault_id"],
                "OPML_JUDGE_ID": self.dep["opml_judge_id"],
                "MPP_ALLOWED_TOKENS": self.token_id,
                "VAULT_LEASE_SIGNER_SECRET_HEX": self.sec["router"]["seed_hex"],
                "VAULT_JUDGE_CHALLENGE_WINDOW_LEDGERS": str(self.dep["judge_challenge_window_ledgers"]),
                "VAULT_DEFAULT_LEASE_STROOPS": "500000",
                "VAULT_MAX_LEASE_STROOPS": "5000000",
                "VAULT_MAX_LEASE_TTL_LEDGERS": str(self.dep["vault_max_lease_ttl_ledgers"]),
                "VAULT_CLAIM_GRACE_LEDGERS": str(self.dep["vault_claim_grace_ledgers"]),
                "VAULT_TRUSTED_PROVIDERS": ",".join(trusted),
                "VAULT_PROVIDER_URLS": ",".join(urls),
                "VAULT_ALLOW_PRIVATE_PROVIDER_URLS": "1",
                "VAULT_COORDINATOR_TOKEN": self.sec["coord_token"],
                "VAULT_CORS_ALLOW_ORIGINS": f"http://127.0.0.1:{self.web_port},http://localhost:{self.web_port}",
                "STARCAST_VAULT_COORDINATOR_DB": str(workdir / "coordinator.db"),
                "MPP_NETWORK_PASSPHRASE": self.dep["network_passphrase"],
                "MPP_SOROBAN_RPC_URL": self.dep["rpc_url"],
            })
            daemons.spawn(
                "coordinator",
                [sys.executable, "-m", "uvicorn", "vault_coordinator:app", "--host", "127.0.0.1", "--port", str(coord_port)],
                cwd=ML_DIR,
                env=c_env,
                log_path=workdir / "coordinator.log",
            )
            wait_for_http(f"{self.coord_url}/api/vault/info")

    def phase_gateway(self) -> None:
        import httpx

        print("\n================ PHASE: GATEWAY ================", flush=True)
        with httpx.Client(timeout=30.0) as client:
            info = client.get(f"{self.tier_a_url}/api/mpp/info").json()
            assert info["ready"] is True
            assert info["supports_tools"] is True
            assert info["supports_vault"] is True
            assert info["model_slot"] == self.model_slot
            assert info["weights_root"] == self.weights_root
            assert info["voucher_version"] == 2
            assert info["vault_contract_id"] == self.dep["mpp_vault_id"]
            assert info["channel_contract_id"] == self.dep["mpp_channel_id"]
            assert info["opml_judge_id"] == self.dep["opml_judge_id"]
            assert (info["token_contract_id"], info["asset_code"]) == (self.token_id, "USDC")

            r402 = client.post(f"{self.tier_a_url}/api/mpp/stream", json={"prompt": "Unpaid probe"})
            assert r402.status_code == 402
            assert "MPP" in r402.headers.get("www-authenticate", "")
            challenge = r402.json()["mpp_challenge"]
            assert challenge["supports_vault"] is True
            assert (challenge["token_contract_id"], challenge["asset_code"]) == (self.token_id, "USDC")
            self.record("gateway_info_and_http_402", {
                "gpu_name": info["gpu_name"],
                "model_id": info["model_id"],
                "max_model_len": info.get("max_model_len"),
                "supports_tools": True,
                "supports_vault": True,
                "token_contract_id": info["token_contract_id"],
                "price_per_token_stroops": info["price_per_token_stroops"],
            })

    def phase_channels(self) -> None:
        import httpx

        print("\n================ PHASE: CHANNELS ================", flush=True)
        # The gateway bills at the channel's on-chain price, so open channels at the price it advertises.
        ta_price = int(httpx.get(f"{self.tier_a_url}/api/mpp/info", timeout=10.0).json()["price_per_token_stroops"])
        # 1. Tier A multi-turn + verify_voucher_readonly + cooperative_close
        ch1 = int(self.stellar_invoke(
            self.dep["mpp_channel_id"],
            [
                "open_channel",
                "--client", self.buyer_addr,
                "--client_ed25519_pk", self.buyer_pk_hex,
                "--provider", self.provider_addr,
                "--token", self.token_id,
                "--model_slot", str(self.model_slot),
                "--deposit", "20000000",
                "--price_per_token", str(ta_price),
                "--challenge_window_ledgers", "100",
                "--ttl_ledgers", "5000",
            ],
            signer="buyer",
        ))
        t1_text, _, v1 = self.stream_channel_turn(
            self.tier_a_url, ch1,
            messages=[{"role": "user", "content": "Remember the codeword ORION42 and reply with just 'Noted: ORION42'."}],
            max_new_tokens=24,
        )
        t2_text, _, v2 = self.stream_channel_turn(
            self.tier_a_url, ch1,
            messages=[
                {"role": "user", "content": "Remember the codeword ORION42 and reply with just 'Noted: ORION42'."},
                {"role": "assistant", "content": t1_text},
                {"role": "user", "content": "What was the codeword? Reply with only the codeword."},
            ],
            max_new_tokens=16,
            voucher_seq_start=v1["voucher_seq"] + 1,
            prior_voucher=v1,
        )
        assert "ORION42" in t2_text.upper(), f"Multi-turn context lost: {t2_text!r}"

        ro = self.soroban_coop(
            self.dep["mpp_channel_id"],
            "verify_voucher_readonly",
            [
                {"type": "u64", "value": ch1},
                {"type": "u64", "value": v2["voucher_seq"]},
                {"type": "u64", "value": v2["cumulative_tokens"]},
                {"type": "i128", "value": v2["cumulative_amount_stroops"]},
                {"type": "bytes32", "value": v2["trace_root_hex"]},
                {"type": "bytes32", "value": v2["response_hash_hex"]},
                {"type": "bytes64", "value": v2["client_sig_hex"]},
            ],
            readonly=True,
        )
        assert ro["result"] is True
        prov_before = self.usdc_balance(self.provider_addr)
        coop1 = self.soroban_coop(
            self.dep["mpp_channel_id"],
            "cooperative_close",
            [
                {"type": "u64", "value": ch1},
                {"type": "u64", "value": v2["voucher_seq"]},
                {"type": "u64", "value": v2["cumulative_tokens"]},
                {"type": "i128", "value": v2["cumulative_amount_stroops"]},
                {"type": "bytes32", "value": v2["trace_root_hex"]},
                {"type": "bytes32", "value": v2["response_hash_hex"]},
                {"type": "bytes64", "value": v2["client_sig_hex"]},
            ],
            source="buyer",
            signers=["buyer", "provider"],
        )
        assert self.usdc_balance(self.provider_addr) - prov_before == v2["cumulative_amount_stroops"]
        self.record("channel_tier_a_multiturn_coop_close", {
            "channel_id": ch1,
            "turn2_reply": t2_text.strip()[:60],
            "paid_stroops": v2["cumulative_amount_stroops"],
            "tx_hash": coop1["hash"],
        })

        # 2. Tier A bait-and-switch -> 5-round Poseidon2 slash -> VoidedFraudRefund
        ch2 = int(self.stellar_invoke(
            self.dep["mpp_channel_id"],
            [
                "open_channel",
                "--client", self.buyer_addr,
                "--client_ed25519_pk", self.buyer_pk_hex,
                "--provider", self.provider_addr,
                "--token", self.token_id,
                "--model_slot", str(self.model_slot),
                "--deposit", "20000000",
                "--price_per_token", str(ta_price),
                "--challenge_window_ledgers", "100",
                "--ttl_ledgers", "5000",
            ],
            signer="buyer",
        ))
        _, r_f, v_f = self.stream_channel_turn(
            self.tier_a_url, ch2,
            prompt="In one sentence, explain why Soroban bans floating-point WASM opcodes.",
            max_new_tokens=36,
            simulate_fraud=True,
        )
        with httpx.Client(timeout=60.0) as client:
            bundle = client.post(f"{self.tier_a_url}/api/mpp/dispute-bundle", json={"stream_id": r_f["stream_id"]}).json()
        self.verify_poseidon2_bundle(bundle, r_f)

        job_ch = int(self.stellar_invoke(
            self.dep["opml_judge_id"],
            [
                "submit_inference",
                "--worker", self.provider_addr,
                "--model_slot", str(self.model_slot),
                "--prompt_hash", bundle["prompt_hash"],
                "--response_hash", bundle["response_hash"],
                "--trace_root", bundle["worker_trace_root"],
                "--stake", "10000000",
            ],
            signer="provider",
        ))
        self.stellar_invoke(
            self.dep["mpp_channel_id"],
            [
                "initiate_close",
                "--channel_id", str(ch2),
                "--voucher_seq", str(v_f["voucher_seq"]),
                "--cumulative_tokens", str(v_f["cumulative_tokens"]),
                "--cumulative_amount", str(v_f["cumulative_amount_stroops"]),
                "--trace_root", v_f["trace_root_hex"],
                "--response_hash", v_f["response_hash_hex"],
                "--client_sig", v_f["client_sig_hex"],
                "--opml_job_id", str(job_ch),
            ],
            signer="provider",
        )
        slash = self.run_5round_poseidon2_slash(job_ch, bundle)
        settled = self.stellar_invoke(self.dep["mpp_channel_id"], ["settle_channel", "--channel_id", str(ch2)], signer="buyer")
        assert settled["status"] in (3, "VoidedFraudRefund")
        self.record("channel_tier_a_5round_poseidon2_fraud_refund", {
            "channel_id": ch2,
            "opml_job_id": job_ch,
            "rounds": slash["rounds"],
            "status": settled["status"],
        })

        # 3. Tier B open_relay_channel + cooperative_close
        tb_price = int(httpx.get(f"{self.tier_b_url}/api/mpp/info", timeout=10.0).json()["price_per_token_stroops"])
        ch3 = int(self.stellar_invoke(
            self.dep["mpp_channel_id"],
            [
                "open_relay_channel",
                "--client", self.buyer_addr,
                "--client_ed25519_pk", self.buyer_pk_hex,
                "--provider", self.tier_b_addr,
                "--token", self.token_id,
                "--model_slot", str(self.model_slot),
                "--deposit", "5000000",
                "--price_per_token", str(tb_price),
                "--challenge_window_ledgers", "100",
                "--ttl_ledgers", "5000",
            ],
            signer="buyer",
        ))
        tb_text, r_tb, v_tb = self.stream_channel_turn(
            self.tier_b_url, ch3,
            prompt="Reply with the exact word STELLAR.",
            model="gpt-oss-120b",
            max_new_tokens=20,
        )
        assert len(r_tb["trace_root"]) == 64
        coop_tb = self.soroban_coop(
            self.dep["mpp_channel_id"],
            "cooperative_close",
            [
                {"type": "u64", "value": ch3},
                {"type": "u64", "value": v_tb["voucher_seq"]},
                {"type": "u64", "value": v_tb["cumulative_tokens"]},
                {"type": "i128", "value": v_tb["cumulative_amount_stroops"]},
                {"type": "bytes32", "value": v_tb["trace_root_hex"]},
                {"type": "bytes32", "value": v_tb["response_hash_hex"]},
                {"type": "bytes64", "value": v_tb["client_sig_hex"]},
            ],
            source="buyer",
            signers=["buyer", "tier_b"],
        )
        self.record("channel_tier_b_relay_coop_close", {
            "channel_id": ch3,
            "live_aws_bedrock": self.tier_b_live_aws,
            "paid_stroops": v_tb["cumulative_amount_stroops"],
            "tx_hash": coop_tb["hash"],
        })

        # 4. Tier B settlement when the host cannot receive USDC
        self.check_unpaid_payout()

    def settle_after_window(self, channel_id: int, *, attempts: int = 30) -> Any:
        """`settle_channel`, retried while the challenge window is still running (about 5 s a ledger)."""
        for attempt in range(attempts):
            try:
                return self.stellar_invoke(
                    self.dep["mpp_channel_id"], ["settle_channel", "--channel_id", str(channel_id)], signer="buyer"
                )
            except RuntimeError as exc:
                if "Error(Contract, #20)" not in str(exc) or attempt + 1 == attempts:  # ChallengeWindowActive
                    raise
            time.sleep(5.0)

    def check_unpaid_payout(self) -> None:
        """A host without a USDC trustline must not hold up the buyer's refund, nor lose its own share."""
        sys.path.insert(0, str(REPO_ROOT / "scripts"))
        import deploy_testnet_stack as deploy

        deposit, price, tokens = 30_000, 10, 1_000  # 0.003 USDC deposit, 0.001 USDC claimed
        claimed = price * tokens
        channel = self.dep["mpp_channel_id"]

        # Throwaway account whose key is only held in memory. It gets XLM for fees and no trustline yet.
        host = deploy._generate_stellar_keypair()
        self.sec["payout_host"] = host
        host_addr = host["public"]
        deploy._fund_friendbot(host_addr)
        assert deploy._usdc_balance(self.token_id, host_addr) is None, "the throwaway host already has a USDC trustline"

        ch = int(self.stellar_invoke(
            channel,
            [
                "open_relay_channel",
                "--client", self.buyer_addr,
                "--client_ed25519_pk", self.buyer_pk_hex,
                "--provider", host_addr,
                "--token", self.token_id,
                "--model_slot", str(self.model_slot),
                "--deposit", str(deposit),
                "--price_per_token", str(price),
                "--challenge_window_ledgers", "5",
                "--ttl_ledgers", "5000",
            ],
            signer="buyer",
        ))
        trace_root, response_hash = "00" * 32, "42" * 32
        self.stellar_invoke(
            channel,
            [
                "initiate_relay_close",
                "--channel_id", str(ch),
                "--voucher_seq", "1",
                "--cumulative_tokens", str(tokens),
                "--cumulative_amount", str(claimed),
                "--trace_root", trace_root,
                "--response_hash", response_hash,
                "--client_ed25519_sig", self.sign_v2_channel_voucher(ch, 1, tokens, claimed, trace_root, response_hash),
            ],
            signer="payout_host",
        )

        def unpaid(payee: str) -> int:
            args = ["get_unpaid_payout", "--channel_id", str(ch), "--payee", payee]
            return int(self.stellar_invoke(channel, args, readonly=True))

        buyer_before = self.usdc_balance(self.buyer_addr)
        settled = self.settle_after_window(ch)
        assert settled["status"] in (2, "SettledHonest"), settled
        refund = self.usdc_balance(self.buyer_addr) - buyer_before
        assert refund == deposit - claimed, f"buyer got {refund} back, expected {deposit - claimed}"
        assert (unpaid(host_addr), unpaid(self.buyer_addr)) == (claimed, 0)

        asset = self.dep.get("usdc_asset") or deploy.DEFAULT_USDC_ASSET
        balance = deploy.ensure_usdc(
            "payout_host", host_addr, host["secret"],
            token_id=self.token_id, asset=asset, target_stroops=0, max_xlm_per_usdc=0,
        )
        assert balance == 0
        # Anyone may send the claim. It can only pay the recorded host.
        paid = int(self.stellar_invoke(
            channel, ["claim_unpaid_payout", "--channel_id", str(ch), "--payee", host_addr], signer="buyer"
        ))
        assert paid == claimed and self.usdc_balance(host_addr) == claimed
        assert unpaid(host_addr) == 0
        self.record("channel_tier_b_unpaid_payout_claimed", {
            "channel_id": ch,
            "host": host_addr,
            "buyer_refund_stroops": refund,
            "claimed_stroops": paid,
        })

    def phase_vault(self, daemons: ManagedDaemons, workdir: pathlib.Path) -> None:
        import httpx

        print("\n================ PHASE: UNIFIED VAULT ================", flush=True)
        if not self.cli_bin.is_file():
            subprocess.run(["npm", "run", "build"], cwd=CLI_DIR, check=True)
        cli_home = workdir / "cli-home"
        cli_home.mkdir(parents=True, exist_ok=True)

        # 1. CLI v1-vault open, status, topup
        self.run_cli(["v1-vault", "open", "--budget", "5", "--challenge-window", "60"], cli_home=cli_home)
        vault_id = int(self.stellar_invoke(self.dep["mpp_vault_id"], ["get_vault_count"], readonly=True))
        self.vault1_id = vault_id
        status_out = self.run_cli(["v1-vault", "status", "--vault-id", str(vault_id)], cli_home=cli_home)
        assert f"Vault #{vault_id}" in status_out
        self.run_cli(["v1-vault", "topup", "--vault-id", str(vault_id), "--amount", "2"], cli_home=cli_home)
        v_acct = self.stellar_invoke(self.dep["mpp_vault_id"], ["get_vault", "--vault_id", str(vault_id)], readonly=True)
        assert int(v_acct["available_balance"]) == 70_000_000
        self.record("vault_cli_open_status_topup", {
            "vault_id": vault_id,
            "available_balance_stroops": int(v_acct["available_balance"]),
        })

        # 2. CLI v1-proxy --vault (0-tx multi-chat + real tool calling + 0-tx Tier A <-> Tier B switch)
        proxy_port = pick_free_port()
        proxy_env = os.environ.copy()
        proxy_env.update({
            "STARCAST_WALLET_SECRET": self.sec["buyer"]["secret"],
            "STARCAST_RPC_URL": self.dep["rpc_url"],
            "STARCAST_NETWORK_PASSPHRASE": self.dep["network_passphrase"],
            "VAULT_CONTRACT_ID": self.dep["mpp_vault_id"],
            "MPP_CHANNEL_CONTRACT_ID": self.dep["mpp_channel_id"],
            "OPML_JUDGE_V2_ID": self.dep["opml_judge_id"],
            "VAULT_COORDINATOR_URL": self.coord_url,
            "HOME": str(cli_home),
        })
        proxy_proc = daemons.spawn(
            "cli_vault_proxy",
            [
                "node", str(self.cli_bin), "v1-proxy",
                "--vault", "--vault-id", str(vault_id),
                "--coordinator", self.coord_url,
                "--provider", f"{self.tier_a_url},{self.tier_b_url}",
                "--port", str(proxy_port),
                "--max-price", "2000",
            ],
            cwd=CLI_DIR,
            env=proxy_env,
            log_path=workdir / "proxy.log",
        )
        proxy_base = f"http://127.0.0.1:{proxy_port}"
        wait_for_http(f"{proxy_base}/v1/models", timeout_sec=30.0)
        with httpx.Client(timeout=120.0) as client:
            c1 = client.post(
                f"{proxy_base}/v1/chat/completions",
                json={
                    "model": self.dep["model_id"],
                    "messages": [{"role": "user", "content": "What is 17 * 23? Answer with just the number."}],
                    "max_tokens": 24,
                    "temperature": 0.0,
                },
            )
            assert c1.status_code == 200 and "391" in c1.json()["choices"][0]["message"]["content"]

            c2 = client.post(
                f"{proxy_base}/v1/chat/completions",
                json={
                    "model": self.dep["model_id"],
                    "messages": [{"role": "user", "content": "Use the get_weather tool to check the weather in Tokyo."}],
                    "tools": [{
                        "type": "function",
                        "function": {
                            "name": "get_weather",
                            "description": "Get current weather for a city.",
                            "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]},
                        },
                    }],
                    "tool_choice": "auto",
                    "max_tokens": 64,
                    "temperature": 0.0,
                },
            )
            assert c2.status_code == 200
            tool_calls = c2.json()["choices"][0]["message"].get("tool_calls") or []
            assert len(tool_calls) >= 1 and tool_calls[0]["function"]["name"] == "get_weather"

            c3 = client.post(
                f"{proxy_base}/v1/chat/completions",
                json={
                    "model": "gpt-oss-120b",
                    "messages": [{"role": "user", "content": "Reply with BEDROCK_OK."}],
                    "max_tokens": 24,
                    "temperature": 0.0,
                },
            )
            assert c3.status_code == 200
        proxy_proc.terminate()
        proxy_proc.wait(timeout=10)
        self.record("vault_proxy_0tx_multichat_tools_cross_tier", {
            "vault_id": vault_id,
            "chat1_qwen3": c1.json()["choices"][0]["message"]["content"].strip()[:40],
            "chat2_tool_call": tool_calls[0]["function"],
            "chat3_tier_b": c3.json()["choices"][0]["message"]["content"].strip()[:40],
            "onchain_txs": 0,
        })

        # 3. Exact 80% renewal boundary + verify_lease_voucher_readonly + cooperative_lease_settle
        # Lease caps are sized in tokens at the gateway's price: a 36-token turn crosses 80% of 40 tokens.
        ta_price = int(httpx.get(f"{self.tier_a_url}/api/mpp/info", timeout=10.0).json()["price_per_token_stroops"])
        small_lease = self.coord_request("POST", "/api/vault/lease", {
            "vault_id": vault_id,
            "provider": self.provider_addr,
            "tier": "opml_verified",
            "requested_cap_stroops": 40 * ta_price,
        })
        _, _, s_vouch, s_acks = self.stream_vault_turn(
            self.tier_a_url, small_lease,
            prompt="Count from 1 to 35 separated by commas, no extra text.",
            max_new_tokens=36,
        )
        assert any(a.get("lease_renew_suggested") is True for a in s_acks), f"Missing 80% renew hint: {s_acks}"
        v_args = [
            {"type": "u64", "value": vault_id},
            {"type": "address", "value": self.provider_addr},
            {"type": "u64", "value": int(small_lease["lease_id"])},
            {"type": "enum_u32", "value": int(small_lease["tier_u32"])},
            {"type": "u32", "value": int(s_vouch["model_slot"])},
            {"type": "i128", "value": int(small_lease["cap_stroops"])},
            {"type": "u32", "value": int(small_lease["expiry_ledger"])},
            {"type": "bytes32", "value": small_lease["router_signer_pk_hex"]},
            {"type": "bytes64", "value": small_lease["router_sig_hex"]},
            {"type": "u64", "value": int(s_vouch["voucher_seq"])},
            {"type": "i128", "value": int(s_vouch["cumulative_amount_stroops"])},
            {"type": "bytes32", "value": s_vouch["trace_root_hex"]},
            {"type": "bytes32", "value": s_vouch["response_hash_hex"]},
            {"type": "bytes64", "value": s_vouch["client_sig_hex"]},
        ]
        assert self.soroban_coop(self.dep["mpp_vault_id"], "verify_lease_voucher_readonly", v_args, readonly=True)["result"] is True
        settled_before = int(self.stellar_invoke(self.dep["mpp_vault_id"], ["get_vault", "--vault_id", str(vault_id)], readonly=True)["total_settled"])
        coop_v = self.soroban_coop(self.dep["mpp_vault_id"], "cooperative_lease_settle", v_args, source="buyer", signers=["buyer", "provider"])
        v_after = self.stellar_invoke(self.dep["mpp_vault_id"], ["get_vault", "--vault_id", str(vault_id)], readonly=True)
        assert int(v_after["total_settled"]) - settled_before == int(s_vouch["cumulative_amount_stroops"])
        self.record("vault_80pct_renew_readonly_coop_settle", {
            "lease_id": small_lease["lease_id"],
            "settled_stroops": int(s_vouch["cumulative_amount_stroops"]),
            "tx_hash": coop_v["hash"],
        })

        # 4. Tier A Vault 5-round Poseidon2 fraud proof -> immediate VoidedFraudRefund
        fraud_lease = self.coord_request("POST", "/api/vault/lease", {
            "vault_id": vault_id,
            "provider": self.provider_addr,
            "tier": "opml_verified",
            "requested_cap_stroops": 100 * ta_price,
        })
        _, rf_rec, rf_vouch, _ = self.stream_vault_turn(
            self.tier_a_url, fraud_lease,
            prompt="Explain Stellar Soroban Protocol 25 Poseidon2 in one crisp sentence.",
            max_new_tokens=36,
            simulate_fraud=True,
        )
        with httpx.Client(timeout=60.0) as client:
            bundle_v = client.post(f"{self.tier_a_url}/api/mpp/dispute-bundle", json={"stream_id": rf_rec["stream_id"]}).json()
        self.verify_poseidon2_bundle(bundle_v, rf_rec)

        avail_before = int(self.stellar_invoke(self.dep["mpp_vault_id"], ["get_vault", "--vault_id", str(vault_id)], readonly=True)["available_balance"])
        job_v = int(self.stellar_invoke(
            self.dep["opml_judge_id"],
            [
                "submit_inference",
                "--worker", self.provider_addr,
                "--model_slot", str(self.model_slot),
                "--prompt_hash", bundle_v["prompt_hash"],
                "--response_hash", bundle_v["response_hash"],
                "--trace_root", bundle_v["worker_trace_root"],
                "--stake", "10000000",
            ],
            signer="provider",
        ))
        self.stellar_invoke(
            self.dep["mpp_vault_id"],
            [
                "initiate_opml_lease_claim",
                "--vault_id", str(vault_id),
                "--provider", self.provider_addr,
                "--lease_id", str(fraud_lease["lease_id"]),
                "--model_slot", str(rf_vouch["model_slot"]),
                "--cap_stroops", str(fraud_lease["cap_stroops"]),
                "--lease_expiry_ledger", str(fraud_lease["expiry_ledger"]),
                "--router_signer_pk", fraud_lease["router_signer_pk_hex"],
                "--router_sig", fraud_lease["router_sig_hex"],
                "--voucher_seq", str(rf_vouch["voucher_seq"]),
                "--cumulative_amount", str(rf_vouch["cumulative_amount_stroops"]),
                "--trace_root", rf_vouch["trace_root_hex"],
                "--response_hash", rf_vouch["response_hash_hex"],
                "--client_sig", rf_vouch["client_sig_hex"],
                "--opml_job_id", str(job_v),
            ],
            signer="provider",
        )
        slash_v = self.run_5round_poseidon2_slash(job_v, bundle_v)
        voided = self.stellar_invoke(
            self.dep["mpp_vault_id"],
            ["settle_lease_claim", "--vault_id", str(vault_id), "--provider", self.provider_addr, "--lease_id", str(fraud_lease["lease_id"])],
            signer="buyer",
        )
        assert voided["status"] in (2, "VoidedFraudRefund")
        avail_after = int(self.stellar_invoke(self.dep["mpp_vault_id"], ["get_vault", "--vault_id", str(vault_id)], readonly=True)["available_balance"])
        assert avail_after == avail_before
        self.record("vault_tier_a_5round_poseidon2_immediate_refund", {
            "vault_id": vault_id,
            "lease_id": fraud_lease["lease_id"],
            "opml_job_id": job_v,
            "rounds": slash_v["rounds"],
            "restored_available_balance": avail_after,
        })

        # 5. Live /api/mpp/lease/release + CLI `v1-vault withdraw` -> Testnet withdraw_instant
        bal_before = self.usdc_balance(self.buyer_addr)
        self.run_cli(["v1-vault", "withdraw", "--vault-id", str(vault_id)], cli_home=cli_home)
        v_wd = self.stellar_invoke(self.dep["mpp_vault_id"], ["get_vault", "--vault_id", str(vault_id)], readonly=True)
        assert int(v_wd["withdraw_nonce"]) >= 1 and int(v_wd["total_withdrawn"]) > 0
        self.record("vault_cli_withdraw_live_release_and_instant_withdraw", {
            "vault_id": vault_id,
            "total_withdrawn_stroops": int(v_wd["total_withdrawn"]),
            "remaining_available_stroops": int(v_wd["available_balance"]),
            "buyer_net_delta_stroops": self.usdc_balance(self.buyer_addr) - bal_before,
        })

    def phase_web(self, daemons: ManagedDaemons, workdir: pathlib.Path) -> None:
        print("\n================ PHASE: LIVE CHROMIUM WEB UI ================", flush=True)
        web_url = f"http://127.0.0.1:{self.web_port}"
        daemons.spawn(
            "vite_web",
            ["npx", "vite", "--host", "127.0.0.1", "--port", str(self.web_port), "--strictPort"],
            cwd=WEB_DIR,
            env=os.environ.copy(),
            log_path=workdir / "vite.log",
        )
        wait_for_http(web_url, timeout_sec=30.0)

        script = r"""
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const req = createRequire(process.env.WEB_PKG);
const { chromium } = req("playwright");

const qs = new URLSearchParams({
  worker: process.env.TIER_A_URL,
  mppVault: process.env.VAULT_ID,
  coordinator: process.env.COORD_URL,
  channel: process.env.CHANNEL_ID,
  judge: process.env.JUDGE_ID,
  provider: process.env.PROVIDER_ADDR,
});
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));

await page.goto(`${process.env.WEB_URL}/?${qs.toString()}`, { waitUntil: "domcontentloaded", timeout: 30000 });
const composer = page.getByRole("textbox", { name: /^Message / });
await composer.waitFor({ timeout: 30000 });
await page.waitForTimeout(2500);
await composer.fill("What is 12 + 30? Reply with just the number.");
await composer.press("Enter");

const dlg = page.getByRole("dialog").first();
await dlg.getByText(/Fund your Starcast Vault/i).waitFor({ timeout: 20000 });
await dlg.locator('input[type="checkbox"]').first().check();
await dlg.getByRole("button", { name: /Fund .* USDC & send/i }).first().click();

await page.getByText(/\b42\b/).first().waitFor({ timeout: 120000 });
const pill = page.locator(".sc-vault-pill");
await pill.waitFor({ timeout: 30000 });
const pillText = (await pill.textContent())?.trim();
await pill.click();

const drawer = page.getByRole("dialog").first();
await drawer.getByRole("heading", { name: "Starcast Vault" }).waitFor({ timeout: 15000 });
const check = drawer.locator('input[type="checkbox"]').first();
if ((await check.count()) > 0 && !(await check.isChecked())) await check.check();
const wdBtn = drawer.getByRole("button", { name: /^Withdraw \d/i }).first();
await wdBtn.waitFor({ timeout: 20000 });
await wdBtn.click();
await drawer.getByText(/returned to your wallet/i).waitFor({ timeout: 90000 });
const wdResult = (await drawer.getByText(/returned to your wallet/i).first().textContent())?.trim();

await browser.close();
assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join("; ")}`);
process.stdout.write(JSON.stringify({ pillText, wdResult, pageErrors: pageErrors.length }));
"""
        env = os.environ.copy()
        env.update({
            "WEB_PKG": str(WEB_DIR / "package.json"),
            "WEB_URL": web_url,
            "TIER_A_URL": self.tier_a_url,
            "COORD_URL": self.coord_url,
            "VAULT_ID": self.dep["mpp_vault_id"],
            "CHANNEL_ID": self.dep["mpp_channel_id"],
            "JUDGE_ID": self.dep["opml_judge_id"],
            "PROVIDER_ADDR": self.provider_addr,
        })
        res = subprocess.run(["node", "--input-type=module", "-e", script], env=env, capture_output=True, text=True)
        if res.returncode != 0:
            raise RuntimeError(f"Live Web UI E2E failed:\nSTDOUT: {res.stdout}\nSTDERR: {res.stderr}")
        self.record("web_chromium_live_vault_chat_and_withdraw", json.loads(res.stdout.strip()))

    def phase_admin(self, daemons: ManagedDaemons, workdir: pathlib.Path) -> None:
        import httpx

        print("\n================ PHASE: LIVE STARCAST-ADMIN ================", flush=True)
        if not self.admin_repo or not (self.admin_repo / "server" / "index.ts").is_file():
            print(f"[skip] starcast-admin repo not found at {self.admin_repo}; skipping admin phase.", flush=True)
            return

        admin_port = pick_free_port()
        admin_data = workdir / "admin-data"
        admin_data.mkdir(parents=True, exist_ok=True)
        a_env = os.environ.copy()
        a_env.update({
            "STARCAST_ADMIN_PORT": str(admin_port),
            "STARCAST_ADMIN_DATA_DIR": str(admin_data),
            "STARCAST_REPO_ROOT": str(REPO_ROOT),
        })
        daemons.spawn(
            "starcast_admin",
            ["npx", "tsx", "server/index.ts"],
            cwd=self.admin_repo,
            env=a_env,
            log_path=workdir / "admin.log",
        )
        admin_url = f"http://127.0.0.1:{admin_port}"
        wait_for_http(f"{admin_url}/api/health", timeout_sec=30.0)
        token = (admin_data / "dev-token").read_text(encoding="utf-8").strip()

        with httpx.Client(timeout=30.0) as client:
            login = client.post(f"{admin_url}/api/auth/login", json={"token": token})
            assert login.status_code == 200
            hdrs = {"Origin": admin_url}

            patch = client.patch(
                f"{admin_url}/api/settings",
                headers=hdrs,
                json={
                    "dataMode": "live_only",
                    "rpcUrl": self.dep["rpc_url"],
                    "mppChannelId": self.dep["mpp_channel_id"],
                    "opmlJudgeId": self.dep["opml_judge_id"],
                    "mppVaultId": self.dep["mpp_vault_id"],
                    # starcast-admin still names its token setting after XLM; it now carries the USDC token.
                    "nativeXlmSacId": self.token_id,
                },
            )
            assert patch.status_code == 200, patch.text

            vaults = client.get(f"{admin_url}/api/vaults", headers=hdrs).json()
            assert vaults["summary"]["source"] == "live_rpc"
            assert vaults["summary"]["contractState"] == "live"
            assert vaults["summary"]["totalVaults"] >= 1

            gws = client.get(f"{admin_url}/api/gateways", headers=hdrs).json()
            tier_a_gw = next((g for g in (gws.get("gateways") or gws) if self.tier_a_url in str(g.get("url") or g.get("baseUrl") or "")), None)
            probe_ok = None
            if tier_a_gw:
                pr = client.post(f"{admin_url}/api/gateways/{tier_a_gw['id']}/probe", headers=hdrs)
                assert pr.status_code == 200
                probe_ok = True

            wasm = client.get(f"{admin_url}/api/contracts-ops/wasm-audit", headers=hdrs)
            assert wasm.status_code == 200

            self.record("admin_live_rpc_vaults_probe_wasm_audit", {
                "source": vaults["summary"]["source"],
                "total_vaults": vaults["summary"]["totalVaults"],
                "settled_stroops": vaults["summary"]["settledStroops"],
                "withdrawn_stroops": vaults["summary"]["withdrawnStroops"],
                "fraud_voided_claims": vaults["summary"]["fraudVoidedClaims"],
                "gateway_probe_ok": probe_ok,
            })

    def phase_rotation(self, workdir: pathlib.Path) -> None:
        print("\n================ PHASE: KEY ROTATION & EXIT HATCH ================", flush=True)
        cli_home = workdir / "cli-home-rot"
        cli_home.mkdir(parents=True, exist_ok=True)
        self.run_cli(["v1-vault", "open", "--budget", "1", "--challenge-window", "60"], cli_home=cli_home)
        exit_vault_id = int(self.stellar_invoke(self.dep["mpp_vault_id"], ["get_vault_count"], readonly=True))

        rot = self.stellar_invoke(
            self.dep["mpp_vault_id"],
            [
                "rotate_lease_signer",
                "--new_lease_signer_pk", self.dep["router_next_pk_hex"],
                "--grace_ledgers", "420",
            ],
            signer="provider",
        )
        assert rot["lease_signer_pk"] == self.dep["router_next_pk_hex"]
        assert rot["prev_lease_signer_pk"] == self.dep["router_pk_hex"]

        self.run_cli(["v1-vault", "exit", "--vault-id", str(exit_vault_id)], cli_home=cli_home)
        v_exit = self.stellar_invoke(self.dep["mpp_vault_id"], ["get_vault", "--vault_id", str(exit_vault_id)], readonly=True)
        assert v_exit["status"] in (1, "Exiting") and int(v_exit["exit_unlock_ledger"]) > 0
        self.record("vault_rotate_lease_signer_and_trustless_exit", {
            "exit_vault_id": exit_vault_id,
            "status": v_exit["status"],
            "exit_unlock_ledger": v_exit["exit_unlock_ledger"],
            "prev_signer_valid_until": rot["prev_signer_valid_until"],
        })

    def run(self) -> int:
        with ManagedDaemons() as daemons:
            workdir = daemons.mkdtemp(prefix="starcast-e2e-run-")
            self._start_local_services(daemons, workdir)
            for phase in self.phases:
                if phase == "gateway":
                    self.phase_gateway()
                elif phase == "channels":
                    self.phase_channels()
                elif phase == "vault":
                    self.phase_vault(daemons, workdir)
                elif phase == "web":
                    self.phase_web(daemons, workdir)
                elif phase == "admin":
                    self.phase_admin(daemons, workdir)
                elif phase == "rotation":
                    self.phase_rotation(workdir)

        report = {
            "ok": True,
            "completed_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "tier_a_url": self.tier_a_url,
            "tier_b_live_aws": self.tier_b_live_aws,
            "tier_b_note": self.tier_b_note,
            "contracts": {
                "opml_judge": self.dep["opml_judge_id"],
                "mpp_stream_channel": self.dep["mpp_channel_id"],
                "mpp_vault": self.dep["mpp_vault_id"],
            },
            "passed": len(self.results),
            "results": self.results,
        }
        out_path = self.report_out or (self.state_dir / "e2e_report.json")
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"\n================ ALL {len(self.results)} LIVE E2E CHECKS PASSED! ================", flush=True)
        print(f"Report saved to: {out_path}", flush=True)
        return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Run the replicable Starcast Live GPU + Stellar Testnet End-to-End Verification Suite."
    )
    p.add_argument(
        "--state-dir",
        default=os.environ.get("STARCAST_E2E_STATE_DIR", str(DEFAULT_STATE_DIR)),
        help=f"Directory containing deployment.json & secrets.json from deploy_testnet_stack.py (default: {DEFAULT_STATE_DIR})",
    )
    p.add_argument(
        "--tier-a-url",
        default=os.environ.get("MPP_PROVIDER_URL", DEFAULT_TIER_A_URL),
        help=f"Public HTTPS URL of live Tier A GPU gateway (default: {DEFAULT_TIER_A_URL})",
    )
    p.add_argument(
        "--phases",
        default="all",
        help=f"Comma-separated phases to run ({', '.join(ALL_PHASES)}, or all; default: all)",
    )
    p.add_argument(
        "--tier-b",
        default="auto",
        choices=("auto", "live", "mock"),
        help="Tier B Bedrock relay mode: auto (probe AWS Bedrock, fallback if Free-Tier throttled), live, or mock",
    )
    p.add_argument("--aws-profile", default=os.environ.get("AWS_PROFILE", "starcast"), help="AWS CLI profile for Bedrock (default: starcast)")
    p.add_argument("--aws-region", default=os.environ.get("STARCAST_BEDROCK_REGION", "eu-north-1"), help="AWS Region (default: eu-north-1)")
    p.add_argument("--web-port", type=int, default=5175, help="Local Vite port for live Chromium Web UI test (default: 5175)")
    p.add_argument(
        "--admin-repo",
        default=str(REPO_ROOT.parent / "starcast-admin"),
        help="Path to companion starcast-admin repo for live RPC panel checks (optional)",
    )
    p.add_argument("--report-out", default=None, help="Optional path for JSON E2E report (default: <state-dir>/e2e_report.json)")
    return p


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    phases = parse_phases(args.phases)
    state_dir = pathlib.Path(args.state_dir).expanduser().resolve()
    if not (state_dir / "deployment.json").is_file():
        raise SystemExit(
            f"Error: {state_dir / 'deployment.json'} not found. "
            f"Run `ml/.venv/bin/python scripts/deploy_testnet_stack.py --state-dir {state_dir}` first."
        )
    admin_repo = pathlib.Path(args.admin_repo).expanduser().resolve() if args.admin_repo else None
    report_out = pathlib.Path(args.report_out).expanduser().resolve() if args.report_out else None

    runner = LiveE2ERunner(
        state_dir=state_dir,
        tier_a_url=args.tier_a_url,
        phases=phases,
        tier_b_mode=args.tier_b,
        aws_profile=args.aws_profile,
        aws_region=args.aws_region,
        web_port=args.web_port,
        admin_repo=admin_repo,
        report_out=report_out,
    )
    return runner.run()


if __name__ == "__main__":
    raise SystemExit(main())
