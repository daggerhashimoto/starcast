"""Shared Starcast MPP wire-protocol, security middleware, and cryptographic helpers.

Pure Python (no numpy, torch, or vLLM dependencies) so lightweight relay gateways
such as `bedrock_relay_server.py` stay bit-exact with `colab_qwen30b_vllm_server.py`,
`cli/src/voucher.ts`, `contracts/mpp-stream-channel`, and `contracts/mpp-vault`.

Vault lease admission and metering live here too, not in a module of their own: the Colab
supervisor uploads a fixed file list, so the Tier A gateway can only import from this file.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import struct
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Generic, Iterator, List, Mapping, Optional, Sequence, Tuple, TypeVar, Union

from pydantic import BaseModel, Field, field_validator, model_validator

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
DEFAULT_OPML_JUDGE_V2_ID = "CBBLMFOS4RBM6EQLGM5FFHCVUIXERIVB4TEQDA2EDODOHPGU2OXLKRGD"
DEFAULT_MPP_CHANNEL_ID = "CCS4YM2WB4MY3Q6HICSYKR6FQNZRNIBCPWY3RSDZY5Y6Y7PMWN74ZGNZ"
DEFAULT_SOROBAN_RPC_URL = "https://soroban-testnet.stellar.org"
DEFAULT_NETWORK_PASSPHRASE = "Test SDF Network ; September 2015"
DEFAULT_VOUCHER_VERSION = 2

CHANNEL_TIER_OPML_VERIFIED = "opml_verified"
CHANNEL_TIER_UNVERIFIED_RELAY = "unverified_relay"

# Payments, stakes and bonds settle in Circle's USDC. XLM pays only network fees and reserves.
# Amounts named `*_stroops` on the wire are 1e-7 of the token (USDC has 7 decimals, like XLM).
DEFAULT_PAYMENT_TOKEN_ID = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"  # Testnet USDC SAC
DEFAULT_PAYMENT_ASSET_CODE = "USDC"
DEFAULT_PAYMENT_ASSET_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"  # Circle Testnet

# Tokens a gateway sends before it waits for the buyer's next voucher. Each wait costs a network
# round trip: at 8, a reply an L4 writes at 91 tokens/s reached the buyer at about 26.
DEFAULT_VOUCHER_CADENCE_TOKENS = 32
# Longest reply when the buyer names no limit. A host or model with a lower limit still wins.
DEFAULT_MAX_NEW_TOKENS = 4096


def configured_allowed_tokens() -> List[str]:
    """Token contracts this host accepts in a channel or vault, primary first.

    Reads `MPP_ALLOWED_TOKENS`, then `VAULT_ALLOWED_TOKENS` (older name), then the USDC default.
    Empty entries are dropped so a stray comma can never admit a record without a token.
    """
    for env_key in ("MPP_ALLOWED_TOKENS", "VAULT_ALLOWED_TOKENS"):
        tokens = [t.strip() for t in os.environ.get(env_key, "").split(",") if t.strip()]
        if tokens:
            return tokens
    return [DEFAULT_PAYMENT_TOKEN_ID]


def is_allowed_token(token: Optional[str]) -> bool:
    return bool(token) and token in configured_allowed_tokens()


def payment_token_info_fields() -> Dict[str, Any]:
    """What `/api/mpp/info`, 402 challenges and the Coordinator advertise, so clients can refuse a mismatch."""
    return {
        "token_contract_id": configured_allowed_tokens()[0],
        "asset_code": os.environ.get("MPP_ASSET_CODE", "").strip() or DEFAULT_PAYMENT_ASSET_CODE,
    }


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
    (re.compile(r"(?i)\b(?:tvly-[A-Za-z0-9_\-]{8,}|BSA[A-Za-z0-9_\-]{12,})"), "[REDACTED]"),
)

_PUBLIC_ERROR_SECRET_ENVS: Tuple[str, ...] = (
    "STARCAST_TAVILY_API_KEY",
    "STARCAST_EXA_API_KEY",
    "STARCAST_BRAVE_API_KEY",
    "STARCAST_WEB_SEARCH_API_KEY",
    "STARCAST_SEARCH_AUTH_TOKEN",
)


def sanitize_public_error(detail: str, fallback: str = "Upstream provider request failed") -> str:
    """Strip internal paths, AWS ARNs, loopback URLs, search keys, and 12-digit project IDs from client errors."""
    cleaned = str(detail or "").strip()
    if not cleaned:
        return fallback
    for env_name in _PUBLIC_ERROR_SECRET_ENVS:
        secret_val = os.environ.get(env_name, "").strip()
        if secret_val and len(secret_val) >= 6:
            cleaned = cleaned.replace(secret_val, "[REDACTED]")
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


_CORS_ALLOW_HEADERS = (
    "Content-Type",
    "Accept",
    "Authorization",
    "x-mpp-client-pk",
    "x-mpp-timestamp",
    "x-mpp-signature",
    "x-vault-client-pk",
    "x-vault-timestamp",
    "x-vault-signature",
)


def cors_middleware_kwargs(origins_env: str = "MPP_CORS_ALLOW_ORIGINS") -> Dict[str, Any]:
    """Return strict CORS middleware configuration from the `origins_env` variable.

    Defaults to loopback-only origins (`localhost` / `127.0.0.1`) so untrusted remote
    websites cannot trigger paid gateway calls from a browser unless explicitly allowed.
    """
    kwargs: Dict[str, Any] = {
        "allow_origins": [o.strip() for o in os.environ.get(origins_env, "").split(",") if o.strip()],
        "allow_methods": ["GET", "POST", "OPTIONS"],
        "allow_headers": list(_CORS_ALLOW_HEADERS),
        "expose_headers": ["WWW-Authenticate", "X-MPP-Stream-Id"],
    }
    if not kwargs["allow_origins"]:
        kwargs["allow_origin_regex"] = _DEFAULT_LOCAL_CORS_REGEX
    return kwargs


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
        Ed25519PrivateKey as _CryptoEd25519Priv,
        Ed25519PublicKey as _CryptoEd25519Pub,
    )

    ED25519_BACKEND = "cryptography"
except Exception:
    _CryptoEd25519Priv = None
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


def _ed_encode_point(point: Tuple[int, int, int, int]) -> bytes:
    x, y, z, _t = point
    z_inv = pow(z, _ED_P - 2, _ED_P)
    return (((y * z_inv) % _ED_P) | ((((x * z_inv) % _ED_P) & 1) << 255)).to_bytes(32, "little")


def _ed25519_sign_pure(seed32: bytes, message: bytes) -> Tuple[bytes, bytes]:
    """RFC 8032 `(public_key, signature)`."""
    digest = hashlib.sha512(seed32).digest()
    a = (int.from_bytes(digest[:32], "little") & ((1 << 254) - 8)) | (1 << 254)
    pk = _ed_encode_point(_ed_scalar_mul(a, _ED_B))
    r = int.from_bytes(hashlib.sha512(digest[32:] + message).digest(), "little") % _ED_L
    r_enc = _ed_encode_point(_ed_scalar_mul(r, _ED_B))
    k = int.from_bytes(hashlib.sha512(r_enc + pk + message).digest(), "little") % _ED_L
    return pk, r_enc + ((r + k * a) % _ED_L).to_bytes(32, "little")


def ed25519_public_key(seed32: bytes) -> bytes:
    if len(seed32) != 32:
        raise ValueError("Ed25519 seed must be 32 bytes")
    if _CryptoEd25519Priv is not None:
        return _CryptoEd25519Priv.from_private_bytes(seed32).public_key().public_bytes_raw()
    return _ed25519_sign_pure(seed32, b"")[0]


def ed25519_sign(seed32: bytes, message: bytes) -> bytes:
    if len(seed32) != 32:
        raise ValueError("Ed25519 seed must be 32 bytes")
    if _CryptoEd25519Priv is not None:
        return _CryptoEd25519Priv.from_private_bytes(seed32).sign(message)
    return _ed25519_sign_pure(seed32, message)[1]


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
    token: str  # token contract the deposit is held in; no default so no record skips the check
    model_slot: int
    deposit_stroops: int
    price_per_token_stroops: int
    expiry_ledger: int
    status: str  # "Open" | "ClosingPending" | "SettledHonest" | "VoidedFraudRefund" | "ExpiredRefunded"
    latest_ledger: int = 0
    tier: str = CHANNEL_TIER_OPML_VERIFIED  # "opml_verified" | "unverified_relay"


def _decode_contract_data(entry_xdr_b64: str) -> Tuple[str, Any, Any]:
    """Decode a Soroban `LedgerEntryData::CONTRACT_DATA` into `(contract, key, value)`."""
    r = _XdrReader(base64.b64decode(entry_xdr_b64))
    entry_type = r.read_u32()
    if entry_type != 6:  # CONTRACT_DATA
        raise ValueError(f"Expected LedgerEntryType CONTRACT_DATA (6), got {entry_type}")
    _ext = r.read_u32()
    contract = r.read_sc_address()
    key = r.read_scval()
    _durability = r.read_u32()
    return contract, key, r.read_scval()


def decode_stream_channel_xdr(entry_xdr_b64: str, latest_ledger: int = 0) -> OnChainChannelRecord:
    """Decode a Soroban `LedgerEntryData::CONTRACT_DATA` `StreamChannel` record."""
    _contract, _key, val = _decode_contract_data(entry_xdr_b64)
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
    # Every channel version stores `token`; a record without one is malformed, so fail closed.
    token = val.get("token")
    if not isinstance(token, str) or not token:
        raise ValueError("StreamChannel record has no token address")

    return OnChainChannelRecord(
        channel_id=int(val["channel_id"]),
        client=str(val["client"]),
        client_ed25519_pk_hex=pk_hex,
        provider=str(val["provider"]),
        token=token,
        model_slot=int(val["model_slot"]),
        deposit_stroops=int(val["deposit"]),
        price_per_token_stroops=int(val["price_per_token"]),
        expiry_ledger=int(val["expiry_ledger"]),
        status=status_str,
        latest_ledger=int(latest_ledger),
        tier=tier_str,
    )


def _get_ledger_entries(keys_b64: Sequence[str], rpc_url: Optional[str], timeout_sec: float) -> Dict[str, Any]:
    """Call Soroban RPC `getLedgerEntries`. Every returned entry is from the same ledger."""
    url = (rpc_url or os.environ.get("MPP_SOROBAN_RPC_URL") or DEFAULT_SOROBAN_RPC_URL).strip()
    req_body = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "getLedgerEntries",
            "params": {"keys": list(keys_b64)},
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=req_body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "starcast-mpp/1.0",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    if "error" in payload and payload["error"]:
        raise RuntimeError(f"Soroban RPC error: {payload['error']}")
    return payload.get("result") or {}


def fetch_onchain_channel(
    channel_id: int,
    contract_id: str,
    rpc_url: Optional[str] = None,
    timeout_sec: float = 10.0,
) -> Optional[OnChainChannelRecord]:
    """Query Soroban RPC `getLedgerEntries` for `mpp-stream-channel::DataKey::Channel(id)`."""
    result = _get_ledger_entries([encode_channel_ledger_key_xdr(contract_id, channel_id)], rpc_url, timeout_sec)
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
        if not is_allowed_token(record.token):
            raise OnChainVerificationError(
                400,
                f"On-chain channel #{channel_id} holds token {record.token or '(none)'}, "
                f"which this gateway does not accept (accepts {', '.join(configured_allowed_tokens())}).",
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
# Unified Vault (`mpp-vault`) Wire Formats
# Byte-exact with `contracts/mpp-vault/testdata/vault-vectors.json`.
# ---------------------------------------------------------------------------

VAULT_LEASE_DOMAIN_TAG = b"STARCAST_VLT_LS1"
VAULT_VOUCHER_DOMAIN_TAG = b"STARCAST_VLT_VC1"
VAULT_WITHDRAW_DOMAIN_TAG = b"STARCAST_VLT_WD1"
VAULT_RELEASE_DOMAIN_TAG = b"STARCAST_VLT_RL1"
VAULT_AUTH_DOMAIN = "STARCAST_VLT_AUTH1"
VAULT_AUTH_MAX_SKEW_SEC = 300

MOCK_VAULT_CONTRACT_ID = "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH"
# Published test key: mock gateways sign releases with it, and only a mock Coordinator accepts it.
MOCK_PROVIDER_RELEASE_SEED = hashlib.sha256(b"starcast-vault-mock-provider-release").digest()
DEFAULT_MOCK_LEDGER = 1_000_000
DEFAULT_MAX_CHALLENGE_WINDOW_LEDGERS = 17_280  # ~1 day
LEASE_RENEW_PERCENT = 80

_ZERO_HASH_32 = b"\x00" * 32
_STRKEY_VERSION_SEED = 18 << 3  # 'S' (144)
_TIER_U32 = {CHANNEL_TIER_OPML_VERIFIED: 0, CHANNEL_TIER_UNVERIFIED_RELAY: 1}


class VaultError(Exception):
    """A refused vault request, rendered as `{error, error_code, detail, **extra}`."""

    def __init__(self, status_code: int, error_code: str, detail: str, **extra: Any) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.error_code = error_code
        self.detail = detail
        self.extra = extra

    def body(self) -> Dict[str, Any]:
        return {"error": self.error_code, "error_code": self.error_code, "detail": self.detail, **self.extra}


def env_flag(name: str) -> Optional[bool]:
    raw = os.environ.get(name, "").strip().lower()
    if raw in ("1", "true", "yes"):
        return True
    if raw in ("0", "false", "no"):
        return False
    return None


def vault_tier_u32(tier: Union[int, str]) -> int:
    """Map a `LeaseTier` name or discriminant to its on-chain `u32`."""
    if tier in _TIER_U32:
        return _TIER_U32[str(tier)]
    if not isinstance(tier, bool) and tier in (0, 1):
        return int(tier)
    raise ValueError(f"tier must be one of {sorted(_TIER_U32)}")


def vault_tier_name(tier_u32: int) -> str:
    return _CHANNEL_TIER_NAMES[tier_u32]


def encode_address_xdr(address: str) -> bytes:
    """Encode `ScVal::Address` XDR: 44 bytes for `G...` accounts, 40 bytes for `C...` contracts.

    Only the canonical StrKey spelling is accepted. A second spelling of one provider would get
    its own lease counter while hashing to the same on-chain provider.
    """
    if address.startswith("G"):
        version, header = _STRKEY_VERSION_ED25519, struct.pack(">III", 18, 0, 0)
    elif address.startswith("C"):
        version, header = _STRKEY_VERSION_CONTRACT, struct.pack(">II", 18, 1)
    else:
        raise ValueError("Address must be a Stellar G... account or C... contract")
    raw = decode_strkey(address, version)
    if encode_strkey(version, raw) != address:
        raise ValueError("Address is not a canonical StrKey")
    return header + raw


def decode_ed25519_address(address: str) -> bytes:
    """Return the Ed25519 public key inside a `G...` account address."""
    return decode_strkey(address, _STRKEY_VERSION_ED25519)


def provider_xdr_hash(address: str) -> bytes:
    """`SHA-256(provider.to_xdr())`, the provider binding in every vault preimage."""
    return hashlib.sha256(encode_address_xdr(address)).digest()


def _uint_be(value: int, size: int, field_name: str) -> bytes:
    """Encode a non-negative integer. `i128` amounts use size 16 and stay below 2**127."""
    limit = 1 << (127 if size == 16 else size * 8)
    if not 0 <= int(value) < limit:
        raise ValueError(f"{field_name} is out of range")
    return int(value).to_bytes(size, "big")


def _vault_prefix(tag: bytes, network_id_bytes: bytes, vault_contract_id_32: bytes, vault_id: int) -> bytes:
    if len(network_id_bytes) != 32 or len(vault_contract_id_32) != 32:
        raise ValueError("network_id_bytes and vault_contract_id_32 must be 32 bytes each")
    return tag + network_id_bytes + vault_contract_id_32 + _uint_be(vault_id, 8, "vault_id")


def build_vault_lease_preimage(
    *,
    network_id_bytes: bytes,
    vault_contract_id_32: bytes,
    vault_id: int,
    provider: str,
    lease_id: int,
    tier: Union[int, str],
    cap_stroops: int,
    expiry_ledger: int,
) -> bytes:
    """Build the 152-byte Router lease ticket (`STARCAST_VLT_LS1`)."""
    return (
        _vault_prefix(VAULT_LEASE_DOMAIN_TAG, network_id_bytes, vault_contract_id_32, vault_id)
        + provider_xdr_hash(provider)
        + _uint_be(lease_id, 8, "lease_id")
        + _uint_be(vault_tier_u32(tier), 4, "tier")
        + _uint_be(cap_stroops, 16, "cap_stroops")
        + _uint_be(expiry_ledger, 4, "expiry_ledger")
    )


def build_vault_voucher_preimage(
    *,
    network_id_bytes: bytes,
    vault_contract_id_32: bytes,
    vault_id: int,
    provider: str,
    lease_id: int,
    tier: Union[int, str],
    model_slot: int,
    voucher_seq: int,
    cumulative_amount: int,
    trace_root_bytes: bytes,
    response_hash_bytes: bytes,
) -> bytes:
    """Build the 224-byte buyer voucher (`STARCAST_VLT_VC1`)."""
    if len(trace_root_bytes) != 32 or len(response_hash_bytes) != 32:
        raise ValueError("trace_root_bytes and response_hash_bytes must be 32 bytes each")
    return (
        _vault_prefix(VAULT_VOUCHER_DOMAIN_TAG, network_id_bytes, vault_contract_id_32, vault_id)
        + provider_xdr_hash(provider)
        + _uint_be(lease_id, 8, "lease_id")
        + _uint_be(vault_tier_u32(tier), 4, "tier")
        + _uint_be(model_slot, 4, "model_slot")
        + _uint_be(voucher_seq, 8, "voucher_seq")
        + _uint_be(cumulative_amount, 16, "cumulative_amount")
        + trace_root_bytes
        + response_hash_bytes
    )


def build_vault_withdraw_preimage(
    *,
    network_id_bytes: bytes,
    vault_contract_id_32: bytes,
    vault_id: int,
    withdraw_nonce: int,
    max_withdraw_amount: int,
    expiry_ledger: int,
) -> bytes:
    """Build the 116-byte Router instant-withdraw ticket (`STARCAST_VLT_WD1`)."""
    return (
        _vault_prefix(VAULT_WITHDRAW_DOMAIN_TAG, network_id_bytes, vault_contract_id_32, vault_id)
        + _uint_be(withdraw_nonce, 8, "withdraw_nonce")
        + _uint_be(max_withdraw_amount, 16, "max_withdraw_amount")
        + _uint_be(expiry_ledger, 4, "expiry_ledger")
    )


def build_vault_release_preimage(
    *,
    network_id_bytes: bytes,
    vault_contract_id_32: bytes,
    vault_id: int,
    provider: str,
    lease_id: int,
    final_amount_stroops: int,
) -> bytes:
    """Build the 144-byte off-chain provider release (`STARCAST_VLT_RL1`)."""
    return (
        _vault_prefix(VAULT_RELEASE_DOMAIN_TAG, network_id_bytes, vault_contract_id_32, vault_id)
        + provider_xdr_hash(provider)
        + _uint_be(lease_id, 8, "lease_id")
        + _uint_be(final_amount_stroops, 16, "final_amount_stroops")
    )


def sign_vault_lease(seed32: bytes, **fields: Any) -> bytes:
    return ed25519_sign(seed32, build_vault_lease_preimage(**fields))


def verify_vault_lease(public_key: bytes, signature: bytes, **fields: Any) -> bool:
    return ed25519_verify(public_key, build_vault_lease_preimage(**fields), signature)


def sign_vault_voucher(seed32: bytes, **fields: Any) -> bytes:
    return ed25519_sign(seed32, build_vault_voucher_preimage(**fields))


def verify_vault_voucher(public_key: bytes, signature: bytes, **fields: Any) -> bool:
    return ed25519_verify(public_key, build_vault_voucher_preimage(**fields), signature)


def sign_vault_withdraw(seed32: bytes, **fields: Any) -> bytes:
    return ed25519_sign(seed32, build_vault_withdraw_preimage(**fields))


def verify_vault_withdraw(public_key: bytes, signature: bytes, **fields: Any) -> bool:
    return ed25519_verify(public_key, build_vault_withdraw_preimage(**fields), signature)


def sign_vault_release(seed32: bytes, **fields: Any) -> bytes:
    return ed25519_sign(seed32, build_vault_release_preimage(**fields))


def verify_vault_release(public_key: bytes, signature: bytes, **fields: Any) -> bool:
    return ed25519_verify(public_key, build_vault_release_preimage(**fields), signature)


def build_vault_auth_message(method: str, path: str, timestamp: Union[int, str], body: bytes) -> bytes:
    """Build the `STARCAST_VLT_AUTH1` request-signing message. `path` carries no origin or query."""
    digest = hashlib.sha256(body).hexdigest()
    return "\n".join((VAULT_AUTH_DOMAIN, method.upper(), path, str(timestamp), digest)).encode("utf-8")


def sign_vault_auth_headers(
    seed32: bytes, method: str, path: str, body: bytes = b"", timestamp: Optional[int] = None
) -> Dict[str, str]:
    ts = int(time.time()) if timestamp is None else timestamp
    return {
        "X-Vault-Client-Pk": ed25519_public_key(seed32).hex(),
        "X-Vault-Timestamp": str(ts),
        "X-Vault-Signature": ed25519_sign(seed32, build_vault_auth_message(method, path, ts, body)).hex(),
    }


def verify_vault_auth_headers(headers: Mapping[str, str], method: str, path: str, body: bytes) -> str:
    """Verify `STARCAST_VLT_AUTH1` headers and return the signer's public key as lowercase hex."""
    pk_hex, raw_ts, sig_hex = (
        headers.get(name) for name in ("x-vault-client-pk", "x-vault-timestamp", "x-vault-signature")
    )
    if not pk_hex or not raw_ts or not sig_hex:
        raise VaultError(
            401,
            "vault_auth_required",
            "X-Vault-Client-Pk, X-Vault-Timestamp and X-Vault-Signature headers are required.",
        )
    try:
        pk = parse_fixed_hex(pk_hex, 32, "X-Vault-Client-Pk")
        sig = parse_fixed_hex(sig_hex, 64, "X-Vault-Signature")
        if not re.fullmatch(r"[0-9]{1,12}", raw_ts):
            raise ValueError("X-Vault-Timestamp must be unix seconds")
    except ValueError as exc:
        raise VaultError(401, "vault_auth_invalid", str(exc)) from exc
    if abs(time.time() - int(raw_ts)) > VAULT_AUTH_MAX_SKEW_SEC:
        raise VaultError(401, "vault_auth_expired", "X-Vault-Timestamp is outside the accepted window.")
    if not ed25519_verify(pk, build_vault_auth_message(method, path, raw_ts, body), sig):
        raise VaultError(401, "vault_auth_invalid", "Invalid vault request signature.")
    return pk.hex()


def parse_ed25519_seed(raw: str, field_name: str) -> bytes:
    """Parse an Ed25519 seed from 64 hex characters or a Stellar `S...` secret. Never echoes it."""
    cleaned = raw.strip()
    try:
        if cleaned.startswith("S"):
            return decode_strkey(cleaned, _STRKEY_VERSION_SEED)
        seed = bytes.fromhex(cleaned)
    except ValueError:
        seed = b""
    if len(seed) != 32:
        raise ValueError(f"{field_name} must be 64 hex characters or a Stellar S... secret")
    return seed


# ---------------------------------------------------------------------------
# `mpp-vault` Ledger Entries & On-Chain Verifier
# ---------------------------------------------------------------------------

VAULT_STATUS_NAMES = {0: "Active", 1: "Exiting", 2: "Closed"}
LEASE_CLAIM_STATUS_NAMES = {0: "ClosingPending", 1: "SettledHonest", 2: "VoidedFraudRefund"}
MAX_LEDGER_KEYS = 200  # Soroban RPC `getLedgerEntries` limit

VAULT_ACCOUNT_FIELDS = (
    "available_balance",
    "challenge_window_ledgers",
    "client",
    "client_ed25519_pk",
    "exit_unlock_ledger",
    "opened_at_ms",
    "pending_claim_count",
    "status",
    "token",
    "total_deposited",
    "total_pending",
    "total_settled",
    "total_withdrawn",
    "vault_id",
    "withdraw_nonce",
)
LEASE_CLAIM_FIELDS = (
    "cap_stroops",
    "claimed_amount",
    "close_initiated_ledger",
    "lease_expiry_ledger",
    "lease_id",
    "model_slot",
    "opml_job_id",
    "provider",
    "status",
    "tier",
    "vault_id",
    "voucher_seq",
)

LeaseKey = Tuple[str, int]  # (provider, lease_id)


@dataclass(frozen=True)
class OnChainVaultRecord:
    vault_id: int
    client: str
    client_ed25519_pk: bytes
    token: str
    total_deposited: int
    available_balance: int
    total_pending: int
    total_settled: int
    total_withdrawn: int
    challenge_window_ledgers: int
    withdraw_nonce: int
    pending_claim_count: int
    status: str  # "Active" | "Exiting" | "Closed"
    exit_unlock_ledger: int
    opened_at_ms: int


@dataclass(frozen=True)
class OnChainLeaseClaimRecord:
    vault_id: int
    provider: str
    lease_id: int
    tier: str
    model_slot: int
    cap_stroops: int
    lease_expiry_ledger: int
    claimed_amount: int
    voucher_seq: int
    opml_job_id: int
    close_initiated_ledger: int
    status: str  # "ClosingPending" | "SettledHonest" | "VoidedFraudRefund"


@dataclass(frozen=True)
class VaultSnapshot:
    """A vault and its lease claims, all read at `latest_ledger`."""

    vault: OnChainVaultRecord
    latest_ledger: int
    claims: Mapping[LeaseKey, OnChainLeaseClaimRecord] = field(default_factory=dict)


def _scv_u64(value: int) -> bytes:
    return struct.pack(">IQ", 5, int(value))


def _vault_ledger_key_xdr(contract_id: str, variant: bytes, args: Sequence[bytes]) -> str:
    """Encode the persistent `LedgerKey::ContractData` of a `DataKey` enum variant as base64 XDR."""
    symbol = struct.pack(">II", 15, len(variant)) + variant + b"\x00" * (-len(variant) % 4)
    return base64.b64encode(
        struct.pack(">II", 6, 1)  # CONTRACT_DATA, SC_ADDRESS_TYPE_CONTRACT
        + decode_stellar_contract_id_32(contract_id)
        + struct.pack(">III", 16, 1, 1 + len(args))  # SCV_VEC
        + symbol
        + b"".join(args)
        + struct.pack(">I", 1)  # PERSISTENT
    ).decode("ascii")


def encode_vault_ledger_key_xdr(contract_id: str, vault_id: int) -> str:
    """Encode the ledger key of `DataKey::Vault(vault_id)`."""
    return _vault_ledger_key_xdr(contract_id, b"Vault", [_scv_u64(vault_id)])


def encode_lease_claim_ledger_key_xdr(contract_id: str, vault_id: int, provider: str, lease_id: int) -> str:
    """Encode the ledger key of `DataKey::LeaseClaim(vault_id, provider, lease_id)`."""
    return _vault_ledger_key_xdr(
        contract_id, b"LeaseClaim", [_scv_u64(vault_id), encode_address_xdr(provider), _scv_u64(lease_id)]
    )


def _decode_vault_struct(entry_xdr_b64: str, fields: Tuple[str, ...], statuses: Dict[int, str]) -> Dict[str, Any]:
    _contract, _key, value = _decode_contract_data(entry_xdr_b64)
    if not isinstance(value, dict) or tuple(value) != fields:
        raise ValueError("Ledger entry does not match the mpp-vault ABI")
    return {**value, "status": statuses[value["status"]]}


def decode_vault_account_xdr(entry_xdr_b64: str) -> OnChainVaultRecord:
    return OnChainVaultRecord(**_decode_vault_struct(entry_xdr_b64, VAULT_ACCOUNT_FIELDS, VAULT_STATUS_NAMES))


def decode_lease_claim_xdr(entry_xdr_b64: str) -> OnChainLeaseClaimRecord:
    value = _decode_vault_struct(entry_xdr_b64, LEASE_CLAIM_FIELDS, LEASE_CLAIM_STATUS_NAMES)
    return OnChainLeaseClaimRecord(**{**value, "tier": vault_tier_name(value["tier"])})


def fetch_vault_snapshot(
    vault_id: int,
    contract_id: str,
    lease_keys: Sequence[LeaseKey] = (),
    rpc_url: Optional[str] = None,
    timeout_sec: float = 10.0,
) -> Optional[VaultSnapshot]:
    """Read a vault and the claims on `lease_keys` in one RPC call, so they share a ledger.

    Separate calls could see a claim but not the balance it reserved, or the reverse.
    """
    keys = [encode_vault_ledger_key_xdr(contract_id, vault_id)] + [
        encode_lease_claim_ledger_key_xdr(contract_id, vault_id, provider, lease_id)
        for provider, lease_id in lease_keys[: MAX_LEDGER_KEYS - 1]
    ]
    result = _get_ledger_entries(keys, rpc_url, timeout_sec)
    vault: Optional[OnChainVaultRecord] = None
    claims: Dict[LeaseKey, OnChainLeaseClaimRecord] = {}
    for entry in result.get("entries") or []:
        entry_contract, key, _value = _decode_contract_data(entry["xdr"])
        if entry_contract != contract_id:
            raise ValueError("RPC returned an entry of another contract")
        if key[0] == "Vault":
            vault = decode_vault_account_xdr(entry["xdr"])
        else:
            claim = decode_lease_claim_xdr(entry["xdr"])
            claims[(claim.provider, claim.lease_id)] = claim
    if vault is None:
        return None
    if any(record.vault_id != vault_id for record in (vault, *claims.values())):
        raise ValueError("RPC returned an entry of another vault")
    return VaultSnapshot(vault=vault, latest_ledger=int(result["latestLedger"]), claims=claims)


VaultFetchFn = Callable[[int, str, Sequence[LeaseKey]], Optional[VaultSnapshot]]


class SorobanVaultVerifier:
    """Injectable Soroban RPC reader for `mpp-vault` accounts, lease claims, and the current ledger."""

    def __init__(self, fetch_fn: Optional[VaultFetchFn] = None, cache_ttl_sec: float = 0.0) -> None:
        self.fetch_fn: VaultFetchFn = fetch_fn or fetch_vault_snapshot
        self.cache_ttl_sec = cache_ttl_sec
        self._cache: BoundedRegistry[Any, Tuple[float, VaultSnapshot]] = BoundedRegistry(max_entries=1024)
        # Gateways call this from worker threads, and `BoundedRegistry` is not thread-safe.
        self._cache_lock = threading.Lock()

    def clear_cache(self) -> None:
        with self._cache_lock:
            self._cache.clear()

    def get_snapshot(
        self, *, vault_id: int, contract_id: str, lease_keys: Sequence[LeaseKey] = ()
    ) -> VaultSnapshot:
        cache_key = (contract_id, vault_id, tuple(lease_keys))
        with self._cache_lock:
            cached = self._cache.get(cache_key)
        if cached is not None and time.monotonic() - cached[0] < self.cache_ttl_sec:
            return cached[1]
        try:
            snapshot = self.fetch_fn(vault_id, contract_id, lease_keys)
            if snapshot is not None and snapshot.latest_ledger <= 0:
                raise ValueError("RPC did not report the current ledger")
        except Exception as exc:
            print(f"[starcast-vault] Soroban RPC read failed for vault={vault_id}: {exc}", file=sys.stderr, flush=True)
            raise VaultError(503, "vault_rpc_unavailable", "Unable to read vault state from Soroban RPC.") from exc
        if snapshot is None:
            raise VaultError(404, "vault_not_found", f"Vault #{vault_id} was not found on-chain.")
        if self.cache_ttl_sec > 0:
            with self._cache_lock:
                self._cache[cache_key] = (time.monotonic(), snapshot)
        return snapshot


def configured_vault_contract_id(mock_mode: bool) -> str:
    """Return `VAULT_CONTRACT_ID`, or the sample contract offline. Empty when a live host has none."""
    return os.environ.get("VAULT_CONTRACT_ID", "").strip() or (MOCK_VAULT_CONTRACT_ID if mock_mode else "")


def configured_mock_ledger() -> int:
    """Current ledger assumed when nothing is read on-chain. Shared by the Coordinator and gateways."""
    return int(os.environ.get("VAULT_MOCK_LEDGER", "").strip() or DEFAULT_MOCK_LEDGER)


def configured_judge_window() -> Optional[int]:
    """The deployed `opml-judge` challenge window in ledgers, if the operator has set it."""
    raw = os.environ.get("VAULT_JUDGE_CHALLENGE_WINDOW_LEDGERS", "").strip()
    return int(raw) if raw else None


def check_vault_owner(vault: OnChainVaultRecord, client_pk_hex: str) -> None:
    if vault.client_ed25519_pk.hex() != client_pk_hex.lower():
        raise VaultError(403, "client_key_mismatch", f"This key does not sign for vault #{vault.vault_id}.")


def check_vault_active(vault: OnChainVaultRecord) -> None:
    if vault.status != "Active":
        raise VaultError(409, "vault_not_active", f"Vault #{vault.vault_id} is {vault.status}.")


def check_vault_spendable(vault: OnChainVaultRecord, *, client_pk_hex: str, provider: str, tier: str) -> None:
    """Apply the off-chain rules of VAULT_SPEC section 3.6: a host must be able to settle this vault."""
    check_vault_owner(vault, client_pk_hex)
    check_vault_active(vault)
    if provider == vault.client:
        raise VaultError(400, "self_lease_not_allowed", "A vault cannot lease to its own client address.")
    if not is_allowed_token(vault.token):
        raise VaultError(400, "vault_token_not_allowed", "This vault holds a token that hosts do not accept.")
    max_window = int(
        os.environ.get("VAULT_MAX_CHALLENGE_WINDOW_LEDGERS", "").strip() or DEFAULT_MAX_CHALLENGE_WINDOW_LEDGERS
    )
    judge_window = configured_judge_window()
    if tier == CHANNEL_TIER_OPML_VERIFIED and judge_window is not None:
        max_window = min(max_window, judge_window // 2)
    if vault.challenge_window_ledgers > max_window:
        raise VaultError(
            400,
            "challenge_window_too_long",
            f"Vault challenge window ({vault.challenge_window_ledgers} ledgers) exceeds {max_window} for {tier}.",
        )


# ---------------------------------------------------------------------------
# Gateway Vault Leases (shared by the Tier A and Tier B servers)
# ---------------------------------------------------------------------------


class MppPriorVoucherPayload(BaseModel):
    voucher_seq: int = Field(..., ge=1, lt=2**64)
    cumulative_tokens: Optional[int] = Field(default=None, ge=1, lt=2**64)  # required in channel mode
    cumulative_amount_stroops: int = Field(..., ge=1, lt=2**127)
    trace_root_hex: str = Field(..., min_length=64, max_length=66)
    response_hash_hex: str = Field(..., min_length=64, max_length=66)
    client_sig_hex: str = Field(..., min_length=128, max_length=130)
    model_slot: Optional[int] = Field(default=None, ge=0, lt=2**32)


class MppVoucherRequest(BaseModel):
    """A channel voucher (`channel_id`) or a vault voucher (`vault_id` + `lease_id`)."""

    stream_id: str = Field(..., min_length=1, max_length=128)
    channel_id: Optional[int] = Field(default=None, ge=0, lt=2**64)
    vault_id: Optional[int] = Field(default=None, ge=0, lt=2**64)
    lease_id: Optional[int] = Field(default=None, ge=0, lt=2**64)
    model_slot: Optional[int] = Field(default=None, ge=0, lt=2**32)
    voucher_seq: int = Field(..., ge=1, lt=2**64)
    cumulative_tokens: Optional[int] = Field(default=None, ge=0, lt=2**64)
    cumulative_amount_stroops: int = Field(..., ge=0, lt=2**127)
    trace_root_hex: str = Field(..., min_length=64, max_length=66)
    response_hash_hex: str = Field(..., min_length=64, max_length=66)
    client_sig_hex: str = Field(..., min_length=128, max_length=130)

    @property
    def is_vault(self) -> bool:
        return self.vault_id is not None

    @model_validator(mode="after")
    def _exactly_one_payment_mode(self) -> "MppVoucherRequest":
        if self.is_vault:
            if self.lease_id is None or self.channel_id is not None:
                raise ValueError("a vault voucher needs vault_id and lease_id, and no channel_id")
        elif self.channel_id is None or self.cumulative_tokens is None or self.lease_id is not None:
            raise ValueError("a channel voucher needs channel_id and cumulative_tokens, and no lease_id")
        return self


class VaultLeasePayload(BaseModel):
    """A Router-signed `STARCAST_VLT_LS1` ticket as returned by the Lease Coordinator."""

    vault_id: int = Field(..., ge=0, lt=2**64)
    vault_contract_id: str
    provider: str
    lease_id: int = Field(..., ge=0, lt=2**64)
    tier: str
    cap_stroops: int = Field(..., ge=1, lt=2**127)
    expiry_ledger: int = Field(..., ge=0, lt=2**32)
    router_signer_pk_hex: str = Field(..., min_length=64, max_length=66)
    router_sig_hex: str = Field(..., min_length=128, max_length=130)

    @field_validator("tier")
    @classmethod
    def _known_tier(cls, value: str) -> str:
        return vault_tier_name(vault_tier_u32(value))


class MppPaymentFields(BaseModel):
    """How a `/api/mpp/stream` turn is paid: a 1-to-1 channel or a vault lease."""

    channel_id: Optional[int] = Field(default=None, ge=0, lt=2**64)
    vault_lease: Optional[VaultLeasePayload] = None
    expected_prior_lease_amount_stroops: Optional[int] = Field(default=None, ge=0, lt=2**127)
    prior_voucher: Optional[MppPriorVoucherPayload] = None

    @model_validator(mode="after")
    def _channel_prior_voucher_needs_tokens(self) -> "MppPaymentFields":
        if self.vault_lease is None and self.prior_voucher and self.prior_voucher.cumulative_tokens is None:
            raise ValueError("prior_voucher.cumulative_tokens is required in channel mode")
        return self


class VaultLeaseReleaseRequest(BaseModel):
    vault_id: int = Field(..., ge=0, lt=2**64)
    lease_id: int = Field(..., ge=0, lt=2**64)
    client_ed25519_pk_hex: str = Field(..., min_length=64, max_length=66)
    vault_lease: Optional[VaultLeasePayload] = None


@dataclass
class VaultLeaseSession:
    """Rolling spend on one lease across every chat it funds.

    Shares the bookkeeping attributes of the gateways' `MppChannelSession`, so one stream loop
    serves both. Spend is counted in stroops because models on one lease can have different prices.
    """

    lease: VaultLeasePayload
    client_ed25519_pk_hex: str
    client_ed25519_pk_bytes: bytes
    evictable_after: float
    cumulative_tokens_delivered: int = 0
    cumulative_amount_delivered: int = 0
    last_voucher_seq: int = 0
    last_voucher_tokens: int = 0
    last_voucher_amount: int = 0
    latest_voucher: Optional[Dict[str, Any]] = None
    latest_settlement_voucher: Optional[Dict[str, Any]] = None  # only final vouchers settle on-chain
    turn_count: int = 0
    stream_ids: List[str] = field(default_factory=list)
    active_stream_id: Optional[str] = None
    frozen: bool = False
    offered_amount: int = 0  # a relay's final charge that the client has neither paid nor declined

    channel_id = None  # not a dataclass field: marks the session as vault-funded

    @property
    def key(self) -> Tuple[int, int, str]:
        return (self.lease.vault_id, self.lease.lease_id, self.client_ed25519_pk_hex)

    @property
    def deposit_stroops(self) -> int:
        return self.lease.cap_stroops

    @property
    def remaining_stroops(self) -> int:
        return self.lease.cap_stroops - self.cumulative_amount_delivered - self.offered_amount

    def status_fields(self) -> Dict[str, Any]:
        """Headroom hints sent with every `voucher_ack` and `receipt`."""
        return {
            "lease_remaining_stroops": self.remaining_stroops,
            "lease_renew_suggested": (
                (self.lease.cap_stroops - self.remaining_stroops) * 100
                >= self.lease.cap_stroops * LEASE_RENEW_PERCENT
            ),
        }

    def turn_fields(self) -> Dict[str, Any]:
        return {
            "channel_id": None,
            "vault_id": self.lease.vault_id,
            "lease_id": self.lease.lease_id,
            "cap_stroops": self.lease.cap_stroops,
            "prior_lease_tokens": self.cumulative_tokens_delivered,
            "prior_lease_amount_stroops": self.cumulative_amount_delivered,
        }


class VaultLeaseGate:
    """Admits, meters, and releases vault leases for one gateway.

    Methods that touch `leases` never block, so they are atomic on the gateway's event loop.
    `check_lease_onchain` does block and must run in a thread before `admit`.
    """

    def __init__(
        self,
        *,
        tier: str,
        provider_address: Callable[[], str],
        model_slot: Callable[[], int],
        mock_mode: Callable[[], bool],
        verify_onchain: Callable[[], bool],
        max_leases: int = DEFAULT_MAX_CHANNELS,
    ) -> None:
        self.tier = tier
        self.provider_address = provider_address
        self.model_slot = model_slot
        self.mock_mode = mock_mode
        # A live gateway always checks the chain: without it, expiry would be judged by the mock ledger.
        self.verify_onchain = (
            lambda: not mock_mode() or verify_onchain() or env_flag("VAULT_VERIFY_ONCHAIN") is True
        )
        self.verifier = SorobanVaultVerifier(cache_ttl_sec=15.0)
        self.leases: BoundedRegistry[Tuple[int, int, str], VaultLeaseSession] = BoundedRegistry(
            max_entries=max_leases,
            # A lease dropped before its deadline could be replayed from zero, or streamed after release.
            can_evict=lambda _k, s: s.active_stream_id is None and time.monotonic() > s.evictable_after,
        )

    # -- Configuration ------------------------------------------------------

    def contract_id(self) -> str:
        return configured_vault_contract_id(self.mock_mode())

    def lease_signer_pk_hex(self) -> str:
        return os.environ.get("VAULT_LEASE_SIGNER_PK_HEX", "").strip().lower()

    def info_fields(self) -> Dict[str, Any]:
        contract_id, signer = self.contract_id(), self.lease_signer_pk_hex()
        return {
            "supports_vault": self.mock_mode() or bool(contract_id and signer),
            "vault_contract_id": contract_id,
            "lease_signer_pk_hex": signer,
        }

    def _domain(self) -> Dict[str, bytes]:
        try:
            contract_32 = decode_stellar_contract_id_32(self.contract_id())
        except ValueError as exc:
            raise VaultError(503, "vault_not_configured", "This gateway has no valid VAULT_CONTRACT_ID.") from exc
        return {
            "network_id_bytes": network_id_from_passphrase(configured_network_passphrase()),
            "vault_contract_id_32": contract_32,
        }

    # -- Admission ----------------------------------------------------------

    def check_ticket(self, lease: VaultLeasePayload) -> None:
        """Verify that the Router issued this ticket for this gateway."""
        domain = self._domain()
        signers = {self.lease_signer_pk_hex(), os.environ.get("VAULT_PREV_LEASE_SIGNER_PK_HEX", "").strip().lower()}
        signers.discard("")
        if not signers:
            raise VaultError(503, "vault_not_configured", "This gateway has no VAULT_LEASE_SIGNER_PK_HEX.")
        if lease.tier != self.tier:
            raise VaultError(
                400, "vault_tier_mismatch", f"Lease tier ({lease.tier}) does not match gateway tier ({self.tier})."
            )
        if lease.vault_contract_id != self.contract_id():
            raise VaultError(400, "vault_lease_invalid", "Lease is for a different vault contract.")
        if lease.provider != self.provider_address():
            raise VaultError(400, "vault_lease_invalid", "Lease provider does not match this gateway.")
        try:
            signer = parse_fixed_hex(lease.router_signer_pk_hex, 32, "router_signer_pk_hex")
            sig = parse_fixed_hex(lease.router_sig_hex, 64, "router_sig_hex")
        except ValueError as exc:
            raise VaultError(400, "vault_lease_invalid", str(exc)) from exc
        if signer.hex() not in signers:
            raise VaultError(400, "vault_lease_invalid", "router_signer_pk_hex is not a trusted lease signer.")
        if not verify_vault_lease(
            signer,
            sig,
            **domain,
            vault_id=lease.vault_id,
            provider=lease.provider,
            lease_id=lease.lease_id,
            tier=lease.tier,
            cap_stroops=lease.cap_stroops,
            expiry_ledger=lease.expiry_ledger,
        ):
            raise VaultError(401, "invalid_router_signature", "Invalid Router signature on vault lease.")

    def check_lease_onchain(self, lease: VaultLeasePayload, client_pk_hex: str) -> int:
        """Check expiry and, in live mode, the vault itself. Blocking. Returns the current ledger."""
        if not self.verify_onchain():
            ledger = configured_mock_ledger()
        else:
            key = (lease.provider, lease.lease_id)
            snapshot = self.verifier.get_snapshot(
                vault_id=lease.vault_id, contract_id=lease.vault_contract_id, lease_keys=(key,)
            )
            check_vault_spendable(
                snapshot.vault, client_pk_hex=client_pk_hex, provider=lease.provider, tier=lease.tier
            )
            if key in snapshot.claims:
                raise VaultError(409, "lease_claimed", "This lease was already claimed on-chain. Request a new one.")
            if snapshot.vault.available_balance < lease.cap_stroops:
                raise VaultError(409, "insufficient_vault_balance", "Vault balance no longer covers this lease.")
            ledger = snapshot.latest_ledger
        if ledger > lease.expiry_ledger:
            raise VaultError(400, "vault_lease_expired", f"Lease expired at ledger {lease.expiry_ledger}.")
        return ledger

    def _sessions(self, vault_id: int, lease_id: int) -> List[VaultLeaseSession]:
        return [s for (vid, lid, _pk), s in self.leases.items() if (vid, lid) == (vault_id, lease_id)]

    def _new_session(self, lease: VaultLeasePayload, client_pk: bytes, ledger: int) -> VaultLeaseSession:
        grace = int(os.environ.get("VAULT_CLAIM_GRACE_LEDGERS", "").strip() or 60)
        # Ledgers close in 5-6 s. Assume 8 s so a slow network cannot free the entry early.
        ttl_sec = min((lease.expiry_ledger - ledger + grace) * 8.0, DEFAULT_STATE_TTL_SEC)
        return VaultLeaseSession(lease, client_pk.hex(), client_pk, time.monotonic() + ttl_sec)

    def _store(self, session: VaultLeaseSession) -> None:
        self.leases[session.key] = session
        if len(self.leases) > self.leases.max_entries:
            self.leases.pop(session.key)
            raise VaultError(503, "gateway_busy", "This gateway is tracking too many open leases.")

    def admit(
        self,
        lease: VaultLeasePayload,
        client_pk: bytes,
        ledger: int,
        *,
        expected_prior_amount: Optional[int] = None,
        prior_voucher: Optional[MppPriorVoucherPayload] = None,
    ) -> VaultLeaseSession:
        """Return the lease's rolling session, without storing a new one. Call `begin_turn` next."""
        existing = self._sessions(lease.vault_id, lease.lease_id)
        if any(s.client_ed25519_pk_hex != client_pk.hex() for s in existing):
            raise VaultError(403, "client_key_mismatch", "This lease belongs to another client key.")
        if any(s.frozen for s in existing):
            raise VaultError(409, "lease_released", "This lease was released. Request a new one.")
        session = self.leases.get((lease.vault_id, lease.lease_id, client_pk.hex()))
        if session is None:
            session = self._new_session(lease, client_pk, ledger)
            if prior_voucher is not None:
                self._restore(session, prior_voucher)
        elif (lease.cap_stroops, lease.expiry_ledger) != (session.lease.cap_stroops, session.lease.expiry_ledger):
            raise VaultError(400, "vault_lease_invalid", "Lease terms changed since its first turn.")
        elif session.active_stream_id:
            raise VaultError(
                409, "lease_busy", "A turn is still streaming on this lease. Use a second lease for parallel chats."
            )
        if expected_prior_amount is not None and expected_prior_amount != session.cumulative_amount_delivered:
            raise VaultError(
                409, "lease_total_mismatch", "Lease total changed. Check the last receipt before continuing."
            )
        return session

    def begin_turn(self, session: VaultLeaseSession) -> None:
        session.offered_amount = 0
        if session.key not in self.leases:
            self._store(session)

    def _restore(self, session: VaultLeaseSession, prior: MppPriorVoucherPayload) -> None:
        """Rehydrate lease totals after a gateway restart from the buyer's last final voucher."""
        trace_root, response_hash, sig = self._parse_voucher_hex(prior)
        if trace_root == _ZERO_HASH_32 or response_hash == _ZERO_HASH_32:
            raise VaultError(400, "vault_voucher_invalid", "prior_voucher must be a final settlement voucher.")
        if prior.cumulative_amount_stroops > session.lease.cap_stroops:
            raise VaultError(400, "vault_voucher_invalid", "prior_voucher exceeds the lease cap.")
        self._verify_voucher_sig(session, prior, trace_root, response_hash, sig)
        tokens = prior.cumulative_tokens or 0
        session.cumulative_tokens_delivered = session.last_voucher_tokens = tokens
        session.cumulative_amount_delivered = session.last_voucher_amount = prior.cumulative_amount_stroops
        session.last_voucher_seq = prior.voucher_seq
        session.turn_count = 1
        session.latest_voucher = session.latest_settlement_voucher = {
            "stream_id": "restored-prior-voucher",
            "vault_id": session.lease.vault_id,
            "lease_id": session.lease.lease_id,
            "model_slot": self.model_slot(),
            "voucher_seq": prior.voucher_seq,
            "cumulative_tokens": tokens,
            "cumulative_amount_stroops": prior.cumulative_amount_stroops,
            "verified_ed25519": True,
            "is_final_settlement_voucher": True,
            "trace_root_hex": trace_root.hex(),
            "response_hash_hex": response_hash.hex(),
            "client_sig_hex": sig.hex(),
        }

    # -- Vouchers -----------------------------------------------------------

    @staticmethod
    def _parse_voucher_hex(voucher: Any) -> Tuple[bytes, bytes, bytes]:
        try:
            return (
                parse_fixed_hex(voucher.trace_root_hex, 32, "trace_root_hex"),
                parse_fixed_hex(voucher.response_hash_hex, 32, "response_hash_hex"),
                parse_fixed_hex(voucher.client_sig_hex, 64, "client_sig_hex"),
            )
        except ValueError as exc:
            raise VaultError(400, "vault_voucher_invalid", str(exc)) from exc

    def _verify_voucher_sig(
        self, session: VaultLeaseSession, voucher: Any, trace_root: bytes, response_hash: bytes, sig: bytes
    ) -> None:
        if voucher.model_slot is not None and voucher.model_slot != self.model_slot():
            raise VaultError(400, "vault_voucher_invalid", "Voucher model_slot does not match this gateway.")
        if not verify_vault_voucher(
            session.client_ed25519_pk_bytes,
            sig,
            **self._domain(),
            vault_id=session.lease.vault_id,
            provider=session.lease.provider,
            lease_id=session.lease.lease_id,
            tier=self.tier,
            model_slot=self.model_slot(),
            voucher_seq=voucher.voucher_seq,
            cumulative_amount=voucher.cumulative_amount_stroops,
            trace_root_bytes=trace_root,
            response_hash_bytes=response_hash,
        ):
            raise VaultError(401, "invalid_voucher_signature", "Invalid Ed25519 vault voucher signature.")

    def accept_voucher(self, state: Any, req: MppVoucherRequest) -> Dict[str, Any]:
        """Verify and record a `STARCAST_VLT_VC1` voucher for the stream `state` of either gateway."""

        def reject(detail: str) -> VaultError:
            return VaultError(400, "vault_voucher_invalid", detail)

        session = state.channel
        if not isinstance(session, VaultLeaseSession) or session.key[:2] != (req.vault_id, req.lease_id):
            raise reject("stream_id does not belong to this vault lease")
        if req.stream_id != session.stream_ids[-1]:
            raise reject("Cannot submit voucher for a superseded stream_id")
        trace_root, response_hash, sig = self._parse_voucher_hex(req)

        amount = req.cumulative_amount_stroops
        if amount > session.lease.cap_stroops:
            raise reject("cumulative_amount_stroops exceeds the lease cap")
        is_final = trace_root != _ZERO_HASH_32 or response_hash != _ZERO_HASH_32
        # Only relays offer a final charge. A release fixed the lease's total, so a charge that was
        # declined before it can no longer be paid.
        charge = getattr(state, "final_charge_units", 0) * state.price_per_token_stroops
        payable = charge if is_final and (session.offered_amount or not session.frozen) else 0
        if amount > session.cumulative_amount_delivered + payable:
            raise reject("Voucher exceeds delivered spend")
        turn_tokens, remainder = divmod(amount - state.prior_amount, state.price_per_token_stroops)
        if amount == 0 or turn_tokens < 0 or remainder:
            raise reject("cumulative_amount_stroops must equal the lease total of a delivered token")
        tokens = state.prior_channel_tokens + turn_tokens
        if req.cumulative_tokens is not None and req.cumulative_tokens != tokens:
            raise reject("cumulative_tokens does not match cumulative_amount_stroops")

        if is_final:
            if state.receipt is None:
                raise reject("Final settlement voucher submitted before turn receipt is ready")
            if trace_root.hex() != state.receipt["trace_root"]:
                raise reject("Final voucher trace_root_hex does not match turn receipt")
            if response_hash.hex() != state.receipt["response_hash"]:
                raise reject("Final voucher response_hash_hex does not match turn receipt")
            full_amount = state.receipt["cumulative_amount_stroops"]
            declined_amount = (state.receipt.get("final_charge") or {}).get("streamed_cumulative_amount_stroops")
            if amount not in (full_amount, declined_amount):
                raise reject("Final voucher cumulative_amount_stroops does not match turn receipt")

        self._verify_voucher_sig(session, req, trace_root, response_hash, sig)
        if req.voucher_seq <= session.last_voucher_seq:
            raise reject("Non-monotonic voucher_seq")
        if amount < session.last_voucher_amount:
            raise reject("Cumulative amount must be non-decreasing")
        if is_final and charge:
            session.offered_amount = 0
            if amount == full_amount:
                session.cumulative_tokens_delivered += state.final_charge_units
                session.cumulative_amount_delivered += charge
                state.final_charge_units = 0

        ack = {
            "stream_id": req.stream_id,
            "vault_id": session.lease.vault_id,
            "lease_id": session.lease.lease_id,
            "model_slot": self.model_slot(),
            "voucher_seq": req.voucher_seq,
            "cumulative_tokens": tokens,
            "cumulative_amount_stroops": amount,
            "verified_ed25519": True,
            "is_final_settlement_voucher": is_final,
            **session.status_fields(),
        }
        record = {
            **ack,
            "trace_root_hex": trace_root.hex(),
            "response_hash_hex": response_hash.hex(),
            "client_sig_hex": sig.hex(),
        }
        session.last_voucher_seq = req.voucher_seq
        session.last_voucher_tokens = tokens
        session.last_voucher_amount = amount
        session.latest_voucher = state.latest_voucher = record
        if is_final:
            session.latest_settlement_voucher = record
        for published in (state.receipt, getattr(state, "dispute_bundle", None)):
            if published is not None:
                published["latest_voucher"] = record
        if session.active_stream_id == req.stream_id:
            state.pending_voucher_acks.append(ack)
            state.voucher_event.set()
        return ack

    # -- Release ------------------------------------------------------------

    def _release_seed(self) -> bytes:
        raw = os.environ.get("VAULT_PROVIDER_SIGNER_SECRET_HEX", "").strip()
        if not raw:
            if self.mock_mode():
                return MOCK_PROVIDER_RELEASE_SEED
            raise VaultError(503, "vault_not_configured", "This gateway has no VAULT_PROVIDER_SIGNER_SECRET_HEX.")
        try:
            seed = parse_ed25519_seed(raw, "VAULT_PROVIDER_SIGNER_SECRET_HEX")
        except ValueError as exc:
            raise VaultError(503, "vault_not_configured", str(exc)) from exc
        provider = self.provider_address()
        if (
            not self.mock_mode()
            and provider.startswith("G")
            and ed25519_public_key(seed) != decode_ed25519_address(provider)
        ):
            raise VaultError(503, "vault_not_configured", "The release signing key is not this provider's key.")
        return seed

    def authorize_release(
        self, headers: Mapping[str, str], method: str, path: str, body: bytes, client_pk_hex: str
    ) -> bool:
        """Authenticate a release. Returns True for the Coordinator, False for the vault's client."""
        authorization = headers.get("authorization") or ""
        if authorization:
            token = os.environ.get("VAULT_COORDINATOR_TOKEN", "").strip()
            if token and hmac.compare_digest(authorization.encode("utf-8"), f"Bearer {token}".encode("utf-8")):
                return True
            raise VaultError(401, "vault_auth_invalid", "Invalid Coordinator token.")
        if verify_vault_auth_headers(headers, method, path, body) != client_pk_hex:
            raise VaultError(403, "client_key_mismatch", "Request signer does not match client_ed25519_pk_hex.")
        return False

    def check_unseen_release(self, req: VaultLeaseReleaseRequest, client_pk_hex: str, trusted: bool) -> int:
        """Validate the release of a lease this gateway has never streamed on. Blocking.

        Without the ticket a buyer could collect zero-spend releases for lease ids that are not
        issued yet and use them later to free headroom twice.
        """
        lease = req.vault_lease
        if lease is None or (lease.vault_id, lease.lease_id) != (req.vault_id, req.lease_id):
            raise VaultError(
                404, "lease_not_found", "This gateway has not served this lease. Send its ticket as vault_lease."
            )
        self.check_ticket(lease)
        if not self.verify_onchain():
            return configured_mock_ledger()
        snapshot = self.verifier.get_snapshot(vault_id=lease.vault_id, contract_id=lease.vault_contract_id)
        if not trusted:
            check_vault_owner(snapshot.vault, client_pk_hex)
        return snapshot.latest_ledger

    def is_known(self, vault_id: int, lease_id: int) -> bool:
        return bool(self._sessions(vault_id, lease_id))

    def release(
        self, req: VaultLeaseReleaseRequest, client_pk: bytes, ledger: Optional[int]
    ) -> Tuple[VaultLeaseSession, Dict[str, Any]]:
        """Freeze the lease and sign `STARCAST_VLT_RL1` for the spend delivered so far. Idempotent.

        Signing delivered rather than vouchered spend leaves room for the last turn's final voucher,
        and so does counting a final charge that is still on offer.
        """
        seed = self._release_seed()
        sessions = self._sessions(req.vault_id, req.lease_id)
        if any(s.client_ed25519_pk_hex != client_pk.hex() for s in sessions):
            raise VaultError(403, "client_key_mismatch", "This lease belongs to another client key.")
        if sessions:
            session = sessions[0]
        elif req.vault_lease is not None and ledger is not None:
            session = self._new_session(req.vault_lease, client_pk, ledger)
            self._store(session)
        else:
            raise VaultError(404, "lease_not_found", "This gateway has not served this lease.")
        session.frozen = True
        provider = session.lease.provider
        final_amount = session.cumulative_amount_delivered + session.offered_amount
        signature = sign_vault_release(
            seed,
            **self._domain(),
            vault_id=req.vault_id,
            provider=provider,
            lease_id=req.lease_id,
            final_amount_stroops=final_amount,
        )
        return session, {
            "vault_id": req.vault_id,
            "provider": provider,
            "lease_id": req.lease_id,
            "final_amount_stroops": final_amount,
            "provider_ed25519_pk_hex": ed25519_public_key(seed).hex(),
            "release_sig_hex": signature.hex(),
        }


# ---------------------------------------------------------------------------
# Deterministic Mock Tool-Calling Helpers (shared by offline mock backends)
# ---------------------------------------------------------------------------


def add_tool_call_delta(calls: Dict[int, Dict[str, Any]], delta: Dict[str, Any]) -> None:
    """Assemble streamed tool-call deltas the way a client does."""
    call = calls.setdefault(
        int(delta["index"]), {"id": "", "type": "function", "function": {"name": "", "arguments": ""}}
    )
    call["id"] = delta.get("id") or call["id"]
    for key, value in (delta.get("function") or {}).items():
        call["function"][key] = call["function"].get(key, "") + (value or "")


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
