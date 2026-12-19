#!/usr/bin/env python3
"""Starcast MPP streaming gateway for Qwen3-30B-A3B-Instruct-2507 (vLLM Marlin MoE).

Architecture:
  - Serving engine : vLLM 0.35.0 on NVIDIA L4 (`stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ`,
                     30.5B total / 3.3B active MoE, FlashAttention + Marlin INT4 CUDA kernels,
                     50-81 tok/s live streaming, direct Instruct without `<think>` bloat,
                     up to 2,048 streamed tokens per turn).
  - Verifiability  : Stellar Protocol 25 native BN254 `Poseidon2` (`opml-judge` v2 Model Slot 3:
                     48 layers, d_model=2048, 98,304 `q_proj[:2048]` INT8 rows, depth-17 tree,
                     canonical root `1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87`).
  - Payments       : Stellar Protocol 30 ("Bell") MPP one-way payment channels (`HTTP 402`,
                     live SSE token streaming, off-chain 120-byte `BTSR_MPP_VOUCH_1` Ed25519
                     cumulative vouchers verified at 0 gas/token, bait-and-switch dispute bundles).
  - Local CPU test : Set `MPP_MOCK_MODE=1` to run deterministic 48-layer Slot #3 mock streaming
                     with genuine depth-17/6/11 BN254 Poseidon2 proofs and real Ed25519 checks.
"""

from __future__ import annotations

import asyncio
import glob
import hashlib
import json
import os
import pathlib
import struct
import time
import uuid
from concurrent.futures import ProcessPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

try:
    import httpx
except ImportError:
    httpx = None  # type: ignore[assignment]
import numpy as np
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

import poseidon2_bn254 as p2

# ---------------------------------------------------------------------------
# Constants (matching Stellar Testnet `opml-judge` v2 Model Slot 3 & `mpp-stream-channel`)
# ---------------------------------------------------------------------------

VLLM_BASE_URL = os.environ.get("VLLM_BASE_URL", "http://127.0.0.1:8000").rstrip("/")
VLLM_MODEL_ID = (
    os.environ.get("STARCAST_VLLM_MODEL_ID", "stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ").strip()
    or "stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ"
)
DISPLAY_MODEL_ID = (
    os.environ.get("STARCAST_DISPLAY_MODEL_ID", "Qwen/Qwen3-30B-A3B-Instruct-2507").strip()
    or "Qwen/Qwen3-30B-A3B-Instruct-2507"
)
MODEL_SLOT = int(os.environ.get("STARCAST_MODEL_SLOT", "3") or "3")
NUM_LAYERS = int(os.environ.get("STARCAST_NUM_LAYERS", "48") or "48")
D_MODEL = int(os.environ.get("STARCAST_D_MODEL", "2048") or "2048")
CACHE_PREFIX = os.environ.get("STARCAST_CACHE_PREFIX", "qwen30b").strip() or "qwen30b"
GPU_ENGINE_LABEL = os.environ.get("STARCAST_GPU_ENGINE_LABEL", "vLLM Marlin MoE").strip() or "vLLM Marlin MoE"
DISABLE_THINKING = os.environ.get("STARCAST_DISABLE_THINKING", "").strip().lower() in ("1", "true", "yes")
QUANT_INT8 = 1
SCALE_SHIFT_Q31 = 31

WEIGHT_TREE_DEPTH = max(1, (NUM_LAYERS * D_MODEL - 1).bit_length())  # 17 for 48*2048, 18 for 40*5120
TRACE_TREE_DEPTH = max(1, (NUM_LAYERS - 1).bit_length())             # 6 for 48 or 40 layers
OUTPUT_TREE_DEPTH = max(1, (D_MODEL - 1).bit_length())               # 11 for 2048, 13 for 5120

MAX_NEW_TOKENS_CAP = 2048

MPP_PROTOCOL_NAME = "stellar-mpp-stream-v1"
MPP_PROTOCOL_VERSION = 30
MPP_PRIVACY_TIER = "OPEN_TIER"
MPP_PRIVACY_NOTE = (
    "On-chain: hashes only (zero prompts on Stellar). "
    "Host VRAM: plaintext on commodity GPU — use for non-sensitive workloads only."
)
VOUCHER_DOMAIN_TAG = b"BTSR_MPP_VOUCH_1"
DEFAULT_PROVIDER_ADDRESS = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV"
DEFAULT_OPML_JUDGE_V2_ID = "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2"
DEFAULT_MPP_CHANNEL_ID = "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH"
CACHE_DIR = pathlib.Path(
    os.environ.get("STARCAST_CACHE_DIR")
    or os.environ.get("BITSOROBAN_CACHE_DIR")
    or "/content/bitsoroban_cache"
)
MOCK_DEFAULT_WEIGHT_ROWS = (0, 1, 42, 412, 1024, 2047)


def _is_mock_mode() -> bool:
    return os.environ.get("MPP_MOCK_MODE", "").strip().lower() in ("1", "true", "yes")


def _voucher_wait_timeout_sec() -> float:
    raw = os.environ.get("MPP_VOUCHER_TIMEOUT_SEC", "15").strip()
    try:
        val = float(raw)
        return val if val > 0 else 15.0
    except ValueError:
        return 15.0


# ---------------------------------------------------------------------------
# Exact Ed25519 Verification (`cryptography` -> pure-Python RFC 8032 fallback)
# ---------------------------------------------------------------------------

try:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey as _CryptoEd25519Pub

    _ED25519_BACKEND = "cryptography"
except Exception:
    _CryptoEd25519Pub = None
    _ED25519_BACKEND = "pure_python_rfc8032"

_ED_P = (1 << 255) - 19
_ED_L = (1 << 252) + 27742317777372353535851937790883648493
_ED_D = (-121665 * pow(121666, _ED_P - 2, _ED_P)) % _ED_P
_ED_2D = (2 * _ED_D) % _ED_P
_ED_I = pow(2, (_ED_P - 1) // 4, _ED_P)


def _ed_recover_x(y: int, sign: int) -> int:
    if y >= _ED_P:
        raise ValueError("y coordinate >= p")
    y2 = (y * y) % _ED_P
    u = (y2 - 1) % _ED_P
    v = (_ED_D * y2 + 1) % _ED_P
    v3 = (v * v * v) % _ED_P
    v7 = (v3 * v3 * v) % _ED_P
    x = (u * v3 * pow((u * v7) % _ED_P, (_ED_P - 5) // 8, _ED_P)) % _ED_P
    vx2 = (v * x * x) % _ED_P
    if vx2 == u:
        pass
    elif vx2 == (-u) % _ED_P:
        x = (x * _ED_I) % _ED_P
    else:
        raise ValueError("point not on Ed25519 curve")
    if x == 0 and sign == 1:
        raise ValueError("non-canonical zero x with sign=1")
    if (x & 1) != sign:
        x = _ED_P - x
    return x


_ED_BY = (4 * pow(5, _ED_P - 2, _ED_P)) % _ED_P
_ED_BX = _ed_recover_x(_ED_BY, 0)
_ED_B: Tuple[int, int, int, int] = (_ED_BX, _ED_BY, 1, (_ED_BX * _ED_BY) % _ED_P)
_ED_ID: Tuple[int, int, int, int] = (0, 1, 1, 0)


def _ed_point_add(
    p1: Tuple[int, int, int, int],
    p2: Tuple[int, int, int, int],
) -> Tuple[int, int, int, int]:
    x1, y1, z1, t1 = p1
    x2, y2, z2, t2 = p2
    a = ((y1 - x1) * (y2 - x2)) % _ED_P
    b = ((y1 + x1) * (y2 + x2)) % _ED_P
    c = (t1 * _ED_2D * t2) % _ED_P
    d = (z1 * 2 * z2) % _ED_P
    e = (b - a) % _ED_P
    f = (d - c) % _ED_P
    g = (d + c) % _ED_P
    h = (b + a) % _ED_P
    return ((e * f) % _ED_P, (g * h) % _ED_P, (f * g) % _ED_P, (e * h) % _ED_P)


def _ed_scalar_mul(scalar: int, point: Tuple[int, int, int, int]) -> Tuple[int, int, int, int]:
    res = _ED_ID
    cur = point
    k = scalar
    while k > 0:
        if k & 1:
            res = _ed_point_add(res, cur)
        cur = _ed_point_add(cur, cur)
        k >>= 1
    return res


def _ed_decode_point(enc: bytes) -> Tuple[int, int, int, int]:
    if len(enc) != 32:
        raise ValueError("encoded point must be 32 bytes")
    raw = int.from_bytes(enc, "little")
    sign = (raw >> 255) & 1
    y = raw & ((1 << 255) - 1)
    x = _ed_recover_x(y, sign)
    return (x, y, 1, (x * y) % _ED_P)


def _ed_point_equal(
    p1: Tuple[int, int, int, int],
    p2: Tuple[int, int, int, int],
) -> bool:
    return (
        ((p1[0] * p2[2] - p2[0] * p1[2]) % _ED_P) == 0
        and ((p1[1] * p2[2] - p2[1] * p1[2]) % _ED_P) == 0
    )


def _ed25519_verify_pure(public_key_bytes: bytes, message: bytes, signature_bytes: bytes) -> bool:
    if len(public_key_bytes) != 32 or len(signature_bytes) != 64:
        return False
    try:
        a_pt = _ed_decode_point(public_key_bytes)
        r_bytes = signature_bytes[:32]
        r_pt = _ed_decode_point(r_bytes)
    except ValueError:
        return False
    s_int = int.from_bytes(signature_bytes[32:], "little")
    if s_int >= _ED_L:
        return False
    h_digest = hashlib.sha512(r_bytes + public_key_bytes + message).digest()
    k = int.from_bytes(h_digest, "little") % _ED_L
    lhs = _ed_scalar_mul(s_int, _ED_B)
    rhs = _ed_point_add(r_pt, _ed_scalar_mul(k, a_pt))
    return _ed_point_equal(lhs, rhs)


def ed25519_verify(public_key_bytes: bytes, message: bytes, signature_bytes: bytes) -> bool:
    if len(public_key_bytes) != 32 or len(signature_bytes) != 64:
        return False
    if _CryptoEd25519Pub is not None:
        try:
            _CryptoEd25519Pub.from_public_bytes(public_key_bytes).verify(signature_bytes, message)
            return True
        except Exception:
            return False
    return _ed25519_verify_pure(public_key_bytes, message, signature_bytes)


def build_voucher_preimage(
    channel_id: int,
    voucher_seq: int,
    cumulative_tokens: int,
    cumulative_amount: int,
    trace_root_bytes: bytes,
    response_hash_bytes: bytes,
) -> bytes:
    if len(trace_root_bytes) != 32 or len(response_hash_bytes) != 32:
        raise ValueError("trace_root_bytes and response_hash_bytes must be 32 bytes each")
    return (
        VOUCHER_DOMAIN_TAG
        + int(channel_id).to_bytes(8, "big", signed=False)
        + int(voucher_seq).to_bytes(8, "big", signed=False)
        + int(cumulative_tokens).to_bytes(8, "big", signed=False)
        + int(cumulative_amount).to_bytes(16, "big", signed=True)
        + trace_root_bytes
        + response_hash_bytes
    )


def ed25519_verify_voucher(
    client_pk_bytes: bytes,
    channel_id: int,
    voucher_seq: int,
    cumulative_tokens: int,
    cumulative_amount: int,
    trace_root_bytes: bytes,
    response_hash_bytes: bytes,
    sig_bytes: bytes,
) -> bool:
    if len(client_pk_bytes) != 32 or len(sig_bytes) != 64:
        return False
    preimage = build_voucher_preimage(
        channel_id,
        voucher_seq,
        cumulative_tokens,
        cumulative_amount,
        trace_root_bytes,
        response_hash_bytes,
    )
    return ed25519_verify(client_pk_bytes, preimage, sig_bytes)


def _parse_fixed_hex(val: str, expected_len: int, field_name: str) -> bytes:
    cleaned = val.strip()
    if cleaned.startswith(("0x", "0X")):
        cleaned = cleaned[2:]
    try:
        raw = bytes.fromhex(cleaned)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"Invalid hex for {field_name}: {exc}") from exc
    if len(raw) != expected_len:
        raise HTTPException(
            status_code=400,
            detail=f"{field_name} must be {expected_len} bytes ({expected_len * 2} hex chars), got {len(raw)}",
        )
    return raw


# ---------------------------------------------------------------------------
# Pure-Integer Quantization & Protocol 25 Poseidon2 Merkle Helpers (Soroban Parity)
# ---------------------------------------------------------------------------


def int8_linear_single_row_py(
    weight_row_i8: np.ndarray,
    input_qx_i8: np.ndarray,
    input_max_abs_q10: int,
    eff_scale_q31: int,
) -> int:
    acc = int(np.dot(weight_row_i8.astype(np.int64), input_qx_i8.astype(np.int64)))
    prod = acc * int(input_max_abs_q10) * int(eff_scale_q31)
    return int((prod + (1 << (SCALE_SHIFT_Q31 - 1))) >> SCALE_SHIFT_Q31)


def quantize_activation_int8(x_fp: np.ndarray) -> Tuple[int, np.ndarray]:
    x_q10 = np.round(x_fp.astype(np.float64) * 1024.0).astype(np.int64)
    max_abs = int(np.max(np.abs(x_q10)))
    if max_abs == 0:
        return 0, np.zeros_like(x_q10, dtype=np.int8)
    num = x_q10 * 127
    qx = np.trunc(num / max_abs).astype(np.int64)
    qx = np.clip(qx, -127, 127).astype(np.int8)
    return max_abs, qx


def _compute_empty_hashes(depth: int) -> List[bytes]:
    empties = [b"\x00" * 32]
    for _ in range(depth):
        empties.append(p2.p2_node(empties[-1], empties[-1]))
    return empties


def _hash_pairs_worker(pairs: List[Tuple[bytes, bytes]]) -> List[bytes]:
    node_fn = p2.p2_node
    return [node_fn(a, b) for a, b in pairs]


def build_parallel_merkle_levels(leaves: List[bytes], depth: int, pool: ProcessPoolExecutor) -> Tuple[List[List[bytes]], List[bytes]]:
    empties = _compute_empty_hashes(depth)
    levels: List[List[bytes]] = [list(leaves)]
    cur = list(leaves)
    for lvl in range(depth):
        if len(cur) % 2 == 1:
            cur.append(empties[lvl])
        pairs = [(cur[i], cur[i + 1]) for i in range(0, len(cur), 2)]
        if len(pairs) >= 1024:
            chunk = max(256, len(pairs) // 12)
            chunks = [pairs[i : i + chunk] for i in range(0, len(pairs), chunk)]
            nxt: List[bytes] = []
            for res in pool.map(_hash_pairs_worker, chunks):
                nxt.extend(res)
        else:
            nxt = [p2.p2_node(a, b) for a, b in pairs]
        levels.append(nxt)
        cur = nxt
    return levels, empties


def get_proof_from_levels(levels: List[List[bytes]], depth: int, empties: List[bytes], idx: int) -> List[bytes]:
    proof: List[bytes] = []
    cur_idx = idx
    for lvl in range(depth):
        sib_idx = cur_idx ^ 1
        lvl_nodes = levels[lvl]
        proof.append(lvl_nodes[sib_idx] if sib_idx < len(lvl_nodes) else empties[lvl])
        cur_idx >>= 1
    return proof


_OUTPUT_EMPTIES: List[bytes] = _compute_empty_hashes(OUTPUT_TREE_DEPTH)


def _hash_trace_layer_worker(args: Tuple[int, int, bytes, np.ndarray]) -> Tuple[int, bytes, bytes, bytes]:
    layer_idx, max_abs, qx_bytes, y_q10_vec = args
    pack = struct.pack
    leaf_fn = p2.p2_leaf
    node_fn = p2.p2_node

    input_hash = leaf_fn(pack("<Hi", layer_idx, max_abs) + qx_bytes)
    cur = [leaf_fn(pack("<Hi", r, int(y_q10_vec[r]))) for r in range(len(y_q10_vec))]
    for lvl in range(OUTPUT_TREE_DEPTH):
        if len(cur) % 2 == 1:
            cur.append(_OUTPUT_EMPTIES[lvl])
        cur = [node_fn(cur[i], cur[i + 1]) for i in range(0, len(cur), 2)]
    output_rows_root = cur[0]
    layer_leaf = leaf_fn(pack("<H", layer_idx) + input_hash + output_rows_root)
    return layer_idx, input_hash, output_rows_root, layer_leaf


# ---------------------------------------------------------------------------
# Runtime State (Loads Cached 98,304-row Weights + Tokenizer + ProcessPool)
# ---------------------------------------------------------------------------


class _SparseZeroPoseidonTree:
    """Sparse depth-D binary BN254 Poseidon2 tree padded with 32-byte zero leaves."""

    def __init__(self, entries: Dict[int, bytes], depth: int, empties: List[bytes]) -> None:
        self.depth = depth
        self.empties = empties
        self.levels: List[Dict[int, bytes]] = [dict(entries)]
        for lvl in range(depth):
            prev = self.levels[lvl]
            parents: Dict[int, bytes] = {}
            parent_indices = {idx >> 1 for idx in prev.keys()}
            empty_node = empties[lvl]
            for pidx in parent_indices:
                left = prev.get(pidx << 1, empty_node)
                right = prev.get((pidx << 1) | 1, empty_node)
                parents[pidx] = p2.p2_node(left, right)
            self.levels.append(parents)
        self.root = self.levels[depth].get(0, empties[depth])

    def get_proof(self, idx: int) -> List[bytes]:
        proof: List[bytes] = []
        cur = idx
        for lvl in range(self.depth):
            sib = cur ^ 1
            proof.append(self.levels[lvl].get(sib, self.empties[lvl]))
            cur >>= 1
        return proof


def _mock_weight_row(layer_idx: int, row_idx: int) -> Tuple[np.ndarray, int]:
    seed = int.from_bytes(
        hashlib.sha256(f"starcast-slot3-mock-w-{layer_idx}-{row_idx}".encode("ascii")).digest()[:4],
        "little",
    )
    rng = np.random.default_rng(seed)
    w = rng.integers(-127, 128, size=D_MODEL, dtype=np.int8)
    scale = 1_048_576 + ((layer_idx * 131 + row_idx * 17) % 65536)
    return w, int(scale)


def _mock_stream_tokens(prompt: str, max_new_tokens: int) -> Tuple[List[str], str]:
    base = [
        "Stellar", " Protocol", " 30", " MPP", " payment", " channels", " stream", " AI",
        " tokens", " at", " zero", " gas", " per", " token", " using", " off-chain",
        " Ed25519", " vouchers", " settled", " in", " one", " Soroban", " transaction.",
        " Model", " Slot", " 3", " anchors", " 48", " Qwen3-30B-A3B", " layers",
        " with", " native", " Protocol", " 25", " BN254", " Poseidon2", " fraud",
        " proofs", " for", " exact", " slashing.",
    ]
    if max_new_tokens < len(base):
        return base[:max_new_tokens], "length"
    return list(base), "stop"


class Qwen30BMppRuntime:
    def __init__(self) -> None:
        self.ready = False
        self.mock_mode = False
        self.startup_sec = 0.0
        self.num_layers = NUM_LAYERS
        self.d_model = D_MODEL
        self.gpu_name = "NVIDIA L4"
        self.model_weights_root = ""
        self.qproj_i8: Optional[np.ndarray] = None
        self.qproj_scales: Optional[np.ndarray] = None
        self.weight_levels: List[List[bytes]] = []
        self.weight_empties: List[bytes] = _compute_empty_hashes(WEIGHT_TREE_DEPTH)
        self.trace_empties: List[bytes] = _compute_empty_hashes(TRACE_TREE_DEPTH)
        self.output_empties: List[bytes] = _compute_empty_hashes(OUTPUT_TREE_DEPTH)
        self._mock_weight_entries: Dict[int, bytes] = {}
        self._mock_weight_tree: Optional[_SparseZeroPoseidonTree] = None
        self._mock_weight_cache: Dict[Tuple[int, int], Tuple[np.ndarray, int]] = {}
        self.pool: Optional[ProcessPoolExecutor] = None
        self.tokenizer: Any = None
        self.last_cosine_sim: float = 0.0

    def _ensure_mock_weight_row(self, layer_idx: int, row_idx: int) -> Tuple[np.ndarray, int]:
        key = (layer_idx, row_idx)
        cached = self._mock_weight_cache.get(key)
        if cached is not None:
            return cached
        w, scale = _mock_weight_row(layer_idx, row_idx)
        self._mock_weight_cache[key] = (w, scale)
        flat_idx = layer_idx * D_MODEL + row_idx
        leaf = p2.p2_leaf(struct.pack("<HHHBi", layer_idx, row_idx, D_MODEL, QUANT_INT8, scale) + w.tobytes())
        self._mock_weight_entries[flat_idx] = leaf
        self._mock_weight_tree = _SparseZeroPoseidonTree(
            self._mock_weight_entries, WEIGHT_TREE_DEPTH, self.weight_empties
        )
        self.model_weights_root = self._mock_weight_tree.root.hex()
        return w, scale

    def startup(self) -> None:
        t0 = time.monotonic()
        self.mock_mode = _is_mock_mode()
        if self.mock_mode:
            self.gpu_name = f"CPU Mock ({DISPLAY_MODEL_ID} Slot #{MODEL_SLOT})"
            mock_layers = sorted({0, min(29, NUM_LAYERS - 1), min(37, NUM_LAYERS - 1), NUM_LAYERS - 1})
            for l in mock_layers:
                for r in MOCK_DEFAULT_WEIGHT_ROWS:
                    if r >= D_MODEL:
                        continue
                    w, scale = _mock_weight_row(l, r)
                    self._mock_weight_cache[(l, r)] = (w, scale)
                    leaf = p2.p2_leaf(struct.pack("<HHHBi", l, r, D_MODEL, QUANT_INT8, scale) + w.tobytes())
                    self._mock_weight_entries[l * D_MODEL + r] = leaf
            self._mock_weight_tree = _SparseZeroPoseidonTree(
                self._mock_weight_entries, WEIGHT_TREE_DEPTH, self.weight_empties
            )
            self.model_weights_root = self._mock_weight_tree.root.hex()
            self.last_cosine_sim = 1.0
            self.startup_sec = time.monotonic() - t0
            self.ready = True
            return

        self.pool = ProcessPoolExecutor(max_workers=min(12, os.cpu_count() or 4))

        # Load cached NUM_LAYERS x D_MODEL x D_MODEL INT8 q_proj[:D_MODEL] weights & BN254 Poseidon2 leaves
        w_path = CACHE_DIR / f"{CACHE_PREFIX}_qproj_i8.npy"
        s_path = CACHE_DIR / f"{CACHE_PREFIX}_qproj_scales.npy"
        l_path = CACHE_DIR / f"{CACHE_PREFIX}_p2_leaves.bin"
        if not (w_path.exists() and s_path.exists() and l_path.exists()):
            raise RuntimeError(f"Missing cached {CACHE_PREFIX} Poseidon2 weights in {CACHE_DIR}")

        self.qproj_i8 = np.load(w_path)
        self.qproj_scales = np.load(s_path)
        raw_leaves = l_path.read_bytes()
        expected_n = NUM_LAYERS * D_MODEL
        assert len(raw_leaves) == expected_n * 32, f"Unexpected leaves size: {len(raw_leaves)}"
        leaves = [raw_leaves[i * 32 : (i + 1) * 32] for i in range(expected_n)]
        self.weight_levels, self.weight_empties = build_parallel_merkle_levels(leaves, WEIGHT_TREE_DEPTH, self.pool)
        self.model_weights_root = self.weight_levels[WEIGHT_TREE_DEPTH][0].hex()

        # Load HuggingFace tokenizer from local cache (zero network!)
        from transformers import AutoTokenizer

        hf_cache_key = VLLM_MODEL_ID.replace("/", "--")
        snaps = glob.glob(f"/root/.cache/huggingface/hub/models--{hf_cache_key}/snapshots/*")
        tok_src = snaps[0] if snaps else VLLM_MODEL_ID
        self.tokenizer = AutoTokenizer.from_pretrained(tok_src, local_files_only=bool(snaps))

        # Check GPU name
        try:
            import torch

            if torch.cuda.is_available():
                self.gpu_name = torch.cuda.get_device_name(0)
        except Exception:
            pass

        self.startup_sec = time.monotonic() - t0
        self.ready = True
        print(
            f"[starcast-{CACHE_PREFIX}] READY in {self.startup_sec:.2f}s | slot={MODEL_SLOT} | "
            f"{NUM_LAYERS}L d={D_MODEL} | root={self.model_weights_root} | cap={MAX_NEW_TOKENS_CAP} tok | "
            f"vLLM={VLLM_BASE_URL} | ed25519={_ED25519_BACKEND}",
            flush=True,
        )

    def shutdown(self) -> None:
        if self.pool is not None:
            self.pool.shutdown(wait=False, cancel_futures=True)
            self.pool = None

    def _apply_chat_template(self, messages: List[Dict[str, str]], add_generation_prompt: bool) -> str:
        if DISABLE_THINKING:
            try:
                return self.tokenizer.apply_chat_template(
                    messages,
                    tokenize=False,
                    add_generation_prompt=add_generation_prompt,
                    enable_thinking=False,
                )
            except TypeError:
                pass
        return self.tokenizer.apply_chat_template(
            messages,
            tokenize=False,
            add_generation_prompt=add_generation_prompt,
        )

    async def capture_real_48l_activations(self, messages: List[Dict[str, str]]) -> Tuple[np.ndarray, float]:
        """Send the complete generation context and answer to the live layer worker hook."""
        if self.mock_mode:
            seed = int.from_bytes(
                hashlib.sha256(json.dumps(messages, sort_keys=True).encode("utf-8")).digest()[:4],
                "little",
            )
            rng = np.random.default_rng(seed)
            x_layers = rng.normal(0.0, 0.75, size=(NUM_LAYERS, D_MODEL)).astype(np.float32)
            self.last_cosine_sim = 1.0
            return x_layers, 1.0

        text = self._apply_chat_template(messages, add_generation_prompt=False)
        token_ids = self.tokenizer.encode(text, add_special_tokens=False)
        tmp_path = f"/tmp/bs_acts_{uuid.uuid4().hex[:12]}.npz"
        assert httpx is not None, "httpx package is required for live vLLM mode"
        async with httpx.AsyncClient(timeout=30.0) as client:
            resp = await client.post(
                f"{VLLM_BASE_URL}/collective_rpc",
                json={"method": "bitsoroban_trace_48l", "args": [token_ids, tmp_path]},
            )
            resp.raise_for_status()

        data = np.load(tmp_path)
        x_layers = data["x_layers"].astype(np.float32)
        gpu_q0 = data["gpu_q0_sample"].astype(np.float32)
        try:
            os.remove(tmp_path)
        except OSError:
            pass

        # Compute real cosine similarity between our pure-integer INT8 q_proj and live GPU Marlin qkv_proj!
        max_abs0, qx0 = quantize_activation_int8(x_layers[0])
        assert self.qproj_i8 is not None and self.qproj_scales is not None
        acc0 = self.qproj_i8[0].astype(np.int64) @ qx0.astype(np.int64)
        prod0 = acc0 * np.int64(max_abs0) * self.qproj_scales[0].astype(np.int64)
        y0_fp = ((prod0 + (1 << (SCALE_SHIFT_Q31 - 1))) >> SCALE_SHIFT_Q31).astype(np.float64) / 1024.0
        denom = float(np.linalg.norm(y0_fp) * np.linalg.norm(gpu_q0))
        cos_sim = float(np.dot(y0_fp, gpu_q0) / denom) if denom > 1e-9 else 0.0
        self.last_cosine_sim = cos_sim
        return x_layers, cos_sim

    def build_48l_poseidon2_trace(
        self,
        prompt: str,
        full_text: str,
        x_layers: np.ndarray,
        simulate_fraud: bool = False,
        fraud_layer: int = 29,
        fraud_row: int = 412,
        fraud_delta_q10: int = 500,
    ) -> Dict[str, Any]:
        t_trace = time.monotonic()

        target_layer = max(0, min(NUM_LAYERS - 1, int(fraud_layer)))
        target_row = max(0, min(D_MODEL - 1, int(fraud_row)))

        if self.mock_mode:
            w_row, eff_scale = self._ensure_mock_weight_row(target_layer, target_row)
            assert self._mock_weight_tree is not None
            max_abs_target, qx_target = quantize_activation_int8(x_layers[target_layer])
            computed_y_q10 = int8_linear_single_row_py(w_row, qx_target, max_abs_target, eff_scale)
            claimed_y_q10 = computed_y_q10 + int(fraud_delta_q10) if simulate_fraud else computed_y_q10

            # Build genuine depth-11 sparse output row tree for target_layer
            honest_out_tree = _SparseZeroPoseidonTree(
                {target_row: p2.p2_leaf(struct.pack("<Hi", target_row, computed_y_q10))},
                OUTPUT_TREE_DEPTH,
                self.output_empties,
            )
            worker_out_tree = (
                _SparseZeroPoseidonTree(
                    {target_row: p2.p2_leaf(struct.pack("<Hi", target_row, claimed_y_q10))},
                    OUTPUT_TREE_DEPTH,
                    self.output_empties,
                )
                if simulate_fraud
                else honest_out_tree
            )
            input_hash_target = p2.p2_leaf(struct.pack("<Hi", target_layer, max_abs_target) + qx_target.tobytes())
            honest_layer_leaves: List[bytes] = []
            for l in range(NUM_LAYERS):
                if l == target_layer:
                    honest_layer_leaves.append(
                        p2.p2_leaf(struct.pack("<H", l) + input_hash_target + honest_out_tree.root)
                    )
                else:
                    l_seed = hashlib.sha256(
                        f"starcast-mock-layer-{l}-{prompt}".encode("utf-8")
                    ).digest()
                    honest_layer_leaves.append(p2.p2_leaf(struct.pack("<H", l) + l_seed))

            honest_trace_tree = _SparseZeroPoseidonTree(
                {i: h for i, h in enumerate(honest_layer_leaves)},
                TRACE_TREE_DEPTH,
                self.trace_empties,
            )
            honest_trace_root = honest_trace_tree.root

            worker_layer_leaves = list(honest_layer_leaves)
            if simulate_fraud:
                worker_leaf_target = p2.p2_leaf(
                    struct.pack("<H", target_layer) + input_hash_target + worker_out_tree.root
                )
                worker_layer_leaves[target_layer] = worker_leaf_target
                for downstream_l in range(target_layer + 1, NUM_LAYERS):
                    worker_layer_leaves[downstream_l] = p2.p2_node(
                        worker_layer_leaves[downstream_l],
                        worker_leaf_target,
                    )
                worker_trace_tree = _SparseZeroPoseidonTree(
                    {i: h for i, h in enumerate(worker_layer_leaves)},
                    TRACE_TREE_DEPTH,
                    self.trace_empties,
                )
            else:
                worker_trace_tree = honest_trace_tree

            worker_trace_root = worker_trace_tree.root
            weight_proof = self._mock_weight_tree.get_proof(target_layer * D_MODEL + target_row)
            trace_layer_proof = worker_trace_tree.get_proof(target_layer)
            output_row_proof = worker_out_tree.get_proof(target_row)
            worker_out_root_target = worker_out_tree.root

            prompt_hash = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
            response_hash = hashlib.sha256(full_text.encode("utf-8")).hexdigest()
            trace_ms = max(1, int((time.monotonic() - t_trace) * 1000))
            fraud_proof = {
                "layer_idx": target_layer,
                "row_idx": target_row,
                "input_max_abs_q10": max_abs_target,
                "input_qx_hex": qx_target.tobytes().hex(),
                "weight_row_hex": w_row.tobytes().hex(),
                "eff_scale": eff_scale,
                "claimed_y_q10": claimed_y_q10,
                "computed_y_q10": computed_y_q10,
                "weight_proof": [h.hex() for h in weight_proof],
                "trace_layer_proof": [h.hex() for h in trace_layer_proof],
                "output_row_proof": [h.hex() for h in output_row_proof],
                "output_rows_root": worker_out_root_target.hex(),
            }
            return {
                "model_slot": MODEL_SLOT,
                "model_id": DISPLAY_MODEL_ID,
                "num_layers": NUM_LAYERS,
                "d_model": D_MODEL,
                "quant_scheme": QUANT_INT8,
                "hash_scheme": "protocol25_poseidon2_bn254",
                "weights_root": self.model_weights_root,
                "model_weights_root": self.model_weights_root,
                "prompt_hash": prompt_hash,
                "response_hash": response_hash,
                "trace_root": worker_trace_root.hex(),
                "worker_trace_root": worker_trace_root.hex(),
                "honest_trace_root": honest_trace_root.hex(),
                "layer_hashes": [h.hex() for h in worker_layer_leaves],
                "worker_layer_hashes": [h.hex() for h in worker_layer_leaves],
                "honest_layer_hashes": [h.hex() for h in honest_layer_leaves],
                "tampered": simulate_fraud,
                "tampered_layer": target_layer,
                "tampered_row": target_row,
                "layer_idx": target_layer,
                "row_idx": target_row,
                "x_int8_hex": fraud_proof["input_qx_hex"],
                "w_int8_hex": fraud_proof["weight_row_hex"],
                "x_scale_q16": fraud_proof["input_max_abs_q10"],
                "w_scale_q16": fraud_proof["eff_scale"],
                "input_max_abs_q10": fraud_proof["input_max_abs_q10"],
                "input_qx_hex": fraud_proof["input_qx_hex"],
                "weight_row_hex": fraud_proof["weight_row_hex"],
                "eff_scale": fraud_proof["eff_scale"],
                "claimed_y_q10": claimed_y_q10,
                "computed_y_q10": computed_y_q10,
                "weight_proof": fraud_proof["weight_proof"],
                "layer_proof": fraud_proof["trace_layer_proof"],
                "trace_layer_proof": fraud_proof["trace_layer_proof"],
                "output_proof": fraud_proof["output_row_proof"],
                "output_row_proof": fraud_proof["output_row_proof"],
                "output_rows_root": fraud_proof["output_rows_root"],
                "fraud_proof": fraud_proof,
                "trace_ms": trace_ms,
            }

        assert self.qproj_i8 is not None and self.qproj_scales is not None and self.pool is not None

        max_abs_list: List[int] = []
        qx_list: List[np.ndarray] = []
        y_honest_all: List[np.ndarray] = []

        for l in range(NUM_LAYERS):
            max_abs, qx = quantize_activation_int8(x_layers[l])
            max_abs_list.append(max_abs)
            qx_list.append(qx)
            acc = self.qproj_i8[l].astype(np.int64) @ qx.astype(np.int64)
            prod = acc * np.int64(max_abs) * self.qproj_scales[l].astype(np.int64)
            y_q10 = ((prod + (1 << (SCALE_SHIFT_Q31 - 1))) >> SCALE_SHIFT_Q31).astype(np.int32)
            y_honest_all.append(y_q10)

        # Hash all 48 honest layers in parallel via 12-core gmpy2 Poseidon2
        tasks = [(l, max_abs_list[l], qx_list[l].tobytes(), y_honest_all[l]) for l in range(NUM_LAYERS)]
        honest_layer_leaves = [b""] * NUM_LAYERS
        honest_out_roots = [b""] * NUM_LAYERS
        for l, _in_h, out_r, l_leaf in self.pool.map(_hash_trace_layer_worker, tasks):
            honest_out_roots[l] = out_r
            honest_layer_leaves[l] = l_leaf

        honest_levels, _ = build_parallel_merkle_levels(honest_layer_leaves, TRACE_TREE_DEPTH, self.pool)
        honest_trace_root = honest_levels[TRACE_TREE_DEPTH][0]

        # Build worker trace (identical if honest; tampered at target_layer, target_row if bait-and-switch!)
        worker_layer_leaves = list(honest_layer_leaves)
        worker_y_target = y_honest_all[target_layer].copy()
        computed_y_q10 = int(worker_y_target[target_row])
        claimed_y_q10 = computed_y_q10 + int(fraud_delta_q10) if simulate_fraud else computed_y_q10

        if simulate_fraud:
            worker_y_target[target_row] = np.int32(claimed_y_q10)
            _, _, worker_out_root_target, worker_leaf_target = _hash_trace_layer_worker(
                (target_layer, max_abs_list[target_layer], qx_list[target_layer].tobytes(), worker_y_target)
            )
            worker_layer_leaves[target_layer] = worker_leaf_target
            # Cascade divergence downstream to layers (target_layer+1 .. NUM_LAYERS-1) so binary search
            # uniquely converges on `target_layer` (the first disagreeing layer in a causal stack).
            for downstream_l in range(target_layer + 1, NUM_LAYERS):
                worker_layer_leaves[downstream_l] = p2.p2_node(
                    worker_layer_leaves[downstream_l],
                    worker_leaf_target,
                )
            worker_levels, _ = build_parallel_merkle_levels(worker_layer_leaves, TRACE_TREE_DEPTH, self.pool)
            worker_trace_root = worker_levels[TRACE_TREE_DEPTH][0]
        else:
            worker_out_root_target = honest_out_roots[target_layer]
            worker_levels = honest_levels
            worker_trace_root = honest_trace_root

        # Build single-row dispute Merkle proofs for (target_layer, target_row)
        flat_weight_idx = target_layer * D_MODEL + target_row
        weight_proof = get_proof_from_levels(self.weight_levels, WEIGHT_TREE_DEPTH, self.weight_empties, flat_weight_idx)
        trace_layer_proof = get_proof_from_levels(worker_levels, TRACE_TREE_DEPTH, self.trace_empties, target_layer)

        # Output row Merkle proof inside target_layer (depth = OUTPUT_TREE_DEPTH)
        out_leaves = [
            p2.p2_leaf(struct.pack("<Hi", r, int(worker_y_target[r])))
            for r in range(D_MODEL)
        ]
        out_levels = [list(out_leaves)]
        cur = list(out_leaves)
        for lvl in range(OUTPUT_TREE_DEPTH):
            if len(cur) % 2 == 1:
                cur.append(self.output_empties[lvl])
            cur = [p2.p2_node(cur[i], cur[i + 1]) for i in range(0, len(cur), 2)]
            out_levels.append(cur)
        output_row_proof = get_proof_from_levels(out_levels, OUTPUT_TREE_DEPTH, self.output_empties, target_row)
        assert out_levels[OUTPUT_TREE_DEPTH][0] == worker_out_root_target

        # Exact integer parity check
        w_row = self.qproj_i8[target_layer, target_row]
        eff_scale = int(self.qproj_scales[target_layer, target_row])
        check_y = int8_linear_single_row_py(w_row, qx_list[target_layer], max_abs_list[target_layer], eff_scale)
        assert check_y == computed_y_q10

        prompt_hash = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
        response_hash = hashlib.sha256(full_text.encode("utf-8")).hexdigest()
        trace_ms = int((time.monotonic() - t_trace) * 1000)

        fraud_proof = {
            "layer_idx": target_layer,
            "row_idx": target_row,
            "input_max_abs_q10": max_abs_list[target_layer],
            "input_qx_hex": qx_list[target_layer].tobytes().hex(),
            "weight_row_hex": w_row.tobytes().hex(),
            "eff_scale": eff_scale,
            "claimed_y_q10": claimed_y_q10,
            "computed_y_q10": computed_y_q10,
            "weight_proof": [h.hex() for h in weight_proof],
            "trace_layer_proof": [h.hex() for h in trace_layer_proof],
            "output_row_proof": [h.hex() for h in output_row_proof],
            "output_rows_root": worker_out_root_target.hex(),
        }

        return {
            "model_slot": MODEL_SLOT,
            "model_id": DISPLAY_MODEL_ID,
            "num_layers": NUM_LAYERS,
            "d_model": D_MODEL,
            "quant_scheme": QUANT_INT8,
            "hash_scheme": "protocol25_poseidon2_bn254",
            "weights_root": self.model_weights_root,
            "model_weights_root": self.model_weights_root,
            "prompt_hash": prompt_hash,
            "response_hash": response_hash,
            "trace_root": worker_trace_root.hex(),
            "worker_trace_root": worker_trace_root.hex(),
            "honest_trace_root": honest_trace_root.hex(),
            "layer_hashes": [h.hex() for h in worker_layer_leaves],
            "worker_layer_hashes": [h.hex() for h in worker_layer_leaves],
            "honest_layer_hashes": [h.hex() for h in honest_layer_leaves],
            "tampered": simulate_fraud,
            "tampered_layer": target_layer,
            "tampered_row": target_row,
            "layer_idx": target_layer,
            "row_idx": target_row,
            "x_int8_hex": fraud_proof["input_qx_hex"],
            "w_int8_hex": fraud_proof["weight_row_hex"],
            "x_scale_q16": fraud_proof["input_max_abs_q10"],
            "w_scale_q16": fraud_proof["eff_scale"],
            "input_max_abs_q10": fraud_proof["input_max_abs_q10"],
            "input_qx_hex": fraud_proof["input_qx_hex"],
            "weight_row_hex": fraud_proof["weight_row_hex"],
            "eff_scale": fraud_proof["eff_scale"],
            "claimed_y_q10": claimed_y_q10,
            "computed_y_q10": computed_y_q10,
            "weight_proof": fraud_proof["weight_proof"],
            "layer_proof": fraud_proof["trace_layer_proof"],
            "trace_layer_proof": fraud_proof["trace_layer_proof"],
            "output_proof": fraud_proof["output_row_proof"],
            "output_row_proof": fraud_proof["output_row_proof"],
            "output_rows_root": fraud_proof["output_rows_root"],
            "fraud_proof": fraud_proof,
            "trace_ms": trace_ms,
        }


runtime = Qwen30BMppRuntime()


# ---------------------------------------------------------------------------
# Stream State & Voucher Registry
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
    voucher_event: asyncio.Event = field(default_factory=asyncio.Event)
    pending_voucher_acks: List[Dict[str, Any]] = field(default_factory=list)
    latest_voucher: Optional[Dict[str, Any]] = None
    receipt: Optional[Dict[str, Any]] = None
    dispute_bundle: Optional[Dict[str, Any]] = None


# Single uvicorn worker. All mutations run on its event loop without an intervening
# await. Keep earlier turns addressable even after other channels have streamed.
# Keyed by (channel_id, client key) so a stranger reusing a sequential channel ID
# with their own key can never lock out the key that funded it.
MPP_CHANNELS: Dict[Tuple[int, str], MppChannelSession] = {}
MPP_STREAMS: Dict[str, MppStreamState] = {}


def _get_stream(stream_id: str) -> MppStreamState:
    state = MPP_STREAMS.get(stream_id)
    if state is None:
        raise HTTPException(status_code=404, detail="Unknown stream_id")
    return state


def _format_sse(event: str, data: Dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n"


def _provider_address() -> str:
    return os.environ.get("MPP_PROVIDER_ADDRESS", DEFAULT_PROVIDER_ADDRESS).strip() or DEFAULT_PROVIDER_ADDRESS


def _channel_contract_id() -> str:
    return os.environ.get("MPP_CHANNEL_CONTRACT_ID", DEFAULT_MPP_CHANNEL_ID).strip() or DEFAULT_MPP_CHANNEL_ID


def _opml_judge_id() -> str:
    return os.environ.get("OPML_JUDGE_V2_ID", DEFAULT_OPML_JUDGE_V2_ID).strip() or DEFAULT_OPML_JUDGE_V2_ID


def _price_per_token_stroops() -> int:
    return max(1, int(os.environ.get("MPP_PRICE_PER_TOKEN_STROOPS", "1000") or "1000"))


def _voucher_cadence_tokens() -> int:
    return max(1, int(os.environ.get("MPP_VOUCHER_CADENCE_TOKENS", "8") or "8"))


# ---------------------------------------------------------------------------
# FastAPI App
# ---------------------------------------------------------------------------


@asynccontextmanager
async def lifespan(_app: FastAPI):
    runtime.startup()
    try:
        yield
    finally:
        runtime.shutdown()


app = FastAPI(title="Starcast Qwen3-30B-A3B vLLM MPP Streaming Provider", lifespan=lifespan)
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
    prompt: Optional[str] = Field(default=None, max_length=12000)
    messages: Optional[List[Dict[str, str]]] = None
    channel_id: Optional[int] = Field(default=None, ge=0, lt=2**64)
    client_ed25519_pk_hex: Optional[str] = None
    deposit_stroops: Optional[int] = Field(default=None, ge=0, lt=2**127)
    expected_prior_channel_tokens: Optional[int] = Field(default=None, ge=0, lt=2**64)
    price_per_token_stroops: Optional[int] = Field(default=None, ge=1)
    max_new_tokens: int = Field(default=512, ge=1, le=MAX_NEW_TOKENS_CAP)
    simulate_fraud: bool = False
    fraud_layer: int = Field(default=29, ge=0, le=NUM_LAYERS - 1)
    fraud_row: int = Field(default=412, ge=0, le=D_MODEL - 1)
    fraud_delta_q10: int = 500
    voucher_cadence_tokens: int = Field(default=8, ge=1, le=128)
    strict_vouchers: bool = False
    system_prompt: Optional[str] = Field(default=None, max_length=12000)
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


class MppDisputeBundleRequest(BaseModel):
    stream_id: str = Field(..., min_length=1, max_length=128)


def _build_402_response(price_stroops: int, cadence_tokens: int, max_new_tokens: int, error_code: str = "payment_required") -> JSONResponse:
    suggested_deposit = max(price_stroops * max_new_tokens, price_stroops * 512)
    return JSONResponse(
        status_code=402,
        headers={
            "WWW-Authenticate": (
                f'MPP method="stellar-channel", model_slot="{MODEL_SLOT}", '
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
                "model_slot": MODEL_SLOT,
                "model_id": DISPLAY_MODEL_ID,
                "weights_root": runtime.model_weights_root,
                "price_per_token_stroops": price_stroops,
                "voucher_cadence_tokens": cadence_tokens,
                "suggested_deposit_stroops": suggested_deposit,
            },
        },
    )


@app.get("/api/opml/health")
def opml_health() -> Dict[str, Any]:
    return {
        "status": "ok" if runtime.ready else "loading",
        "ready": runtime.ready,
        "model_id": DISPLAY_MODEL_ID,
        "model_slot": MODEL_SLOT,
        "quant_scheme": QUANT_INT8,
        "hash_scheme": "protocol25_poseidon2_bn254",
        "device": f"cuda ({runtime.gpu_name} · {GPU_ENGINE_LABEL})",
        "num_layers": NUM_LAYERS,
        "d_model": D_MODEL,
        "model_weights_root": runtime.model_weights_root,
        "startup_sec": round(runtime.startup_sec, 1),
        "last_cosine_sim": round(runtime.last_cosine_sim, 5),
    }


@app.get("/api/mpp/info")
def mpp_info() -> Dict[str, Any]:
    return {
        "protocol": MPP_PROTOCOL_NAME,
        "protocol_version": MPP_PROTOCOL_VERSION,
        "privacy_tier": MPP_PRIVACY_TIER,
        "privacy_note": MPP_PRIVACY_NOTE,
        "provider_address": _provider_address(),
        "channel_contract_id": _channel_contract_id(),
        "opml_judge_id": _opml_judge_id(),
        "model_slot": MODEL_SLOT,
        "model_id": DISPLAY_MODEL_ID,
        "num_layers": NUM_LAYERS,
        "d_model": D_MODEL,
        "quant_scheme": QUANT_INT8,
        "weights_root": runtime.model_weights_root,
        "price_per_token_stroops": _price_per_token_stroops(),
        "voucher_cadence_tokens": _voucher_cadence_tokens(),
        "max_new_tokens_cap": MAX_NEW_TOKENS_CAP,
        "gpu_name": runtime.gpu_name if runtime.mock_mode else f"{runtime.gpu_name} · {GPU_ENGINE_LABEL}",
        "device": "cpu" if runtime.mock_mode else "cuda",
        "ready": runtime.ready,
        "mock_mode": runtime.mock_mode,
        "ed25519_backend": _ED25519_BACKEND,
    }


class MppTopUpRequest(BaseModel):
    channel_id: int = Field(..., ge=0, lt=2**64)
    new_deposit_stroops: int = Field(..., gt=0, lt=2**127)
    client_ed25519_pk_hex: Optional[str] = None


MPP_STATUS_DOMAIN_TAG = b"BTSR_MPP_STATUS1"
MPP_STATUS_MAX_SKEW_SEC = 3600


def _channels_with_id(channel_id: int) -> List[MppChannelSession]:
    return [c for (cid, _pk), c in MPP_CHANNELS.items() if cid == channel_id]


@app.get("/api/mpp/channel/{channel_id}")
async def mpp_channel_status(channel_id: int, request: Request) -> Dict[str, Any]:
    """Channel accounting, readable only by the key that signs its vouchers.

    Channel IDs are sequential and a live `stream_id` is enough to stop a stream, so
    unsigned callers only learn whether the channel is known.
    """
    pk_hex = request.headers.get("x-mpp-client-pk")
    if not pk_hex:
        return {
            "ok": True,
            "exists": bool(_channels_with_id(channel_id)),
            "channel_id": channel_id,
            "redacted": True,
            "latest_voucher": None,
        }
    pk = _parse_fixed_hex(pk_hex, 32, "x-mpp-client-pk")
    sig = _parse_fixed_hex(request.headers.get("x-mpp-signature") or "", 64, "x-mpp-signature")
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
        pk = _parse_fixed_hex(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")
        channel = MPP_CHANNELS.get((req.channel_id, pk.hex()))
    else:
        matches = _channels_with_id(req.channel_id)
        if len(matches) > 1:
            raise HTTPException(400, "client_ed25519_pk_hex is required for this channel_id")
        channel = matches[0] if matches else None
    if channel is None:
        raise HTTPException(status_code=404, detail="Unknown channel_id")
    # Testnet demo: synchronize an absolute deposit after the buyer's top_up tx.
    # As with /stream this is client-reported, not independent proof of funding.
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
    # Cancel upstream generation but keep SSE alive through the partial receipt.
    state = _get_stream(stream_id)
    if state.channel.active_stream_id == stream_id:
        state.stop_requested = True
        state.voucher_event.set()
    return {"ok": True, "stream_id": stream_id}


def _messages(req: MppStreamRequest) -> List[Dict[str, str]]:
    messages = list(req.messages or [])
    if not messages:
        if not req.prompt or not req.prompt.strip():
            raise HTTPException(422, "Supply a prompt or non-empty messages")
        messages = [{"role": "user", "content": req.prompt}]
    if req.system_prompt:
        messages.insert(0, {"role": "system", "content": req.system_prompt})
    for msg in messages:
        if set(msg) != {"role", "content"} or msg["role"] not in ("system", "user", "assistant"):
            raise HTTPException(422, "Expected role (system, user or assistant) and content")
        if not msg["content"].strip() or len(msg["content"]) > 24000:
            raise HTTPException(422, "Message content must be nonblank and at most 24000 characters")
    return messages


def _fit_context(messages: List[Dict[str, str]], max_tokens: int) -> List[Dict[str, str]]:
    if runtime.mock_mode or runtime.tokenizer is None:
        return messages
    # Char limits alone can't bound multilingual/token-dense input. Preserve
    # system instructions and the newest message, then fit the longest suffix.
    def fits(context: List[Dict[str, str]]) -> bool:
        if sum(len(m["content"]) for m in context) > 24000:
            return False
        text = runtime._apply_chat_template(context, add_generation_prompt=True)
        return len(runtime.tokenizer.encode(text, add_special_tokens=False)) + max_tokens <= 8192

    if fits(messages):
        return messages
    lo, hi = 1, len(messages) - 1
    while lo <= hi:
        mid = (lo + hi) // 2
        context = [m for m in messages[:mid] if m["role"] == "system"] + messages[mid:]
        if fits(context):
            hi = mid - 1
        else:
            lo = mid + 1
    if lo >= len(messages):
        raise HTTPException(422, "Shorten the current message or system instructions to fit the context window")
    return [m for m in messages[:lo] if m["role"] == "system"] + messages[lo:]


@app.post("/api/mpp/stream")
async def mpp_stream(req: MppStreamRequest):
    if not runtime.ready:
        raise HTTPException(503, "Qwen3-30B-A3B MPP server is still starting")

    messages = _messages(req)
    price = req.price_per_token_stroops or _price_per_token_stroops()
    cadence = req.voucher_cadence_tokens
    if req.channel_id is None or not (req.client_ed25519_pk_hex or "").strip():
        return _build_402_response(price, cadence, req.max_new_tokens)

    pk = _parse_fixed_hex(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")
    if req.simulate_fraud and req.fraud_delta_q10 == 0:
        raise HTTPException(400, "fraud_delta_q10 must be non-zero when simulate_fraud=True")

    channel = MPP_CHANNELS.get((req.channel_id, pk.hex()))
    if channel is None:
        if price < _price_per_token_stroops():
            raise HTTPException(400, f"price_per_token_stroops is below this provider's price ({_price_per_token_stroops()})")
        deposit = price * req.max_new_tokens if req.deposit_stroops is None else req.deposit_stroops
        channel = MppChannelSession(req.channel_id, pk.hex(), pk, deposit, price)
        if req.prior_voucher is not None:
            pv = req.prior_voucher
            pv_trace = _parse_fixed_hex(pv.trace_root_hex, 32, "prior_voucher.trace_root_hex")
            pv_resp = _parse_fixed_hex(pv.response_hash_hex, 32, "prior_voucher.response_hash_hex")
            pv_sig = _parse_fixed_hex(pv.client_sig_hex, 64, "prior_voucher.client_sig_hex")
            if pv_trace == b"\x00" * 32 or pv_resp == b"\x00" * 32:
                raise HTTPException(400, "prior_voucher must be a final settlement voucher with non-zero trace and response hashes")
            if pv.cumulative_amount_stroops != pv.cumulative_tokens * price:
                raise HTTPException(400, "prior_voucher cumulative_amount_stroops does not match cumulative_tokens * price")
            if pv.cumulative_amount_stroops > channel.deposit_stroops:
                raise HTTPException(400, "prior_voucher cumulative_amount_stroops exceeds channel deposit")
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

    if (req.expected_prior_channel_tokens is not None
            and req.expected_prior_channel_tokens != channel.cumulative_tokens_delivered):
        raise HTTPException(409, "Channel total changed. Check the last receipt before continuing.")
    if channel.remaining_stroops < price:
        return _build_402_response(price, cadence, req.max_new_tokens, "insufficient_deposit")
    effective_max_tokens = min(req.max_new_tokens, channel.remaining_stroops // price, MAX_NEW_TOKENS_CAP)
    messages = _fit_context(messages, effective_max_tokens)
    # Preserve the legacy prompt digest. Chat commitments cover the context actually served.
    prompt = json.dumps(messages, sort_keys=True, separators=(",", ":")) if req.messages else req.prompt or ""
    stream_id = uuid.uuid4().hex[:16]
    prior = channel.cumulative_tokens_delivered
    channel.turn_count += 1
    channel.stream_ids.append(stream_id)
    channel.active_stream_id = stream_id
    MPP_CHANNELS[(req.channel_id, pk.hex())] = channel
    state = MppStreamState(channel, req.channel_id, channel.turn_count, prior)
    MPP_STREAMS[stream_id] = state
    turn = {
        "stream_id": stream_id,
        "channel_id": channel.channel_id,
        "turn_index": state.turn_index,
        "prior_channel_tokens": prior,
        "model_slot": MODEL_SLOT,
        "model_id": DISPLAY_MODEL_ID,
        "weights_root": runtime.model_weights_root,
    }

    def drain_acks() -> List[str]:
        frames = [_format_sse("voucher_ack", a) for a in state.pending_voucher_acks]
        state.pending_voucher_acks.clear()
        return frames

    async def wait_for_voucher(required_tokens: int) -> None:
        while channel.last_voucher_tokens < required_tokens and not state.stop_requested:
            state.voucher_event.clear()
            await state.voucher_event.wait()

    async def event_generator():
        t0 = time.monotonic()
        chunks: List[str] = []
        seq = 0
        yield _format_sse(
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
                "simulate_fraud": req.simulate_fraud,
            },
        )

        try:
            upstream_finish_reason: Optional[str] = None

            async def iter_tokens():
                nonlocal upstream_finish_reason
                emitted = 0
                if runtime.mock_mode:
                    delay_ms = max(0, int(os.environ.get("MPP_MOCK_TOKEN_DELAY_MS", "2") or "2"))
                    mock_tokens, mock_finish = _mock_stream_tokens(prompt, effective_max_tokens)
                    for mock_tok in mock_tokens:
                        if state.stop_requested or emitted >= effective_max_tokens:
                            break
                        if delay_ms > 0:
                            await asyncio.sleep(delay_ms / 1000.0)
                        emitted += 1
                        yield mock_tok
                    upstream_finish_reason = "stop" if state.stop_requested else mock_finish
                    return

                assert httpx is not None, "httpx package is required for live vLLM mode"
                vllm_payload: Dict[str, Any] = {
                    "model": VLLM_MODEL_ID,
                    "messages": messages,
                    "max_tokens": effective_max_tokens,
                    "temperature": 0.7,
                    "top_p": 0.85,
                    "stream": True,
                }
                if DISABLE_THINKING:
                    vllm_payload["chat_template_kwargs"] = {"enable_thinking": False}
                async with httpx.AsyncClient(timeout=httpx.Timeout(180.0, connect=10.0)) as client:
                    async with client.stream(
                        "POST",
                        f"{VLLM_BASE_URL}/v1/chat/completions",
                        json=vllm_payload,
                    ) as vresp:
                        vresp.raise_for_status()
                        async for raw_line in vresp.aiter_lines():
                            if state.stop_requested:
                                break
                            if not raw_line or not raw_line.startswith("data:"):
                                continue
                            data_str = raw_line[5:].strip()
                            if data_str == "[DONE]":
                                break
                            try:
                                chunk_obj = json.loads(data_str)
                            except json.JSONDecodeError:
                                continue
                            choices = chunk_obj.get("choices") or []
                            if not choices:
                                continue
                            fr = choices[0].get("finish_reason")
                            if fr:
                                upstream_finish_reason = str(fr)
                            delta = choices[0].get("delta") or {}
                            tok = delta.get("content")
                            if tok:
                                if emitted >= effective_max_tokens:
                                    upstream_finish_reason = "length"
                                    break
                                emitted += 1
                                yield tok

            async for tok in iter_tokens():
                seq += 1
                chunks.append(tok)
                state.tokens_streamed = seq
                total = prior + seq
                channel.cumulative_tokens_delivered = total
                needs_voucher = seq % cadence == 0
                elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))

                yield _format_sse(
                    "token",
                    {
                        "stream_id": stream_id,
                        "seq": seq,
                        "token_text": tok,
                        "turn_tokens": seq,
                        "cumulative_tokens": total,
                        "cumulative_amount_stroops": total * price,
                        "elapsed_ms": elapsed_ms,
                        "in_think": False,
                        "needs_voucher": needs_voucher,
                    },
                )

                if req.strict_vouchers and needs_voucher:
                    try:
                        await asyncio.wait_for(wait_for_voucher(total), timeout=_voucher_wait_timeout_sec())
                    except asyncio.TimeoutError:
                        yield _format_sse("error", {
                            "stream_id": stream_id, "error": "voucher_timeout",
                            "detail": f"Timed out waiting for Ed25519 voucher covering {total} tokens",
                            "cumulative_tokens": total,
                        })
                        return
                for frame in drain_acks():
                    yield frame
                if state.stop_requested:
                    break

            stream_elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))
            full_text = "".join(chunks).strip()
            tok_per_sec = round(seq / (stream_elapsed_ms / 1000.0), 2) if seq > 0 else 0.0

            # Capture real 48-layer GPU activations (~35ms) + build BN254 Poseidon2 trace (~1.2s)
            x_layers, cos_sim = await runtime.capture_real_48l_activations(
                messages + [{"role": "assistant", "content": full_text}]
            )
            bundle = await asyncio.to_thread(
                runtime.build_48l_poseidon2_trace,
                prompt,
                full_text,
                x_layers,
                req.simulate_fraud,
                req.fraud_layer,
                req.fraud_row,
                req.fraud_delta_q10,
            )

            for frame in drain_acks():
                yield frame

            total = prior + seq
            finish_reason = (
                "stop"
                if state.stop_requested
                else (upstream_finish_reason or ("length" if seq >= effective_max_tokens else "stop"))
            )
            accounting = {
                **turn,
                "turn_tokens": seq,
                "turn_amount_stroops": seq * price,
                "tokens_streamed": total,
                "channel_cumulative_tokens": total,
                "channel_cumulative_amount_stroops": total * price,
                "cumulative_amount_stroops": total * price,
                "stopped": state.stop_requested,
                "finish_reason": finish_reason,
                "latest_voucher": state.latest_voucher,
            }
            receipt_payload = {
                **accounting,
                "prompt_hash": bundle["prompt_hash"],
                "response_hash": bundle["response_hash"],
                "trace_root": bundle["trace_root"],
                "layer_hashes": bundle["layer_hashes"],
                "elapsed_ms": stream_elapsed_ms,
                "trace_ms": bundle["trace_ms"],
                "tok_per_sec": tok_per_sec,
                "qproj_cosine_sim": round(cos_sim, 5),
                "bait_and_switch_tampered": req.simulate_fraud,
                "tampered_layer": bundle["tampered_layer"],
                "tampered_row": bundle["tampered_row"],
                "fraud_delta_q10": req.fraud_delta_q10 if req.simulate_fraud else 0,
                "full_text": full_text,
                "think_text": "",
                "answer_text": full_text,
            }
            state.receipt = receipt_payload
            state.dispute_bundle = {**bundle, **accounting, "qproj_cosine_sim": round(cos_sim, 5)}
            yield _format_sse("receipt", receipt_payload)

        except Exception as exc:
            yield _format_sse("error", {"stream_id": stream_id, "error": "stream_failed", "detail": str(exc)})

    class TurnResponse(StreamingResponse):
        async def __call__(self, scope, receive, send):
            # Release even when ASGI disconnects while sending a yielded frame.
            try:
                await super().__call__(scope, receive, send)
            finally:
                channel.active_stream_id = None

    return TurnResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
    )


@app.post("/api/mpp/voucher")
async def mpp_voucher(req: MppVoucherRequest) -> Dict[str, Any]:
    state = _get_stream(req.stream_id)
    channel = state.channel
    if req.channel_id != state.channel_id:
        raise HTTPException(status_code=400, detail=f"channel_id mismatch: expected {state.channel_id}, got {req.channel_id}")

    trace_root_bytes = _parse_fixed_hex(req.trace_root_hex, 32, "trace_root_hex")
    response_hash_bytes = _parse_fixed_hex(req.response_hash_hex, 32, "response_hash_hex")
    sig_bytes = _parse_fixed_hex(req.client_sig_hex, 64, "client_sig_hex")

    if req.cumulative_tokens > channel.cumulative_tokens_delivered:
        raise HTTPException(400, "Voucher exceeds delivered tokens")
    if req.cumulative_amount_stroops > channel.deposit_stroops:
        raise HTTPException(status_code=400, detail="cumulative_amount_stroops exceeds channel deposit")
    max_by_tokens = req.cumulative_tokens * channel.price_per_token_stroops
    if req.cumulative_amount_stroops > max_by_tokens:
        raise HTTPException(status_code=400, detail="cumulative_amount_stroops exceeds cumulative_tokens * price")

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
    if req.cumulative_tokens < channel.last_voucher_tokens or req.cumulative_amount_stroops < channel.last_voucher_amount:
        raise HTTPException(400, "Cumulative tokens/amount must be non-decreasing")
    channel.last_voucher_seq = req.voucher_seq
    channel.last_voucher_tokens = req.cumulative_tokens
    channel.last_voucher_amount = req.cumulative_amount_stroops
    channel.latest_voucher = state.latest_voucher = voucher_record
    if state.dispute_bundle is not None:
        state.dispute_bundle["latest_voucher"] = voucher_record
    if state.receipt is not None:
        state.receipt["latest_voucher"] = voucher_record
    if channel.active_stream_id == req.stream_id:
        state.pending_voucher_acks.append(ack_payload)
        state.voucher_event.set()

    return {"ok": True, **ack_payload}


@app.get("/api/mpp/dispute-bundle/{stream_id}")
async def get_dispute_bundle(stream_id: str) -> Dict[str, Any]:
    state = _get_stream(stream_id)
    if state.dispute_bundle is None:
        raise HTTPException(status_code=409, detail="Dispute bundle not ready yet")
    return state.dispute_bundle


@app.post("/api/mpp/dispute-bundle")
async def post_dispute_bundle(req: MppDisputeBundleRequest) -> Dict[str, Any]:
    return await get_dispute_bundle(req.stream_id)
