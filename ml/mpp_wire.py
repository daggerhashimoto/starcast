"""Shared Starcast MPP wire-protocol, security middleware, and cryptographic helpers.

Pure Python (no numpy, torch, or vLLM dependencies) so lightweight relay gateways
such as `bedrock_relay_server.py` stay bit-exact with `colab_qwen30b_vllm_server.py`,
`cli/src/voucher.ts`, and `contracts/mpp-stream-channel`.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import struct
import sys
import time
import urllib.error
import urllib.request
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Callable, Dict, Generic, Iterator, List, Optional, Tuple, TypeVar

# ---------------------------------------------------------------------------
# Wire Constants (bit-exact with Soroban `mpp-stream-channel`)
# ---------------------------------------------------------------------------

MPP_PROTOCOL_NAME = "stellar-mpp-stream-v1"
MPP_PROTOCOL_VERSION = 30
VOUCHER_DOMAIN_TAG = b"BTSR_MPP_VOUCH_1"
VOUCHER_V2_DOMAIN_TAG = b"BTSR_MPP_VOUCH_2"
MPP_STATUS_DOMAIN_TAG = b"BTSR_MPP_STATUS1"
MPP_TOPUP_DOMAIN_TAG = b"BTSR_MPP_TOPUP01"
MPP_STATUS_MAX_SKEW_SEC = 300
RESPONSE_V2_DOMAIN_TAG = b"\xffSTARCAST_RESP_V2\x00"

DEFAULT_PROVIDER_ADDRESS = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV"
DEFAULT_OPML_JUDGE_V2_ID = "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2"
DEFAULT_MPP_CHANNEL_ID = "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH"
DEFAULT_SOROBAN_RPC_URL = "https://soroban-testnet.stellar.org"
DEFAULT_NETWORK_PASSPHRASE = "Test SDF Network ; September 2015"
DEFAULT_VOUCHER_VERSION = 2

CHANNEL_TIER_OPML_VERIFIED = "opml_verified"
CHANNEL_TIER_UNVERIFIED_RELAY = "unverified_relay"


def configured_voucher_version() -> int:
    """Return active MPP voucher protocol version (`1` = 120B v1, `2` = 184B domain-separated v2)."""
    raw = os.environ.get("MPP_VOUCHER_VERSION", "").strip()
    if not raw:
        return DEFAULT_VOUCHER_VERSION
    try:
        ver = int(raw)
    except ValueError as exc:
        raise ValueError(f"Invalid MPP_VOUCHER_VERSION {raw!r}; expected 1 or 2") from exc
    if ver not in (1, 2):
        raise ValueError(f"Unsupported MPP_VOUCHER_VERSION {ver}; expected 1 or 2")
    return ver


def configured_network_passphrase() -> str:
    """Return Stellar network passphrase used to derive the 32-byte `network_id`."""
    return (
        os.environ.get("MPP_NETWORK_PASSPHRASE", "").strip()
        or os.environ.get("STELLAR_NETWORK_PASSPHRASE", "").strip()
        or DEFAULT_NETWORK_PASSPHRASE
    )


def network_id_from_passphrase(passphrase: str) -> bytes:
    """Compute Stellar 32-byte network ID (`sha256(network_passphrase)`)."""
    if not isinstance(passphrase, str) or not passphrase:
        raise ValueError("network_passphrase must be a non-empty string")
    return hashlib.sha256(passphrase.encode("utf-8")).digest()

DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024  # 4 MiB raw HTTP request body limit
DEFAULT_MAX_CHANNELS = 4096
DEFAULT_MAX_STREAMS = 16384
DEFAULT_STATE_TTL_SEC = 24 * 3600
EXPIRY_MARGIN_LEDGERS = 60

_DEFAULT_LOCAL_CORS_REGEX = r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$"

_SENSITIVE_PATTERNS: Tuple[Tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"arn:aws[a-z-]*:[^\s\"',;]+", re.IGNORECASE), "[redacted-arn]"),
    (re.compile(r"https?://(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::\d+)?[^\s\"']*", re.IGNORECASE), "[internal-endpoint]"),
    (re.compile(r"(?:/Users/|/home/|/root/|/content/|/tmp/|/var/)[^\s\"',;]+"), "[internal-path]"),
    (re.compile(r"\b\d{12}\b"), "[redacted-project-id]"),
)


def sanitize_public_error(detail: str, fallback: str = "Upstream provider request failed") -> str:
    """Strip internal paths, AWS ARNs, loopback URLs, and 12-digit project IDs from client errors."""
    cleaned = str(detail or "").strip()
    if not cleaned:
        return fallback
    for pat, repl in _SENSITIVE_PATTERNS:
        cleaned = pat.sub(repl, cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > 320:
        cleaned = cleaned[:317] + "..."
    return cleaned or fallback


def configured_max_body_bytes() -> int:
    raw = os.environ.get("MPP_MAX_BODY_BYTES", "").strip()
    if raw:
        try:
            val = int(raw)
            if val >= 256:
                return val
        except ValueError:
            pass
    return DEFAULT_MAX_BODY_BYTES


def cors_middleware_kwargs() -> Dict[str, Any]:
    """Return strict CORS middleware configuration from `MPP_CORS_ALLOW_ORIGINS`.

    Defaults to loopback-only origins (`localhost` / `127.0.0.1`) so untrusted remote
    websites cannot trigger paid gateway calls from a browser unless explicitly allowed.
    """
    raw = os.environ.get("MPP_CORS_ALLOW_ORIGINS", "").strip()
    if raw:
        origins = [o.strip() for o in raw.split(",") if o.strip()]
        return {
            "allow_origins": origins,
            "allow_methods": ["GET", "POST", "OPTIONS"],
            "allow_headers": [
                "Content-Type",
                "Accept",
                "Authorization",
                "x-mpp-client-pk",
                "x-mpp-timestamp",
                "x-mpp-signature",
            ],
            "expose_headers": ["WWW-Authenticate", "X-MPP-Stream-Id"],
        }
    return {
        "allow_origins": [],
        "allow_origin_regex": _DEFAULT_LOCAL_CORS_REGEX,
        "allow_methods": ["GET", "POST", "OPTIONS"],
        "allow_headers": [
            "Content-Type",
            "Accept",
            "Authorization",
            "x-mpp-client-pk",
            "x-mpp-timestamp",
            "x-mpp-signature",
        ],
        "expose_headers": ["WWW-Authenticate", "X-MPP-Stream-Id"],
    }


# ---------------------------------------------------------------------------
# Pure ASGI HTTP 413 Request Body Size Limit Middleware (SSE-Safe)
# ---------------------------------------------------------------------------


class _PayloadTooLargeError(Exception):
    pass


class MaxBodySizeMiddleware:
    """Enforce a raw HTTP request body byte cap before FastAPI/Pydantic parses JSON.

    Implemented as a pure ASGI middleware (not `BaseHTTPMiddleware`) so SSE
    `StreamingResponse` bodies pass through with zero buffering.
    """

    def __init__(self, app: Any, max_bytes_fn: Callable[[], int] = configured_max_body_bytes) -> None:
        self.app = app
        self._max_bytes_fn = max_bytes_fn

    async def __call__(self, scope: Dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        max_bytes = max(256, int(self._max_bytes_fn()))

        async def _send_413() -> None:
            body = json.dumps(
                {
                    "error": "payload_too_large",
                    "error_code": "payload_too_large",
                    "detail": f"Request body exceeds maximum allowed size of {max_bytes} bytes.",
                    "max_body_bytes": max_bytes,
                },
                separators=(",", ":"),
            ).encode("utf-8")
            await send(
                {
                    "type": "http.response.start",
                    "status": 413,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(body)).encode("ascii")),
                    ],
                }
            )
            await send({"type": "http.response.body", "body": body, "more_body": False})

        # Fast-reject declared oversized Content-Length before reading any body bytes.
        for hdr_name, hdr_val in scope.get("headers") or ():
            if hdr_name.lower() == b"content-length":
                try:
                    if int(hdr_val.decode("ascii").strip()) > max_bytes:
                        await _send_413()
                        return
                except (ValueError, UnicodeDecodeError):
                    pass
                break

        received = 0
        response_started = False

        async def _wrapped_send(message: Dict[str, Any]) -> None:
            nonlocal response_started
            if message.get("type") == "http.response.start":
                response_started = True
            await send(message)

        async def _limited_receive() -> Dict[str, Any]:
            nonlocal received
            msg = await receive()
            if msg.get("type") == "http.request":
                chunk = msg.get("body") or b""
                received += len(chunk)
                if received > max_bytes:
                    raise _PayloadTooLargeError()
            return msg

        try:
            await self.app(scope, _limited_receive, _wrapped_send)
        except _PayloadTooLargeError:
            if not response_started:
                await _send_413()


# ---------------------------------------------------------------------------
# Bounded LRU + TTL Registry (Never Evicts Active Streams/Channels)
# ---------------------------------------------------------------------------

K = TypeVar("K")
V = TypeVar("V")


class BoundedRegistry(Generic[K, V]):
    """Dict-compatible bounded LRU + TTL registry with active-entry pinning."""

    def __init__(
        self,
        max_entries: int,
        ttl_sec: float = DEFAULT_STATE_TTL_SEC,
        can_evict: Optional[Callable[[K, V], bool]] = None,
    ) -> None:
        self.max_entries = max(1, int(max_entries))
        self.ttl_sec = max(1.0, float(ttl_sec))
        self._can_evict = can_evict or (lambda _k, _v: True)
        self._store: "OrderedDict[K, Tuple[float, V]]" = OrderedDict()

    def _evict(self) -> None:
        now = time.monotonic()
        expired_keys = [
            k
            for k, (ts, v) in list(self._store.items())
            if (now - ts) > self.ttl_sec and self._can_evict(k, v)
        ]
        for k in expired_keys:
            self._store.pop(k, None)

        if len(self._store) <= self.max_entries:
            return

        for k, (_ts, v) in list(self._store.items()):
            if len(self._store) <= self.max_entries:
                break
            if self._can_evict(k, v):
                self._store.pop(k, None)

    def get(self, key: K, default: Any = None) -> Any:
        item = self._store.get(key)
        if item is None:
            return default
        ts, val = item
        if (time.monotonic() - ts) > self.ttl_sec and self._can_evict(key, val):
            self._store.pop(key, None)
            return default
        self._store.move_to_end(key)
        self._store[key] = (time.monotonic(), val)
        return val

    def __getitem__(self, key: K) -> V:
        val = self.get(key, _MISSING)
        if val is _MISSING:
            raise KeyError(key)
        return val

    def __setitem__(self, key: K, value: V) -> None:
        self._store[key] = (time.monotonic(), value)
        self._store.move_to_end(key)
        self._evict()

    def pop(self, key: K, *args: Any) -> Any:
        if key in self._store:
            return self._store.pop(key)[1]
        if args:
            return args[0]
        raise KeyError(key)

    def __contains__(self, key: object) -> bool:
        return key in self._store

    def __len__(self) -> int:
        return len(self._store)

    def __iter__(self) -> Iterator[K]:
        return iter(self._store.keys())

    def keys(self) -> List[K]:
        return list(self._store.keys())

    def values(self) -> List[V]:
        return [v for _ts, v in self._store.values()]

    def items(self) -> List[Tuple[K, V]]:
        return [(k, v) for k, (_ts, v) in self._store.items()]

    def clear(self) -> None:
        self._store.clear()


_MISSING = object()


# ---------------------------------------------------------------------------
# Canonical Response Hashing & Voucher Crypto
# ---------------------------------------------------------------------------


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
    """Build exact 120-byte big-endian v1 `BTSR_MPP_VOUCH_1` preimage."""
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


def build_voucher_preimage_v2(
    network_id_bytes: bytes,
    channel_contract_id_32: bytes,
    channel_id: int,
    voucher_seq: int,
    cumulative_tokens: int,
    cumulative_amount: int,
    trace_root_bytes: bytes,
    response_hash_bytes: bytes,
) -> bytes:
    """Build exact 184-byte network- and contract-domain-separated v2 `BTSR_MPP_VOUCH_2` preimage."""
    if len(network_id_bytes) != 32:
        raise ValueError("network_id_bytes must be 32 bytes")
    if len(channel_contract_id_32) != 32:
        raise ValueError("channel_contract_id_32 must be 32 bytes")
    if len(trace_root_bytes) != 32 or len(response_hash_bytes) != 32:
        raise ValueError("trace_root_bytes and response_hash_bytes must be 32 bytes each")
    return (
        VOUCHER_V2_DOMAIN_TAG
        + network_id_bytes
        + channel_contract_id_32
        + int(channel_id).to_bytes(8, "big", signed=False)
        + int(voucher_seq).to_bytes(8, "big", signed=False)
        + int(cumulative_tokens).to_bytes(8, "big", signed=False)
        + int(cumulative_amount).to_bytes(16, "big", signed=True)
        + trace_root_bytes
        + response_hash_bytes
    )


def build_voucher_preimage_for_version(
    *,
    voucher_version: int,
    channel_id: int,
    voucher_seq: int,
    cumulative_tokens: int,
    cumulative_amount: int,
    trace_root_bytes: bytes,
    response_hash_bytes: bytes,
    network_id_bytes: Optional[bytes] = None,
    channel_contract_id: Optional[str] = None,
    channel_contract_id_32: Optional[bytes] = None,
) -> bytes:
    """Build either v1 (120B) or v2 (184B) voucher preimage for the requested version."""
    if voucher_version == 1:
        return build_voucher_preimage(
            channel_id=channel_id,
            voucher_seq=voucher_seq,
            cumulative_tokens=cumulative_tokens,
            cumulative_amount=cumulative_amount,
            trace_root_bytes=trace_root_bytes,
            response_hash_bytes=response_hash_bytes,
        )
    if voucher_version == 2:
        net_id = (
            network_id_bytes
            if network_id_bytes is not None
            else network_id_from_passphrase(configured_network_passphrase())
        )
        if channel_contract_id_32 is not None:
            contract_32 = channel_contract_id_32
        elif channel_contract_id:
            contract_32 = decode_stellar_contract_id_32(channel_contract_id)
        else:
            raise ValueError("channel_contract_id or channel_contract_id_32 is required for v2 vouchers")
        return build_voucher_preimage_v2(
            network_id_bytes=net_id,
            channel_contract_id_32=contract_32,
            channel_id=channel_id,
            voucher_seq=voucher_seq,
            cumulative_tokens=cumulative_tokens,
            cumulative_amount=cumulative_amount,
            trace_root_bytes=trace_root_bytes,
            response_hash_bytes=response_hash_bytes,
        )
    raise ValueError(f"Unsupported voucher_version: {voucher_version}")


def build_topup_preimage(channel_id: int, signed_at: int, new_deposit_stroops: int) -> bytes:
    """Build exact 48-byte big-endian signed top-up preimage (`BTSR_MPP_TOPUP01`)."""
    return (
        MPP_TOPUP_DOMAIN_TAG
        + struct.pack(">QQ", int(channel_id), int(signed_at))
        + int(new_deposit_stroops).to_bytes(16, "big", signed=True)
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


def ed25519_verify_voucher_v2(
    client_pk_bytes: bytes,
    network_id_bytes: bytes,
    channel_contract_id_32: bytes,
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
    preimage = build_voucher_preimage_v2(
        network_id_bytes=network_id_bytes,
        channel_contract_id_32=channel_contract_id_32,
        channel_id=channel_id,
        voucher_seq=voucher_seq,
        cumulative_tokens=cumulative_tokens,
        cumulative_amount=cumulative_amount,
        trace_root_bytes=trace_root_bytes,
        response_hash_bytes=response_hash_bytes,
    )
    return ed25519_verify(client_pk_bytes, preimage, sig_bytes)


def ed25519_verify_voucher_for_version(
    *,
    voucher_version: int,
    client_pk_bytes: bytes,
    channel_id: int,
    voucher_seq: int,
    cumulative_tokens: int,
    cumulative_amount: int,
    trace_root_bytes: bytes,
    response_hash_bytes: bytes,
    sig_bytes: bytes,
    network_id_bytes: Optional[bytes] = None,
    channel_contract_id: Optional[str] = None,
    channel_contract_id_32: Optional[bytes] = None,
) -> bool:
    if len(client_pk_bytes) != 32 or len(sig_bytes) != 64:
        return False
    preimage = build_voucher_preimage_for_version(
        voucher_version=voucher_version,
        channel_id=channel_id,
        voucher_seq=voucher_seq,
        cumulative_tokens=cumulative_tokens,
        cumulative_amount=cumulative_amount,
        trace_root_bytes=trace_root_bytes,
        response_hash_bytes=response_hash_bytes,
        network_id_bytes=network_id_bytes,
        channel_contract_id=channel_contract_id,
        channel_contract_id_32=channel_contract_id_32,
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
# Pure-Python Soroban RPC On-Chain Channel Verifier (`mpp-stream-channel`)
# ---------------------------------------------------------------------------

_STRKEY_VERSION_ED25519 = 6 << 3   # 'G' (48)
_STRKEY_VERSION_CONTRACT = 2 << 3  # 'C' (16)

_CHANNEL_STATUS_NAMES = {
    0: "Open",
    1: "ClosingPending",
    2: "SettledHonest",
    3: "VoidedFraudRefund",
    4: "ExpiredRefunded",
}

_CHANNEL_TIER_NAMES = {
    0: CHANNEL_TIER_OPML_VERIFIED,
    1: CHANNEL_TIER_UNVERIFIED_RELAY,
}


def normalize_channel_tier(raw: Any) -> str:
    """Normalize Soroban `ChannelTier` XDR or string into canonical snake_case tier name."""
    if raw is None:
        return CHANNEL_TIER_OPML_VERIFIED
    if isinstance(raw, int):
        return _CHANNEL_TIER_NAMES.get(raw, f"unknown({raw})")
    if isinstance(raw, list) and raw:
        raw = raw[0]
    cleaned = str(raw).strip()
    lower = cleaned.lower()
    if lower in ("opmlverified", "opml_verified", "0"):
        return CHANNEL_TIER_OPML_VERIFIED
    if lower in ("unverifiedrelay", "unverified_relay", "1"):
        return CHANNEL_TIER_UNVERIFIED_RELAY
    return cleaned or CHANNEL_TIER_OPML_VERIFIED


def decode_stellar_contract_id_32(contract_id: str) -> bytes:
    """Decode a Soroban `C...` StrKey contract address into its verified 32-byte contract hash."""
    return decode_strkey(contract_id, _STRKEY_VERSION_CONTRACT)


def _crc16_xmodem(data: bytes) -> int:
    crc = 0x0000
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
    return crc


def decode_strkey(address: str, expected_version: int) -> bytes:
    raw = base64.b32decode(address.strip().upper())
    if len(raw) != 35:
        raise ValueError(f"Invalid Stellar StrKey length for {address}")
    if raw[0] != expected_version:
        raise ValueError(f"Unexpected StrKey version byte {raw[0]} for {address}")
    expected_crc = struct.pack("<H", _crc16_xmodem(raw[:-2]))
    if raw[-2:] != expected_crc:
        raise ValueError(f"Invalid StrKey CRC checksum for {address}")
    return raw[1:33]


def encode_strkey(version: int, payload32: bytes) -> str:
    if len(payload32) != 32:
        raise ValueError("StrKey payload must be 32 bytes")
    body = bytes([version]) + payload32
    checksum = struct.pack("<H", _crc16_xmodem(body))
    return base64.b32encode(body + checksum).decode("ascii")


def encode_channel_ledger_key_xdr(contract_id: str, channel_id: int) -> str:
    """Encode Soroban `LedgerKey::ContractData` for `DataKey::Channel(channel_id)` as base64 XDR."""
    contract_hash = decode_strkey(contract_id, _STRKEY_VERSION_CONTRACT)
    sym = b"Channel"
    sym_pad = sym + b"\x00" * ((4 - (len(sym) % 4)) % 4)
    xdr = (
        struct.pack(">I", 6)                     # LedgerKeyType::CONTRACT_DATA
        + struct.pack(">I", 1)                   # ScAddressType::CONTRACT
        + contract_hash                          # 32-byte contract hash
        + struct.pack(">I", 16)                  # SCV_VEC
        + struct.pack(">I", 1)                   # optional vec present
        + struct.pack(">I", 2)                   # vec len = 2
        + struct.pack(">II", 15, len(sym))       # SCV_SYMBOL ("Channel")
        + sym_pad
        + struct.pack(">IQ", 5, int(channel_id)) # SCV_U64 (channel_id)
        + struct.pack(">I", 1)                   # ContractDataDurability::PERSISTENT
    )
    return base64.b64encode(xdr).decode("ascii")


class _XdrReader:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0

    def read_u32(self) -> int:
        val = struct.unpack_from(">I", self.data, self.pos)[0]
        self.pos += 4
        return val

    def read_i32(self) -> int:
        val = struct.unpack_from(">i", self.data, self.pos)[0]
        self.pos += 4
        return val

    def read_u64(self) -> int:
        val = struct.unpack_from(">Q", self.data, self.pos)[0]
        self.pos += 8
        return val

    def read_i64(self) -> int:
        val = struct.unpack_from(">q", self.data, self.pos)[0]
        self.pos += 8
        return val

    def read_opaque(self, n: int) -> bytes:
        out = self.data[self.pos : self.pos + n]
        if len(out) != n:
            raise ValueError("Truncated XDR buffer")
        self.pos += n + ((4 - (n % 4)) % 4)
        return out

    def read_var_opaque(self) -> bytes:
        n = self.read_u32()
        return self.read_opaque(n)

    def read_sc_address(self) -> str:
        kind = self.read_u32()
        if kind == 0:  # SC_ADDRESS_TYPE_ACCOUNT
            pk_type = self.read_u32()
            if pk_type != 0:
                raise ValueError(f"Unsupported PublicKeyType {pk_type}")
            return encode_strkey(_STRKEY_VERSION_ED25519, self.read_opaque(32))
        if kind == 1:  # SC_ADDRESS_TYPE_CONTRACT
            return encode_strkey(_STRKEY_VERSION_CONTRACT, self.read_opaque(32))
        raise ValueError(f"Unsupported ScAddressType {kind}")

    def read_scval(self) -> Any:
        tag = self.read_u32()
        if tag == 0:    # SCV_BOOL
            return self.read_u32() != 0
        if tag == 1:    # SCV_VOID
            return None
        if tag == 3:    # SCV_U32
            return self.read_u32()
        if tag == 4:    # SCV_I32
            return self.read_i32()
        if tag in (5, 7, 8):  # SCV_U64 / TIMEPOINT / DURATION
            return self.read_u64()
        if tag == 6:    # SCV_I64
            return self.read_i64()
        if tag == 9:    # SCV_U128
            hi = self.read_u64()
            lo = self.read_u64()
            return (hi << 64) | lo
        if tag == 10:   # SCV_I128
            hi = self.read_i64()
            lo = self.read_u64()
            return (hi << 64) | lo
        if tag == 13:   # SCV_BYTES
            return self.read_var_opaque()
        if tag in (14, 15):  # SCV_STRING / SCV_SYMBOL
            return self.read_var_opaque().decode("utf-8")
        if tag == 16:   # SCV_VEC
            present = self.read_u32()
            if not present:
                return []
            count = self.read_u32()
            return [self.read_scval() for _ in range(count)]
        if tag == 17:   # SCV_MAP
            present = self.read_u32()
            if not present:
                return {}
            count = self.read_u32()
            result: Dict[Any, Any] = {}
            for _ in range(count):
                k = self.read_scval()
                v = self.read_scval()
                result[k] = v
            return result
        if tag == 18:   # SCV_ADDRESS
            return self.read_sc_address()
        raise ValueError(f"Unsupported ScValType {tag}")


@dataclass(frozen=True)
class OnChainChannelRecord:
    channel_id: int
    client: str
    client_ed25519_pk_hex: str
    provider: str
    model_slot: int
    deposit_stroops: int
    price_per_token_stroops: int
    expiry_ledger: int
    status: str  # "Open" | "ClosingPending" | "SettledHonest" | "VoidedFraudRefund" | "ExpiredRefunded"
    latest_ledger: int = 0
    tier: str = CHANNEL_TIER_OPML_VERIFIED  # "opml_verified" | "unverified_relay"


def decode_stream_channel_xdr(entry_xdr_b64: str, latest_ledger: int = 0) -> OnChainChannelRecord:
    """Decode a Soroban `LedgerEntryData::CONTRACT_DATA` `StreamChannel` record."""
    r = _XdrReader(base64.b64decode(entry_xdr_b64))
    entry_type = r.read_u32()
    if entry_type != 6:  # CONTRACT_DATA
        raise ValueError(f"Expected LedgerEntryType CONTRACT_DATA (6), got {entry_type}")
    _ext = r.read_u32()
    _contract = r.read_sc_address()
    _key = r.read_scval()
    _durability = r.read_u32()
    val = r.read_scval()
    if not isinstance(val, dict):
        raise ValueError("Expected StreamChannel ScVal::Map")

    pk_raw = val.get("client_ed25519_pk")
    pk_hex = pk_raw.hex() if isinstance(pk_raw, (bytes, bytearray)) else str(pk_raw or "").lower()
    raw_status = val.get("status")
    if isinstance(raw_status, int):
        status_str = _CHANNEL_STATUS_NAMES.get(raw_status, f"Unknown({raw_status})")
    elif isinstance(raw_status, list) and raw_status:
        status_str = str(raw_status[0])
    else:
        status_str = str(raw_status or "Unknown")

    # Backward-compatible decode: v1 deployed channels lack `tier` -> default OpmlVerified.
    tier_str = normalize_channel_tier(val.get("tier"))

    return OnChainChannelRecord(
        channel_id=int(val["channel_id"]),
        client=str(val["client"]),
        client_ed25519_pk_hex=pk_hex,
        provider=str(val["provider"]),
        model_slot=int(val["model_slot"]),
        deposit_stroops=int(val["deposit"]),
        price_per_token_stroops=int(val["price_per_token"]),
        expiry_ledger=int(val["expiry_ledger"]),
        status=status_str,
        latest_ledger=int(latest_ledger),
        tier=tier_str,
    )


def fetch_onchain_channel(
    channel_id: int,
    contract_id: str,
    rpc_url: Optional[str] = None,
    timeout_sec: float = 10.0,
) -> Optional[OnChainChannelRecord]:
    """Query Soroban RPC `getLedgerEntries` for `mpp-stream-channel::DataKey::Channel(id)`."""
    url = (rpc_url or os.environ.get("MPP_SOROBAN_RPC_URL") or DEFAULT_SOROBAN_RPC_URL).strip()
    key_b64 = encode_channel_ledger_key_xdr(contract_id, channel_id)
    req_body = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "getLedgerEntries",
            "params": {"keys": [key_b64]},
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=req_body,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    if "error" in payload and payload["error"]:
        raise RuntimeError(f"Soroban RPC error: {payload['error']}")
    result = payload.get("result") or {}
    latest_ledger = int(result.get("latestLedger") or 0)
    entries = result.get("entries") or []
    if not entries:
        return None
    xdr_b64 = entries[0].get("xdr")
    if not xdr_b64:
        return None
    return decode_stream_channel_xdr(xdr_b64, latest_ledger=latest_ledger)


class OnChainVerificationError(ValueError):
    """Raised when on-chain Soroban channel state rejects admission or top-up."""

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


class SorobanChannelVerifier:
    """Cached, injectable Soroban RPC verifier for MPP channel admission and top-ups."""

    def __init__(
        self,
        fetch_fn: Optional[Callable[[int, str], Optional[OnChainChannelRecord]]] = None,
        cache_ttl_sec: float = 15.0,
    ) -> None:
        self.fetch_fn: Callable[[int, str], Optional[OnChainChannelRecord]] = fetch_fn or (
            lambda cid, contract_id: fetch_onchain_channel(cid, contract_id)
        )
        self.cache_ttl_sec = cache_ttl_sec
        self._cache: Dict[Tuple[str, int], Tuple[float, OnChainChannelRecord]] = {}

    def clear_cache(self) -> None:
        self._cache.clear()

    def get_verified_channel(
        self,
        *,
        channel_id: int,
        contract_id: str,
        expected_provider: str,
        expected_client_pk_hex: str,
        min_price_per_token: int,
        expected_model_slot: Optional[int] = None,
        expected_tier: Optional[str] = None,
        force_refresh: bool = False,
        expiry_margin_ledgers: int = EXPIRY_MARGIN_LEDGERS,
    ) -> OnChainChannelRecord:
        cache_key = (contract_id, int(channel_id))
        now = time.monotonic()
        record: Optional[OnChainChannelRecord] = None
        if not force_refresh:
            cached = self._cache.get(cache_key)
            if cached is not None and (now - cached[0]) <= self.cache_ttl_sec:
                record = cached[1]

        if record is None:
            try:
                record = self.fetch_fn(int(channel_id), contract_id)
            except OnChainVerificationError:
                raise
            except Exception as exc:
                print(f"[starcast-onchain] Soroban RPC verification failed for ch={channel_id}: {exc}", file=sys.stderr, flush=True)
                raise OnChainVerificationError(
                    503,
                    "Unable to verify payment channel state on Soroban RPC.",
                ) from exc
            if record is None:
                raise OnChainVerificationError(402, f"Payment channel #{channel_id} not found on-chain.")
            self._cache[cache_key] = (now, record)

        if record.status != "Open":
            raise OnChainVerificationError(
                400, f"On-chain channel #{channel_id} is not Open (status={record.status})."
            )
        if record.provider != expected_provider:
            raise OnChainVerificationError(
                400, f"On-chain channel #{channel_id} provider does not match this gateway."
            )
        if record.client_ed25519_pk_hex.lower() != expected_client_pk_hex.lower():
            raise OnChainVerificationError(
                401, f"client_ed25519_pk_hex does not match on-chain channel #{channel_id}."
            )
        if expected_model_slot is not None and record.model_slot != expected_model_slot:
            raise OnChainVerificationError(
                400,
                f"On-chain channel #{channel_id} model_slot ({record.model_slot}) "
                f"does not match gateway slot ({expected_model_slot}).",
            )
        if expected_tier is not None:
            want_tier = normalize_channel_tier(expected_tier)
            got_tier = normalize_channel_tier(record.tier)
            if got_tier != want_tier:
                raise OnChainVerificationError(
                    400,
                    f"On-chain channel #{channel_id} tier ({got_tier}) "
                    f"does not match gateway tier ({want_tier}).",
                )
        if record.price_per_token_stroops < min_price_per_token:
            raise OnChainVerificationError(
                400,
                f"On-chain channel #{channel_id} price_per_token ({record.price_per_token_stroops}) "
                f"is below this provider's price ({min_price_per_token}).",
            )
        if record.deposit_stroops <= 0:
            raise OnChainVerificationError(
                402, f"On-chain channel #{channel_id} has zero deposit."
            )
        if record.latest_ledger > 0 and record.expiry_ledger <= (record.latest_ledger + expiry_margin_ledgers):
            raise OnChainVerificationError(
                400,
                f"On-chain channel #{channel_id} expires at ledger {record.expiry_ledger} "
                f"(within {expiry_margin_ledgers} ledgers of current ledger {record.latest_ledger}).",
            )
        return record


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
        {"index": 0, "id": call_id, "type": "function", "function": {"name": name, "arguments": ""}},
    ]
    step = 8
    for pos in range(0, len(args_json), step):
        deltas.append({"index": 0, "function": {"arguments": args_json[pos : pos + step]}})
    if max_new_tokens < len(deltas):
        return deltas[:max_new_tokens], "length"
    return deltas, "tool_calls"
