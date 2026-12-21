#!/usr/bin/env python3
"""Starcast Tier A MPP streaming gateway (vLLM, multi-model slots).

Architecture:
  - Serving engine : vLLM 0.35+ on NVIDIA L4 with built-in OpML model-slot presets
                     (Slot #3 Qwen3-30B-A3B MoE, Slot #4 Qwen3-14B dense,
                     Slot #5 GLM-4.7-Flash MLA-MoE), configurable via `MPP_*` env vars.
  - Verifiability  : Stellar Protocol 25 native BN254 `Poseidon2` (`opml-judge` v2),
                     caching and proving INT8 `q_proj[:d_model]` rows across every layer
                     (e.g. Slot #3 48 layers, d_model=2048, 98,304 rows, depth-17 tree,
                     canonical root `1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87`).
  - Payments       : Stellar Protocol 30 ("Bell") MPP one-way payment channels (`HTTP 402`,
                     live SSE token streaming, off-chain Ed25519 cumulative vouchers
                     verified at 0 gas/token, bait-and-switch dispute bundles).
  - Local CPU test : Set `MPP_MOCK_MODE=1` to run deterministic mock streaming for the
                     selected slot with genuine BN254 Poseidon2 proofs and real Ed25519 checks.
"""

from __future__ import annotations

import asyncio
import glob
import hashlib
import json
import math
import os
import pathlib
import struct
import sys
import threading
import time
import uuid
from concurrent.futures import ProcessPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple, Union

try:
    import httpx
except ImportError:
    httpx = None  # type: ignore[assignment]
import numpy as np
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, field_validator

import poseidon2_bn254 as p2
from mpp_wire import (
    BoundedRegistry,
    CHANNEL_TIER_OPML_VERIFIED,
    DEFAULT_MAX_CHANNELS,
    DEFAULT_MAX_STREAMS,
    DEFAULT_MPP_CHANNEL_ID,
    DEFAULT_OPML_JUDGE_V2_ID,
    DEFAULT_PROVIDER_ADDRESS,
    ED25519_BACKEND as _ED25519_BACKEND,
    MPP_PROTOCOL_NAME,
    MPP_PROTOCOL_VERSION,
    MPP_STATUS_DOMAIN_TAG,
    MPP_STATUS_MAX_SKEW_SEC,
    MaxBodySizeMiddleware,
    MppPaymentFields,
    MppVoucherRequest,
    OnChainChannelRecord,
    OnChainVerificationError,
    RESPONSE_V2_DOMAIN_TAG,
    SorobanChannelVerifier,
    VaultError,
    VaultLeaseGate,
    VaultLeaseReleaseRequest,
    VaultLeaseSession,
    VOUCHER_DOMAIN_TAG,
    VOUCHER_V2_DOMAIN_TAG,
    _ED_B,
    _ED_L,
    _ED_P,
    _ed25519_verify_pure,
    _ed_scalar_mul,
    build_topup_preimage,
    build_voucher_preimage,
    build_voucher_preimage_for_version,
    build_voucher_preimage_v2,
    compute_canonical_response_hash,
    configured_network_passphrase,
    configured_voucher_version,
    cors_middleware_kwargs,
    decode_stellar_contract_id_32,
    ed25519_verify,
    ed25519_verify_voucher,
    ed25519_verify_voucher_for_version,
    format_sse as _format_sse,
    mock_stream_tool_deltas as _mock_stream_tool_deltas,
    network_id_from_passphrase,
    parse_fixed_hex,
    sanitize_public_error,
    should_mock_tool_call as _should_mock_tool_call,
    synthesize_mock_tool_args as _synthesize_mock_tool_args,
)

# ---------------------------------------------------------------------------
# Configurable Tier A Model Slots (Slot #3 Qwen3-30B-A3B, Slot #4 Qwen3-14B, Slot #5 GLM-4.7-Flash)
# ---------------------------------------------------------------------------

VLLM_BASE_URL = os.environ.get("VLLM_BASE_URL", "http://127.0.0.1:8000").rstrip("/")
SCALE_SHIFT_Q31 = 31


@dataclass(frozen=True)
class TierAModelConfig:
    model_slot: int
    display_model_id: str
    vllm_model_id: str
    num_layers: int
    d_model: int
    quant_scheme: int
    cache_prefix: str
    gpu_engine_label: str
    expected_weights_root: str = ""
    disable_thinking: bool = False
    weight_probe_kind: str = "gqa_qproj"
    supports_reasoning: bool = False

    @property
    def weight_tree_depth(self) -> int:
        return max(1, (self.num_layers * self.d_model - 1).bit_length())

    @property
    def trace_tree_depth(self) -> int:
        return max(1, (self.num_layers - 1).bit_length())

    @property
    def output_tree_depth(self) -> int:
        return max(1, (self.d_model - 1).bit_length())


TIER_A_SLOT_PRESETS: Dict[int, TierAModelConfig] = {
    3: TierAModelConfig(
        model_slot=3,
        display_model_id="Qwen/Qwen3-30B-A3B-Instruct-2507",
        vllm_model_id="stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ",
        num_layers=48,
        d_model=2048,
        quant_scheme=1,
        cache_prefix="qwen30b",
        gpu_engine_label="vLLM Marlin MoE",
        expected_weights_root="1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87",
    ),
    4: TierAModelConfig(
        model_slot=4,
        display_model_id="huihui-ai/Huihui-Qwen3-14B-abliterated-v2",
        vllm_model_id="huihui-ai/Huihui-Qwen3-14B-abliterated-v2",
        num_layers=40,
        d_model=5120,
        quant_scheme=1,
        cache_prefix="qwen14b",
        gpu_engine_label="vLLM FP8 Dense",
        expected_weights_root="2dd563e5cf6298205f59848903db243fed782f40f549ae329137ce926c619347",
    ),
    5: TierAModelConfig(
        model_slot=5,
        display_model_id="zai-org/GLM-4.7-Flash",
        vllm_model_id="cyankiwi/GLM-4.7-Flash-AWQ-4bit",
        num_layers=47,
        d_model=2048,
        quant_scheme=1,
        cache_prefix="glm47flash",
        gpu_engine_label="vLLM Marlin MLA-MoE",
        expected_weights_root="",
        weight_probe_kind="mla_shared_mlp",
        supports_reasoning=True,
    ),
}


def resolve_tier_a_model_config(env: Optional[Dict[str, str]] = None) -> TierAModelConfig:
    """Resolve Tier A OpML model geometry from `MPP_*` or `STARCAST_*` env vars + slot presets."""
    src = os.environ if env is None else env

    def _get(*keys: str) -> str:
        for k in keys:
            v = src.get(k, "").strip()
            if v:
                return v
        return ""

    slot_raw = _get("MPP_MODEL_SLOT", "STARCAST_MODEL_SLOT")
    slot = int(slot_raw) if slot_raw else 3
    preset = TIER_A_SLOT_PRESETS.get(slot, TIER_A_SLOT_PRESETS[3])

    display_model_id = _get("MPP_MODEL_ID", "STARCAST_DISPLAY_MODEL_ID") or preset.display_model_id
    vllm_model_id = _get("MPP_VLLM_MODEL_ID", "STARCAST_VLLM_MODEL_ID") or (
        display_model_id
        if (_get("MPP_MODEL_ID") and slot not in TIER_A_SLOT_PRESETS)
        else preset.vllm_model_id
    )
    num_layers = int(_get("MPP_NUM_LAYERS", "STARCAST_NUM_LAYERS") or preset.num_layers)
    d_model = int(_get("MPP_D_MODEL", "STARCAST_D_MODEL") or preset.d_model)
    quant_scheme = int(_get("MPP_QUANT_SCHEME", "STARCAST_QUANT_SCHEME") or preset.quant_scheme)
    cache_prefix = _get("STARCAST_CACHE_PREFIX", "MPP_CACHE_PREFIX") or (
        preset.cache_prefix if slot in TIER_A_SLOT_PRESETS else f"slot{slot}"
    )
    gpu_engine_label = _get("STARCAST_GPU_ENGINE_LABEL") or preset.gpu_engine_label
    expected_weights_root = _get("MPP_WEIGHTS_ROOT", "STARCAST_WEIGHTS_ROOT") or (
        preset.expected_weights_root if slot in TIER_A_SLOT_PRESETS else ""
    )
    disable_thinking = _get("STARCAST_DISABLE_THINKING").lower() in ("1", "true", "yes")
    weight_probe_kind = _get("STARCAST_WEIGHT_PROBE_KIND", "MPP_WEIGHT_PROBE_KIND") or (
        preset.weight_probe_kind if slot in TIER_A_SLOT_PRESETS else "gqa_qproj"
    )
    supports_reasoning = (
        preset.supports_reasoning if slot in TIER_A_SLOT_PRESETS else False
    ) and not disable_thinking
    if num_layers < 1 or d_model < 1:
        raise ValueError("MPP_NUM_LAYERS and MPP_D_MODEL must be >= 1")
    return TierAModelConfig(
        model_slot=slot,
        display_model_id=display_model_id,
        vllm_model_id=vllm_model_id,
        num_layers=num_layers,
        d_model=d_model,
        quant_scheme=quant_scheme,
        cache_prefix=cache_prefix,
        gpu_engine_label=gpu_engine_label,
        expected_weights_root=expected_weights_root,
        disable_thinking=disable_thinking,
        weight_probe_kind=weight_probe_kind,
        supports_reasoning=supports_reasoning,
    )


DEFAULT_MODEL_CFG = resolve_tier_a_model_config()
VLLM_MODEL_ID = DEFAULT_MODEL_CFG.vllm_model_id
DISPLAY_MODEL_ID = DEFAULT_MODEL_CFG.display_model_id
MODEL_SLOT = DEFAULT_MODEL_CFG.model_slot
NUM_LAYERS = DEFAULT_MODEL_CFG.num_layers
D_MODEL = DEFAULT_MODEL_CFG.d_model
QUANT_INT8 = DEFAULT_MODEL_CFG.quant_scheme
CACHE_PREFIX = DEFAULT_MODEL_CFG.cache_prefix
GPU_ENGINE_LABEL = DEFAULT_MODEL_CFG.gpu_engine_label
DISABLE_THINKING = DEFAULT_MODEL_CFG.disable_thinking

WEIGHT_TREE_DEPTH = DEFAULT_MODEL_CFG.weight_tree_depth  # 17 for 48*2048, 18 for 40*5120
TRACE_TREE_DEPTH = DEFAULT_MODEL_CFG.trace_tree_depth    # 6 for 48 or 40 layers
OUTPUT_TREE_DEPTH = DEFAULT_MODEL_CFG.output_tree_depth  # 11 for 2048, 13 for 5120

MAX_NEW_TOKENS_CAP = 4096
DEFAULT_MAX_MODEL_LEN = 65536
MIN_COMPLETION_HEADROOM = 64
TOOLS_PROBE_RETRY_SEC = 10.0

MPP_PRIVACY_TIER = "OPEN_TIER"
MPP_CHANNEL_TIER = CHANNEL_TIER_OPML_VERIFIED
MPP_SETTLEMENT_MODE = "opml_judge_v2"
MPP_PRIVACY_NOTE = (
    "On-chain: hashes only (zero prompts on Stellar). "
    "Host VRAM: plaintext on commodity GPU — use for non-sensitive workloads only."
)
_ZERO_HASH_32 = b"\x00" * 32
CACHE_DIR = pathlib.Path(
    os.environ.get("STARCAST_CACHE_DIR")
    or os.environ.get("BITSOROBAN_CACHE_DIR")
    or "/content/bitsoroban_cache"
)
MOCK_DEFAULT_WEIGHT_ROWS = (0, 1, 42, 412, 1024, 2047, 4120)


def _acts_dir() -> pathlib.Path:
    base = pathlib.Path(os.environ.get("STARCAST_ACTS_DIR", "/tmp/starcast_vllm_acts"))
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(base, 0o700)
    except OSError:
        pass
    return base.resolve()


def _is_mock_mode() -> bool:
    return os.environ.get("MPP_MOCK_MODE", "").strip().lower() in ("1", "true", "yes")


def _voucher_wait_timeout_sec() -> float:
    raw = os.environ.get("MPP_VOUCHER_TIMEOUT_SEC", "15").strip()
    try:
        val = float(raw)
        return val if val > 0 else 15.0
    except ValueError:
        return 15.0


def _max_new_tokens_cap() -> int:
    raw = os.environ.get("MPP_MAX_NEW_TOKENS_CAP", "").strip()
    if raw:
        try:
            val = int(raw)
            if 1 <= val <= 16384:
                return val
        except ValueError:
            pass
    return MAX_NEW_TOKENS_CAP


def _configured_max_model_len() -> int:
    if _is_mock_mode():
        mock_raw = os.environ.get("MPP_MOCK_MAX_MODEL_LEN", "").strip()
        if mock_raw:
            try:
                val = int(mock_raw)
                if val >= 64:
                    return val
            except ValueError:
                pass
    raw = os.environ.get("MPP_MAX_MODEL_LEN", "").strip()
    if raw:
        try:
            val = int(raw)
            if 64 <= val <= 262144:
                return val
        except ValueError:
            pass
    return DEFAULT_MAX_MODEL_LEN


def _parse_fixed_hex(val: str, expected_len: int, field_name: str) -> bytes:
    try:
        return parse_fixed_hex(val, expected_len, field_name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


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
    y = int((prod + (1 << (SCALE_SHIFT_Q31 - 1))) >> SCALE_SHIFT_Q31)
    if y < -(1 << 31) or y >= (1 << 31):
        raise OverflowError(f"INT8 linear row output {y} overflows i32")
    return y


def _scale_q31_exact_vec(
    acc_vec: np.ndarray,
    input_max_abs_q10: int,
    scales_vec: np.ndarray,
) -> np.ndarray:
    """Exact arbitrary-precision Q31 scaling matching Rust `i128` in `starcast-math`.

    Avoids signed 64-bit `np.int64` wraparound when outlier activations combine with large
    row scales (`acc * max_abs * eff_scale_q31 > 2^63 - 1`).
    """
    max_abs = int(input_max_abs_q10)
    half = 1 << (SCALE_SHIFT_Q31 - 1)
    shift = SCALE_SHIFT_Q31
    min_i32 = -(1 << 31)
    max_i32 = (1 << 31) - 1
    out = np.empty(len(acc_vec), dtype=np.int32)
    for idx, (a, s) in enumerate(zip(acc_vec.tolist(), scales_vec.tolist())):
        y = (int(a) * max_abs * int(s) + half) >> shift
        if y < min_i32 or y > max_i32:
            raise OverflowError(f"INT8 layer output at row {idx} ({y}) overflows i32")
        out[idx] = y
    return out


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


def _hash_trace_layer_worker(
    args: Tuple[int, int, bytes, np.ndarray, int, List[bytes]],
) -> Tuple[int, bytes, bytes, bytes]:
    layer_idx, max_abs, qx_bytes, y_q10_vec, output_depth, output_empties = args
    pack = struct.pack
    leaf_fn = p2.p2_leaf
    node_fn = p2.p2_node

    input_hash = leaf_fn(pack("<Hi", layer_idx, max_abs) + qx_bytes)
    cur = [leaf_fn(pack("<Hi", r, int(y_q10_vec[r]))) for r in range(len(y_q10_vec))]
    # Handles both power-of-2 d_model (2048 -> depth 11) and non-power-of-2 d_model (5120 -> depth 13)
    for lvl in range(output_depth):
        if len(cur) % 2 == 1:
            cur.append(output_empties[lvl])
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


def _mock_weight_row(layer_idx: int, row_idx: int, d_model: int = D_MODEL, model_slot: int = MODEL_SLOT) -> Tuple[np.ndarray, int]:
    seed = int.from_bytes(
        hashlib.sha256(f"starcast-slot{model_slot}-mock-w-{layer_idx}-{row_idx}".encode("ascii")).digest()[:4],
        "little",
    )
    rng = np.random.default_rng(seed)
    w = rng.integers(-127, 128, size=d_model, dtype=np.int8)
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


def _vllm_accepts_tools(vllm_model_id: Optional[str] = None) -> bool:
    """Ask vLLM itself: `/v1/models` does not say whether it was started with a tool parser.

    vLLM validates the request before it sends stream headers, so the status alone answers this
    and closing the stream cancels the generation.
    """
    if httpx is None:
        return False
    probe = {
        "model": vllm_model_id or runtime.vllm_model_id,
        "messages": [{"role": "user", "content": "hi"}],
        "tools": [{"type": "function", "function": {"name": "noop", "parameters": {"type": "object", "properties": {}}}}],
        "tool_choice": "auto",
        "max_tokens": 1,
        "stream": True,
    }
    try:
        with httpx.stream("POST", f"{VLLM_BASE_URL}/v1/chat/completions", json=probe, timeout=5.0) as resp:
            return resp.status_code == 200
    except Exception:
        return False


def _prepare_messages_for_template(messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Normalize structured OpenAI messages for Qwen3 HuggingFace Jinja chat templates."""
    prepared: List[Dict[str, Any]] = []
    for msg in messages:
        role = "system" if msg.get("role") == "developer" else str(msg.get("role") or "user")
        content = msg.get("content")
        entry: Dict[str, Any] = {"role": role, "content": "" if content is None else str(content)}
        if role == "assistant" and msg.get("tool_calls"):
            norm_calls: List[Dict[str, Any]] = []
            for call in msg["tool_calls"]:
                if not isinstance(call, dict):
                    continue
                fn = call.get("function") if isinstance(call.get("function"), dict) else {}
                raw_args = fn.get("arguments")
                parsed_args: Any = "" if raw_args is None else raw_args
                if isinstance(raw_args, str):
                    try:
                        loaded = json.loads(raw_args)
                        if isinstance(loaded, dict):
                            parsed_args = loaded
                    except Exception:
                        parsed_args = raw_args
                norm_calls.append({
                    "id": str(call.get("id") or ""),
                    "type": str(call.get("type") or "function"),
                    "function": {
                        "name": str(fn.get("name") or ""),
                        "arguments": parsed_args,
                    },
                })
            if norm_calls:
                entry["tool_calls"] = norm_calls
        elif role == "tool":
            if msg.get("tool_call_id") is not None:
                entry["tool_call_id"] = str(msg["tool_call_id"])
            if msg.get("name"):
                entry["name"] = str(msg["name"])
        prepared.append(entry)
    return prepared


class TierAMppRuntime:
    def __init__(self, model_cfg: Optional[TierAModelConfig] = None) -> None:
        cfg = model_cfg or DEFAULT_MODEL_CFG
        self.ready = False
        self.mock_mode = False
        self.startup_sec = 0.0
        self.model_cfg = cfg
        self.model_slot = cfg.model_slot
        self.display_model_id = cfg.display_model_id
        self.vllm_model_id = cfg.vllm_model_id
        self.num_layers = cfg.num_layers
        self.d_model = cfg.d_model
        self.quant_scheme = cfg.quant_scheme
        self.cache_prefix = cfg.cache_prefix
        self.gpu_engine_label = cfg.gpu_engine_label
        self.expected_weights_root = cfg.expected_weights_root
        self.disable_thinking = cfg.disable_thinking
        self.weight_probe_kind = cfg.weight_probe_kind
        self.supports_reasoning = cfg.supports_reasoning
        self.weight_tree_depth = cfg.weight_tree_depth
        self.trace_tree_depth = cfg.trace_tree_depth
        self.output_tree_depth = cfg.output_tree_depth
        self.gpu_name = "NVIDIA L4"
        self.model_weights_root = ""
        self.qproj_i8: Optional[np.ndarray] = None
        self.qproj_scales: Optional[np.ndarray] = None
        self.weight_levels: List[List[bytes]] = []
        self.weight_empties: List[bytes] = _compute_empty_hashes(self.weight_tree_depth)
        self.trace_empties: List[bytes] = _compute_empty_hashes(self.trace_tree_depth)
        self.output_empties: List[bytes] = _compute_empty_hashes(self.output_tree_depth)
        self._mock_weight_entries: Dict[int, bytes] = {}
        self._mock_weight_tree: Optional[_SparseZeroPoseidonTree] = None
        self._mock_weight_cache: Dict[Tuple[int, int], Tuple[np.ndarray, int]] = {}
        self.pool: Optional[ProcessPoolExecutor] = None
        self.tokenizer: Any = None
        self.last_cosine_sim: float = 0.0
        self.detected_vllm_max_model_len: Optional[int] = None
        self.tools_confirmed = False
        self._tools_probe_lock = threading.Lock()
        self._tools_probed_at = float("-inf")
        self.channel_verifier = SorobanChannelVerifier()

    def reconfigure(self, model_cfg: TierAModelConfig) -> None:
        """Apply a new Tier A model slot configuration and re-initialize mock/tree geometry."""
        self.model_cfg = model_cfg
        self.model_slot = model_cfg.model_slot
        self.display_model_id = model_cfg.display_model_id
        self.vllm_model_id = model_cfg.vllm_model_id
        self.num_layers = model_cfg.num_layers
        self.d_model = model_cfg.d_model
        self.quant_scheme = model_cfg.quant_scheme
        self.cache_prefix = model_cfg.cache_prefix
        self.gpu_engine_label = model_cfg.gpu_engine_label
        self.expected_weights_root = model_cfg.expected_weights_root
        self.disable_thinking = model_cfg.disable_thinking
        self.weight_probe_kind = model_cfg.weight_probe_kind
        self.supports_reasoning = model_cfg.supports_reasoning
        self.weight_tree_depth = model_cfg.weight_tree_depth
        self.trace_tree_depth = model_cfg.trace_tree_depth
        self.output_tree_depth = model_cfg.output_tree_depth
        self.weight_empties = _compute_empty_hashes(self.weight_tree_depth)
        self.trace_empties = _compute_empty_hashes(self.trace_tree_depth)
        self.output_empties = _compute_empty_hashes(self.output_tree_depth)
        self._mock_weight_entries.clear()
        self._mock_weight_cache.clear()
        self._mock_weight_tree = None
        self.weight_levels = []
        self.model_weights_root = ""
        if self.mock_mode:
            self.startup()

    def supports_tools(self) -> bool:
        """Whether tool calls work right now. Blocks on a vLLM request until one has succeeded."""
        if self.mock_mode or self.tools_confirmed:
            return True
        with self._tools_probe_lock:
            if not self.tools_confirmed and time.monotonic() - self._tools_probed_at >= TOOLS_PROBE_RETRY_SEC:
                self.tools_confirmed = _vllm_accepts_tools(self.vllm_model_id)
                self._tools_probed_at = time.monotonic()
            return self.tools_confirmed

    def effective_max_model_len(self) -> int:
        configured = _configured_max_model_len()
        if not self.mock_mode and self.detected_vllm_max_model_len is not None:
            return min(configured, self.detected_vllm_max_model_len)
        return configured

    def _apply_chat_template(
        self,
        messages: List[Dict[str, Any]],
        tools: Optional[List[Dict[str, Any]]] = None,
        add_generation_prompt: bool = False,
    ) -> str:
        prepared = _prepare_messages_for_template(messages)
        kwargs: Dict[str, Any] = {
            "tokenize": False,
            "add_generation_prompt": add_generation_prompt,
        }
        if tools:
            kwargs["tools"] = tools
        try:
            return str(self.tokenizer.apply_chat_template(prepared, **kwargs))
        except Exception:
            if "tools" in kwargs:
                try:
                    kwargs.pop("tools", None)
                    return str(self.tokenizer.apply_chat_template(prepared, **kwargs))
                except Exception:
                    pass
            parts: List[str] = []
            for m in prepared:
                parts.append(f"{m.get('role', 'user')}: {m.get('content', '')}")
                if m.get("tool_calls"):
                    parts.append(json.dumps(m["tool_calls"], sort_keys=True, separators=(",", ":")))
            return "\n".join(parts)

    def count_prompt_tokens_sync(
        self,
        messages: List[Dict[str, Any]],
        tools: Optional[List[Dict[str, Any]]] = None,
    ) -> int:
        if not self.mock_mode and self.tokenizer is not None:
            text = self._apply_chat_template(messages, tools=tools, add_generation_prompt=True)
            return len(self.tokenizer.encode(text, add_special_tokens=False))
        payload = json.dumps(
            {"messages": messages, "tools": tools or []}, sort_keys=True, separators=(",", ":"), ensure_ascii=False
        )
        return max(1, math.ceil(len(payload) / 4))

    def _ensure_mock_weight_row(self, layer_idx: int, row_idx: int) -> Tuple[np.ndarray, int]:
        key = (layer_idx, row_idx)
        cached = self._mock_weight_cache.get(key)
        if cached is not None:
            return cached
        w, scale = _mock_weight_row(layer_idx, row_idx, d_model=self.d_model, model_slot=self.model_slot)
        self._mock_weight_cache[key] = (w, scale)
        flat_idx = layer_idx * self.d_model + row_idx
        leaf = p2.p2_leaf(struct.pack("<HHHBi", layer_idx, row_idx, self.d_model, self.quant_scheme, scale) + w.tobytes())
        self._mock_weight_entries[flat_idx] = leaf
        self._mock_weight_tree = _SparseZeroPoseidonTree(
            self._mock_weight_entries, self.weight_tree_depth, self.weight_empties
        )
        self.model_weights_root = self._mock_weight_tree.root.hex()
        return w, scale

    def startup(self) -> None:
        t0 = time.monotonic()
        self.mock_mode = _is_mock_mode()
        if self.mock_mode:
            self.gpu_name = f"CPU Mock ({self.display_model_id} Slot #{self.model_slot})"
            mock_layers = sorted({0, min(29, self.num_layers - 1), min(37, self.num_layers - 1), self.num_layers - 1})
            for l in mock_layers:
                for r in MOCK_DEFAULT_WEIGHT_ROWS:
                    if r >= self.d_model:
                        continue
                    w, scale = _mock_weight_row(l, r, d_model=self.d_model, model_slot=self.model_slot)
                    self._mock_weight_cache[(l, r)] = (w, scale)
                    leaf = p2.p2_leaf(struct.pack("<HHHBi", l, r, self.d_model, self.quant_scheme, scale) + w.tobytes())
                    self._mock_weight_entries[l * self.d_model + r] = leaf
            self._mock_weight_tree = _SparseZeroPoseidonTree(
                self._mock_weight_entries, self.weight_tree_depth, self.weight_empties
            )
            self.model_weights_root = self._mock_weight_tree.root.hex()
            self.last_cosine_sim = 1.0
            self.startup_sec = time.monotonic() - t0
            self.ready = True
            return

        self.pool = ProcessPoolExecutor(max_workers=min(12, os.cpu_count() or 4))

        # Load cached NUM_LAYERS x D_MODEL x D_MODEL INT8 q_proj[:D_MODEL] weights & BN254 Poseidon2 leaves
        w_path = CACHE_DIR / f"{self.cache_prefix}_qproj_i8.npy"
        s_path = CACHE_DIR / f"{self.cache_prefix}_qproj_scales.npy"
        l_path = CACHE_DIR / f"{self.cache_prefix}_p2_leaves.bin"
        if not (w_path.exists() and s_path.exists() and l_path.exists()):
            raise RuntimeError(f"Missing cached {self.display_model_id} Poseidon2 weights in {CACHE_DIR}")

        self.qproj_i8 = np.load(w_path)
        self.qproj_scales = np.load(s_path)
        raw_leaves = l_path.read_bytes()
        expected_n = self.num_layers * self.d_model
        assert len(raw_leaves) == expected_n * 32, f"Unexpected leaves size: {len(raw_leaves)}"
        leaves = [raw_leaves[i * 32 : (i + 1) * 32] for i in range(expected_n)]
        self.weight_levels, self.weight_empties = build_parallel_merkle_levels(leaves, self.weight_tree_depth, self.pool)
        self.model_weights_root = self.weight_levels[self.weight_tree_depth][0].hex()
        if self.expected_weights_root and self.model_weights_root.lower() != self.expected_weights_root.lower():
            raise RuntimeError(
                f"Cached Poseidon2 weights root {self.model_weights_root} != expected {self.expected_weights_root}"
            )

        # Load HuggingFace tokenizer from local cache (zero network!)
        from transformers import AutoTokenizer

        hf_slug = "models--" + self.vllm_model_id.replace("/", "--")
        snaps = glob.glob(f"/root/.cache/huggingface/hub/{hf_slug}/snapshots/*")
        tok_src = snaps[0] if snaps else self.vllm_model_id
        self.tokenizer = AutoTokenizer.from_pretrained(tok_src, local_files_only=bool(snaps))

        # Check GPU name
        try:
            import torch

            if torch.cuda.is_available():
                self.gpu_name = torch.cuda.get_device_name(0)
        except Exception:
            pass

        # Auto-detect live vLLM max_model_len when reachable
        if httpx is not None:
            try:
                mresp = httpx.get(f"{VLLM_BASE_URL}/v1/models", timeout=5.0)
                if mresp.status_code == 200:
                    models_data = mresp.json().get("data") or []
                    chosen = next(
                        (m for m in models_data if isinstance(m, dict) and m.get("id") == self.vllm_model_id),
                        models_data[0] if models_data and isinstance(models_data[0], dict) else None,
                    )
                    if chosen and isinstance(chosen.get("max_model_len"), int) and chosen["max_model_len"] >= 64:
                        self.detected_vllm_max_model_len = int(chosen["max_model_len"])
            except Exception:
                pass

        tools_ok = self.supports_tools()
        self.startup_sec = time.monotonic() - t0
        self.ready = True
        print(
            f"[starcast-tier-a] READY in {self.startup_sec:.2f}s | slot={self.model_slot} | "
            f"{self.num_layers}L d={self.d_model} | root={self.model_weights_root} | cap={_max_new_tokens_cap()} tok | "
            f"max_model_len={self.effective_max_model_len()} | tools={'yes' if tools_ok else 'no'} | vLLM={VLLM_BASE_URL} | ed25519={_ED25519_BACKEND}",
            flush=True,
        )

    def shutdown(self) -> None:
        if self.pool is not None:
            self.pool.shutdown(wait=False, cancel_futures=True)
            self.pool = None

    async def capture_real_48l_activations(
        self,
        messages: List[Dict[str, Any]],
        tools: Optional[List[Dict[str, Any]]] = None,
    ) -> Tuple[np.ndarray, float]:
        """Send the last 256 tokens of generation context + reply to the live 48-layer worker hook."""
        if self.mock_mode:
            seed = int.from_bytes(
                hashlib.sha256(
                    json.dumps({"messages": messages, "tools": tools or []}, sort_keys=True).encode("utf-8")
                ).digest()[:4],
                "little",
            )
            rng = np.random.default_rng(seed)
            x_layers = rng.normal(0.0, 0.75, size=(self.num_layers, self.d_model)).astype(np.float32)
            self.last_cosine_sim = 1.0
            return x_layers, 1.0

        def _encode_tail_256() -> List[int]:
            text = self._apply_chat_template(messages, tools=tools, add_generation_prompt=False)
            ids = self.tokenizer.encode(text, add_special_tokens=False)
            return ids[-256:] if len(ids) > 256 else list(ids)

        token_ids = await asyncio.to_thread(_encode_tail_256)
        tmp_path = str(_acts_dir() / f"bs_acts_{uuid.uuid4().hex[:12]}.npz")
        assert httpx is not None, "httpx package is required for live vLLM mode"
        try:
            async with httpx.AsyncClient(timeout=30.0) as client:
                resp = await client.post(
                    f"{VLLM_BASE_URL}/collective_rpc",
                    json={"method": "bitsoroban_trace_48l", "args": [token_ids, tmp_path]},
                )
                resp.raise_for_status()

            with np.load(tmp_path) as data:
                x_layers = data["x_layers"].astype(np.float32)
                gpu_q0 = data["gpu_q0_sample"].astype(np.float32)
        finally:
            try:
                os.remove(tmp_path)
            except OSError:
                pass

        # Compute real cosine similarity between our pure-integer INT8 q_proj and live GPU Marlin qkv_proj!
        max_abs0, qx0 = quantize_activation_int8(x_layers[0])
        assert self.qproj_i8 is not None and self.qproj_scales is not None
        acc0 = self.qproj_i8[0].astype(np.int64) @ qx0.astype(np.int64)
        y0_q10 = _scale_q31_exact_vec(acc0, max_abs0, self.qproj_scales[0])
        y0_fp = y0_q10.astype(np.float64) / 1024.0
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
        tool_calls: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        t_trace = time.monotonic()

        target_layer = max(0, min(self.num_layers - 1, int(fraud_layer)))
        target_row = max(0, min(self.d_model - 1, int(fraud_row)))

        if self.mock_mode:
            w_row, eff_scale = self._ensure_mock_weight_row(target_layer, target_row)
            assert self._mock_weight_tree is not None
            max_abs_target, qx_target = quantize_activation_int8(x_layers[target_layer])
            computed_y_q10 = int8_linear_single_row_py(w_row, qx_target, max_abs_target, eff_scale)
            claimed_y_q10 = computed_y_q10 + int(fraud_delta_q10) if simulate_fraud else computed_y_q10

            # Build genuine sparse output row tree for target_layer (depth = output_tree_depth)
            honest_out_tree = _SparseZeroPoseidonTree(
                {target_row: p2.p2_leaf(struct.pack("<Hi", target_row, computed_y_q10))},
                self.output_tree_depth,
                self.output_empties,
            )
            worker_out_tree = (
                _SparseZeroPoseidonTree(
                    {target_row: p2.p2_leaf(struct.pack("<Hi", target_row, claimed_y_q10))},
                    self.output_tree_depth,
                    self.output_empties,
                )
                if simulate_fraud
                else honest_out_tree
            )
            input_hash_target = p2.p2_leaf(struct.pack("<Hi", target_layer, max_abs_target) + qx_target.tobytes())
            honest_layer_leaves: List[bytes] = []
            for l in range(self.num_layers):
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
                self.trace_tree_depth,
                self.trace_empties,
            )
            honest_trace_root = honest_trace_tree.root

            worker_layer_leaves = list(honest_layer_leaves)
            if simulate_fraud:
                worker_leaf_target = p2.p2_leaf(
                    struct.pack("<H", target_layer) + input_hash_target + worker_out_tree.root
                )
                worker_layer_leaves[target_layer] = worker_leaf_target
                for downstream_l in range(target_layer + 1, self.num_layers):
                    worker_layer_leaves[downstream_l] = p2.p2_node(
                        worker_layer_leaves[downstream_l],
                        worker_leaf_target,
                    )
                worker_trace_tree = _SparseZeroPoseidonTree(
                    {i: h for i, h in enumerate(worker_layer_leaves)},
                    self.trace_tree_depth,
                    self.trace_empties,
                )
            else:
                worker_trace_tree = honest_trace_tree

            worker_trace_root = worker_trace_tree.root
            weight_proof = self._mock_weight_tree.get_proof(target_layer * self.d_model + target_row)
            # `worker_commit_mid` needs the proof for whichever layer each bisection round lands on.
            worker_layer_proofs = [worker_trace_tree.get_proof(l) for l in range(self.num_layers)]
            trace_layer_proof = worker_layer_proofs[target_layer]
            output_row_proof = worker_out_tree.get_proof(target_row)
            worker_out_root_target = worker_out_tree.root

            prompt_hash = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
            response_hash = compute_canonical_response_hash(full_text, tool_calls)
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
                "model_slot": self.model_slot,
                "model_id": self.display_model_id,
                "num_layers": self.num_layers,
                "d_model": self.d_model,
                "quant_scheme": self.quant_scheme,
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
                "worker_layer_proofs": [[h.hex() for h in proof] for proof in worker_layer_proofs],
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

        for l in range(self.num_layers):
            max_abs, qx = quantize_activation_int8(x_layers[l])
            max_abs_list.append(max_abs)
            qx_list.append(qx)
            acc = self.qproj_i8[l].astype(np.int64) @ qx.astype(np.int64)
            y_q10 = _scale_q31_exact_vec(acc, max_abs, self.qproj_scales[l])
            y_honest_all.append(y_q10)

        # Hash all honest layers in parallel via ProcessPool Poseidon2
        tasks = [
            (l, max_abs_list[l], qx_list[l].tobytes(), y_honest_all[l], self.output_tree_depth, self.output_empties)
            for l in range(self.num_layers)
        ]
        honest_layer_leaves = [b""] * self.num_layers
        honest_out_roots = [b""] * self.num_layers
        for l, _in_h, out_r, l_leaf in self.pool.map(_hash_trace_layer_worker, tasks):
            honest_out_roots[l] = out_r
            honest_layer_leaves[l] = l_leaf

        honest_levels, _ = build_parallel_merkle_levels(honest_layer_leaves, self.trace_tree_depth, self.pool)
        honest_trace_root = honest_levels[self.trace_tree_depth][0]

        # Build worker trace (identical if honest; tampered at target_layer, target_row if bait-and-switch!)
        worker_layer_leaves = list(honest_layer_leaves)
        worker_y_target = y_honest_all[target_layer].copy()
        computed_y_q10 = int(worker_y_target[target_row])
        claimed_y_q10 = computed_y_q10 + int(fraud_delta_q10) if simulate_fraud else computed_y_q10

        if simulate_fraud:
            worker_y_target[target_row] = np.int32(claimed_y_q10)
            _, _, worker_out_root_target, worker_leaf_target = _hash_trace_layer_worker(
                (target_layer, max_abs_list[target_layer], qx_list[target_layer].tobytes(), worker_y_target, self.output_tree_depth, self.output_empties)
            )
            worker_layer_leaves[target_layer] = worker_leaf_target
            # Cascade divergence downstream to layers (target_layer+1 .. num_layers-1) so binary search
            # uniquely converges on `target_layer` (the first disagreeing layer in a causal stack).
            for downstream_l in range(target_layer + 1, self.num_layers):
                worker_layer_leaves[downstream_l] = p2.p2_node(
                    worker_layer_leaves[downstream_l],
                    worker_leaf_target,
                )
            worker_levels, _ = build_parallel_merkle_levels(worker_layer_leaves, self.trace_tree_depth, self.pool)
            worker_trace_root = worker_levels[self.trace_tree_depth][0]
        else:
            worker_out_root_target = honest_out_roots[target_layer]
            worker_levels = honest_levels
            worker_trace_root = honest_trace_root

        # Build single-row dispute Merkle proofs for (target_layer, target_row)
        flat_weight_idx = target_layer * self.d_model + target_row
        weight_proof = get_proof_from_levels(self.weight_levels, self.weight_tree_depth, self.weight_empties, flat_weight_idx)
        # `worker_commit_mid` needs the proof for whichever layer each bisection round lands on.
        worker_layer_proofs = [
            get_proof_from_levels(worker_levels, self.trace_tree_depth, self.trace_empties, l)
            for l in range(self.num_layers)
        ]
        trace_layer_proof = worker_layer_proofs[target_layer]

        # Output row Merkle proof inside target_layer (handles both 2048 and non-power-of-2 5120!)
        out_leaves = [
            p2.p2_leaf(struct.pack("<Hi", r, int(worker_y_target[r])))
            for r in range(self.d_model)
        ]
        out_levels = [list(out_leaves)]
        cur = list(out_leaves)
        for lvl in range(self.output_tree_depth):
            if len(cur) % 2 == 1:
                cur.append(self.output_empties[lvl])
            cur = [p2.p2_node(cur[i], cur[i + 1]) for i in range(0, len(cur), 2)]
            out_levels.append(cur)
        output_row_proof = get_proof_from_levels(out_levels, self.output_tree_depth, self.output_empties, target_row)
        assert out_levels[self.output_tree_depth][0] == worker_out_root_target

        # Exact integer parity check
        w_row = self.qproj_i8[target_layer, target_row]
        eff_scale = int(self.qproj_scales[target_layer, target_row])
        check_y = int8_linear_single_row_py(w_row, qx_list[target_layer], max_abs_list[target_layer], eff_scale)
        assert check_y == computed_y_q10

        prompt_hash = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
        response_hash = compute_canonical_response_hash(full_text, tool_calls)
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
            "model_slot": self.model_slot,
            "model_id": self.display_model_id,
            "num_layers": self.num_layers,
            "d_model": self.d_model,
            "quant_scheme": self.quant_scheme,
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
            "worker_layer_proofs": [[h.hex() for h in proof] for proof in worker_layer_proofs],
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


# Backward-compatible alias for existing imports.
Qwen30BMppRuntime = TierAMppRuntime

runtime = TierAMppRuntime()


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
    channel: Union[MppChannelSession, VaultLeaseSession]
    channel_id: Optional[int]  # None when a vault lease pays
    turn_index: int
    prior_channel_tokens: int
    prior_amount: int
    price_per_token_stroops: int
    tokens_streamed: int = 0
    stop_requested: bool = False
    voucher_event: asyncio.Event = field(default_factory=asyncio.Event)
    pending_voucher_acks: List[Dict[str, Any]] = field(default_factory=list)
    latest_voucher: Optional[Dict[str, Any]] = None
    receipt: Optional[Dict[str, Any]] = None
    dispute_bundle: Optional[Dict[str, Any]] = None


# Single uvicorn worker. All mutations run on its event loop without an intervening
# await. Bounded LRU/TTL registries keep active streams pinned while preventing OOM.
# Keyed by (channel_id, client key) so a stranger reusing a sequential channel ID
# with their own key can never lock out the key that funded it.
MPP_CHANNELS: BoundedRegistry[Tuple[int, str], MppChannelSession] = BoundedRegistry(
    max_entries=int(os.environ.get("MPP_MAX_CHANNELS", str(DEFAULT_MAX_CHANNELS)) or DEFAULT_MAX_CHANNELS),
    can_evict=lambda _k, ch: ch.active_stream_id is None,
)
MPP_STREAMS: BoundedRegistry[str, MppStreamState] = BoundedRegistry(
    max_entries=int(os.environ.get("MPP_MAX_STREAMS", str(DEFAULT_MAX_STREAMS)) or DEFAULT_MAX_STREAMS),
    can_evict=lambda sid, st: st.channel.active_stream_id != sid,
)


def _get_stream(stream_id: str) -> MppStreamState:
    state = MPP_STREAMS.get(stream_id)
    if state is None:
        raise HTTPException(status_code=404, detail="Unknown stream_id")
    return state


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


def _effective_strict_vouchers(client_requested: bool) -> bool:
    if os.environ.get("MPP_FORCE_STRICT_VOUCHERS", "").strip().lower() in ("1", "true", "yes"):
        return True
    if not runtime.mock_mode:
        allow_unstrict = os.environ.get("MPP_ALLOW_UNSTRICT_VOUCHERS", "").strip().lower() in (
            "1",
            "true",
            "yes",
        )
        return client_requested if allow_unstrict else True
    return bool(client_requested)


def _should_verify_onchain() -> bool:
    raw = os.environ.get("MPP_VERIFY_ONCHAIN", "").strip().lower()
    if raw in ("1", "true", "yes"):
        return True
    if raw in ("0", "false", "no"):
        return False
    return not runtime.mock_mode


def _require_signed_topup() -> bool:
    raw = os.environ.get("MPP_REQUIRE_SIGNED_TOPUP", "").strip().lower()
    if raw in ("1", "true", "yes"):
        return True
    if raw in ("0", "false", "no"):
        return False
    return not runtime.mock_mode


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


app = FastAPI(title="Starcast Tier A vLLM MPP Streaming Provider", lifespan=lifespan)
app.add_middleware(MaxBodySizeMiddleware)
app.add_middleware(CORSMiddleware, **cors_middleware_kwargs())

vault_gate = VaultLeaseGate(
    tier=MPP_CHANNEL_TIER,
    provider_address=_provider_address,
    model_slot=lambda: runtime.model_slot,
    mock_mode=lambda: runtime.mock_mode,
    verify_onchain=_should_verify_onchain,
    max_leases=int(os.environ.get("MPP_MAX_CHANNELS", str(DEFAULT_MAX_CHANNELS)) or DEFAULT_MAX_CHANNELS),
)
VAULT_LEASES = vault_gate.leases  # (vault_id, lease_id, client_ed25519_pk_hex) -> VaultLeaseSession


@app.exception_handler(VaultError)
async def _vault_error_response(_request: Request, exc: VaultError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content=exc.body())


class MppStreamRequest(MppPaymentFields):
    prompt: Optional[str] = None
    messages: Optional[List[Dict[str, Any]]] = None
    tools: Optional[List[Dict[str, Any]]] = None
    tool_choice: Optional[Any] = None
    parallel_tool_calls: Optional[bool] = None
    temperature: Optional[float] = None
    top_p: Optional[float] = None
    stop: Optional[Union[str, List[str]]] = None

    @field_validator("temperature", "top_p", mode="before")
    @classmethod
    def _reject_bool_sampling_param(cls, value: Any) -> Any:
        if isinstance(value, bool):
            raise ValueError("must be a number, not a boolean")
        return value
    client_ed25519_pk_hex: Optional[str] = None
    deposit_stroops: Optional[int] = Field(default=None, ge=0, lt=2**127)
    expected_prior_channel_tokens: Optional[int] = Field(default=None, ge=0, lt=2**64)
    price_per_token_stroops: Optional[int] = Field(default=None, ge=1, lt=2**127)
    max_new_tokens: int = Field(default=512, ge=1)
    simulate_fraud: bool = False
    fraud_layer: int = Field(default=29, ge=0, le=1024)
    fraud_row: int = Field(default=412, ge=0, le=65536)
    fraud_delta_q10: int = 500
    voucher_cadence_tokens: int = Field(default=8, ge=1, le=128)
    strict_vouchers: bool = False
    system_prompt: Optional[str] = None


class MppDisputeBundleRequest(BaseModel):
    stream_id: str = Field(..., min_length=1, max_length=128)


def _voucher_domain_context() -> Tuple[int, str, bytes, str, bytes]:
    ver = configured_voucher_version()
    passphrase = configured_network_passphrase()
    net_id = network_id_from_passphrase(passphrase)
    contract_id = _channel_contract_id()
    contract_32 = decode_stellar_contract_id_32(contract_id)
    return ver, passphrase, net_id, contract_id, contract_32


def _build_402_response(price_stroops: int, cadence_tokens: int, max_new_tokens: int, error_code: str = "payment_required") -> JSONResponse:
    voucher_version, network_passphrase, net_id, contract_id, _ = _voucher_domain_context()
    suggested_deposit = max(price_stroops * max_new_tokens, price_stroops * 512)
    return JSONResponse(
        status_code=402,
        headers={
            "WWW-Authenticate": (
                f'MPP method="stellar-channel", model_slot="{runtime.model_slot}", '
                f'price_per_token_stroops="{price_stroops}", voucher_version="{voucher_version}"'
            )
        },
        content={
            "error": error_code,
            "error_code": error_code,
            "mpp_challenge": {
                "protocol": MPP_PROTOCOL_NAME,
                "voucher_version": voucher_version,
                "network_passphrase": network_passphrase,
                "network_id_hex": net_id.hex(),
                "channel_contract_id": contract_id,
                "opml_judge_id": _opml_judge_id(),
                **vault_gate.info_fields(),
                "provider_address": _provider_address(),
                "model_slot": runtime.model_slot,
                "model_id": runtime.display_model_id,
                "weights_root": runtime.model_weights_root,
                "privacy_tier": MPP_PRIVACY_TIER,
                "channel_tier": MPP_CHANNEL_TIER,
                "settlement_mode": MPP_SETTLEMENT_MODE,
                "supports_opml_dispute": True,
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
        "model_id": runtime.display_model_id,
        "model_slot": runtime.model_slot,
        "quant_scheme": runtime.quant_scheme,
        "hash_scheme": "protocol25_poseidon2_bn254",
        "device": f"cuda ({runtime.gpu_name} · {runtime.gpu_engine_label})",
        "num_layers": runtime.num_layers,
        "d_model": runtime.d_model,
        "model_weights_root": runtime.model_weights_root,
        "startup_sec": round(runtime.startup_sec, 1),
        "last_cosine_sim": round(runtime.last_cosine_sim, 5),
    }


@app.get("/api/mpp/info")
def mpp_info() -> Dict[str, Any]:
    voucher_version, network_passphrase, net_id, contract_id, _ = _voucher_domain_context()
    return {
        "protocol": MPP_PROTOCOL_NAME,
        "protocol_version": MPP_PROTOCOL_VERSION,
        "voucher_version": voucher_version,
        "network_passphrase": network_passphrase,
        "network_id_hex": net_id.hex(),
        "privacy_tier": MPP_PRIVACY_TIER,
        "privacy_note": MPP_PRIVACY_NOTE,
        "channel_tier": MPP_CHANNEL_TIER,
        "settlement_mode": MPP_SETTLEMENT_MODE,
        "supports_opml_dispute": True,
        "provider_address": _provider_address(),
        "channel_contract_id": contract_id,
        "opml_judge_id": _opml_judge_id(),
        **vault_gate.info_fields(),
        "model_slot": runtime.model_slot,
        "model_id": runtime.display_model_id,
        "num_layers": runtime.num_layers,
        "d_model": runtime.d_model,
        "quant_scheme": runtime.quant_scheme,
        "weights_root": runtime.model_weights_root,
        "price_per_token_stroops": _price_per_token_stroops(),
        "voucher_cadence_tokens": _voucher_cadence_tokens(),
        "max_new_tokens_cap": _max_new_tokens_cap(),
        "max_model_len": runtime.effective_max_model_len(),
        "supports_tools": runtime.supports_tools(),
        "supports_reasoning": runtime.supports_reasoning,
        "weight_probe_kind": runtime.weight_probe_kind,
        "gpu_name": runtime.gpu_name if runtime.mock_mode else f"{runtime.gpu_name} · {runtime.gpu_engine_label}",
        "device": "cpu" if runtime.mock_mode else "cuda",
        "ready": runtime.ready,
        "mock_mode": runtime.mock_mode,
        "ed25519_backend": _ED25519_BACKEND,
    }


class MppTopUpRequest(BaseModel):
    channel_id: int = Field(..., ge=0, lt=2**64)
    new_deposit_stroops: int = Field(..., gt=0, lt=2**127)
    client_ed25519_pk_hex: Optional[str] = None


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
async def mpp_topup(req: MppTopUpRequest, request: Request) -> Dict[str, Any]:
    hdr_pk = request.headers.get("x-mpp-client-pk")
    hdr_sig = request.headers.get("x-mpp-signature")
    hdr_ts = request.headers.get("x-mpp-timestamp")
    has_sig_headers = bool(hdr_pk or hdr_sig or hdr_ts)

    if has_sig_headers:
        pk = _parse_fixed_hex(hdr_pk or "", 32, "x-mpp-client-pk")
        sig = _parse_fixed_hex(hdr_sig or "", 64, "x-mpp-signature")
        try:
            signed_at = int(hdr_ts or "")
            preimage = build_topup_preimage(req.channel_id, signed_at, req.new_deposit_stroops)
        except (ValueError, struct.error, OverflowError) as exc:
            raise HTTPException(400, "Invalid channel_id, new_deposit_stroops, or x-mpp-timestamp") from exc
        if abs(time.time() - signed_at) > MPP_STATUS_MAX_SKEW_SEC:
            raise HTTPException(401, "x-mpp-timestamp is outside the accepted window")
        if not ed25519_verify(pk, preimage, sig):
            raise HTTPException(401, "Invalid top-up authorization signature")
        if req.client_ed25519_pk_hex:
            body_pk = _parse_fixed_hex(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")
            if body_pk.hex() != pk.hex():
                raise HTTPException(401, "Signed key does not match client_ed25519_pk_hex")
        channel = MPP_CHANNELS.get((req.channel_id, pk.hex()))
    else:
        if _require_signed_topup() and not _should_verify_onchain():
            raise HTTPException(
                401,
                "Signed top-up authorization headers (x-mpp-client-pk, x-mpp-timestamp, x-mpp-signature) are required.",
            )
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

    if _should_verify_onchain():
        try:
            onchain = await asyncio.to_thread(
                runtime.channel_verifier.get_verified_channel,
                channel_id=channel.channel_id,
                contract_id=_channel_contract_id(),
                expected_provider=_provider_address(),
                expected_client_pk_hex=channel.client_ed25519_pk_hex,
                min_price_per_token=channel.price_per_token_stroops,
                expected_model_slot=runtime.model_slot,
                expected_tier=MPP_CHANNEL_TIER,
                force_refresh=True,
            )
        except OnChainVerificationError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        if req.new_deposit_stroops > onchain.deposit_stroops:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Requested deposit ({req.new_deposit_stroops}) exceeds confirmed on-chain "
                    f"deposit ({onchain.deposit_stroops})."
                ),
            )
        channel.deposit_stroops = max(channel.deposit_stroops, onchain.deposit_stroops)
    else:
        channel.deposit_stroops = max(channel.deposit_stroops, req.new_deposit_stroops)
    return {
        "ok": True,
        "channel_id": channel.channel_id,
        "deposit_stroops": channel.deposit_stroops,
        "remaining_stroops": channel.remaining_stroops,
        "remaining_tokens": channel.remaining_stroops // channel.price_per_token_stroops,
    }


def _request_stop(state: MppStreamState) -> None:
    """Cancel upstream generation but keep SSE alive through the partial receipt."""
    state.stop_requested = True
    state.voucher_event.set()


@app.post("/api/mpp/stream/{stream_id}/stop")
async def mpp_stop(stream_id: str) -> Dict[str, Any]:
    state = _get_stream(stream_id)
    if state.channel.active_stream_id == stream_id:
        _request_stop(state)
    return {"ok": True, "stream_id": stream_id}


@app.post("/api/mpp/lease/release")
async def mpp_lease_release(req: VaultLeaseReleaseRequest, request: Request) -> Dict[str, Any]:
    """Freeze a vault lease and return the provider-signed `STARCAST_VLT_RL1` release."""
    pk = _parse_fixed_hex(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")
    from_coordinator = vault_gate.authorize_release(
        request.headers, request.method, request.url.path, await request.body(), pk.hex()
    )
    ledger: Optional[int] = None
    if not vault_gate.is_known(req.vault_id, req.lease_id):
        ledger = await asyncio.to_thread(vault_gate.check_unseen_release, req, pk.hex(), from_coordinator)
    session, release = vault_gate.release(req, pk, ledger)
    if session.active_stream_id:
        _request_stop(MPP_STREAMS[session.active_stream_id])
    return release


def _normalize_tool_calls_input(raw_calls: Any) -> List[Dict[str, Any]]:
    if not isinstance(raw_calls, list):
        raise HTTPException(422, "assistant tool_calls must be a list")
    out: List[Dict[str, Any]] = []
    for idx, call in enumerate(raw_calls):
        if not isinstance(call, dict):
            raise HTTPException(422, f"tool_calls[{idx}] must be an object")
        call_type = call.get("type") or "function"
        if call_type != "function":
            raise HTTPException(422, f"tool_calls[{idx}].type must be 'function'")
        fn = call.get("function")
        if not isinstance(fn, dict):
            raise HTTPException(422, f"tool_calls[{idx}].function must be an object")
        name = fn.get("name")
        if not isinstance(name, str) or not name.strip():
            raise HTTPException(422, f"tool_calls[{idx}].function.name must be a non-empty string")
        raw_args = fn.get("arguments")
        if raw_args is None:
            args_str = "{}"
        elif isinstance(raw_args, str):
            args_str = raw_args
        else:
            args_str = json.dumps(raw_args, separators=(",", ":"))
        call_id = call.get("id")
        if call_id is not None and not isinstance(call_id, str):
            raise HTTPException(422, f"tool_calls[{idx}].id must be a string")
        out.append({
            "id": (call_id or f"call_hist_{idx}"),
            "type": "function",
            "function": {"name": name, "arguments": args_str},
        })
    return out


def _extract_text_content(content: Any, *, allow_empty: bool = False) -> Optional[str]:
    if content is None:
        return None
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for idx, item in enumerate(content):
            if not isinstance(item, dict):
                raise HTTPException(422, f"content[{idx}] must be an object")
            if item.get("type") == "text" and isinstance(item.get("text"), str):
                parts.append(item["text"])
            else:
                raise HTTPException(422, f"Unsupported content[{idx}] part type '{item.get('type')}'")
        joined = "".join(parts)
        return joined if (joined or allow_empty) else ""
    raise HTTPException(422, "message content must be a string or list of text content parts")


def _messages(req: MppStreamRequest) -> List[Dict[str, Any]]:
    raw_messages = list(req.messages or [])
    if not raw_messages:
        if not req.prompt or not req.prompt.strip():
            raise HTTPException(422, "Supply a prompt or non-empty messages")
        raw_messages = [{"role": "user", "content": req.prompt}]
    if req.system_prompt:
        raw_messages.insert(0, {"role": "system", "content": req.system_prompt})

    messages: List[Dict[str, Any]] = []
    for raw in raw_messages:
        if not isinstance(raw, dict):
            raise HTTPException(422, "Each message must be an object")
        role_raw = str(raw.get("role") or "").strip().lower()
        role = "system" if role_raw == "developer" else role_raw
        if role in ("system", "user"):
            content = _extract_text_content(raw.get("content"))
            if not isinstance(content, str) or not content.strip():
                raise HTTPException(422, f"Message with role '{role}' requires nonblank string content")
            messages.append({"role": role, "content": content})
        elif role == "assistant":
            content = _extract_text_content(raw.get("content"), allow_empty=True)
            tool_calls = _normalize_tool_calls_input(raw["tool_calls"]) if raw.get("tool_calls") else None
            if (content is None or not content.strip()) and not tool_calls:
                raise HTTPException(422, "assistant message must include nonblank content or tool_calls")
            entry: Dict[str, Any] = {"role": "assistant", "content": content}
            if tool_calls:
                entry["tool_calls"] = tool_calls
            messages.append(entry)
        elif role == "tool":
            tool_call_id = raw.get("tool_call_id")
            if not isinstance(tool_call_id, str) or not tool_call_id.strip():
                raise HTTPException(422, "tool message requires a non-empty tool_call_id")
            content = _extract_text_content(raw.get("content"), allow_empty=True)
            if content is None:
                content = ""
            entry = {"role": "tool", "tool_call_id": tool_call_id, "content": content}
            if isinstance(raw.get("name"), str) and raw["name"].strip():
                entry["name"] = raw["name"]
            messages.append(entry)
        else:
            raise HTTPException(422, "Expected role (system, developer, user, assistant, or tool)")
    return messages


def _validate_tools_and_sampling(
    req: MppStreamRequest,
) -> Tuple[Optional[List[Dict[str, Any]]], Any, Optional[bool], float, float, Optional[Union[str, List[str]]]]:
    tools: Optional[List[Dict[str, Any]]] = None
    tool_names: set[str] = set()
    if req.tools is not None:
        if not isinstance(req.tools, list):
            raise HTTPException(422, "tools must be a list")
        cleaned_tools: List[Dict[str, Any]] = []
        for idx, t in enumerate(req.tools):
            if not isinstance(t, dict) or t.get("type") != "function":
                raise HTTPException(422, f"tools[{idx}] must have type='function'")
            fn = t.get("function")
            if not isinstance(fn, dict) or not isinstance(fn.get("name"), str) or not fn["name"].strip():
                raise HTTPException(422, f"tools[{idx}].function.name must be a non-empty string")
            if "parameters" in fn and fn["parameters"] is not None and not isinstance(fn["parameters"], dict):
                raise HTTPException(422, f"tools[{idx}].function.parameters must be a JSON object")
            tool_names.add(fn["name"].strip())
            cleaned_tools.append(t)
        tools = cleaned_tools or None

    tool_choice = req.tool_choice
    if tool_choice is not None:
        if isinstance(tool_choice, str):
            if tool_choice not in ("auto", "none", "required"):
                raise HTTPException(422, "tool_choice string must be 'auto', 'none', or 'required'")
            if tool_choice == "required" and not tools:
                raise HTTPException(422, "tool_choice='required' requires a non-empty tools list")
        elif isinstance(tool_choice, dict):
            fn = tool_choice.get("function")
            if tool_choice.get("type") != "function" or not isinstance(fn, dict) or not isinstance(fn.get("name"), str) or not fn["name"].strip():
                raise HTTPException(422, "tool_choice object must be {'type': 'function', 'function': {'name': '...'}}")
            chosen_name = fn["name"].strip()
            if not tools or chosen_name not in tool_names:
                raise HTTPException(422, f"tool_choice function '{chosen_name}' is not declared in tools")
        else:
            raise HTTPException(422, "Invalid tool_choice value")

    parallel_tool_calls = req.parallel_tool_calls
    if not tools:
        tool_choice = None
        parallel_tool_calls = None

    if isinstance(req.temperature, bool):
        raise HTTPException(422, "temperature must be a number between 0.0 and 2.0")
    temperature = 0.7 if req.temperature is None else float(req.temperature)
    if not math.isfinite(temperature) or temperature < 0.0 or temperature > 2.0:
        raise HTTPException(422, "temperature must be between 0.0 and 2.0")

    if isinstance(req.top_p, bool):
        raise HTTPException(422, "top_p must be a number in (0.0, 1.0]")
    top_p = 0.85 if req.top_p is None else float(req.top_p)
    if not math.isfinite(top_p) or top_p <= 0.0 or top_p > 1.0:
        raise HTTPException(422, "top_p must be in (0.0, 1.0]")

    stop = req.stop
    if stop is not None:
        if isinstance(stop, str):
            if not stop:
                raise HTTPException(422, "stop sequence must be non-empty")
        elif isinstance(stop, list):
            if len(stop) == 0 or len(stop) > 4 or any(not isinstance(s, str) or not s for s in stop):
                raise HTTPException(422, "stop must be a list of 1 to 4 non-empty strings")
        else:
            raise HTTPException(422, "stop must be a string or list of strings")

    return tools, tool_choice, parallel_tool_calls, temperature, top_p, stop


def _is_vllm_context_overflow(status_code: int, body: str) -> bool:
    if status_code != 400:
        return False
    low = body.lower()
    return any(
        needle in low
        for needle in (
            "context_length_exceeded",
            "maximum context length",
            "max_model_len",
            "too many tokens",
            "longer than the maximum model length",
            "input tokens",
        )
    )


@app.post("/api/mpp/stream")
async def mpp_stream(req: MppStreamRequest):
    if not runtime.ready:
        raise HTTPException(503, "Tier A MPP server is still starting")

    max_tokens_cap = _max_new_tokens_cap()
    if req.max_new_tokens > max_tokens_cap:
        raise HTTPException(422, f"max_new_tokens must be at most {max_tokens_cap}")

    messages = _messages(req)
    tools, tool_choice, parallel_tool_calls, temperature, top_p, stop = _validate_tools_and_sampling(req)
    if tools and tool_choice != "none" and not await asyncio.to_thread(runtime.supports_tools):
        return JSONResponse(
            status_code=400,
            content={
                "error": "tools_unsupported",
                "error_code": "tools_unsupported",
                "detail": (
                    "This provider cannot serve tool calls right now. Its vLLM server must run with "
                    "--enable-auto-tool-choice --tool-call-parser hermes."
                ),
            },
        )

    max_model_len = runtime.effective_max_model_len()
    transport_char_cap = max(512_000, max_model_len * 10)
    # Count characters, not \uXXXX escapes, or Cyrillic and CJK prompts look six times longer.
    approx_chars = len(
        json.dumps({"messages": messages, "tools": tools or []}, separators=(",", ":"), ensure_ascii=False)
    )
    if approx_chars > transport_char_cap:
        return JSONResponse(
            status_code=400,
            content={
                "error": "context_length_exceeded",
                "error_code": "context_length_exceeded",
                "detail": f"Request payload ({approx_chars} chars) exceeds gateway transport limit ({transport_char_cap} chars).",
                "max_model_len": max_model_len,
            },
        )

    # Count prompt tokens BEFORE answering an unpaid probe, so a client never locks a deposit for a
    # prompt that cannot be served, and BEFORE reading or mutating MPP_CHANNELS so the channel
    # admission critical section (active_stream_id, expected_prior_channel_tokens, remaining_stroops,
    # and channel registration) executes synchronously with zero intervening await.
    prompt_tokens = await asyncio.to_thread(runtime.count_prompt_tokens_sync, messages, tools)
    headroom = max_model_len - prompt_tokens
    if headroom < min(req.max_new_tokens, MIN_COMPLETION_HEADROOM):
        return JSONResponse(
            status_code=400,
            content={
                "error": "context_length_exceeded",
                "error_code": "context_length_exceeded",
                "detail": (
                    f"This model's maximum context length is {max_model_len} tokens, "
                    f"but your messages and tools use {prompt_tokens} tokens "
                    f"(leaving {max(0, headroom)} tokens of headroom)."
                ),
                "prompt_tokens": prompt_tokens,
                "max_model_len": max_model_len,
            },
        )

    server_price_floor = _price_per_token_stroops()
    price = req.price_per_token_stroops or server_price_floor
    cadence = min(req.voucher_cadence_tokens, _voucher_cadence_tokens())
    strict_vouchers = _effective_strict_vouchers(req.strict_vouchers)
    if req.vault_lease is not None:
        if req.channel_id is not None or not (req.client_ed25519_pk_hex or "").strip():
            raise VaultError(
                400, "vault_lease_invalid", "Send vault_lease with client_ed25519_pk_hex and without channel_id."
            )
    elif req.channel_id is None or not (req.client_ed25519_pk_hex or "").strip():
        return _build_402_response(price, cadence, req.max_new_tokens)

    pk = _parse_fixed_hex(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")
    if req.simulate_fraud and req.fraud_delta_q10 == 0:
        raise HTTPException(400, "fraud_delta_q10 must be non-zero when simulate_fraud=True")

    lease_session: Optional[VaultLeaseSession] = None
    if req.vault_lease is not None:
        if price < server_price_floor:
            raise VaultError(
                400,
                "price_below_minimum",
                f"price_per_token_stroops is below this provider's price ({server_price_floor})",
            )
        vault_gate.check_ticket(req.vault_lease)
        ledger = await asyncio.to_thread(vault_gate.check_lease_onchain, req.vault_lease, pk.hex())
        # No await from here until the turn is registered, so two turns cannot share a lease.
        channel = lease_session = vault_gate.admit(
            req.vault_lease,
            pk,
            ledger,
            expected_prior_amount=req.expected_prior_lease_amount_stroops,
            prior_voucher=req.prior_voucher,
        )
        if lease_session.remaining_stroops < price:
            return _build_402_response(price, cadence, req.max_new_tokens, "lease_exhausted")
    else:
        # Verify on-chain Soroban channel state BEFORE reading/mutating MPP_CHANNELS so the
        # admission critical section below executes synchronously with zero intervening await.
        onchain_record: Optional[OnChainChannelRecord] = None
        if _should_verify_onchain():
            try:
                onchain_record = await asyncio.to_thread(
                    runtime.channel_verifier.get_verified_channel,
                    channel_id=req.channel_id,
                    contract_id=_channel_contract_id(),
                    expected_provider=_provider_address(),
                    expected_client_pk_hex=pk.hex(),
                    min_price_per_token=server_price_floor,
                    expected_model_slot=runtime.model_slot,
                    expected_tier=MPP_CHANNEL_TIER,
                )
            except OnChainVerificationError as exc:
                if exc.status_code == 402:
                    return _build_402_response(server_price_floor, cadence, req.max_new_tokens, "payment_required")
                raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

        channel = MPP_CHANNELS.get((req.channel_id, pk.hex()))
        is_new_channel = channel is None
        if channel is None:
            if onchain_record is not None:
                admitted_price = onchain_record.price_per_token_stroops
                if req.price_per_token_stroops and req.price_per_token_stroops != admitted_price:
                    raise HTTPException(400, "price_per_token_stroops does not match on-chain channel")
                price = admitted_price
                deposit = onchain_record.deposit_stroops
            else:
                if price < server_price_floor:
                    raise HTTPException(400, f"price_per_token_stroops is below this provider's price ({server_price_floor})")
                deposit = price * req.max_new_tokens if req.deposit_stroops is None else req.deposit_stroops
            channel = MppChannelSession(req.channel_id, pk.hex(), pk, deposit, price)
            if req.prior_voucher is not None:
                pv = req.prior_voucher
                pv_trace = _parse_fixed_hex(pv.trace_root_hex, 32, "prior_voucher.trace_root_hex")
                pv_resp = _parse_fixed_hex(pv.response_hash_hex, 32, "prior_voucher.response_hash_hex")
                pv_sig = _parse_fixed_hex(pv.client_sig_hex, 64, "prior_voucher.client_sig_hex")
                if pv_trace == _ZERO_HASH_32 or pv_resp == _ZERO_HASH_32:
                    raise HTTPException(400, "prior_voucher must be a final settlement voucher with non-zero trace and response hashes")
                if pv.cumulative_amount_stroops != pv.cumulative_tokens * price:
                    raise HTTPException(400, "prior_voucher cumulative_amount_stroops does not match cumulative_tokens * price")
                if pv.cumulative_amount_stroops > channel.deposit_stroops:
                    raise HTTPException(400, "prior_voucher cumulative_amount_stroops exceeds channel deposit")
                voucher_version, _passphrase, net_id, _cid, contract_32 = _voucher_domain_context()
                preimage = build_voucher_preimage_for_version(
                    voucher_version=voucher_version,
                    channel_id=req.channel_id,
                    voucher_seq=pv.voucher_seq,
                    cumulative_tokens=pv.cumulative_tokens,
                    cumulative_amount=pv.cumulative_amount_stroops,
                    trace_root_bytes=pv_trace,
                    response_hash_bytes=pv_resp,
                    network_id_bytes=net_id,
                    channel_contract_id_32=contract_32,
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
            candidate_deposit = channel.deposit_stroops
        else:
            if req.price_per_token_stroops and price != channel.price_per_token_stroops:
                raise HTTPException(400, "Channel token price is fixed")
            if channel.active_stream_id:
                raise HTTPException(409, "A turn is still streaming on this channel")
            price = channel.price_per_token_stroops
            if onchain_record is not None:
                candidate_deposit = max(channel.deposit_stroops, onchain_record.deposit_stroops)
            else:
                candidate_deposit = max(channel.deposit_stroops, req.deposit_stroops or 0)

        if (req.expected_prior_channel_tokens is not None
                and req.expected_prior_channel_tokens != channel.cumulative_tokens_delivered):
            raise HTTPException(409, "Channel total changed. Check the last receipt before continuing.")
        remaining_after_candidate = candidate_deposit - channel.cumulative_tokens_delivered * channel.price_per_token_stroops
        if remaining_after_candidate < price:
            return _build_402_response(price, cadence, req.max_new_tokens, "insufficient_deposit")

        # Commit deposit update only after all validation checks succeed.
        channel.deposit_stroops = candidate_deposit

    effective_max_tokens = min(req.max_new_tokens, channel.remaining_stroops // price, max_tokens_cap, headroom)

    # Preserve the legacy prompt digest for single-prompt calls; include tools when present.
    if req.messages:
        if tools is not None or tool_choice is not None:
            prompt = json.dumps(
                {"messages": messages, "tools": tools or [], "tool_choice": tool_choice},
                sort_keys=True,
                separators=(",", ":"),
            )
        else:
            prompt = json.dumps(messages, sort_keys=True, separators=(",", ":"))
    else:
        prompt = req.prompt or ""

    stream_id = uuid.uuid4().hex[:16]
    prior = channel.cumulative_tokens_delivered
    if lease_session is not None:
        prior_amount = lease_session.cumulative_amount_delivered
        payer_fields = lease_session.turn_fields()
        vault_gate.begin_turn(lease_session)
    else:
        prior_amount = prior * price
        payer_fields = {"channel_id": channel.channel_id, "prior_channel_tokens": prior}
        if is_new_channel:
            MPP_CHANNELS[(req.channel_id, pk.hex())] = channel
    channel.turn_count += 1
    channel.stream_ids.append(stream_id)
    channel.active_stream_id = stream_id
    state = MppStreamState(channel, channel.channel_id, channel.turn_count, prior, prior_amount, price)
    MPP_STREAMS[stream_id] = state
    turn = {
        "stream_id": stream_id,
        **payer_fields,
        "turn_index": state.turn_index,
        "model_slot": runtime.model_slot,
        "model_id": runtime.display_model_id,
        "weights_root": runtime.model_weights_root,
        "prompt_tokens": prompt_tokens,
    }

    def drain_acks() -> List[str]:
        frames = [_format_sse("voucher_ack", a) for a in state.pending_voucher_acks]
        state.pending_voucher_acks.clear()
        return frames

    async def wait_for_voucher(required_tokens: int) -> None:
        required_amount = prior_amount + (required_tokens - prior) * price
        while (
            channel.last_voucher_tokens < required_tokens
            or channel.last_voucher_amount < required_amount
        ) and not state.stop_requested:
            state.voucher_event.clear()
            await state.voucher_event.wait()

    async def event_generator():
        t0 = time.monotonic()
        chunks: List[str] = []
        think_chunks: List[str] = []
        answer_chunks: List[str] = []
        pending_tool_meta: Dict[int, Dict[str, str]] = {}
        emitted_tools: Dict[int, Dict[str, Any]] = {}
        seq = 0
        yield _format_sse(
            "meta",
            {
                **turn,
                "protocol": MPP_PROTOCOL_NAME,
                "price_per_token_stroops": price,
                "deposit_stroops": channel.deposit_stroops,
                **({} if lease_session is None else lease_session.status_fields()),
                "voucher_cadence_tokens": cadence,
                "strict_vouchers": strict_vouchers,
                "max_new_tokens": effective_max_tokens,
                "privacy_tier": MPP_PRIVACY_TIER,
                "simulate_fraud": req.simulate_fraud,
            },
        )

        try:
            upstream_finish_reason: Optional[str] = None
            upstream_context_error: Optional[str] = None

            async def iter_deltas():
                nonlocal upstream_finish_reason, upstream_context_error
                emitted = 0
                if runtime.mock_mode:
                    delay_ms = max(0, int(os.environ.get("MPP_MOCK_TOKEN_DELAY_MS", "2") or "2"))
                    mock_tool = _should_mock_tool_call(messages, tools, tool_choice)
                    if mock_tool is not None:
                        mock_deltas, mock_finish = _mock_stream_tool_deltas(mock_tool, stream_id, effective_max_tokens)
                        for md in mock_deltas:
                            if state.stop_requested or emitted >= effective_max_tokens:
                                break
                            if delay_ms > 0:
                                await asyncio.sleep(delay_ms / 1000.0)
                            if lease_session is not None and lease_session.frozen:
                                break
                            idx = int(md["index"])
                            fn = md["function"]
                            if idx not in emitted_tools:
                                emitted_tools[idx] = {
                                    "id": str(md["id"]),
                                    "type": str(md.get("type") or "function"),
                                    "function": {
                                        "name": str(fn.get("name") or ""),
                                        "arguments": str(fn.get("arguments") or ""),
                                    },
                                }
                            else:
                                emitted_tools[idx]["function"]["name"] += str(fn.get("name") or "")
                                emitted_tools[idx]["function"]["arguments"] += str(fn.get("arguments") or "")
                            emitted += 1
                            yield "", md, False
                        upstream_finish_reason = "stop" if state.stop_requested else mock_finish
                        return

                    mock_tokens, mock_finish = _mock_stream_tokens(prompt, effective_max_tokens)
                    for mock_tok in mock_tokens:
                        if state.stop_requested or emitted >= effective_max_tokens:
                            break
                        if delay_ms > 0:
                            await asyncio.sleep(delay_ms / 1000.0)
                        emitted += 1
                        yield mock_tok, None, False
                    upstream_finish_reason = "stop" if state.stop_requested else mock_finish
                    return

                assert httpx is not None, "httpx package is required for live vLLM mode"
                vllm_payload: Dict[str, Any] = {
                    "model": runtime.vllm_model_id,
                    "messages": messages,
                    "max_tokens": effective_max_tokens,
                    "temperature": temperature,
                    "top_p": top_p,
                    "stream": True,
                }
                if runtime.disable_thinking:
                    vllm_payload["chat_template_kwargs"] = {"enable_thinking": False}
                if stop is not None:
                    vllm_payload["stop"] = stop
                if tools:
                    vllm_payload["tools"] = tools
                    if tool_choice is not None:
                        vllm_payload["tool_choice"] = tool_choice
                    if parallel_tool_calls is not None:
                        vllm_payload["parallel_tool_calls"] = parallel_tool_calls

                async with httpx.AsyncClient(timeout=httpx.Timeout(180.0, connect=10.0)) as client:
                    async with client.stream(
                        "POST",
                        f"{VLLM_BASE_URL}/v1/chat/completions",
                        json=vllm_payload,
                    ) as vresp:
                        status_code = getattr(vresp, "status_code", 200)
                        if isinstance(status_code, int) and status_code >= 400:
                            err_body = ""
                            if hasattr(vresp, "aread"):
                                err_body = (await vresp.aread()).decode("utf-8", errors="replace")
                            if _is_vllm_context_overflow(status_code, err_body):
                                upstream_context_error = sanitize_public_error(
                                    err_body[:400],
                                    fallback="Upstream model rejected prompt for exceeding context length",
                                )
                                return
                            if "--tool-call-parser" in err_body:
                                runtime.tools_confirmed = False  # vLLM was restarted without the flags
                            print(
                                f"[starcast-tier-a] vLLM upstream error status={status_code}: {err_body[:400]}",
                                file=sys.stderr,
                                flush=True,
                            )
                            raise RuntimeError(f"Upstream inference engine returned HTTP {status_code}")
                        vresp.raise_for_status()
                        raw_to_out_idx: Dict[int, int] = {}
                        hit_limit = False
                        async for raw_line in vresp.aiter_lines():
                            if state.stop_requested or hit_limit:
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
                            reasoning_tok = delta.get("reasoning_content")
                            if not isinstance(reasoning_tok, str) or not reasoning_tok:
                                reasoning_tok = delta.get("reasoning")
                            if isinstance(reasoning_tok, str) and reasoning_tok:
                                if emitted >= effective_max_tokens:
                                    upstream_finish_reason = "length"
                                    hit_limit = True
                                    break
                                emitted += 1
                                yield reasoning_tok, None, True
                            tok = delta.get("content")
                            if tok:
                                if emitted >= effective_max_tokens:
                                    upstream_finish_reason = "length"
                                    hit_limit = True
                                    break
                                emitted += 1
                                yield str(tok), None, False
                            tc_deltas = delta.get("tool_calls") or []
                            for tc in tc_deltas:
                                if not isinstance(tc, dict):
                                    continue
                                raw_idx_val = tc.get("index", 0)
                                raw_idx = (
                                    int(raw_idx_val)
                                    if isinstance(raw_idx_val, int) and not isinstance(raw_idx_val, bool) and raw_idx_val >= 0
                                    else 0
                                )
                                tc_id = str(tc["id"]) if isinstance(tc.get("id"), str) and tc["id"] else ""
                                tc_type = str(tc["type"]) if isinstance(tc.get("type"), str) and tc["type"] else ""
                                fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                                fn_name = str(fn["name"]) if isinstance(fn.get("name"), str) else ""
                                fn_args = str(fn["arguments"]) if isinstance(fn.get("arguments"), str) else ""

                                if raw_idx not in raw_to_out_idx:
                                    pending = pending_tool_meta.setdefault(raw_idx, {})
                                    if tc_id and "id" not in pending:
                                        pending["id"] = tc_id
                                    if tc_type and "type" not in pending:
                                        pending["type"] = tc_type
                                    # Never bill metadata-only chunks; promote once real name or arguments arrive.
                                    if not fn_name and not fn_args:
                                        continue
                                    if emitted >= effective_max_tokens:
                                        upstream_finish_reason = "length"
                                        hit_limit = True
                                        break
                                    out_idx = len(emitted_tools)
                                    raw_to_out_idx[raw_idx] = out_idx
                                    resolved_id = pending.get("id") or tc_id or f"call_{stream_id}_{out_idx}"
                                    resolved_type = pending.get("type") or tc_type or "function"
                                    pending_tool_meta.pop(raw_idx, None)
                                    emitted_tools[out_idx] = {
                                        "id": resolved_id,
                                        "type": resolved_type,
                                        "function": {"name": fn_name, "arguments": fn_args},
                                    }
                                    # OpenAI clients append `arguments` from every chunk, so never omit it.
                                    out_fn: Dict[str, str] = {"arguments": fn_args}
                                    if fn_name:
                                        out_fn["name"] = fn_name
                                    out_delta: Dict[str, Any] = {
                                        "index": out_idx,
                                        "id": resolved_id,
                                        "type": resolved_type,
                                        "function": out_fn,
                                    }
                                    emitted += 1
                                    yield "", out_delta, False
                                else:
                                    if not fn_name and not fn_args:
                                        continue
                                    if emitted >= effective_max_tokens:
                                        upstream_finish_reason = "length"
                                        hit_limit = True
                                        break
                                    out_idx = raw_to_out_idx[raw_idx]
                                    emitted_tools[out_idx]["function"]["name"] += fn_name
                                    emitted_tools[out_idx]["function"]["arguments"] += fn_args
                                    out_fn = {"arguments": fn_args}
                                    if fn_name:
                                        out_fn["name"] = fn_name
                                    emitted += 1
                                    yield "", {"index": out_idx, "function": out_fn}, False

            async for tok, tc_delta, in_think in iter_deltas():
                if lease_session is not None and lease_session.frozen:
                    break  # the signed release already fixed this lease's final amount
                seq += 1
                if tok:
                    chunks.append(tok)
                    if in_think:
                        think_chunks.append(tok)
                    else:
                        answer_chunks.append(tok)
                state.tokens_streamed = seq
                total = prior + seq
                spent = prior_amount + seq * price
                channel.cumulative_tokens_delivered = total
                if lease_session is not None:
                    lease_session.cumulative_amount_delivered = spent
                needs_voucher = seq % cadence == 0
                elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))

                token_event: Dict[str, Any] = {
                    "stream_id": stream_id,
                    "seq": seq,
                    "token_text": tok,
                    "turn_tokens": seq,
                    "cumulative_tokens": total,
                    "cumulative_amount_stroops": spent,
                    "elapsed_ms": elapsed_ms,
                    "in_think": in_think,
                    "needs_voucher": needs_voucher,
                }
                if tc_delta is not None:
                    token_event["tool_call_delta"] = tc_delta

                yield _format_sse("token", token_event)

                if strict_vouchers and needs_voucher:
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

            if upstream_context_error is not None:
                yield _format_sse(
                    "error",
                    {
                        "stream_id": stream_id,
                        "error": "context_length_exceeded",
                        "detail": upstream_context_error,
                    },
                )
                return

            # Discard any un-emitted buffered metadata so emitted deltas and hashed tool_calls match exactly.
            pending_tool_meta.clear()
            tool_calls_list = [emitted_tools[i] for i in sorted(emitted_tools.keys())]

            stream_elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))
            full_text = "".join(chunks).strip()
            think_text = "".join(think_chunks).strip()
            answer_text = "".join(answer_chunks).strip() if answer_chunks else ("" if think_chunks else full_text)
            tok_per_sec = round(seq / (stream_elapsed_ms / 1000.0), 2) if seq > 0 else 0.0

            assistant_turn_msg: Dict[str, Any] = (
                {"role": "assistant", "content": full_text or None, "tool_calls": tool_calls_list}
                if tool_calls_list
                else {"role": "assistant", "content": full_text}
            )
            # Capture real 48-layer GPU activations (~35ms) + build BN254 Poseidon2 trace (~1.2s)
            if tools:
                x_layers, cos_sim = await runtime.capture_real_48l_activations(
                    messages + [assistant_turn_msg],
                    tools=tools,
                )
            else:
                x_layers, cos_sim = await runtime.capture_real_48l_activations(
                    messages + [assistant_turn_msg]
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
                tool_calls_list,
            )

            for frame in drain_acks():
                yield frame

            total = prior + seq
            spent = prior_amount + seq * price
            if lease_session is None:
                payer_totals = {
                    "channel_cumulative_tokens": total,
                    "channel_cumulative_amount_stroops": spent,
                }
            else:
                payer_totals = {
                    "lease_cumulative_tokens": total,
                    "lease_cumulative_amount_stroops": spent,
                    **lease_session.status_fields(),
                }
            if state.stop_requested:
                finish_reason = "stop"
            elif upstream_finish_reason == "length" or (not upstream_finish_reason and seq >= effective_max_tokens):
                finish_reason = "length"
            elif tool_calls_list:
                finish_reason = "tool_calls"
            elif upstream_finish_reason == "tool_calls":
                finish_reason = "stop"
            else:
                finish_reason = upstream_finish_reason or "stop"

            accounting = {
                **turn,
                "turn_tokens": seq,
                "turn_amount_stroops": seq * price,
                "tokens_streamed": total,
                **payer_totals,
                "cumulative_amount_stroops": spent,
                "stopped": state.stop_requested,
                "finish_reason": finish_reason,
                "latest_voucher": state.latest_voucher,
            }
            receipt_payload: Dict[str, Any] = {
                **accounting,
                "weights_root": bundle["weights_root"],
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
                "think_text": think_text,
                "answer_text": answer_text,
            }
            if tool_calls_list:
                receipt_payload["tool_calls"] = tool_calls_list
            state.receipt = receipt_payload
            state.dispute_bundle = {
                **bundle,
                **accounting,
                "weights_root": bundle["weights_root"],
                "qproj_cosine_sim": round(cos_sim, 5),
            }
            yield _format_sse("receipt", receipt_payload)

        except Exception as exc:
            print(f"[starcast-tier-a] Unhandled stream error sid={stream_id}: {exc}", file=sys.stderr, flush=True)
            yield _format_sse(
                "error",
                {
                    "stream_id": stream_id,
                    "error": "stream_failed",
                    "detail": sanitize_public_error(str(exc), fallback="Gateway stream failed."),
                },
            )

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
    if req.is_vault:
        return {"ok": True, **vault_gate.accept_voucher(state, req)}
    channel = state.channel
    if req.channel_id != state.channel_id:
        raise HTTPException(status_code=400, detail=f"channel_id mismatch: expected {state.channel_id}, got {req.channel_id}")
    if channel.stream_ids and req.stream_id != channel.stream_ids[-1]:
        raise HTTPException(status_code=400, detail="Cannot submit voucher for a superseded stream_id")

    trace_root_bytes = _parse_fixed_hex(req.trace_root_hex, 32, "trace_root_hex")
    response_hash_bytes = _parse_fixed_hex(req.response_hash_hex, 32, "response_hash_hex")
    sig_bytes = _parse_fixed_hex(req.client_sig_hex, 64, "client_sig_hex")

    if req.cumulative_tokens > channel.cumulative_tokens_delivered:
        raise HTTPException(400, "Voucher exceeds delivered tokens")
    if req.cumulative_amount_stroops > channel.deposit_stroops:
        raise HTTPException(status_code=400, detail="cumulative_amount_stroops exceeds channel deposit")
    expected_amount = req.cumulative_tokens * channel.price_per_token_stroops
    if req.cumulative_amount_stroops != expected_amount:
        raise HTTPException(
            status_code=400,
            detail="cumulative_amount_stroops must equal cumulative_tokens * price_per_token_stroops",
        )

    is_final = (trace_root_bytes != _ZERO_HASH_32) or (response_hash_bytes != _ZERO_HASH_32)
    if is_final:
        if state.receipt is None:
            raise HTTPException(
                status_code=400,
                detail="Final settlement voucher submitted before turn receipt is ready",
            )
        if trace_root_bytes == _ZERO_HASH_32 or response_hash_bytes == _ZERO_HASH_32:
            raise HTTPException(
                status_code=400,
                detail="Final settlement voucher must bind both non-zero trace_root and response_hash",
            )
        if trace_root_bytes.hex() != str(state.receipt.get("trace_root") or "").lower():
            raise HTTPException(
                status_code=400,
                detail="Final voucher trace_root_hex does not match turn receipt",
            )
        if response_hash_bytes.hex() != str(state.receipt.get("response_hash") or "").lower():
            raise HTTPException(
                status_code=400,
                detail="Final voucher response_hash_hex does not match turn receipt",
            )
        if req.cumulative_tokens != int(state.receipt.get("channel_cumulative_tokens", -1)):
            raise HTTPException(
                status_code=400,
                detail="Final voucher cumulative_tokens does not match turn receipt",
            )

    voucher_version, _passphrase, net_id, _cid, contract_32 = _voucher_domain_context()
    valid = ed25519_verify_voucher_for_version(
        voucher_version=voucher_version,
        client_pk_bytes=channel.client_ed25519_pk_bytes,
        channel_id=req.channel_id,
        voucher_seq=req.voucher_seq,
        cumulative_tokens=req.cumulative_tokens,
        cumulative_amount=req.cumulative_amount_stroops,
        trace_root_bytes=trace_root_bytes,
        response_hash_bytes=response_hash_bytes,
        sig_bytes=sig_bytes,
        network_id_bytes=net_id,
        channel_contract_id_32=contract_32,
    )
    if not valid:
        raise HTTPException(status_code=401, detail="Invalid Ed25519 voucher signature")

    ack_payload = {
        "stream_id": req.stream_id,
        "channel_id": req.channel_id,
        "voucher_version": voucher_version,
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
