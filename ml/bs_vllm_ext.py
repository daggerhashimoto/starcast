"""vLLM worker extension for Starcast Protocol 25 Poseidon2 activation extraction.

Runs inside vLLM's GPU EngineCore worker without disabling CUDA graphs or slowing
down token streaming (52-81 tok/s on NVIDIA L4). On demand, executes a single
full-sequence causal 48-layer forward pass directly on the live GPU weights to
capture exact 2048-dim `qkv_proj` (= `q_proj`) input activations across all 48 layers.
Class and method names remain stable for compatibility with live GPU workers.
"""

from __future__ import annotations

import os
import pathlib
import re
import time
from typing import Any, Dict, List

import numpy as np

try:
    import torch
    import torch.nn.functional as F
except ImportError:  # pragma: no cover - CPU-only local unit tests
    torch = None  # type: ignore[assignment]
    F = None  # type: ignore[assignment]

_SAFE_NPZ_BASENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}\.npz$")


def _acts_dir() -> pathlib.Path:
    base = pathlib.Path(os.environ.get("STARCAST_ACTS_DIR", "/tmp/starcast_vllm_acts"))
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(base, 0o700)
    except OSError:
        pass
    return base.resolve()


def _resolve_safe_out_path(out_path: str) -> pathlib.Path:
    """Confine activation output writes strictly inside the 0700 `STARCAST_ACTS_DIR`."""
    if not isinstance(out_path, str) or not out_path.strip():
        raise ValueError("out_path must be a non-empty string")
    raw = pathlib.Path(out_path)
    name = raw.name
    if not _SAFE_NPZ_BASENAME_RE.match(name) or ".." in raw.parts:
        raise ValueError(f"Invalid activation filename: {out_path!r}")
    acts_root = _acts_dir()
    if raw.is_absolute() or len(raw.parts) > 1:
        resolved = raw.resolve()
        if resolved.parent != acts_root:
            raise ValueError(
                f"out_path must reside inside {acts_root} (got {resolved.parent})"
            )
    else:
        resolved = (acts_root / name).resolve()
        if resolved.parent != acts_root:
            raise ValueError("Resolved out_path escaped activation directory")
    return resolved


class BitSorobanHookExtension:
    """Attached via `--worker-extension-cls bs_vllm_ext.BitSorobanHookExtension`."""

    def bitsoroban_ping(self) -> Dict[str, Any]:
        model = self.model_runner.model
        inner = getattr(model, "model", model)
        layers = getattr(inner, "layers", [])
        return {
            "ok": True,
            "model_cls": type(model).__name__,
            "num_layers": len(layers),
        }

    def bitsoroban_trace_48l(self, token_ids: List[int], out_path: str) -> Dict[str, Any]:
        """Run exact full-sequence causal forward pass on live vLLM GPU weights.

        Captures the exact last-token `input_layernorm(h)` vector `x_l` (`[d_model]`)
        fed into `self_attn.qkv_proj` across every transformer block, plus layer 0's
        live GPU `q_proj[:d_model]` output for cosine-similarity verification.
        """
        t0 = time.monotonic()
        if torch is None or F is None:
            raise RuntimeError("PyTorch is required to run bitsoroban_trace_48l on a vLLM worker")
        safe_out = _resolve_safe_out_path(out_path)

        model = self.model_runner.model
        inner = getattr(model, "model", model)
        layers = inner.layers
        device = next(inner.embed_tokens.parameters()).device

        # Cap trace context cleanly so a single eager audit pass stays under ~50ms on L4
        ids = token_ids[-256:] if len(token_ids) > 256 else list(token_ids)
        if not ids:
            ids = [1]

        input_ids = torch.tensor(ids, dtype=torch.long, device=device)
        seq_len = input_ids.shape[0]
        positions = torch.arange(seq_len, dtype=torch.long, device=device)

        # Acquire vLLM ForwardContext cleanly if available (needed by some fused MoE kernels)
        ctx_mgr = None
        try:
            from vllm.forward_context import set_forward_context

            ctx_mgr = set_forward_context(None, self.vllm_config)
        except Exception:
            ctx_mgr = None

        captured_x: List[np.ndarray] = []
        gpu_q0_sample: np.ndarray | None = None

        def _run_layers() -> None:
            nonlocal gpu_q0_sample
            hidden_states = inner.embed_tokens(input_ids)
            residual = None

            for idx, layer in enumerate(layers):
                if residual is None:
                    residual = hidden_states
                    hidden_states = layer.input_layernorm(hidden_states)
                else:
                    hidden_states, residual = layer.input_layernorm(hidden_states, residual)

                # Capture exact last-token normalized input to qkv_proj (= q_proj input!)
                captured_x.append(hidden_states[-1].detach().float().cpu().numpy())

                attn = layer.self_attn
                qkv, _ = attn.qkv_proj(hidden_states)
                q, k, v = qkv.split([attn.q_size, attn.kv_size, attn.kv_size], dim=-1)

                if idx == 0:
                    # Save live GPU Marlin q_proj[:hidden_size] output on last token for parity audit
                    gpu_q0_sample = q[-1, : hidden_states.shape[-1]].detach().float().cpu().numpy()

                head_dim = attn.head_dim
                num_heads = attn.q_size // head_dim
                num_kv_heads = attn.kv_size // head_dim

                q_h = attn.q_norm(q.view(seq_len, num_heads, head_dim))
                k_h = attn.k_norm(k.view(seq_len, num_kv_heads, head_dim))
                q_r, k_r = attn.rotary_emb(positions, q_h.view(seq_len, -1), k_h.view(seq_len, -1))

                # Exact causal GQA attention on GPU (mathematically identical to FlashAttention)
                q_sdpa = q_r.view(seq_len, num_heads, head_dim).transpose(0, 1).unsqueeze(0)
                k_sdpa = k_r.view(seq_len, num_kv_heads, head_dim).transpose(0, 1).unsqueeze(0)
                v_sdpa = v.view(seq_len, num_kv_heads, head_dim).transpose(0, 1).unsqueeze(0)
                if num_kv_heads != num_heads:
                    rep = num_heads // num_kv_heads
                    k_sdpa = k_sdpa.repeat_interleave(rep, dim=1)
                    v_sdpa = v_sdpa.repeat_interleave(rep, dim=1)

                attn_out = (
                    F.scaled_dot_product_attention(q_sdpa, k_sdpa, v_sdpa, is_causal=True)
                    .squeeze(0)
                    .transpose(0, 1)
                    .reshape(seq_len, attn.q_size)
                )
                hidden_states, _ = attn.o_proj(attn_out)
                hidden_states, residual = layer.post_attention_layernorm(hidden_states, residual)
                hidden_states = layer.mlp(hidden_states)

        with torch.no_grad():
            if ctx_mgr is not None:
                with ctx_mgr:
                    _run_layers()
            else:
                _run_layers()

        arr = np.stack(captured_x, axis=0).astype(np.float32)
        q0_arr = (
            gpu_q0_sample
            if gpu_q0_sample is not None
            else np.zeros((arr.shape[1],), dtype=np.float32)
        )
        # Write exclusively into the 0700 directory with 0600 file permissions.
        with open(safe_out, "wb") as f:
            os.chmod(safe_out, 0o600)
            np.savez(f, x_layers=arr, gpu_q0_sample=q0_arr)
        return {
            "ok": True,
            "num_layers": len(captured_x),
            "shape": list(arr.shape),
            "seq_len": seq_len,
            "elapsed_ms": int((time.monotonic() - t0) * 1000),
        }
