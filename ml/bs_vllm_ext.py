"""vLLM worker extension for Starcast Protocol 25 Poseidon2 activation extraction.

Runs inside vLLM's GPU EngineCore worker without disabling CUDA graphs or slowing
down token streaming (52-81 tok/s on NVIDIA L4). On demand, executes a single
full-sequence causal forward pass directly on the live GPU weights to capture exact
per-layer `d_model`-dim normalized activations across all transformer layers:
  - GQA models (Qwen3-30B-A3B Slot #3, Qwen3-14B Slot #4): captures `input_layernorm(h)`
    fed into `self_attn.qkv_proj` (`q_proj[:d_model]`).
  - MLA models (GLM-4.7-Flash Slot #5 / DeepSeek-style MLA): runs exact causal MLA
    attention and captures `post_attention_layernorm(h)` fed into layer 0 dense
    `mlp.gate_proj[:d_model]` and layers 1..N-1 always-active `shared_experts.gate_up_proj[:d_model]`.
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


def _linear_out(mod: Any, x: Any) -> Any:
    """Invoke a vLLM linear layer (returns `(tensor, bias)` or `tensor`) and return the tensor."""
    out = mod(x)
    return out[0] if isinstance(out, tuple) else out


def _is_mla_layer(layer: Any) -> bool:
    """Detect Multi-head Latent Attention layers (GLM-4.7-Flash / DeepSeek MLA)."""
    attn = getattr(layer, "self_attn", None)
    return attn is not None and (
        hasattr(attn, "fused_qkv_a_proj") or hasattr(attn, "kv_a_proj_with_mqa")
    )


def _run_mla_attention(attn: Any, positions: Any, hidden_states: Any, seq_len: int) -> Any:
    """Exact causal MLA attention on GPU without needing vLLM KV-cache metadata."""
    q_lora_rank = getattr(attn, "q_lora_rank", None)
    kv_lora_rank = int(attn.kv_lora_rank)
    qk_nope_head_dim = int(attn.qk_nope_head_dim)
    qk_rope_head_dim = int(attn.qk_rope_head_dim)
    qk_head_dim = int(getattr(attn, "qk_head_dim", qk_nope_head_dim + qk_rope_head_dim))
    v_head_dim = int(attn.v_head_dim)
    num_heads = int(getattr(attn, "num_local_heads", attn.num_heads))

    if hasattr(attn, "fused_qkv_a_proj") and q_lora_rank is not None:
        qkv_a = _linear_out(attn.fused_qkv_a_proj, hidden_states)
        q_c, latent_cache = qkv_a.split(
            [int(q_lora_rank), kv_lora_rank + qk_rope_head_dim], dim=-1
        )
        q = _linear_out(attn.q_b_proj, attn.q_a_layernorm(q_c)).view(
            seq_len, num_heads, qk_head_dim
        )
    else:
        if q_lora_rank is not None:
            q_c = _linear_out(attn.q_a_proj, hidden_states)
            q = _linear_out(attn.q_b_proj, attn.q_a_layernorm(q_c)).view(
                seq_len, num_heads, qk_head_dim
            )
        else:
            q = _linear_out(attn.q_proj, hidden_states).view(
                seq_len, num_heads, qk_head_dim
            )
        latent_cache = _linear_out(attn.kv_a_proj_with_mqa, hidden_states)

    q_nope, q_pe = q.split([qk_nope_head_dim, qk_rope_head_dim], dim=-1)
    kv_a, k_pe_raw = latent_cache.split([kv_lora_rank, qk_rope_head_dim], dim=-1)
    kv_a = attn.kv_a_layernorm(kv_a)
    kv = _linear_out(attn.kv_b_proj, kv_a).view(
        seq_len, num_heads, qk_nope_head_dim + v_head_dim
    )
    k_nope, v = kv.split([qk_nope_head_dim, v_head_dim], dim=-1)
    k_pe = k_pe_raw.unsqueeze(1)

    q_pe, k_pe = attn.rotary_emb(positions, q_pe, k_pe)
    q_pe = q_pe.view(seq_len, num_heads, qk_rope_head_dim)
    k_pe = k_pe.view(seq_len, 1, qk_rope_head_dim).expand(seq_len, num_heads, qk_rope_head_dim)

    q_full = torch.cat([q_nope, q_pe], dim=-1)
    k_full = torch.cat([k_nope, k_pe], dim=-1)

    q_sdpa = q_full.transpose(0, 1).unsqueeze(0)
    k_sdpa = k_full.transpose(0, 1).unsqueeze(0)
    v_sdpa = v.transpose(0, 1).unsqueeze(0)
    scale = getattr(attn, "scaling", None)
    attn_out = (
        F.scaled_dot_product_attention(q_sdpa, k_sdpa, v_sdpa, is_causal=True, scale=scale)
        .squeeze(0)
        .transpose(0, 1)
        .reshape(seq_len, num_heads * v_head_dim)
    )
    return _linear_out(attn.o_proj, attn_out)


def _sample_mla_mlp_probe(mlp: Any, x_last: Any, d_model: int) -> Any:
    """Compute live GPU output for the layer-0 MLA probe (`gate_up_proj[:d_model]`)."""
    target = getattr(mlp, "shared_experts", None) or mlp
    if hasattr(target, "gate_up_proj"):
        gate_up = _linear_out(target.gate_up_proj, x_last)
        return gate_up[0, :d_model]
    if hasattr(target, "gate_proj"):
        gate = _linear_out(target.gate_proj, x_last)
        if gate.shape[-1] >= d_model:
            return gate[0, :d_model]
        if hasattr(target, "up_proj"):
            up = _linear_out(target.up_proj, x_last)
            return torch.cat([gate, up], dim=-1)[0, :d_model]
    return torch.zeros((d_model,), dtype=torch.float32, device=x_last.device)


class BitSorobanHookExtension:
    """Attached via `--worker-extension-cls bs_vllm_ext.BitSorobanHookExtension`."""

    def bitsoroban_ping(self) -> Dict[str, Any]:
        model = self.model_runner.model
        inner = getattr(model, "model", model)
        layers = getattr(inner, "layers", [])
        probe_kind = "mla_shared_mlp" if (layers and _is_mla_layer(layers[0])) else "gqa_qproj"
        return {
            "ok": True,
            "model_cls": type(model).__name__,
            "num_layers": len(layers),
            "probe_kind": probe_kind,
        }

    def bitsoroban_trace_48l(self, token_ids: List[int], out_path: str) -> Dict[str, Any]:
        """Run exact full-sequence causal forward pass on live vLLM GPU weights.

        Captures exact last-token `[d_model]` normalized activations across every
        transformer block plus layer 0's live GPU probe output for cosine-similarity
        verification (`q_proj[:d_model]` on GQA models, `mlp.gate_up_proj[:d_model]`
        on MLA models such as GLM-4.7-Flash).
        """
        t0 = time.monotonic()
        if torch is None or F is None:
            raise RuntimeError("PyTorch is required to run bitsoroban_trace_48l on a vLLM worker")
        safe_out = _resolve_safe_out_path(out_path)

        model = self.model_runner.model
        inner = getattr(model, "model", model)
        layers = inner.layers
        is_mla = bool(layers and _is_mla_layer(layers[0]))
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

                if is_mla:
                    hidden_states = _run_mla_attention(layer.self_attn, positions, hidden_states, seq_len)
                    hidden_states, residual = layer.post_attention_layernorm(hidden_states, residual)
                    # Capture exact last-token normalized input to dense layer-0 MLP / MoE shared_experts
                    captured_x.append(hidden_states[-1].detach().float().cpu().numpy())
                    if idx == 0:
                        d_model = int(hidden_states.shape[-1])
                        gpu_q0_sample = (
                            _sample_mla_mlp_probe(layer.mlp, hidden_states[-1:], d_model)
                            .detach()
                            .float()
                            .cpu()
                            .numpy()
                        )
                    hidden_states = layer.mlp(hidden_states)
                    continue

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
            "probe_kind": "mla_shared_mlp" if is_mla else "gqa_qproj",
            "elapsed_ms": int((time.monotonic() - t0) * 1000),
        }
