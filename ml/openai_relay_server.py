#!/usr/bin/env python3
"""Starcast Tier B (UNVERIFIED_RELAY) OpenAI-compatible MPP & Free-Tier streaming gateway.

Architecture:
  - Serving engine : Any OpenAI-compatible `/v1/chat/completions` SSE upstream
                     (defaults to Featherless.ai Developer PAYG — ToS-clean for commercial
                     backends & API resale across standard and abliterated Hugging Face
                     checkpoints — and swaps drop-in to self-hosted `vLLM` via env vars).
  - Free Acquisition : Two-stage Guest -> Wallet free quota layer ahead of HTTP 402:
                     1) Guest (no wallet): 20 turns/day (configurable) per IP (+ optional Turnstile)
                     2) Wallet-unlocked (off-chain Ed25519 `STARCAST_FREE_QUOTA_V1` signature,
                        zero XLM / zero on-chain tx): 100 turns/day (configurable)
                     3) Hard global daily USD spend circuit breaker (`STARCAST_FREE_DAILY_USD_CAP`)
                     When a free quota is exhausted, returns HTTP 402 with `free_quota` +
                     `mpp_challenge` so clients transition smoothly to wallet unlock or paid MPP.
  - Paid Payments  : Full Stellar Protocol 30 ("Bell") Tier B MPP one-way payment channels
                     (`HTTP 402`, live SSE token streaming, v2 184B / v1 120B Ed25519 vouchers,
                     live-mode `SorobanChannelVerifier` with `expected_tier="unverified_relay"`).
  - Verifiability  : Tier B `UNVERIFIED_RELAY` (not verifiable by `opml-judge` fraud proofs).
                     `simulate_fraud` and `/api/mpp/dispute-bundle` are explicitly rejected.
  - Local CPU test : Set `MPP_MOCK_MODE=1` for deterministic multi-model streaming, tool calls,
                     and free-tier/paid tests without upstream network access.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import math
import os
import re
import struct
import sys
import threading
import time
import urllib.parse
import uuid
from collections import deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, AsyncIterator, Deque, Dict, List, Optional, Tuple, Union

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, field_validator

from mpp_wire import (
    BoundedRegistry,
    CHANNEL_TIER_UNVERIFIED_RELAY,
    DEFAULT_MAX_CHANNELS,
    DEFAULT_MAX_STREAMS,
    DEFAULT_MPP_CHANNEL_ID,
    DEFAULT_OPML_JUDGE_V2_ID,
    DEFAULT_PROVIDER_ADDRESS,
    ED25519_BACKEND,
    MPP_PROTOCOL_NAME,
    MPP_PROTOCOL_VERSION,
    MPP_STATUS_DOMAIN_TAG,
    MPP_STATUS_MAX_SKEW_SEC,
    MaxBodySizeMiddleware,
    OnChainChannelRecord,
    OnChainVerificationError,
    SorobanChannelVerifier,
    build_topup_preimage,
    build_voucher_preimage_for_version,
    compute_canonical_response_hash,
    configured_network_passphrase,
    configured_voucher_version,
    cors_middleware_kwargs,
    decode_stellar_contract_id_32,
    ed25519_verify,
    ed25519_verify_voucher_for_version,
    format_sse,
    mock_stream_tool_deltas,
    network_id_from_passphrase,
    parse_fixed_hex,
    sanitize_public_error,
    should_mock_tool_call,
)
from openai_catalog import (
    OpenAIModelCatalog,
    OpenAIModelSpec,
    UnknownOpenAIModelError,
    configured_margin_multiplier,
    configured_xlm_usd_rate,
    load_catalog_from_env,
)

# ---------------------------------------------------------------------------
# Constants & Configuration Helpers
# ---------------------------------------------------------------------------

MPP_PRIVACY_TIER = "UNVERIFIED_RELAY"
MPP_VERIFICATION_MODE = "unverified_relay"
MPP_CHANNEL_TIER = CHANNEL_TIER_UNVERIFIED_RELAY
MPP_SETTLEMENT_MODE = "unilateral_relay_v2"
MPP_PRIVACY_NOTE = (
    "On-chain: hashes only (zero prompts on Stellar). "
    "Execution: Tier B OpenAI-compatible relay (not verifiable by opml-judge fraud proofs)."
)
TRACE_ROOT_DOMAIN_TAG = b"STARCAST_OPENAI_RELAY_TRACE_V1\x00"
FREE_QUOTA_DOMAIN_TAG = b"STARCAST_FREE_QUOTA_V1\x00"

MAX_NEW_TOKENS_CAP = 4096
MIN_COMPLETION_HEADROOM = 64
DEFAULT_MODEL_SLOT = 3
DEFAULT_FREE_GUEST_DAILY_TURNS = 25
DEFAULT_FREE_GUEST_MAX_TOKENS = 2048
DEFAULT_FREE_WALLET_DAILY_TURNS = 120
DEFAULT_FREE_WALLET_MAX_TOKENS = 4096
DEFAULT_FREE_DAILY_USD_CAP = Decimal("3.00")
DEFAULT_FREE_GUEST_DAILY_USD_CAP = Decimal("0.03")
DEFAULT_FREE_WALLET_DAILY_USD_CAP = Decimal("0.12")
DEFAULT_FREE_RPM_PER_IP = 12
DEFAULT_FREE_MAX_CONCURRENT_PER_IDENTITY = 2
_UTC_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ZERO_HASH_32 = b"\x00" * 32
_SECRET_REDACT_RE = re.compile(
    r"(?:Bearer\s+[A-Za-z0-9._\-]{8,}|(?:sk|rc|fl|ak|pk)[_-][A-Za-z0-9._\-]{10,})",
    re.IGNORECASE,
)


def _is_mock_mode() -> bool:
    return os.environ.get("MPP_MOCK_MODE", "").strip().lower() in ("1", "true", "yes")


def _free_tier_enabled() -> bool:
    raw = os.environ.get("STARCAST_FREE_TIER_ENABLED", "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def _free_guest_daily_turns_override() -> Optional[int]:
    raw = os.environ.get("STARCAST_FREE_GUEST_DAILY_TURNS", "").strip()
    if raw:
        try:
            return max(0, int(raw))
        except ValueError:
            pass
    return None


def _free_guest_daily_turns(spec: Optional[OpenAIModelSpec] = None) -> int:
    override = _free_guest_daily_turns_override()
    if override is not None:
        return override
    if spec is not None:
        return spec.guest_daily_turns
    return DEFAULT_FREE_GUEST_DAILY_TURNS


def _free_guest_max_tokens_override() -> Optional[int]:
    raw = os.environ.get("STARCAST_FREE_GUEST_MAX_TOKENS", "").strip()
    if raw:
        try:
            val = int(raw)
            if 64 <= val <= 16384:
                return val
        except ValueError:
            pass
    return None


def _free_guest_max_tokens(spec: Optional[OpenAIModelSpec] = None) -> int:
    override = _free_guest_max_tokens_override()
    if override is not None:
        return override
    if spec is not None:
        return spec.guest_max_tokens
    return DEFAULT_FREE_GUEST_MAX_TOKENS


def _free_wallet_daily_turns_override() -> Optional[int]:
    raw = os.environ.get("STARCAST_FREE_WALLET_DAILY_TURNS", "").strip()
    if raw:
        try:
            return max(0, int(raw))
        except ValueError:
            pass
    return None


def _free_wallet_daily_turns(spec: Optional[OpenAIModelSpec] = None) -> int:
    override = _free_wallet_daily_turns_override()
    if override is not None:
        return override
    if spec is not None:
        return spec.wallet_daily_turns
    return DEFAULT_FREE_WALLET_DAILY_TURNS


def _free_wallet_max_tokens_override() -> Optional[int]:
    raw = os.environ.get("STARCAST_FREE_WALLET_MAX_TOKENS", "").strip()
    if raw:
        try:
            val = int(raw)
            if 64 <= val <= 16384:
                return val
        except ValueError:
            pass
    return None


def _free_wallet_max_tokens(spec: Optional[OpenAIModelSpec] = None) -> int:
    override = _free_wallet_max_tokens_override()
    if override is not None:
        return override
    if spec is not None:
        return spec.wallet_max_tokens
    return DEFAULT_FREE_WALLET_MAX_TOKENS


def _free_daily_usd_cap() -> Decimal:
    raw = os.environ.get("STARCAST_FREE_DAILY_USD_CAP", "").strip()
    if raw:
        try:
            val = Decimal(raw)
            if val >= 0:
                return val
        except Exception:
            pass
    return DEFAULT_FREE_DAILY_USD_CAP


def _free_guest_daily_usd_cap() -> Decimal:
    raw = os.environ.get("STARCAST_FREE_GUEST_DAILY_USD_CAP", "").strip()
    if raw:
        try:
            val = Decimal(raw)
            if val >= 0:
                return val
        except Exception:
            pass
    return DEFAULT_FREE_GUEST_DAILY_USD_CAP


def _free_wallet_daily_usd_cap() -> Decimal:
    raw = os.environ.get("STARCAST_FREE_WALLET_DAILY_USD_CAP", "").strip()
    if raw:
        try:
            val = Decimal(raw)
            if val >= 0:
                return val
        except Exception:
            pass
    return DEFAULT_FREE_WALLET_DAILY_USD_CAP


def _free_rpm_per_ip() -> int:
    raw = os.environ.get("STARCAST_FREE_RPM_PER_IP", "").strip()
    if raw:
        try:
            val = int(raw)
            if val >= 1:
                return val
        except ValueError:
            pass
    return DEFAULT_FREE_RPM_PER_IP


def _turnstile_secret_key() -> str:
    return os.environ.get("STARCAST_TURNSTILE_SECRET_KEY", "").strip()


def _trust_proxy_headers() -> bool:
    return os.environ.get("STARCAST_TRUST_PROXY_HEADERS", "").strip().lower() in ("1", "true", "yes")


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


def _configured_model_slot() -> int:
    raw = os.environ.get("STARCAST_OPENAI_MODEL_SLOT", str(DEFAULT_MODEL_SLOT)).strip()
    try:
        val = int(raw)
        return val if val >= 0 else DEFAULT_MODEL_SLOT
    except ValueError:
        return DEFAULT_MODEL_SLOT


def _explicit_flat_price_override() -> Optional[int]:
    raw = os.environ.get("MPP_PRICE_PER_TOKEN_STROOPS", "").strip()
    if not raw:
        return None
    try:
        val = int(raw)
        return val if val >= 1 else None
    except ValueError:
        return None


def _price_per_token_stroops(spec: Optional[OpenAIModelSpec] = None) -> int:
    flat = _explicit_flat_price_override()
    if flat is not None:
        return flat
    if spec is not None:
        return spec.effective_price_per_token_stroops(
            xlm_usd_rate=configured_xlm_usd_rate(),
            margin_multiplier=configured_margin_multiplier(),
        )
    return 100


def _voucher_cadence_tokens() -> int:
    raw = os.environ.get("MPP_VOUCHER_CADENCE_TOKENS", "8").strip()
    try:
        val = int(raw)
        return min(max(1, val), 128)
    except ValueError:
        return 8


def _provider_address() -> str:
    return os.environ.get("MPP_PROVIDER_ADDRESS", DEFAULT_PROVIDER_ADDRESS).strip() or DEFAULT_PROVIDER_ADDRESS


def _channel_contract_id() -> str:
    return os.environ.get("MPP_CHANNEL_CONTRACT_ID", DEFAULT_MPP_CHANNEL_ID).strip() or DEFAULT_MPP_CHANNEL_ID


def _opml_judge_id() -> str:
    return os.environ.get("MPP_OPML_JUDGE_ID", DEFAULT_OPML_JUDGE_V2_ID).strip() or DEFAULT_OPML_JUDGE_V2_ID


def _should_verify_onchain() -> bool:
    raw = os.environ.get("MPP_VERIFY_ONCHAIN", "").strip().lower()
    if raw in ("1", "true", "yes"):
        return True
    if raw in ("0", "false", "no"):
        return False
    return not _is_mock_mode()


def _require_signed_topup() -> bool:
    raw = os.environ.get("MPP_REQUIRE_SIGNED_TOPUP", "").strip().lower()
    if raw in ("1", "true", "yes"):
        return True
    if raw in ("0", "false", "no"):
        return False
    return not _is_mock_mode()


def _effective_strict_vouchers(requested: bool) -> bool:
    raw = os.environ.get("MPP_REQUIRE_STRICT_VOUCHERS", "").strip().lower()
    if raw in ("1", "true", "yes"):
        return True
    if raw in ("0", "false", "no"):
        return requested
    return requested or (not _is_mock_mode())


def _voucher_domain_context() -> Tuple[int, str, bytes, str, bytes]:
    ver = configured_voucher_version()
    passphrase = configured_network_passphrase()
    net_id = network_id_from_passphrase(passphrase)
    contract_id = _channel_contract_id()
    contract_32 = decode_stellar_contract_id_32(contract_id)
    return ver, passphrase, net_id, contract_id, contract_32


def _parse_hex_or_400(raw: str, expected_bytes: int, field_name: str) -> bytes:
    try:
        return parse_fixed_hex(raw, expected_bytes, field_name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def _redact_upstream_error(detail: str, fallback: str = "Upstream relay request failed.") -> str:
    masked = _SECRET_REDACT_RE.sub("[redacted-key]", str(detail or ""))
    masked = re.sub(r"https?://[^\s\"',;]+", "[upstream-endpoint]", masked)
    return sanitize_public_error(masked, fallback=fallback)


# ---------------------------------------------------------------------------
# Off-Chain Wallet Proof & Free-Tier Quota Manager
# ---------------------------------------------------------------------------


def build_free_quota_preimage(client_pk_bytes: bytes, utc_day: str) -> bytes:
    """Build domain-separated 65-byte preimage for off-chain free-tier wallet unlock."""
    if len(client_pk_bytes) != 32:
        raise ValueError("client_pk_bytes must be 32 bytes")
    if not _UTC_DAY_RE.match(utc_day):
        raise ValueError("utc_day must be YYYY-MM-DD")
    return FREE_QUOTA_DOMAIN_TAG + client_pk_bytes + utc_day.encode("ascii")


def current_utc_day(now: Optional[datetime] = None) -> str:
    dt = now if now is not None else datetime.now(timezone.utc)
    return dt.strftime("%Y-%m-%d")


def _accepted_utc_days(now: Optional[datetime] = None) -> Tuple[str, set[str]]:
    dt = now if now is not None else datetime.now(timezone.utc)
    today = dt.strftime("%Y-%m-%d")
    accepted = {today}
    # Allow a 5-minute grace window around 00:00 UTC for client/server clock skew.
    midnight = dt.replace(hour=0, minute=0, second=0, microsecond=0)
    if (dt - midnight).total_seconds() <= 300:
        accepted.add((midnight - timedelta(days=1)).strftime("%Y-%m-%d"))
    next_midnight = midnight + timedelta(days=1)
    if (next_midnight - dt).total_seconds() <= 300:
        accepted.add(next_midnight.strftime("%Y-%m-%d"))
    return today, accepted


def verify_free_wallet_proof(
    *,
    pk_hex: str,
    sig_hex: str,
    utc_day: str,
    now: Optional[datetime] = None,
) -> Tuple[str, str]:
    """Verify Ed25519 off-chain free-tier wallet unlock proof; returns (canonical_pk_hex, today_utc)."""
    pk = _parse_hex_or_400(pk_hex, 32, "free_wallet_pk_hex")
    sig = _parse_hex_or_400(sig_hex, 64, "free_wallet_sig_hex")
    day_clean = str(utc_day or "").strip()
    if not _UTC_DAY_RE.match(day_clean):
        raise HTTPException(status_code=400, detail="free_wallet_day must be YYYY-MM-DD (UTC)")
    today, accepted = _accepted_utc_days(now)
    if day_clean not in accepted:
        raise HTTPException(
            status_code=401,
            detail=f"free_wallet_day '{day_clean}' is expired or outside UTC window ({today})",
        )
    preimage = build_free_quota_preimage(pk, day_clean)
    if not ed25519_verify(pk, preimage, sig):
        raise HTTPException(status_code=401, detail="Invalid free-tier wallet Ed25519 signature")
    return pk.hex(), today


def extract_client_ip(request: Request) -> str:
    """Resolve client IP safely (only trusting proxy headers when explicitly configured)."""
    if _trust_proxy_headers():
        cf_ip = (request.headers.get("cf-connecting-ip") or "").strip()
        if cf_ip:
            return cf_ip[:64]
        xff = (request.headers.get("x-forwarded-for") or "").strip()
        if xff:
            first = xff.split(",")[0].strip()
            if first:
                return first[:64]
    if request.client and request.client.host:
        return str(request.client.host)[:64]
    return "127.0.0.1"


@dataclass
class FreeQuotaReservation:
    mode: str  # "guest" | "wallet"
    identity_key: str
    model_alias: str
    utc_day: str
    turns_used: int
    turns_limit: int
    max_tokens: int


class FreeTierQuotaManager:
    """Bounded in-memory per-model Guest + Wallet quota & per-identity / global daily USD caps."""

    def __init__(self, max_identities: int = 32_768) -> None:
        self._lock = threading.Lock()
        self._guest_turns: BoundedRegistry[Tuple[str, str, str], int] = BoundedRegistry(
            max_entries=max_identities * 4, ttl_sec=36 * 3600
        )
        self._wallet_turns: BoundedRegistry[Tuple[str, str, str], int] = BoundedRegistry(
            max_entries=max_identities * 4, ttl_sec=36 * 3600
        )
        self._identity_spend_usd: BoundedRegistry[Tuple[str, str], Decimal] = BoundedRegistry(
            max_entries=max_identities, ttl_sec=36 * 3600
        )
        self._ip_rpm: BoundedRegistry[str, Deque[float]] = BoundedRegistry(
            max_entries=max_identities, ttl_sec=180
        )
        self._active_counts: Dict[str, int] = {}
        self._daily_spend_usd: Dict[str, Decimal] = {}

    def reset(self) -> None:
        with self._lock:
            self._guest_turns.clear()
            self._wallet_turns.clear()
            self._identity_spend_usd.clear()
            self._ip_rpm.clear()
            self._active_counts.clear()
            self._daily_spend_usd.clear()

    def _prune_old_spend_days(self, today: str) -> None:
        if len(self._daily_spend_usd) > 7:
            stale = [d for d in self._daily_spend_usd if d != today]
            for d in stale:
                self._daily_spend_usd.pop(d, None)

    def daily_spend_usd(self, today: Optional[str] = None) -> Decimal:
        day = today or current_utc_day()
        with self._lock:
            return self._daily_spend_usd.get(day, Decimal("0"))

    def identity_spend_usd(self, identity_key: str, today: Optional[str] = None) -> Decimal:
        day = today or current_utc_day()
        with self._lock:
            return self._identity_spend_usd.get((day, identity_key)) or Decimal("0")

    def is_global_cap_reached(self, today: Optional[str] = None) -> bool:
        cap = _free_daily_usd_cap()
        if cap <= 0:
            return True
        return self.daily_spend_usd(today) >= cap

    def record_spend_usd(
        self, usd: Decimal, utc_day: str, *, identity_key: Optional[str] = None
    ) -> None:
        if usd <= 0:
            return
        with self._lock:
            self._daily_spend_usd[utc_day] = self._daily_spend_usd.get(utc_day, Decimal("0")) + usd
            self._prune_old_spend_days(utc_day)
            if identity_key:
                prev = self._identity_spend_usd.get((utc_day, identity_key)) or Decimal("0")
                self._identity_spend_usd[(utc_day, identity_key)] = prev + usd

    def snapshot(
        self,
        *,
        client_ip: str,
        spec: Optional[OpenAIModelSpec] = None,
        wallet_pk_hex: Optional[str] = None,
        today: Optional[str] = None,
    ) -> Dict[str, Any]:
        day = today or current_utc_day()
        model_alias = spec.alias if spec is not None else "default"
        guest_limit = _free_guest_daily_turns(spec)
        guest_max_tok = _free_guest_max_tokens(spec)
        wallet_limit = _free_wallet_daily_turns(spec)
        wallet_max_tok = _free_wallet_max_tokens(spec)
        cap = _free_daily_usd_cap()
        guest_usd_cap = _free_guest_daily_usd_cap()
        wallet_usd_cap = _free_wallet_daily_usd_cap()
        guest_id = f"guest:{client_ip}"
        wallet_id = f"wallet:{wallet_pk_hex}" if wallet_pk_hex else None
        with self._lock:
            guest_used = int(self._guest_turns.get((day, client_ip, model_alias)) or 0)
            wallet_used = (
                int(self._wallet_turns.get((day, wallet_pk_hex, model_alias)) or 0)
                if wallet_pk_hex
                else 0
            )
            spend = self._daily_spend_usd.get(day, Decimal("0"))
            guest_spend = self._identity_spend_usd.get((day, guest_id)) or Decimal("0")
            wallet_spend = (
                (self._identity_spend_usd.get((day, wallet_id)) or Decimal("0"))
                if wallet_id
                else Decimal("0")
            )
        cap_reached = cap <= 0 or spend >= cap
        guest_budget_exhausted = guest_usd_cap <= 0 or guest_spend >= guest_usd_cap
        wallet_budget_exhausted = wallet_usd_cap <= 0 or wallet_spend >= wallet_usd_cap
        mode = "wallet" if wallet_pk_hex else "guest"
        active_used = wallet_used if wallet_pk_hex else guest_used
        active_limit = wallet_limit if wallet_pk_hex else guest_limit
        active_budget_exhausted = wallet_budget_exhausted if wallet_pk_hex else guest_budget_exhausted
        active_remaining = (
            0
            if (cap_reached or active_budget_exhausted)
            else max(0, active_limit - active_used)
        )
        return {
            "enabled": _free_tier_enabled(),
            "utc_day": day,
            "model_id": model_alias,
            "mode": mode,
            "wallet_unlocked": bool(wallet_pk_hex),
            "turns_used": active_used,
            "turns_limit": active_limit,
            "turns_remaining": active_remaining,
            "max_tokens": wallet_max_tok if wallet_pk_hex else guest_max_tok,
            "guest_turns_used": guest_used,
            "guest_turns_limit": guest_limit,
            "guest_turns_remaining": (
                0 if (cap_reached or guest_budget_exhausted) else max(0, guest_limit - guest_used)
            ),
            "guest_max_tokens": guest_max_tok,
            "wallet_turns_used": wallet_used,
            "wallet_turns_limit": wallet_limit,
            "wallet_turns_remaining": (
                0 if (cap_reached or wallet_budget_exhausted) else max(0, wallet_limit - wallet_used)
            ),
            "wallet_max_tokens": wallet_max_tok,
            "turnstile_required": bool(_turnstile_secret_key() and not _is_mock_mode()),
            "identity_cap_reached": active_budget_exhausted,
            "global_cap_reached": cap_reached,
        }

    def reserve_turn(
        self,
        *,
        client_ip: str,
        spec: OpenAIModelSpec,
        wallet_pk_hex: Optional[str] = None,
        now_monotonic: Optional[float] = None,
        today: Optional[str] = None,
    ) -> Tuple[Optional[FreeQuotaReservation], Optional[str], Dict[str, Any]]:
        """Atomically check global cap, identity USD cap, RPM, concurrency, and per-model quota."""
        day = today or current_utc_day()
        if not _free_tier_enabled():
            return None, "free_tier_disabled", self.snapshot(
                client_ip=client_ip, spec=spec, wallet_pk_hex=wallet_pk_hex, today=day
            )

        now_m = time.monotonic() if now_monotonic is None else now_monotonic
        rpm_limit = _free_rpm_per_ip()
        guest_limit = _free_guest_daily_turns(spec)
        guest_max_tok = _free_guest_max_tokens(spec)
        wallet_limit = _free_wallet_daily_turns(spec)
        wallet_max_tok = _free_wallet_max_tokens(spec)
        cap = _free_daily_usd_cap()
        guest_usd_cap = _free_guest_daily_usd_cap()
        wallet_usd_cap = _free_wallet_daily_usd_cap()
        model_alias = spec.alias
        res: Optional[FreeQuotaReservation] = None

        with self._lock:
            spend = self._daily_spend_usd.get(day, Decimal("0"))
            if cap <= 0 or spend >= cap:
                err = "free_global_cap_reached"
            else:
                win = self._ip_rpm.get(client_ip)
                if win is None:
                    win = deque()
                    self._ip_rpm[client_ip] = win
                cutoff = now_m - 60.0
                while win and win[0] < cutoff:
                    win.popleft()
                if len(win) >= rpm_limit:
                    err = "rate_limited"
                else:
                    mode = "wallet" if wallet_pk_hex else "guest"
                    id_key = f"wallet:{wallet_pk_hex}" if wallet_pk_hex else f"guest:{client_ip}"
                    active = self._active_counts.get(id_key, 0)
                    id_spend = self._identity_spend_usd.get((day, id_key)) or Decimal("0")
                    if active >= DEFAULT_FREE_MAX_CONCURRENT_PER_IDENTITY:
                        err = "free_concurrent_limit"
                    elif mode == "wallet":
                        assert wallet_pk_hex is not None
                        used = int(self._wallet_turns.get((day, wallet_pk_hex, model_alias)) or 0)
                        if wallet_usd_cap <= 0 or id_spend >= wallet_usd_cap or used >= wallet_limit:
                            err = "free_wallet_quota_exceeded"
                        else:
                            used += 1
                            self._wallet_turns[(day, wallet_pk_hex, model_alias)] = used
                            win.append(now_m)
                            self._active_counts[id_key] = active + 1
                            res = FreeQuotaReservation(
                                mode="wallet",
                                identity_key=id_key,
                                model_alias=model_alias,
                                utc_day=day,
                                turns_used=used,
                                turns_limit=wallet_limit,
                                max_tokens=wallet_max_tok,
                            )
                            err = None
                    else:
                        used = int(self._guest_turns.get((day, client_ip, model_alias)) or 0)
                        if guest_usd_cap <= 0 or id_spend >= guest_usd_cap or used >= guest_limit:
                            err = "free_guest_quota_exceeded"
                        else:
                            used += 1
                            self._guest_turns[(day, client_ip, model_alias)] = used
                            win.append(now_m)
                            self._active_counts[id_key] = active + 1
                            res = FreeQuotaReservation(
                                mode="guest",
                                identity_key=id_key,
                                model_alias=model_alias,
                                utc_day=day,
                                turns_used=used,
                                turns_limit=guest_limit,
                                max_tokens=guest_max_tok,
                            )
                            err = None

        snap = self.snapshot(client_ip=client_ip, spec=spec, wallet_pk_hex=wallet_pk_hex, today=day)
        if err is not None:
            return None, err, snap
        return res, None, snap

    def release_active(self, reservation: FreeQuotaReservation, *, refund_turn: bool = False) -> None:
        with self._lock:
            cur = self._active_counts.get(reservation.identity_key, 0)
            if cur <= 1:
                self._active_counts.pop(reservation.identity_key, None)
            else:
                self._active_counts[reservation.identity_key] = cur - 1
            if refund_turn:
                if reservation.mode == "wallet":
                    pk = reservation.identity_key.removeprefix("wallet:")
                    key = (reservation.utc_day, pk, reservation.model_alias)
                    used = int(self._wallet_turns.get(key) or 0)
                    if used > 0:
                        self._wallet_turns[key] = used - 1
                else:
                    ip = reservation.identity_key.removeprefix("guest:")
                    key = (reservation.utc_day, ip, reservation.model_alias)
                    used = int(self._guest_turns.get(key) or 0)
                    if used > 0:
                        self._guest_turns[key] = used - 1


FREE_QUOTA = FreeTierQuotaManager()


async def _verify_turnstile_if_required(token: Optional[str], client_ip: str) -> None:
    secret = _turnstile_secret_key()
    if not secret or _is_mock_mode():
        return
    cleaned = (token or "").strip()
    if not cleaned:
        raise HTTPException(
            status_code=403,
            detail="Cloudflare Turnstile verification token (cf_turnstile_token) is required for guest free turns.",
        )
    try:
        async with httpx.AsyncClient(timeout=8.0, follow_redirects=False) as client:
            resp = await client.post(
                "https://challenges.cloudflare.com/turnstile/v0/siteverify",
                data={"secret": secret, "response": cleaned, "remoteip": client_ip},
            )
        if resp.status_code != 200:
            raise HTTPException(status_code=503, detail="Turnstile verification service unavailable.")
        body = resp.json()
        if not body.get("success"):
            raise HTTPException(status_code=403, detail="Turnstile verification failed. Please retry.")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=503, detail="Turnstile verification temporarily unavailable."
        ) from exc


# ---------------------------------------------------------------------------
# OpenAI Relay Runtime
# ---------------------------------------------------------------------------


class OpenAIRelayRuntime:
    def __init__(self) -> None:
        self.ready: bool = False
        self.mock_mode: bool = False
        self.model_slot: int = DEFAULT_MODEL_SLOT
        self.catalog: Optional[OpenAIModelCatalog] = None
        self.startup_sec: float = 0.0
        self.channel_verifier = SorobanChannelVerifier()
        self._http_client: Optional[httpx.AsyncClient] = None
        self._http_transport: Optional[httpx.AsyncBaseTransport] = None

    def startup(self) -> None:
        t0 = time.monotonic()
        self.mock_mode = _is_mock_mode()
        self.model_slot = _configured_model_slot()
        self.catalog = load_catalog_from_env()
        self.ready = True
        self.startup_sec = time.monotonic() - t0
        mode_str = "MOCK" if self.mock_mode else "LIVE"
        print(
            f"[starcast-openai] Ready ({mode_str}) · {len(self.catalog.models)} models · "
            f"default={self.catalog.default_spec.alias} · free_tier={_free_tier_enabled()} · "
            f"slot={self.model_slot}",
            flush=True,
        )

    async def shutdown(self) -> None:
        if self._http_client is not None:
            await self._http_client.aclose()
            self._http_client = None

    def require_catalog(self) -> OpenAIModelCatalog:
        if self.catalog is None:
            self.startup()
        assert self.catalog is not None
        return self.catalog

    def get_http_client(self) -> httpx.AsyncClient:
        if self._http_client is None or self._http_client.is_closed:
            self._http_client = httpx.AsyncClient(
                timeout=httpx.Timeout(connect=15.0, read=120.0, write=30.0, pool=15.0),
                follow_redirects=False,
                transport=self._http_transport,
            )
        return self._http_client

    def estimate_prompt_tokens(
        self, messages: List[Dict[str, Any]], tools: Optional[List[Dict[str, Any]]] = None
    ) -> int:
        total_chars = 0
        for m in messages:
            content = m.get("content")
            if isinstance(content, str):
                total_chars += len(content)
            elif content is not None:
                total_chars += len(json.dumps(content, ensure_ascii=False))
            if m.get("tool_calls"):
                total_chars += len(json.dumps(m["tool_calls"], ensure_ascii=False))
            total_chars += 16
        if tools:
            total_chars += len(json.dumps(tools, ensure_ascii=False))
        return max(1, (total_chars + 3) // 4)


runtime = OpenAIRelayRuntime()


def _mock_stream_tokens(spec: OpenAIModelSpec, max_tokens: int) -> Tuple[List[str], str]:
    label = "abliterated" if spec.is_abliterated else "standard"
    sentence = (
        f"Starcast Tier B OpenAI relay ({spec.alias}, {label} via {spec.provider}) "
        f"streamed cleanly with zero GPU idle cost and verifiable SHA-256 response hashing."
    )
    words = sentence.split(" ")
    tokens = [w if i == 0 else " " + w for i, w in enumerate(words)]
    if len(tokens) > max_tokens:
        return tokens[:max_tokens], "length"
    return tokens, "stop"


# ---------------------------------------------------------------------------
# Channel & Stream State Registry (Bounded LRU/TTL with Active Pinning)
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
    channel: Optional[MppChannelSession]
    channel_id: int
    turn_index: int
    prior_channel_tokens: int
    free_tier: bool = False
    tokens_streamed: int = 0
    stop_requested: bool = False
    voucher_event: asyncio.Event = field(default_factory=asyncio.Event)
    pending_voucher_acks: List[Dict[str, Any]] = field(default_factory=list)
    latest_voucher: Optional[Dict[str, Any]] = None
    receipt: Optional[Dict[str, Any]] = None


MPP_CHANNELS: BoundedRegistry[Tuple[int, str], MppChannelSession] = BoundedRegistry(
    max_entries=int(os.environ.get("MPP_MAX_CHANNELS", str(DEFAULT_MAX_CHANNELS)) or DEFAULT_MAX_CHANNELS),
    can_evict=lambda _k, ch: ch.active_stream_id is None,
)
MPP_STREAMS: BoundedRegistry[str, MppStreamState] = BoundedRegistry(
    max_entries=int(os.environ.get("MPP_MAX_STREAMS", str(DEFAULT_MAX_STREAMS)) or DEFAULT_MAX_STREAMS),
    can_evict=lambda sid, st: (
        (st.channel is None and st.receipt is None and not st.stop_requested) is False
        and (st.channel is None or st.channel.active_stream_id != sid)
    ),
)


def _get_stream(stream_id: str) -> MppStreamState:
    state = MPP_STREAMS.get(stream_id)
    if state is None:
        raise HTTPException(status_code=404, detail="Unknown stream_id")
    return state


def _channels_with_id(channel_id: int) -> List[MppChannelSession]:
    return [c for (cid, _pk), c in MPP_CHANNELS.items() if cid == channel_id]


def _compute_relay_trace_root(
    provider: str,
    upstream_model_id: str,
    stream_id: str,
    prompt_hash: str,
    response_hash: str,
    turn_tokens: int,
    usage: Dict[str, Any],
) -> str:
    body = json.dumps(
        {
            "provider": provider,
            "upstream_model_id": upstream_model_id,
            "stream_id": stream_id,
            "prompt_hash": prompt_hash,
            "response_hash": response_hash,
            "turn_tokens": turn_tokens,
            "usage": usage,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(TRACE_ROOT_DOMAIN_TAG + body).hexdigest()


# ---------------------------------------------------------------------------
# FastAPI App & Request Models
# ---------------------------------------------------------------------------


@asynccontextmanager
async def lifespan(_app: FastAPI):
    runtime.startup()
    try:
        yield
    finally:
        await runtime.shutdown()


app = FastAPI(title="Starcast OpenAI-Compatible MPP & Free-Tier Relay (Tier B)", lifespan=lifespan)
app.add_middleware(MaxBodySizeMiddleware)
_cors_kwargs = cors_middleware_kwargs()
_cors_kwargs["allow_headers"] = list(
    dict.fromkeys(
        [
            *_cors_kwargs.get("allow_headers", []),
            "x-starcast-free-pk",
            "x-starcast-free-sig",
            "x-starcast-free-day",
        ]
    )
)
app.add_middleware(CORSMiddleware, **_cors_kwargs)


class MppPriorVoucherPayload(BaseModel):
    voucher_seq: int = Field(..., ge=1, lt=2**64)
    cumulative_tokens: int = Field(..., ge=1, lt=2**64)
    cumulative_amount_stroops: int = Field(..., ge=1, lt=2**127)
    trace_root_hex: str = Field(..., min_length=64, max_length=66)
    response_hash_hex: str = Field(..., min_length=64, max_length=66)
    client_sig_hex: str = Field(..., min_length=128, max_length=130)


class FreeQuotaCheckRequest(BaseModel):
    model: Optional[str] = None
    free_wallet_pk_hex: Optional[str] = None
    free_wallet_sig_hex: Optional[str] = None
    free_wallet_day: Optional[str] = None


class MppStreamRequest(BaseModel):
    model: Optional[str] = None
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

    # Paid MPP channel fields
    channel_id: Optional[int] = Field(default=None, ge=0, lt=2**64)
    client_ed25519_pk_hex: Optional[str] = None
    deposit_stroops: Optional[int] = Field(default=None, ge=0, lt=2**127)
    expected_prior_channel_tokens: Optional[int] = Field(default=None, ge=0, lt=2**64)
    price_per_token_stroops: Optional[int] = Field(default=None, ge=1, lt=2**127)
    max_new_tokens: int = Field(default=512, ge=1)
    simulate_fraud: bool = False
    fraud_layer: int = 0
    fraud_row: int = 0
    fraud_delta_q10: int = 0
    voucher_cadence_tokens: int = Field(default=8, ge=1, le=128)
    strict_vouchers: bool = False
    system_prompt: Optional[str] = None
    prior_voucher: Optional[MppPriorVoucherPayload] = None

    # Free-tier fields (Guest -> Wallet funnel)
    free_tier: bool = False
    free_wallet_pk_hex: Optional[str] = None
    free_wallet_sig_hex: Optional[str] = None
    free_wallet_day: Optional[str] = None
    cf_turnstile_token: Optional[str] = None


class MppVoucherRequest(BaseModel):
    stream_id: str = Field(..., min_length=1, max_length=128)
    channel_id: int = Field(..., ge=0, lt=2**64)
    voucher_seq: int = Field(..., ge=1, lt=2**64)
    cumulative_tokens: int = Field(..., ge=0, lt=2**64)
    cumulative_amount_stroops: int = Field(..., ge=0, lt=2**127)
    trace_root_hex: str = Field(..., min_length=64, max_length=66)
    response_hash_hex: str = Field(..., min_length=64, max_length=66)
    client_sig_hex: str = Field(..., min_length=128, max_length=130)


class MppTopUpRequest(BaseModel):
    channel_id: int = Field(..., ge=0, lt=2**64)
    new_deposit_stroops: int = Field(..., gt=0, lt=2**127)
    client_ed25519_pk_hex: Optional[str] = None


class MppDisputeBundleRequest(BaseModel):
    stream_id: str = Field(..., min_length=1, max_length=128)


# ---------------------------------------------------------------------------
# Input Validation Helpers
# ---------------------------------------------------------------------------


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
        if not joined and not allow_empty:
            return ""
        return joined
    raise HTTPException(422, "message content must be a string or list of text content parts")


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
        out.append(
            {
                "id": (call_id.strip() if isinstance(call_id, str) and call_id.strip() else f"call_hist_{idx}"),
                "type": "function",
                "function": {"name": name.strip(), "arguments": args_str},
            }
        )
    return out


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
            tool_calls = (
                _normalize_tool_calls_input(raw["tool_calls"]) if raw.get("tool_calls") else None
            )
            if (content is None or not content.strip()) and not tool_calls:
                raise HTTPException(422, "assistant message must include nonblank content or tool_calls")
            entry: Dict[str, Any] = {"role": "assistant", "content": content or ""}
            if tool_calls:
                entry["tool_calls"] = tool_calls
            messages.append(entry)
        elif role == "tool":
            tool_call_id = raw.get("tool_call_id")
            if not isinstance(tool_call_id, str) or not tool_call_id.strip():
                raise HTTPException(422, "tool message requires a non-empty tool_call_id")
            content = _extract_text_content(raw.get("content"), allow_empty=True)
            entry = {
                "role": "tool",
                "tool_call_id": tool_call_id.strip(),
                "content": "" if content is None else content,
            }
            if isinstance(raw.get("name"), str) and raw["name"].strip():
                entry["name"] = raw["name"].strip()
            messages.append(entry)
        else:
            raise HTTPException(422, "Expected role (system, developer, user, assistant, or tool)")
    return messages


def _validate_tools_and_sampling(
    req: MppStreamRequest,
) -> Tuple[
    Optional[List[Dict[str, Any]]],
    Any,
    Optional[bool],
    Optional[float],
    Optional[float],
    Optional[Union[str, List[str]]],
]:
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
            if (
                not isinstance(fn, dict)
                or not isinstance(fn.get("name"), str)
                or not fn["name"].strip()
            ):
                raise HTTPException(422, f"tools[{idx}].function.name must be a non-empty string")
            if (
                "parameters" in fn
                and fn["parameters"] is not None
                and not isinstance(fn["parameters"], dict)
            ):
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
            if (
                tool_choice.get("type") != "function"
                or not isinstance(fn, dict)
                or not isinstance(fn.get("name"), str)
                or not fn["name"].strip()
            ):
                raise HTTPException(
                    422,
                    "tool_choice object must be {'type': 'function', 'function': {'name': '...'}}",
                )
            chosen_name = fn["name"].strip()
            if not tools or chosen_name not in tool_names:
                raise HTTPException(422, f"tool_choice function '{chosen_name}' is not declared in tools")
        else:
            raise HTTPException(422, "Invalid tool_choice value")

    parallel_tool_calls = req.parallel_tool_calls
    if not tools:
        tool_choice = None
        parallel_tool_calls = None

    temperature: Optional[float] = None
    if req.temperature is not None:
        if isinstance(req.temperature, bool):
            raise HTTPException(422, "temperature must be a number between 0.0 and 2.0")
        temperature = float(req.temperature)
        if not math.isfinite(temperature) or temperature < 0.0 or temperature > 2.0:
            raise HTTPException(422, "temperature must be between 0.0 and 2.0")

    top_p: Optional[float] = None
    if req.top_p is not None:
        if isinstance(req.top_p, bool):
            raise HTTPException(422, "top_p must be a number in (0.0, 1.0]")
        top_p = float(req.top_p)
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


def _build_402_response(
    catalog: OpenAIModelCatalog,
    spec: OpenAIModelSpec,
    price_stroops: int,
    cadence_tokens: int,
    max_new_tokens: int,
    error_code: str = "payment_required",
    *,
    detail: Optional[str] = None,
    free_quota: Optional[Dict[str, Any]] = None,
) -> JSONResponse:
    xlm_usd = configured_xlm_usd_rate()
    margin = configured_margin_multiplier()
    voucher_version, network_passphrase, net_id, contract_id, _ = _voucher_domain_context()
    suggested_deposit = max(price_stroops * max_new_tokens, price_stroops * 512)
    content: Dict[str, Any] = {
        "error": error_code,
        "error_code": error_code,
        "mpp_challenge": {
            "protocol": MPP_PROTOCOL_NAME,
            "voucher_version": voucher_version,
            "network_passphrase": network_passphrase,
            "network_id_hex": net_id.hex(),
            "channel_contract_id": contract_id,
            "opml_judge_id": _opml_judge_id(),
            "provider_address": _provider_address(),
            "model_slot": runtime.model_slot,
            "model_id": spec.alias,
            "upstream_model_id": spec.upstream_model_id,
            "weights_root": catalog.weights_root,
            "privacy_tier": MPP_PRIVACY_TIER,
            "verification_mode": MPP_VERIFICATION_MODE,
            "channel_tier": MPP_CHANNEL_TIER,
            "settlement_mode": MPP_SETTLEMENT_MODE,
            "supports_opml_dispute": False,
            "free_tier_enabled": bool(_free_tier_enabled() and spec.free_tier_enabled),
            "is_abliterated": spec.is_abliterated,
            "price_per_token_stroops": price_stroops,
            "model_pricing": {
                "input_usd_per_1m": spec.input_usd_per_1m,
                "output_usd_per_1m": spec.output_usd_per_1m,
                "input_price_per_token_stroops": spec.input_price_per_token_stroops(xlm_usd, margin),
                "output_price_per_token_stroops": spec.output_price_per_token_stroops(xlm_usd, margin),
                "xlm_usd_rate": xlm_usd,
                "margin_multiplier": margin,
            },
            "voucher_cadence_tokens": cadence_tokens,
            "suggested_deposit_stroops": suggested_deposit,
        },
    }
    if detail:
        content["detail"] = detail
    if free_quota is not None:
        content["free_quota"] = free_quota
    return JSONResponse(
        status_code=402,
        headers={
            "WWW-Authenticate": (
                f'MPP method="stellar-channel", model_slot="{runtime.model_slot}", '
                f'price_per_token_stroops="{price_stroops}", voucher_version="{voucher_version}"'
            )
        },
        content=content,
    )


# ---------------------------------------------------------------------------
# Upstream OpenAI SSE Streaming Adapter
# ---------------------------------------------------------------------------


async def _iter_upstream_openai_sse(
    *,
    spec: OpenAIModelSpec,
    messages: List[Dict[str, Any]],
    max_tokens: int,
    tools: Optional[List[Dict[str, Any]]],
    tool_choice: Any,
    parallel_tool_calls: Optional[bool],
    temperature: Optional[float],
    top_p: Optional[float],
    stop: Optional[Union[str, List[str]]],
    state: MppStreamState,
    stream_id: str,
    emitted_tools: Dict[int, Dict[str, Any]],
    usage_out: Dict[str, Any],
    finish_reason_box: List[Optional[str]],
) -> AsyncIterator[Tuple[str, Optional[Dict[str, Any]], bool]]:
    """Stream deltas from an OpenAI-compatible `/chat/completions` SSE endpoint."""
    api_key = spec.resolve_api_key()
    parsed_base = urllib.parse.urlparse(spec.base_url)
    host = (parsed_base.hostname or "").lower()
    is_local = host in ("localhost", "127.0.0.1", "::1")
    if not api_key and not is_local:
        raise RuntimeError(
            f"Upstream API key is not configured ({spec.api_key_env}) for {spec.provider}."
        )

    headers: Dict[str, str] = {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    payload: Dict[str, Any] = {
        "model": spec.upstream_model_id,
        "messages": messages,
        "max_tokens": max_tokens,
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    if tools:
        payload["tools"] = tools
        if tool_choice is not None:
            payload["tool_choice"] = tool_choice
        if parallel_tool_calls is not None:
            payload["parallel_tool_calls"] = parallel_tool_calls
    if temperature is not None:
        payload["temperature"] = temperature
    if top_p is not None:
        payload["top_p"] = top_p
    if stop is not None:
        payload["stop"] = stop

    url = f"{spec.base_url.rstrip('/')}/chat/completions"
    client = runtime.get_http_client()
    emitted = 0
    upstream_to_local_tool_idx: Dict[int, int] = {}
    next_tool_idx = 0

    async with client.stream("POST", url, headers=headers, json=payload) as resp:
        if resp.status_code != 200:
            raw_body = (await resp.aread()).decode("utf-8", errors="replace")[:500]
            detail_text = raw_body
            try:
                err_json = json.loads(raw_body)
                if isinstance(err_json.get("error"), dict):
                    detail_text = str(err_json["error"].get("message") or raw_body)
                elif isinstance(err_json.get("detail"), str):
                    detail_text = err_json["detail"]
            except Exception:
                pass
            if resp.status_code == 402:
                raise RuntimeError(
                    "Upstream relay credit balance is depleted. Please notify the gateway operator or open a paid MPP channel."
                )
            if resp.status_code == 429:
                raise RuntimeError("Upstream model provider is temporarily rate-limited. Please retry shortly.")
            if resp.status_code in (401, 403):
                raise RuntimeError("Upstream relay authentication failed. Check gateway provider credentials.")
            raise RuntimeError(
                f"Upstream provider returned HTTP {resp.status_code}: "
                + _redact_upstream_error(detail_text)
            )

        async for raw_line in resp.aiter_lines():
            if state.stop_requested or emitted >= max_tokens:
                break
            line = raw_line.strip()
            if not line or line.startswith(":"):
                continue
            if not line.startswith("data:"):
                continue
            data_str = line[len("data:") :].strip()
            if not data_str:
                continue
            if data_str == "[DONE]":
                break
            try:
                chunk = json.loads(data_str)
            except json.JSONDecodeError:
                continue
            if not isinstance(chunk, dict):
                continue

            usage = chunk.get("usage")
            if isinstance(usage, dict):
                in_tok = usage.get("prompt_tokens")
                out_tok = usage.get("completion_tokens")
                tot_tok = usage.get("total_tokens")
                if isinstance(in_tok, int) and in_tok >= 0:
                    usage_out["input_tokens"] = in_tok
                if isinstance(out_tok, int) and out_tok >= 0:
                    usage_out["output_tokens"] = out_tok
                if isinstance(tot_tok, int) and tot_tok >= 0:
                    usage_out["total_tokens"] = tot_tok
                usage_out["upstream_usage_received"] = True

            choices = chunk.get("choices")
            if not isinstance(choices, list) or not choices:
                continue
            choice0 = choices[0]
            if not isinstance(choice0, dict):
                continue

            fr = choice0.get("finish_reason")
            if isinstance(fr, str) and fr:
                finish_reason_box[0] = fr

            delta = choice0.get("delta")
            if not isinstance(delta, dict):
                continue

            # 1. Reasoning / thinking deltas (DeepSeek / Qwen3 / GLM-4.7-Flash)
            reasoning_text = delta.get("reasoning_content")
            if not isinstance(reasoning_text, str):
                reasoning_text = delta.get("reasoning")
            if isinstance(reasoning_text, str) and reasoning_text:
                if emitted >= max_tokens:
                    finish_reason_box[0] = "length"
                    break
                usage_out["reasoning_chunks"] += 1
                emitted += 1
                yield reasoning_text, None, True

            # 2. Standard assistant text deltas
            content_text = delta.get("content")
            if isinstance(content_text, str) and content_text:
                if emitted >= max_tokens:
                    finish_reason_box[0] = "length"
                    break
                emitted += 1
                yield content_text, None, False

            # 3. Tool-call streaming deltas
            tc_list = delta.get("tool_calls")
            if isinstance(tc_list, list):
                for raw_tc in tc_list:
                    if state.stop_requested or emitted >= max_tokens:
                        finish_reason_box[0] = "length"
                        break
                    if not isinstance(raw_tc, dict):
                        continue
                    up_idx = int(raw_tc.get("index", 0))
                    fn = raw_tc.get("function") if isinstance(raw_tc.get("function"), dict) else {}
                    fn_name = str(fn.get("name") or "")
                    fn_args = str(fn.get("arguments") or "")
                    if up_idx not in upstream_to_local_tool_idx:
                        tc_idx = next_tool_idx
                        next_tool_idx += 1
                        upstream_to_local_tool_idx[up_idx] = tc_idx
                        tc_id = (
                            str(raw_tc.get("id") or "").strip() or f"call_{stream_id}_{tc_idx}"
                        )
                        emitted_tools[tc_idx] = {
                            "id": tc_id,
                            "type": "function",
                            "function": {"name": fn_name, "arguments": fn_args},
                        }
                        emitted += 1
                        yield "", {
                            "index": tc_idx,
                            "id": tc_id,
                            "type": "function",
                            "function": {"name": fn_name, "arguments": fn_args},
                        }, False
                    else:
                        tc_idx = upstream_to_local_tool_idx[up_idx]
                        if fn_name:
                            emitted_tools[tc_idx]["function"]["name"] += fn_name
                        if fn_args:
                            emitted_tools[tc_idx]["function"]["arguments"] += fn_args
                        if fn_name or fn_args:
                            delta_fn: Dict[str, str] = {}
                            if fn_name:
                                delta_fn["name"] = fn_name
                            if fn_args:
                                delta_fn["arguments"] = fn_args
                            emitted += 1
                            yield "", {"index": tc_idx, "function": delta_fn}, False


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


@app.get("/api/opml/health")
def opml_health() -> Dict[str, Any]:
    catalog = runtime.catalog
    return {
        "status": "ok" if runtime.ready else "loading",
        "ready": runtime.ready,
        "privacy_tier": MPP_PRIVACY_TIER,
        "verification_mode": MPP_VERIFICATION_MODE,
        "supports_opml_dispute": False,
        "free_tier_enabled": _free_tier_enabled(),
        "model_id": catalog.default_spec.alias if catalog else "",
        "upstream_model_id": catalog.default_spec.upstream_model_id if catalog else "",
        "model_count": len(catalog.models) if catalog else 0,
        "model_slot": runtime.model_slot,
        "quant_scheme": 0,
        "hash_scheme": "unverified_relay_sha256",
        "device": "mock-openai-relay" if runtime.mock_mode else "openai-compatible-relay",
        "num_layers": 0,
        "d_model": 0,
        "model_weights_root": catalog.weights_root if catalog else "",
        "startup_sec": round(runtime.startup_sec, 2),
    }


@app.get("/api/mpp/info")
def mpp_info() -> Dict[str, Any]:
    catalog = runtime.require_catalog()
    default_spec = catalog.default_spec
    xlm_usd = configured_xlm_usd_rate()
    margin = configured_margin_multiplier()
    voucher_version, network_passphrase, net_id, contract_id, _ = _voucher_domain_context()
    flat_override = _explicit_flat_price_override()
    default_price = _price_per_token_stroops(default_spec)
    free_enabled = _free_tier_enabled() and catalog.has_free_models()
    return {
        "protocol": MPP_PROTOCOL_NAME,
        "protocol_version": MPP_PROTOCOL_VERSION,
        "voucher_version": voucher_version,
        "network_passphrase": network_passphrase,
        "network_id_hex": net_id.hex(),
        "privacy_tier": MPP_PRIVACY_TIER,
        "privacy_note": MPP_PRIVACY_NOTE,
        "verification_mode": MPP_VERIFICATION_MODE,
        "channel_tier": MPP_CHANNEL_TIER,
        "settlement_mode": MPP_SETTLEMENT_MODE,
        "supports_opml_dispute": False,
        "provider_address": _provider_address(),
        "channel_contract_id": contract_id,
        "opml_judge_id": _opml_judge_id(),
        "model_slot": runtime.model_slot,
        "model_id": default_spec.alias,
        "upstream_model_id": default_spec.upstream_model_id,
        "models": catalog.list_public_models(
            flat_override,
            xlm_usd_rate=xlm_usd,
            margin_multiplier=margin,
            free_tier_global_enabled=free_enabled,
            guest_turns_override=_free_guest_daily_turns_override(),
            guest_max_tokens_override=_free_guest_max_tokens_override(),
            wallet_turns_override=_free_wallet_daily_turns_override(),
            wallet_max_tokens_override=_free_wallet_max_tokens_override(),
        ),
        "free_tier": {
            "enabled": free_enabled,
            "guest_daily_turns": _free_guest_daily_turns(default_spec),
            "guest_max_tokens": _free_guest_max_tokens(default_spec),
            "wallet_daily_turns": _free_wallet_daily_turns(default_spec),
            "wallet_max_tokens": _free_wallet_max_tokens(default_spec),
            "per_model_quotas": True,
            "turnstile_required": bool(_turnstile_secret_key() and not runtime.mock_mode),
            "global_cap_reached": FREE_QUOTA.is_global_cap_reached(),
        },
        "num_layers": 0,
        "d_model": 0,
        "quant_scheme": 0,
        "weights_root": catalog.weights_root,
        "price_per_token_stroops": default_price,
        "xlm_usd_rate": xlm_usd,
        "margin_multiplier": margin,
        "voucher_cadence_tokens": _voucher_cadence_tokens(),
        "max_new_tokens_cap": _max_new_tokens_cap(),
        "max_model_len": default_spec.max_context_tokens,
        "supports_tools": True,
        "gpu_name": (
            f"OpenAI Relay Mock ({default_spec.provider})"
            if runtime.mock_mode
            else f"OpenAI Relay ({default_spec.provider})"
        ),
        "device": "mock-openai-relay" if runtime.mock_mode else "openai-compatible-relay",
        "ready": runtime.ready,
        "mock_mode": runtime.mock_mode,
        "ed25519_backend": ED25519_BACKEND,
    }


@app.get("/v1/models")
def list_v1_models() -> Dict[str, Any]:
    catalog = runtime.require_catalog()
    xlm_usd = configured_xlm_usd_rate()
    margin = configured_margin_multiplier()
    flat_override = _explicit_flat_price_override()
    free_enabled = _free_tier_enabled() and catalog.has_free_models()
    now = int(time.time())
    data: List[Dict[str, Any]] = []
    for entry in catalog.list_public_models(
        flat_override,
        xlm_usd_rate=xlm_usd,
        margin_multiplier=margin,
        free_tier_global_enabled=free_enabled,
        guest_turns_override=_free_guest_daily_turns_override(),
        guest_max_tokens_override=_free_guest_max_tokens_override(),
        wallet_turns_override=_free_wallet_daily_turns_override(),
        wallet_max_tokens_override=_free_wallet_max_tokens_override(),
    ):
        data.append(
            {
                "id": entry["id"],
                "object": "model",
                "created": now,
                "owned_by": f"starcast-relay-{entry['provider'].lower().replace(' ', '-')}",
                "starcast": {
                    "model_slot": runtime.model_slot,
                    "weights_root": catalog.weights_root,
                    "verification_mode": MPP_VERIFICATION_MODE,
                    "privacy_tier": MPP_PRIVACY_TIER,
                    "supports_opml_dispute": False,
                    "display_name": entry["display_name"],
                    "upstream_model_id": entry["upstream_model_id"],
                    "provider": entry["provider"],
                    "access_type": entry["access_type"],
                    "max_context_tokens": entry["max_context_tokens"],
                    "max_output_tokens": entry["max_output_tokens"],
                    "supports_tools": entry["supports_tools"],
                    "free_tier_enabled": entry["free_tier_enabled"],
                    "is_abliterated": entry["is_abliterated"],
                    "guest_daily_turns": entry["guest_daily_turns"],
                    "guest_max_tokens": entry["guest_max_tokens"],
                    "wallet_daily_turns": entry["wallet_daily_turns"],
                    "wallet_max_tokens": entry["wallet_max_tokens"],
                    "price_per_token_stroops": entry["price_per_token_stroops"],
                    "model_price_per_token_stroops": entry["model_price_per_token_stroops"],
                    "input_price_per_token_stroops": entry["input_price_per_token_stroops"],
                    "output_price_per_token_stroops": entry["output_price_per_token_stroops"],
                    "input_usd_per_1m": entry["input_usd_per_1m"],
                    "output_usd_per_1m": entry["output_usd_per_1m"],
                },
            }
        )
    return {"object": "list", "data": data}


@app.get("/api/mpp/free/quota")
def get_free_quota(request: Request, model: Optional[str] = None) -> Dict[str, Any]:
    catalog = runtime.require_catalog()
    try:
        spec = catalog.resolve(model)
    except UnknownOpenAIModelError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    client_ip = extract_client_ip(request)
    pk_hdr = (request.headers.get("x-starcast-free-pk") or "").strip()
    sig_hdr = (request.headers.get("x-starcast-free-sig") or "").strip()
    day_hdr = (request.headers.get("x-starcast-free-day") or "").strip()
    wallet_pk: Optional[str] = None
    today = current_utc_day()
    if pk_hdr or sig_hdr or day_hdr:
        wallet_pk, today = verify_free_wallet_proof(
            pk_hex=pk_hdr, sig_hex=sig_hdr, utc_day=day_hdr
        )
    return FREE_QUOTA.snapshot(
        client_ip=client_ip, spec=spec, wallet_pk_hex=wallet_pk, today=today
    )


@app.post("/api/mpp/free/quota")
def post_free_quota(req: FreeQuotaCheckRequest, request: Request) -> Dict[str, Any]:
    catalog = runtime.require_catalog()
    try:
        spec = catalog.resolve(req.model)
    except UnknownOpenAIModelError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    client_ip = extract_client_ip(request)
    wallet_pk: Optional[str] = None
    today = current_utc_day()
    if req.free_wallet_pk_hex or req.free_wallet_sig_hex or req.free_wallet_day:
        wallet_pk, today = verify_free_wallet_proof(
            pk_hex=req.free_wallet_pk_hex or "",
            sig_hex=req.free_wallet_sig_hex or "",
            utc_day=req.free_wallet_day or "",
        )
    return FREE_QUOTA.snapshot(
        client_ip=client_ip, spec=spec, wallet_pk_hex=wallet_pk, today=today
    )


@app.get("/api/mpp/channel/{channel_id}")
async def mpp_channel_status(channel_id: int, request: Request) -> Dict[str, Any]:
    pk_hex = request.headers.get("x-mpp-client-pk")
    if not pk_hex:
        return {
            "ok": True,
            "exists": bool(_channels_with_id(channel_id)),
            "channel_id": channel_id,
            "redacted": True,
            "latest_voucher": None,
        }
    pk = _parse_hex_or_400(pk_hex, 32, "x-mpp-client-pk")
    sig = _parse_hex_or_400(request.headers.get("x-mpp-signature") or "", 64, "x-mpp-signature")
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
        pk = _parse_hex_or_400(hdr_pk or "", 32, "x-mpp-client-pk")
        sig = _parse_hex_or_400(hdr_sig or "", 64, "x-mpp-signature")
        try:
            signed_at = int(hdr_ts or "")
            preimage = build_topup_preimage(req.channel_id, signed_at, req.new_deposit_stroops)
        except (ValueError, struct.error, OverflowError) as exc:
            raise HTTPException(400, "Invalid channel_id, new_deposit_stroops, or x-mpp-timestamp") from exc
        if abs(time.time() - signed_at) > MPP_STATUS_MAX_SKEW_SEC:
            raise HTTPException(401, "x-mpp-timestamp is outside the accepted window")
        if not ed25519_verify(pk, preimage, sig):
            raise HTTPException(401, "Invalid top-up authorization signature")
        verified_pk_hex = pk.hex()
        if req.client_ed25519_pk_hex:
            body_pk = _parse_hex_or_400(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")
            if body_pk.hex() != verified_pk_hex:
                raise HTTPException(401, "Signed key does not match client_ed25519_pk_hex")
        channel = MPP_CHANNELS.get((req.channel_id, verified_pk_hex))
    else:
        if _require_signed_topup() and not _should_verify_onchain():
            raise HTTPException(
                401,
                "Signed top-up authorization headers (x-mpp-client-pk, x-mpp-timestamp, x-mpp-signature) are required.",
            )
        if req.client_ed25519_pk_hex:
            pk = _parse_hex_or_400(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")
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


@app.post("/api/mpp/stream/{stream_id}/stop")
async def mpp_stop(stream_id: str) -> Dict[str, Any]:
    state = _get_stream(stream_id)
    if state.free_tier or (state.channel is not None and state.channel.active_stream_id == stream_id):
        state.stop_requested = True
        state.voucher_event.set()
    return {"ok": True, "stream_id": stream_id}


@app.post("/api/mpp/stream")
async def mpp_stream(req: MppStreamRequest, request: Request):
    if not runtime.ready:
        raise HTTPException(503, "Starcast OpenAI relay is still starting")
    catalog = runtime.require_catalog()

    if req.simulate_fraud:
        return JSONResponse(
            status_code=400,
            content={
                "error": "unverified_relay",
                "error_code": "unverified_relay",
                "detail": (
                    "simulate_fraud is not supported on Tier B UNVERIFIED_RELAY. "
                    "Use a Tier A self-hosted opml-judge gateway for Poseidon2 fraud proofs."
                ),
            },
        )

    try:
        spec = catalog.resolve(req.model)
    except UnknownOpenAIModelError as exc:
        return JSONResponse(
            status_code=400,
            content={
                "error": "unknown_model",
                "error_code": "unknown_model",
                "detail": str(exc),
                "allowed_models": exc.available_aliases,
            },
        )

    max_tokens_cap = _max_new_tokens_cap()
    if req.max_new_tokens > max_tokens_cap:
        raise HTTPException(422, f"max_new_tokens must be at most {max_tokens_cap}")

    messages = _messages(req)
    tools, tool_choice, parallel_tool_calls, temperature, top_p, stop = _validate_tools_and_sampling(
        req
    )
    if tools and not spec.supports_tools and tool_choice != "none":
        return JSONResponse(
            status_code=400,
            content={
                "error": "tools_unsupported",
                "error_code": "tools_unsupported",
                "detail": (
                    f"Model '{spec.alias}' ({spec.display_name}) does not support function/tool calling. "
                    "Switch to GLM-4.7-Flash, Gemma 4 31B, Qwen3 14B, or Llama 3.3 70B for tools."
                ),
            },
        )

    max_model_len = spec.max_context_tokens
    transport_char_cap = max(512_000, max_model_len * 10)
    approx_chars = len(
        json.dumps(
            {"messages": messages, "tools": tools or []},
            separators=(",", ":"),
            ensure_ascii=False,
        )
    )
    if approx_chars > transport_char_cap:
        return JSONResponse(
            status_code=400,
            content={
                "error": "context_length_exceeded",
                "error_code": "context_length_exceeded",
                "detail": (
                    f"Request payload ({approx_chars} chars) exceeds gateway transport limit "
                    f"({transport_char_cap} chars)."
                ),
                "max_model_len": max_model_len,
            },
        )

    est_prompt_tokens = runtime.estimate_prompt_tokens(messages, tools)
    headroom = max_model_len - est_prompt_tokens
    if headroom < min(req.max_new_tokens, MIN_COMPLETION_HEADROOM) or headroom < 1:
        return JSONResponse(
            status_code=400,
            content={
                "error": "context_length_exceeded",
                "error_code": "context_length_exceeded",
                "detail": (
                    f"Model '{spec.alias}' maximum context length is {max_model_len} tokens, "
                    f"but estimated prompt uses {est_prompt_tokens} tokens "
                    f"(leaving {max(0, headroom)} tokens of headroom)."
                ),
                "prompt_tokens": est_prompt_tokens,
                "max_model_len": max_model_len,
            },
        )

    server_price_floor = _price_per_token_stroops(spec)
    cadence = min(req.voucher_cadence_tokens, _voucher_cadence_tokens())

    has_channel_auth = req.channel_id is not None and bool((req.client_ed25519_pk_hex or "").strip())

    # ------------------------------------------------------------------
    # Path A: Free-Tier Acquisition Stream (Guest -> Wallet)
    # ------------------------------------------------------------------
    if not has_channel_auth and req.free_tier:
        if not _free_tier_enabled() or not spec.free_tier_enabled:
            return _build_402_response(
                catalog,
                spec,
                server_price_floor,
                cadence,
                req.max_new_tokens,
                "free_tier_unavailable",
                detail=f"Model '{spec.alias}' requires a funded Stellar MPP channel.",
            )

        client_ip = extract_client_ip(request)
        wallet_pk_hex: Optional[str] = None
        today = current_utc_day()
        has_wallet_proof = bool(
            req.free_wallet_pk_hex or req.free_wallet_sig_hex or req.free_wallet_day
        )
        if has_wallet_proof:
            wallet_pk_hex, today = verify_free_wallet_proof(
                pk_hex=req.free_wallet_pk_hex or "",
                sig_hex=req.free_wallet_sig_hex or "",
                utc_day=req.free_wallet_day or "",
            )
        else:
            await _verify_turnstile_if_required(req.cf_turnstile_token, client_ip)

        reservation, err_code, quota_snap = FREE_QUOTA.reserve_turn(
            client_ip=client_ip, spec=spec, wallet_pk_hex=wallet_pk_hex, today=today
        )
        if err_code is not None or reservation is None:
            if err_code == "rate_limited":
                return JSONResponse(
                    status_code=429,
                    content={
                        "error": "rate_limited",
                        "error_code": "rate_limited",
                        "detail": "Too many free requests from this IP. Pause a few seconds and retry.",
                        "free_quota": quota_snap,
                    },
                )
            if err_code == "free_concurrent_limit":
                return JSONResponse(
                    status_code=429,
                    content={
                        "error": "free_concurrent_limit",
                        "error_code": "free_concurrent_limit",
                        "detail": "Wait for your active free reply to finish before starting another.",
                        "free_quota": quota_snap,
                    },
                )
            if err_code == "free_guest_quota_exceeded":
                detail = (
                    f"Free guest daily limit reached ({quota_snap['guest_turns_limit']} turns/day). "
                    f"Connect your Stellar wallet for {quota_snap['wallet_turns_limit']} free daily turns "
                    "(zero XLM required) or open a paid MPP channel."
                )
            elif err_code == "free_wallet_quota_exceeded":
                detail = (
                    f"Free wallet daily limit reached ({quota_snap['wallet_turns_limit']} turns/day). "
                    "Open a Stellar MPP channel for uncapped pay-per-token streaming."
                )
            else:
                detail = (
                    "Daily free-tier capacity has been reached for today. "
                    "Open a Stellar MPP channel to keep streaming immediately."
                )
            return _build_402_response(
                catalog,
                spec,
                server_price_floor,
                cadence,
                req.max_new_tokens,
                err_code or "free_quota_exceeded",
                detail=detail,
                free_quota=quota_snap,
            )

        effective_max_tokens = min(
            req.max_new_tokens,
            reservation.max_tokens,
            max_tokens_cap,
            spec.max_output_tokens,
            headroom,
        )
        return _build_stream_response(
            catalog=catalog,
            spec=spec,
            req=req,
            messages=messages,
            tools=tools,
            tool_choice=tool_choice,
            parallel_tool_calls=parallel_tool_calls,
            temperature=temperature,
            top_p=top_p,
            stop=stop,
            est_prompt_tokens=est_prompt_tokens,
            effective_max_tokens=effective_max_tokens,
            channel=None,
            price=0,
            cadence=cadence,
            strict_vouchers=False,
            free_reservation=reservation,
            free_quota_snapshot=quota_snap,
        )

    # ------------------------------------------------------------------
    # Path B: Standard Paid Tier B MPP Channel
    # ------------------------------------------------------------------
    price = req.price_per_token_stroops or server_price_floor
    strict_vouchers = _effective_strict_vouchers(req.strict_vouchers)

    if not has_channel_auth:
        return _build_402_response(catalog, spec, price, cadence, req.max_new_tokens)

    assert req.channel_id is not None and req.client_ed25519_pk_hex is not None
    pk = _parse_hex_or_400(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex")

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
                return _build_402_response(
                    catalog, spec, server_price_floor, cadence, req.max_new_tokens, "payment_required"
                )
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
                raise HTTPException(
                    400,
                    f"price_per_token_stroops is below this provider's price ({server_price_floor})",
                )
            deposit = price * req.max_new_tokens if req.deposit_stroops is None else req.deposit_stroops

        channel = MppChannelSession(req.channel_id, pk.hex(), pk, deposit, price)
        if req.prior_voucher is not None:
            pv = req.prior_voucher
            pv_trace = _parse_hex_or_400(pv.trace_root_hex, 32, "prior_voucher.trace_root_hex")
            pv_resp = _parse_hex_or_400(pv.response_hash_hex, 32, "prior_voucher.response_hash_hex")
            pv_sig = _parse_hex_or_400(pv.client_sig_hex, 64, "prior_voucher.client_sig_hex")
            if pv_trace == _ZERO_HASH_32 or pv_resp == _ZERO_HASH_32:
                raise HTTPException(
                    400,
                    "prior_voucher must be a final settlement voucher with non-zero trace and response hashes",
                )
            if pv.cumulative_amount_stroops != pv.cumulative_tokens * price:
                raise HTTPException(
                    400,
                    "prior_voucher cumulative_amount_stroops does not match cumulative_tokens * price",
                )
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
        if channel.price_per_token_stroops < server_price_floor:
            raise HTTPException(
                400,
                f"Channel price ({channel.price_per_token_stroops} stroops/token) is below "
                f"model '{spec.alias}' minimum ({server_price_floor} stroops/token). "
                "Open a new channel at the model's required price.",
            )
        if channel.active_stream_id:
            raise HTTPException(409, "A turn is still streaming on this channel")
        price = channel.price_per_token_stroops
        if onchain_record is not None:
            candidate_deposit = max(channel.deposit_stroops, onchain_record.deposit_stroops)
        else:
            candidate_deposit = max(channel.deposit_stroops, req.deposit_stroops or 0)

    if (
        req.expected_prior_channel_tokens is not None
        and req.expected_prior_channel_tokens != channel.cumulative_tokens_delivered
    ):
        raise HTTPException(409, "Channel total changed. Check the last receipt before continuing.")

    remaining_after_candidate = (
        candidate_deposit - channel.cumulative_tokens_delivered * channel.price_per_token_stroops
    )
    if remaining_after_candidate < price:
        return _build_402_response(
            catalog, spec, price, cadence, req.max_new_tokens, "insufficient_deposit"
        )

    effective_max_tokens = min(
        req.max_new_tokens,
        remaining_after_candidate // price,
        max_tokens_cap,
        spec.max_output_tokens,
        headroom,
    )

    channel.deposit_stroops = candidate_deposit
    if is_new_channel:
        MPP_CHANNELS[(req.channel_id, pk.hex())] = channel

    return _build_stream_response(
        catalog=catalog,
        spec=spec,
        req=req,
        messages=messages,
        tools=tools,
        tool_choice=tool_choice,
        parallel_tool_calls=parallel_tool_calls,
        temperature=temperature,
        top_p=top_p,
        stop=stop,
        est_prompt_tokens=est_prompt_tokens,
        effective_max_tokens=effective_max_tokens,
        channel=channel,
        price=price,
        cadence=cadence,
        strict_vouchers=strict_vouchers,
        free_reservation=None,
        free_quota_snapshot=None,
    )


def _build_stream_response(
    *,
    catalog: OpenAIModelCatalog,
    spec: OpenAIModelSpec,
    req: MppStreamRequest,
    messages: List[Dict[str, Any]],
    tools: Optional[List[Dict[str, Any]]],
    tool_choice: Any,
    parallel_tool_calls: Optional[bool],
    temperature: Optional[float],
    top_p: Optional[float],
    stop: Optional[Union[str, List[str]]],
    est_prompt_tokens: int,
    effective_max_tokens: int,
    channel: Optional[MppChannelSession],
    price: int,
    cadence: int,
    strict_vouchers: bool,
    free_reservation: Optional[FreeQuotaReservation],
    free_quota_snapshot: Optional[Dict[str, Any]],
) -> StreamingResponse:
    if req.messages:
        prompt_digest_input = json.dumps(
            {
                "model": spec.upstream_model_id,
                "messages": messages,
                **({"tools": tools or [], "tool_choice": tool_choice} if (tools or tool_choice) else {}),
            },
            sort_keys=True,
            separators=(",", ":"),
        )
    else:
        prompt_digest_input = req.prompt or ""
    prompt_hash = hashlib.sha256(prompt_digest_input.encode("utf-8")).hexdigest()

    stream_id = uuid.uuid4().hex[:16]
    is_free = channel is None
    if channel is not None:
        prior = channel.cumulative_tokens_delivered
        channel.turn_count += 1
        channel.stream_ids.append(stream_id)
        channel.active_stream_id = stream_id
        turn_index = channel.turn_count
        channel_id = channel.channel_id
        deposit_stroops = channel.deposit_stroops
    else:
        prior = 0
        turn_index = free_reservation.turns_used if free_reservation else 1
        channel_id = 0
        deposit_stroops = 0

    state = MppStreamState(
        channel=channel,
        channel_id=channel_id,
        turn_index=turn_index,
        prior_channel_tokens=prior,
        free_tier=is_free,
    )
    MPP_STREAMS[stream_id] = state

    turn: Dict[str, Any] = {
        "stream_id": stream_id,
        "channel_id": channel_id,
        "turn_index": turn_index,
        "prior_channel_tokens": prior,
        "model_slot": runtime.model_slot,
        "model_id": spec.alias,
        "upstream_model_id": spec.upstream_model_id,
        "provider": spec.provider,
        "weights_root": catalog.weights_root,
        "verification_mode": MPP_VERIFICATION_MODE,
        "supports_opml_dispute": False,
        "is_abliterated": spec.is_abliterated,
        "prompt_tokens": est_prompt_tokens,
    }
    if is_free and free_reservation is not None:
        turn["free_tier"] = True
        turn["free_tier_mode"] = free_reservation.mode
        if free_quota_snapshot is not None:
            turn["free_quota"] = free_quota_snapshot

    def drain_acks() -> List[str]:
        frames = [format_sse("voucher_ack", a) for a in state.pending_voucher_acks]
        state.pending_voucher_acks.clear()
        return frames

    async def wait_for_voucher(required_tokens: int) -> None:
        assert channel is not None
        required_amount = required_tokens * price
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
        emitted_tools: Dict[int, Dict[str, Any]] = {}
        seq = 0

        yield format_sse(
            "meta",
            {
                **turn,
                "protocol": MPP_PROTOCOL_NAME,
                "price_per_token_stroops": price,
                "deposit_stroops": deposit_stroops,
                "voucher_cadence_tokens": cadence,
                "strict_vouchers": strict_vouchers,
                "max_new_tokens": effective_max_tokens,
                "privacy_tier": MPP_PRIVACY_TIER,
                "simulate_fraud": False,
            },
        )

        usage_out: Dict[str, Any] = {
            "input_tokens": est_prompt_tokens,
            "output_tokens": 0,
            "total_tokens": est_prompt_tokens,
            "reasoning_chunks": 0,
            "upstream_usage_received": False,
        }
        finish_reason_box: List[Optional[str]] = [None]
        stream_error_tuple: Optional[Tuple[str, str]] = None
        spend_recorded = False

        try:
            async def iter_deltas() -> AsyncIterator[Tuple[str, Optional[Dict[str, Any]], bool]]:
                nonlocal stream_error_tuple
                emitted = 0
                if runtime.mock_mode:
                    delay_ms = max(0, int(os.environ.get("MPP_MOCK_TOKEN_DELAY_MS", "2") or "2"))
                    mock_tool = should_mock_tool_call(messages, tools, tool_choice)
                    if mock_tool is not None:
                        mock_deltas, mock_finish = mock_stream_tool_deltas(
                            mock_tool, stream_id, effective_max_tokens
                        )
                        for md in mock_deltas:
                            if state.stop_requested or emitted >= effective_max_tokens:
                                break
                            if delay_ms > 0:
                                await asyncio.sleep(delay_ms / 1000.0)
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
                                emitted_tools[idx]["function"]["arguments"] += str(
                                    fn.get("arguments") or ""
                                )
                            emitted += 1
                            yield "", md, False
                        finish_reason_box[0] = "stop" if state.stop_requested else mock_finish
                    else:
                        mock_tokens, mock_finish = _mock_stream_tokens(spec, effective_max_tokens)
                        for mock_tok in mock_tokens:
                            if state.stop_requested or emitted >= effective_max_tokens:
                                break
                            if delay_ms > 0:
                                await asyncio.sleep(delay_ms / 1000.0)
                            emitted += 1
                            yield mock_tok, None, False
                        finish_reason_box[0] = "stop" if state.stop_requested else mock_finish
                    usage_out["output_tokens"] = emitted
                    usage_out["total_tokens"] = est_prompt_tokens + emitted
                    return

                try:
                    async for tok, tc_delta, in_think in _iter_upstream_openai_sse(
                        spec=spec,
                        messages=messages,
                        max_tokens=effective_max_tokens,
                        tools=tools,
                        tool_choice=tool_choice,
                        parallel_tool_calls=parallel_tool_calls,
                        temperature=temperature,
                        top_p=top_p,
                        stop=stop,
                        state=state,
                        stream_id=stream_id,
                        emitted_tools=emitted_tools,
                        usage_out=usage_out,
                        finish_reason_box=finish_reason_box,
                    ):
                        emitted += 1
                        yield tok, tc_delta, in_think
                except Exception as exc:
                    stream_error_tuple = (
                        "upstream_error",
                        _redact_upstream_error(str(exc), fallback="Upstream relay failed."),
                    )
                    return

                if usage_out["output_tokens"] == 0 and emitted > 0:
                    usage_out["output_tokens"] = emitted
                    usage_out["total_tokens"] = usage_out["input_tokens"] + emitted

            async for tok, tc_delta, in_think in iter_deltas():
                seq += 1
                if tok:
                    chunks.append(tok)
                    if in_think:
                        think_chunks.append(tok)
                    else:
                        answer_chunks.append(tok)
                state.tokens_streamed = seq
                total = prior + seq
                if channel is not None:
                    channel.cumulative_tokens_delivered = total
                needs_voucher = (not is_free) and (seq % cadence == 0)
                elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))

                token_event: Dict[str, Any] = {
                    "stream_id": stream_id,
                    "seq": seq,
                    "token_text": tok,
                    "turn_tokens": seq,
                    "cumulative_tokens": total,
                    "cumulative_amount_stroops": total * price,
                    "elapsed_ms": elapsed_ms,
                    "in_think": in_think,
                    "needs_voucher": needs_voucher,
                }
                if tc_delta is not None:
                    token_event["tool_call_delta"] = tc_delta

                yield format_sse("token", token_event)

                if (not is_free) and strict_vouchers and needs_voucher:
                    try:
                        await asyncio.wait_for(
                            wait_for_voucher(total), timeout=_voucher_wait_timeout_sec()
                        )
                    except asyncio.TimeoutError:
                        yield format_sse(
                            "error",
                            {
                                "stream_id": stream_id,
                                "error": "voucher_timeout",
                                "detail": f"Timed out waiting for Ed25519 voucher covering {total} tokens",
                                "cumulative_tokens": total,
                            },
                        )
                        return

                for frame in drain_acks():
                    yield frame
                if state.stop_requested:
                    break

            if stream_error_tuple is not None:
                err_code, err_detail = stream_error_tuple
                yield format_sse(
                    "error",
                    {
                        "stream_id": stream_id,
                        "error": err_code,
                        "detail": err_detail,
                    },
                )
                return

            tool_calls_list = [emitted_tools[i] for i in sorted(emitted_tools.keys())]
            stream_elapsed_ms = max(1, int((time.monotonic() - t0) * 1000))
            full_text = "".join(chunks).strip()
            think_text = "".join(think_chunks).strip()
            answer_text = (
                "".join(answer_chunks).strip()
                if answer_chunks
                else ("" if think_chunks else full_text)
            )
            tok_per_sec = round(seq / (stream_elapsed_ms / 1000.0), 2) if seq > 0 else 0.0

            reported_in = int(usage_out.get("input_tokens") or est_prompt_tokens)
            reported_out = int(usage_out.get("output_tokens") or seq)
            est_cost_usd = spec.estimate_turn_cost_usd(
                input_tokens=reported_in, output_tokens=reported_out
            )
            if free_reservation is not None and not spend_recorded:
                FREE_QUOTA.record_spend_usd(
                    est_cost_usd,
                    free_reservation.utc_day,
                    identity_key=free_reservation.identity_key,
                )
                spend_recorded = True

            xlm_usd = configured_xlm_usd_rate()
            margin = configured_margin_multiplier()
            estimated_cost_stroops = spec.estimate_turn_cost_stroops(
                input_tokens=reported_in,
                output_tokens=reported_out,
                xlm_usd_rate=xlm_usd,
                margin_multiplier=margin,
            )
            usage_out["billed_stream_frames"] = seq
            usage_out["estimated_cost_usd"] = str(est_cost_usd)
            usage_out["estimated_cost_stroops"] = estimated_cost_stroops

            response_hash = compute_canonical_response_hash(full_text, tool_calls_list)
            trace_root = _compute_relay_trace_root(
                provider=spec.provider,
                upstream_model_id=spec.upstream_model_id,
                stream_id=stream_id,
                prompt_hash=prompt_hash,
                response_hash=response_hash,
                turn_tokens=seq,
                usage=usage_out,
            )

            for frame in drain_acks():
                yield frame

            total = prior + seq
            upstream_finish_reason = finish_reason_box[0]
            if state.stop_requested:
                finish_reason = "stop"
            elif upstream_finish_reason == "length" or (
                not upstream_finish_reason and seq >= effective_max_tokens
            ):
                finish_reason = "length"
            elif tool_calls_list:
                finish_reason = "tool_calls"
            elif upstream_finish_reason == "tool_calls":
                finish_reason = "stop"
            else:
                finish_reason = upstream_finish_reason or "stop"

            receipt_payload: Dict[str, Any] = {
                **turn,
                "prompt_tokens": reported_in,
                "turn_tokens": seq,
                "turn_amount_stroops": seq * price,
                "tokens_streamed": total,
                "channel_cumulative_tokens": total,
                "channel_cumulative_amount_stroops": total * price,
                "cumulative_amount_stroops": total * price,
                "stopped": state.stop_requested,
                "finish_reason": finish_reason,
                "latest_voucher": state.latest_voucher,
                "prompt_hash": prompt_hash,
                "response_hash": response_hash,
                "trace_root": trace_root,
                "layer_hashes": [],
                "elapsed_ms": stream_elapsed_ms,
                "trace_ms": 0,
                "tok_per_sec": tok_per_sec,
                "bait_and_switch_tampered": False,
                "tampered_layer": None,
                "tampered_row": None,
                "fraud_delta_q10": 0,
                "full_text": full_text,
                "think_text": think_text,
                "answer_text": answer_text,
                "privacy_tier": MPP_PRIVACY_TIER,
                "relay_usage": usage_out,
            }
            if tool_calls_list:
                receipt_payload["tool_calls"] = tool_calls_list
            state.receipt = receipt_payload
            yield format_sse("receipt", receipt_payload)

        except Exception as exc:
            print(
                f"[starcast-openai] Unhandled stream error sid={stream_id}: {exc}",
                file=sys.stderr,
                flush=True,
            )
            yield format_sse(
                "error",
                {
                    "stream_id": stream_id,
                    "error": "stream_failed",
                    "detail": _redact_upstream_error(str(exc), fallback="OpenAI relay stream failed."),
                },
            )
        finally:
            if free_reservation is not None and not spend_recorded and seq > 0:
                partial_usd = spec.estimate_turn_cost_usd(
                    input_tokens=int(usage_out.get("input_tokens") or est_prompt_tokens),
                    output_tokens=int(usage_out.get("output_tokens") or seq),
                )
                FREE_QUOTA.record_spend_usd(
                    partial_usd,
                    free_reservation.utc_day,
                    identity_key=free_reservation.identity_key,
                )
                spend_recorded = True

    class TurnResponse(StreamingResponse):
        async def __call__(self, scope, receive, send):
            try:
                await super().__call__(scope, receive, send)
            finally:
                if channel is not None:
                    channel.active_stream_id = None
                if free_reservation is not None:
                    FREE_QUOTA.release_active(
                        free_reservation,
                        refund_turn=(state.tokens_streamed == 0 and state.receipt is None),
                    )

    return TurnResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
            "X-MPP-Stream-Id": stream_id,
        },
    )


@app.post("/api/mpp/voucher")
async def mpp_voucher(req: MppVoucherRequest) -> Dict[str, Any]:
    state = _get_stream(req.stream_id)
    if state.free_tier or state.channel is None:
        raise HTTPException(status_code=400, detail="Free-tier streams do not accept MPP vouchers")
    channel = state.channel
    if req.channel_id != state.channel_id:
        raise HTTPException(
            status_code=400,
            detail=f"channel_id mismatch: expected {state.channel_id}, got {req.channel_id}",
        )
    if channel.stream_ids and req.stream_id != channel.stream_ids[-1]:
        raise HTTPException(status_code=400, detail="Cannot submit voucher for a superseded stream_id")

    trace_root_bytes = _parse_hex_or_400(req.trace_root_hex, 32, "trace_root_hex")
    response_hash_bytes = _parse_hex_or_400(req.response_hash_hex, 32, "response_hash_hex")
    sig_bytes = _parse_hex_or_400(req.client_sig_hex, 64, "client_sig_hex")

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
            raise HTTPException(status_code=400, detail="Final voucher trace_root_hex does not match turn receipt")
        if response_hash_bytes.hex() != str(state.receipt.get("response_hash") or "").lower():
            raise HTTPException(
                status_code=400, detail="Final voucher response_hash_hex does not match turn receipt"
            )
        if req.cumulative_tokens != int(state.receipt.get("channel_cumulative_tokens", -1)):
            raise HTTPException(
                status_code=400, detail="Final voucher cumulative_tokens does not match turn receipt"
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
    if req.cumulative_tokens < channel.last_voucher_tokens:
        raise HTTPException(400, "Non-monotonic cumulative_tokens")
    if req.cumulative_amount_stroops < channel.last_voucher_amount:
        raise HTTPException(400, "Non-monotonic cumulative_amount_stroops")

    channel.last_voucher_seq = req.voucher_seq
    channel.last_voucher_tokens = req.cumulative_tokens
    channel.last_voucher_amount = req.cumulative_amount_stroops
    channel.latest_voucher = voucher_record
    state.latest_voucher = voucher_record
    state.pending_voucher_acks.append(ack_payload)
    state.voucher_event.set()
    return {"ok": True, **ack_payload}


def _dispute_rejected_response() -> JSONResponse:
    return JSONResponse(
        status_code=400,
        content={
            "error": "unverified_relay",
            "error_code": "unverified_relay",
            "detail": (
                "Tier B UNVERIFIED_RELAY does not produce opml-judge Poseidon2 dispute bundles. "
                "Use a Tier A self-hosted vLLM gateway for OPML verification."
            ),
        },
    )


@app.post("/api/mpp/dispute-bundle")
def mpp_dispute_bundle_post(_req: MppDisputeBundleRequest) -> JSONResponse:
    return _dispute_rejected_response()


@app.get("/api/mpp/dispute-bundle/{_stream_id}")
def mpp_dispute_bundle_get(_stream_id: str) -> JSONResponse:
    return _dispute_rejected_response()


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Starcast Tier B OpenAI-compatible MPP & Free-Tier streaming relay"
    )
    parser.add_argument("--host", default=os.environ.get("MPP_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("MPP_PORT", "8082")))
    args = parser.parse_args()
    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
