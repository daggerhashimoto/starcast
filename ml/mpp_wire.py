"""Shared Starcast MPP wire-protocol and cryptographic helpers.

Pure Python (no numpy, torch, or vLLM dependencies) so lightweight relay gateways
such as `bedrock_relay_server.py` stay bit-exact with `colab_qwen30b_vllm_server.py`,
`cli/src/voucher.ts`, and `contracts/mpp-stream-channel`.
"""

from __future__ import annotations

import hashlib
import json
import struct
from typing import Any, Dict, List, Optional, Tuple

# ---------------------------------------------------------------------------
# Wire Constants (bit-exact with Soroban `mpp-stream-channel`)
# ---------------------------------------------------------------------------

MPP_PROTOCOL_NAME = "stellar-mpp-stream-v1"
MPP_PROTOCOL_VERSION = 30
VOUCHER_DOMAIN_TAG = b"BTSR_MPP_VOUCH_1"
MPP_STATUS_DOMAIN_TAG = b"BTSR_MPP_STATUS1"
MPP_STATUS_MAX_SKEW_SEC = 3600
RESPONSE_V2_DOMAIN_TAG = b"\xffSTARCAST_RESP_V2\x00"

DEFAULT_PROVIDER_ADDRESS = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV"
DEFAULT_OPML_JUDGE_V2_ID = "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2"
DEFAULT_MPP_CHANNEL_ID = "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH"


def compute_canonical_response_hash(
    full_text: str,
    tool_calls: Optional[List[Dict[str, Any]]] = None,
) -> str:
    """Compute canonical SHA-256 response_hash matching `cli/src/voucher.ts`.

    Plain-text turns (`not tool_calls`) use `sha256(utf8(full_text))`.
    Tool-call turns hash a non-UTF-8 domain-prefixed length-prefixed binary preimage
    so they can never collide with any UTF-8 plain-text response.
    """
    if not tool_calls:
        return hashlib.sha256(full_text.encode("utf-8")).hexdigest()
    h = hashlib.sha256()
    h.update(RESPONSE_V2_DOMAIN_TAG)
    text_bytes = full_text.encode("utf-8")
    h.update(struct.pack(">I", len(text_bytes)))
    h.update(text_bytes)
    h.update(struct.pack(">I", len(tool_calls)))
    for call in tool_calls:
        fn = call.get("function") if isinstance(call.get("function"), dict) else {}
        for part in (
            str(call.get("id") or ""),
            str(call.get("type") or "function"),
            str(fn.get("name") or ""),
            str(fn.get("arguments") or ""),
        ):
            raw = part.encode("utf-8")
            h.update(struct.pack(">I", len(raw)))
            h.update(raw)
    return h.hexdigest()


# ---------------------------------------------------------------------------
# Exact Ed25519 Verification (`cryptography` -> pure-Python RFC 8032 fallback)
# ---------------------------------------------------------------------------

try:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import (
        Ed25519PublicKey as _CryptoEd25519Pub,
    )

    ED25519_BACKEND = "cryptography"
except Exception:
    _CryptoEd25519Pub = None
    ED25519_BACKEND = "pure_python_rfc8032"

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
    """Build exact 120-byte big-endian `BTSR_MPP_VOUCH_1` preimage."""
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
        channel_id=channel_id,
        voucher_seq=voucher_seq,
        cumulative_tokens=cumulative_tokens,
        cumulative_amount=cumulative_amount,
        trace_root_bytes=trace_root_bytes,
        response_hash_bytes=response_hash_bytes,
    )
    return ed25519_verify(client_pk_bytes, preimage, sig_bytes)


def parse_fixed_hex(val: str, expected_len: int, field_name: str) -> bytes:
    """Parse a fixed-length hex string (optional 0x prefix), raising ValueError on mismatch."""
    cleaned = val.strip()
    if cleaned.startswith(("0x", "0X")):
        cleaned = cleaned[2:]
    try:
        raw = bytes.fromhex(cleaned)
    except ValueError as exc:
        raise ValueError(f"Invalid hex for {field_name}: {exc}") from exc
    if len(raw) != expected_len:
        raise ValueError(
            f"{field_name} must be {expected_len} bytes ({expected_len * 2} hex chars), got {len(raw)}"
        )
    return raw


def format_sse(event: str, data: Dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n"


# ---------------------------------------------------------------------------
# Deterministic Mock Tool-Calling Helpers (shared by offline mock backends)
# ---------------------------------------------------------------------------


def synthesize_mock_tool_args(tool_def: Dict[str, Any]) -> str:
    fn = tool_def.get("function") if isinstance(tool_def.get("function"), dict) else {}
    params = fn.get("parameters") if isinstance(fn.get("parameters"), dict) else {}
    props = params.get("properties") if isinstance(params.get("properties"), dict) else {}
    required = params.get("required") if isinstance(params.get("required"), list) else []
    args: Dict[str, Any] = {}
    keys = [str(k) for k in required if isinstance(k, str)]
    if not keys and props:
        keys = [next(iter(props.keys()))]
    for key in keys:
        spec = props.get(key) if isinstance(props.get(key), dict) else {}
        t = str(spec.get("type") or "string").lower()
        kl = key.lower()
        if "enum" in spec and isinstance(spec["enum"], list) and spec["enum"]:
            args[key] = spec["enum"][0]
        elif t == "integer":
            args[key] = 1
        elif t == "number":
            args[key] = 1
        elif t == "boolean":
            args[key] = True
        elif t == "array":
            args[key] = []
        elif t == "object":
            args[key] = {}
        elif "pattern" in kl or "glob" in kl or "query" in kl:
            args[key] = "*.md"
        elif "path" in kl or "file" in kl:
            args[key] = "README.md"
        elif "cmd" in kl or "command" in kl:
            args[key] = "ls"
        else:
            args[key] = "demo"
    return json.dumps(args, separators=(",", ":"))


def should_mock_tool_call(
    messages: List[Dict[str, Any]],
    tools: Optional[List[Dict[str, Any]]],
    tool_choice: Any,
) -> Optional[Dict[str, Any]]:
    if not tools or tool_choice == "none":
        return None
    forced_name: Optional[str] = None
    if isinstance(tool_choice, dict):
        fn_obj = tool_choice.get("function")
        if isinstance(fn_obj, dict) and isinstance(fn_obj.get("name"), str):
            forced_name = fn_obj["name"]
    last_user_idx = -1
    for i, m in enumerate(messages):
        if m.get("role") == "user":
            last_user_idx = i
    has_tool_after_user = any(m.get("role") == "tool" for m in messages[last_user_idx + 1 :])
    if has_tool_after_user and forced_name is None and tool_choice != "required":
        return None
    if forced_name is not None:
        for t in tools:
            fn = t.get("function") if isinstance(t.get("function"), dict) else {}
            if fn.get("name") == forced_name:
                return t
        return tools[0]
    preferred = ("glob", "read", "list", "grep")
    by_name = {
        str((t.get("function") or {}).get("name") or "").lower(): t
        for t in tools
        if isinstance(t, dict)
    }
    for pname in preferred:
        if pname in by_name:
            return by_name[pname]
    return tools[0]


def mock_stream_tool_deltas(
    tool_def: Dict[str, Any],
    stream_id: str,
    max_new_tokens: int,
) -> Tuple[List[Dict[str, Any]], str]:
    fn = tool_def.get("function") if isinstance(tool_def.get("function"), dict) else {}
    name = str(fn.get("name") or "tool")
    args_json = synthesize_mock_tool_args(tool_def)
    call_id = f"call_mock_{stream_id}_0"
    deltas: List[Dict[str, Any]] = [
        {"index": 0, "id": call_id, "type": "function", "function": {"name": name}},
    ]
    step = 8
    for pos in range(0, len(args_json), step):
        deltas.append({"index": 0, "function": {"arguments": args_json[pos : pos + step]}})
    if max_new_tokens < len(deltas):
        return deltas[:max_new_tokens], "length"
    return deltas, "tool_calls"
