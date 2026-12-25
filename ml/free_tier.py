"""Free replies on a Tier B relay: who may have one, how many a day, and what they may cost its operator.

A model has free replies only if its catalog entry sets `free` and the operator started the relay
with `STARCAST_FREE_TIER_ENABLED=1`. Nothing here touches channels, leases, vouchers or charges.

Everything is counted in memory, so a restart gives everyone a new allowance and starts the daily
spending cap again. Amounts are in USDC units (1e-7 USD), at the provider's price without a margin.
"""

from __future__ import annotations

import ipaddress
import os
import re
import threading
import time
from collections import deque
from contextlib import aclosing
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from typing import Any, AsyncGenerator, Callable, Deque, Dict, Iterator, List, Optional, Tuple

import httpx
from fastapi import HTTPException, Request

import web_search
from bedrock_catalog import BedrockModelCatalog, BedrockModelSpec, ceil_div
from mpp_wire import (
    BoundedRegistry,
    add_tool_call_delta,
    compute_canonical_response_hash,
    ed25519_verify,
    format_sse,
    parse_fixed_hex,
)
from relay_upstreams import (
    UPSTREAM_MAX_CONNECTIONS,
    UpstreamRequestError,
    UpstreamStreamEvent,
    sanitize_upstream_error,
)

FREE_QUOTA_DOMAIN_TAG = b"STARCAST_FREE_QUOTA_V1\x00"
TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
CLOCK_SKEW = timedelta(minutes=5)
MAX_RUNNING_PER_PERSON = 2
MAX_RUNNING = UPSTREAM_MAX_CONNECTIONS // 2  # the rest stays free for replies that are paid for
MAX_PEOPLE = 32_768
KEEP_COUNTS_SEC = 36 * 3600
_UTC_DAY_RE = re.compile(r"\d{4}-\d{2}-\d{2}")

Piece = Tuple[str, Optional[Dict[str, Any]], bool]  # text, tool-call delta, whether it is thinking


def _env_on(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes")


def is_only() -> bool:
    """Whether the relay gives free replies and sells none, so that the daily cap bounds all it spends."""
    return _env_on("STARCAST_FREE_ONLY")


def is_enabled() -> bool:
    return is_only() or _env_on("STARCAST_FREE_TIER_ENABLED")


def is_free(spec: BedrockModelSpec) -> bool:
    return is_enabled() and spec.free is not None


def offered(catalog: BedrockModelCatalog) -> BedrockModelCatalog:
    """The models that can be used here. Without paid replies, those are the ones with free limits."""
    if not is_only():
        return catalog
    models = [model for model in catalog.models if is_free(model)]
    if not models:
        raise RuntimeError("STARCAST_FREE_ONLY needs at least one model with `free` limits")
    default = catalog.default_spec.alias if catalog.default_spec in models else None
    return BedrockModelCatalog(models, default, catalog.region, catalog.model_slot)


def _env_int(name: str, default: int, low: int, high: int) -> int:
    try:
        value = int(os.environ.get(name, ""))
    except ValueError:
        return default
    return value if low <= value <= high else default


def _env_usd_units(name: str, default: str) -> int:
    try:
        usd = Decimal(os.environ.get(name, "").strip() or default)
    except InvalidOperation:
        usd = Decimal(default)
    if not usd.is_finite() or usd < 0:
        usd = Decimal(default)
    return int(usd * 10_000_000)


def _total_cap() -> int:
    return _env_usd_units("STARCAST_FREE_DAILY_USD_CAP", "3.00")


def _personal_cap(mode: str) -> int:
    if mode == "wallet":
        return _env_usd_units("STARCAST_FREE_WALLET_DAILY_USD_CAP", "0.12")
    return _env_usd_units("STARCAST_FREE_GUEST_DAILY_USD_CAP", "0.03")


def _replies_per_minute() -> int:
    return _env_int("STARCAST_FREE_RPM_PER_IP", 12, 1, 10_000)


def search_daily_limit(mode: str) -> int:
    if mode == "wallet":
        return _env_int("STARCAST_FREE_WALLET_DAILY_SEARCHES", 20, 0, 100_000)
    return _env_int("STARCAST_FREE_GUEST_DAILY_SEARCHES", 5, 0, 10_000)


def _turnstile_secret() -> str:
    return os.environ.get("STARCAST_TURNSTILE_SECRET_KEY", "").strip()


def limits(spec: BedrockModelSpec, mode: str) -> Tuple[int, int]:
    """Replies a day and tokens per reply. Both can be set for every model at once."""
    if spec.free is None:
        return 0, 0
    turns, tokens = (
        (spec.free.wallet_daily_turns, spec.free.wallet_max_tokens)
        if mode == "wallet"
        else (spec.free.guest_daily_turns, spec.free.guest_max_tokens)
    )
    name = f"STARCAST_FREE_{mode.upper()}"
    return (
        _env_int(f"{name}_DAILY_TURNS", turns, 0, 1_000_000),
        min(_env_int(f"{name}_MAX_TOKENS", tokens, 64, 16_384), spec.max_output_tokens),
    )


def public_model_fields(spec: BedrockModelSpec) -> Dict[str, Any]:
    if not is_free(spec):
        return {"free_tier_enabled": False}
    guest, wallet = limits(spec, "guest"), limits(spec, "wallet")
    return {
        "free_tier_enabled": True,
        "guest_daily_turns": guest[0],
        "guest_max_tokens": guest[1],
        "wallet_daily_turns": wallet[0],
        "wallet_max_tokens": wallet[1],
    }


def cost_units(spec: BedrockModelSpec, input_tokens: int, output_tokens: int, cached: int = 0, written: int = 0) -> int:
    return spec.estimate_turn_cost_stroops(
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cache_read_tokens=cached,
        cache_write_tokens=written,
        margin_multiplier=1.0,
    )


# ---------------------------------------------------------------------------
# Who is asking
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Caller:
    ip: str
    day: str
    wallet: Optional[str] = None  # the public key that signed today's proof

    @property
    def mode(self) -> str:
        return "wallet" if self.wallet else "guest"

    @property
    def key(self) -> str:
        return f"wallet:{self.wallet}" if self.wallet else f"guest:{self.ip}"


def client_ip(request: Request) -> str:
    """The address a guest is counted by. One household gets a whole IPv6 /64, so that counts as one.

    `STARCAST_CLIENT_IP_HEADER` names the one header that the operator's own proxy sets. Any other
    could come from the visitor.
    """
    raw = request.client.host if request.client else ""
    header = os.environ.get("STARCAST_CLIENT_IP_HEADER", "").strip()
    if header:
        # A proxy that appends to a list puts the address it saw last.
        raw = (request.headers.get(header) or "").rsplit(",", 1)[-1].strip() or raw
    try:
        address = ipaddress.ip_address(raw)
    except ValueError:
        return raw[:64] or "unknown"
    if isinstance(address, ipaddress.IPv6Address):
        if address.ipv4_mapped is None:
            return str(ipaddress.ip_network((address, 64), strict=False))
        return str(address.ipv4_mapped)
    return str(address)


def utc_day(now: Optional[datetime] = None) -> str:
    return (now or datetime.now(timezone.utc)).strftime("%Y-%m-%d")


def quota_preimage(public_key: bytes, day: str) -> bytes:
    """What a wallet signs to be counted by its key for one UTC day (docs/SPEC.md, "Free replies")."""
    if len(public_key) != 32 or not _UTC_DAY_RE.fullmatch(day):
        raise ValueError("A free-reply proof needs a 32-byte key and a YYYY-MM-DD day")
    return FREE_QUOTA_DOMAIN_TAG + public_key + day.encode("ascii")


def identify(
    request: Request,
    pk_hex: Optional[str],
    sig_hex: Optional[str],
    day: Optional[str],
    now: Optional[datetime] = None,
) -> Caller:
    """A guest, or a wallet if the request has its proof. A wrong proof is refused, not ignored."""
    now = now or datetime.now(timezone.utc)
    ip = client_ip(request)
    if not (pk_hex or sig_hex or day):
        return Caller(ip, utc_day(now))
    try:
        public_key = parse_fixed_hex(pk_hex or "", 32, "free_wallet_pk_hex")
        signature = parse_fixed_hex(sig_hex or "", 64, "free_wallet_sig_hex")
        preimage = quota_preimage(public_key, day or "")
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    if day not in {utc_day(now - CLOCK_SKEW), utc_day(now), utc_day(now + CLOCK_SKEW)}:
        raise HTTPException(401, "This free-reply proof is for another day. Sign today's (UTC).")
    if not ed25519_verify(public_key, preimage, signature):
        raise HTTPException(401, "Invalid free-reply wallet signature")
    return Caller(ip, utc_day(now), public_key.hex())


async def check_turnstile(client: httpx.AsyncClient, token: Optional[str], ip: str) -> None:
    """Ask Cloudflare about a guest's Turnstile token, on relays that set a secret for it."""
    secret = _turnstile_secret()
    if not secret:
        return
    if not (token or "").strip():
        raise HTTPException(403, "Free replies for guests need a Turnstile check (cf_turnstile_token).")
    try:
        response = await client.post(
            TURNSTILE_VERIFY_URL, data={"secret": secret, "response": token, "remoteip": ip}, timeout=8.0
        )
        passed = response.status_code == 200 and response.json().get("success") is True
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(503, "The Turnstile check is unavailable. Try again shortly.") from exc
    if not passed:
        raise HTTPException(403, "The Turnstile check failed. Reload the page and try again.")


# ---------------------------------------------------------------------------
# How much is left
# ---------------------------------------------------------------------------


@dataclass
class Hold:
    """One reply's place in the counts. Its highest possible cost is set aside until the real one is known."""

    caller: Caller
    alias: str
    turn: int
    units: int
    web_search: bool = False
    settled: bool = False


class FreeQuota:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        with self._lock:
            self._turns: BoundedRegistry[Tuple[str, str, str], int] = BoundedRegistry(MAX_PEOPLE * 4, KEEP_COUNTS_SEC)
            self._searches: BoundedRegistry[Tuple[str, str], int] = BoundedRegistry(MAX_PEOPLE, KEEP_COUNTS_SEC)
            self._spent: BoundedRegistry[Tuple[str, str], int] = BoundedRegistry(MAX_PEOPLE, KEEP_COUNTS_SEC)
            self._starts: BoundedRegistry[str, Deque[float]] = BoundedRegistry(MAX_PEOPLE, 180)
            self._running: Dict[str, int] = {}
            self._total: Dict[str, int] = {}

    def total_units(self, day: Optional[str] = None) -> int:
        with self._lock:
            return self._total.get(day or utc_day(), 0)

    def spent_units(self, caller: Caller) -> int:
        with self._lock:
            return self._spent.get((caller.day, caller.key), 0)

    def searches_used(self, caller: Caller) -> int:
        with self._lock:
            return self._searches.get((caller.day, caller.key), 0)

    def _add(self, caller: Caller, units: int) -> None:
        self._spent[(caller.day, caller.key)] = max(0, self._spent.get((caller.day, caller.key), 0) + units)
        self._total[caller.day] = max(0, self._total.get(caller.day, 0) + units)
        for day in sorted(self._total)[:-3]:
            del self._total[day]

    def snapshot(self, caller: Caller, spec: BedrockModelSpec) -> Dict[str, Any]:
        """What the app shows. Nothing is left once a reply of full length no longer fits a cap."""
        search_on = web_search.is_enabled()
        search_cost = web_search.max_configured_search_cost_units() if search_on else 0
        with self._lock:
            total = self._total.get(caller.day, 0)

            def left(person: Caller) -> Tuple[Dict[str, int], bool, bool]:
                turns, tokens = limits(spec, person.mode)
                least = cost_units(spec, 0, tokens)
                used = self._turns.get((person.day, person.key, spec.alias), 0)
                spent = self._spent.get((person.day, person.key), 0)
                capped = spent + least > _personal_cap(person.mode)
                closed = total + least > _total_cap()
                turns_remaining = 0 if capped or closed else max(0, turns - used)

                search_limit = search_daily_limit(person.mode) if search_on else 0
                search_used = self._searches.get((person.day, person.key), 0)
                search_capped = spent + least + search_cost > _personal_cap(person.mode)
                search_closed = total + least + search_cost > _total_cap()
                search_remaining = (
                    0
                    if not search_on or turns_remaining <= 0 or search_capped or search_closed
                    else max(0, search_limit - search_used)
                )
                return (
                    {
                        "turns_used": used,
                        "turns_limit": turns,
                        "turns_remaining": turns_remaining,
                        "max_tokens": tokens,
                        "search_turns_used": search_used,
                        "search_turns_limit": search_limit,
                        "search_turns_remaining": search_remaining,
                    },
                    capped,
                    closed,
                )

            guest, guest_capped, guest_closed = left(Caller(caller.ip, caller.day))
            # A guest sees what a wallet would add. No key is counted under this name.
            wallet, wallet_capped, wallet_closed = left(Caller(caller.ip, caller.day, caller.wallet or "-"))
        mine, capped, closed = (
            (wallet, wallet_capped, wallet_closed) if caller.wallet else (guest, guest_capped, guest_closed)
        )
        return {
            "enabled": is_free(spec),
            "utc_day": caller.day,
            "model_id": spec.alias,
            "mode": caller.mode,
            "wallet_unlocked": bool(caller.wallet),
            **mine,
            **{f"guest_{name}": value for name, value in guest.items()},
            **{f"wallet_{name}": value for name, value in wallet.items()},
            "turnstile_required": bool(_turnstile_secret()),
            "identity_cap_reached": capped,
            "global_cap_reached": closed,
        }

    def reserve(
        self,
        caller: Caller,
        spec: BedrockModelSpec,
        most_units: int,
        *,
        web_search_enabled: bool = False,
        search_cost_units: int = 0,
        plain_most_units: Optional[int] = None,
    ) -> Tuple[Optional[Hold], str]:
        """Take one reply and set its highest cost aside, or say which limit is in the way."""
        turns, _ = limits(spec, caller.mode)
        now = time.monotonic()
        plain_units = most_units if plain_most_units is None else plain_most_units
        total_reserve = most_units + (search_cost_units if web_search_enabled else 0)
        with self._lock:
            starts = self._starts.get(caller.ip)
            if starts is None:
                starts = deque()
            while starts and starts[0] < now - 60:
                starts.popleft()
            if len(starts) >= _replies_per_minute() or sum(self._running.values()) >= MAX_RUNNING:
                return None, "rate_limited"
            if self._running.get(caller.key, 0) >= MAX_RUNNING_PER_PERSON:
                return None, "free_concurrent_limit"
            total_so_far = self._total.get(caller.day, 0)
            spent_so_far = self._spent.get((caller.day, caller.key), 0)
            if total_so_far + plain_units > _total_cap():
                return None, "free_global_cap_reached"
            count = (caller.day, caller.key, spec.alias)
            turn = self._turns.get(count, 0) + 1
            over = spent_so_far + plain_units > _personal_cap(caller.mode)
            if turn > turns or over:
                return None, f"free_{caller.mode}_quota_exceeded"
            if web_search_enabled:
                search_key = (caller.day, caller.key)
                search_used = self._searches.get(search_key, 0)
                if search_used + 1 > search_daily_limit(caller.mode):
                    return None, "free_search_quota_exceeded"
                if total_so_far + total_reserve > _total_cap():
                    return None, "free_search_quota_exceeded"
                if spent_so_far + total_reserve > _personal_cap(caller.mode):
                    return None, "free_search_quota_exceeded"
                self._searches[search_key] = search_used + 1
            starts.append(now)
            self._starts[caller.ip] = starts
            self._running[caller.key] = self._running.get(caller.key, 0) + 1
            self._turns[count] = turn
            self._add(caller, total_reserve)
        return Hold(caller, spec.alias, turn, total_reserve, web_search=web_search_enabled), ""

    def settle(
        self,
        hold: Hold,
        units: int,
        *,
        give_back: bool,
        give_back_search: Optional[bool] = None,
    ) -> None:
        """Replace what was set aside with the real cost, and give the reply back if there was none."""
        with self._lock:
            if hold.settled:
                return
            hold.settled = True
            running = self._running.pop(hold.caller.key, 1) - 1
            if running > 0:
                self._running[hold.caller.key] = running
            self._add(hold.caller, units - hold.units)
            count = (hold.caller.day, hold.caller.key, hold.alias)
            if give_back and self._turns.get(count, 0) > 0:
                self._turns[count] -= 1
            refund_search = give_back if give_back_search is None else give_back_search
            search_key = (hold.caller.day, hold.caller.key)
            if hold.web_search and refund_search and self._searches.get(search_key, 0) > 0:
                self._searches[search_key] -= 1


FREE_QUOTA = FreeQuota()


def public_info() -> Dict[str, Any]:
    """The `free_tier` part of `/api/mpp/info`. Each model carries its own limits."""
    return {
        "enabled": is_enabled(),
        "only": is_only(),
        "turnstile_required": bool(_turnstile_secret()),
        "global_cap_reached": FREE_QUOTA.total_units() >= _total_cap(),
    }


# ---------------------------------------------------------------------------
# One reply
# ---------------------------------------------------------------------------


class FreeReply:
    """Streams one free reply and counts what it cost.

    The frames are those of a paid reply with a price of 0 and no vouchers.
    """

    def __init__(
        self,
        stream_id: str,
        spec: BedrockModelSpec,
        hold: Hold,
        prompt_tokens: int,
        max_tokens: int,
        *,
        web_search_used: bool = False,
        sources: Optional[List[Dict[str, Any]]] = None,
        search_provider: Optional[str] = None,
        search_billed_units: int = 0,
    ) -> None:
        self.stream_id = stream_id
        self.spec = spec
        self.hold = hold
        self.max_tokens = max_tokens
        self.web_search_used = web_search_used
        self.sources: List[Dict[str, Any]] = list(sources) if sources else []
        self.search_provider = search_provider or ""
        self.search_billed_units = max(0, int(search_billed_units))
        self.cancel_event = threading.Event()
        self.stopped = False
        self.sent = False  # the provider has the request, so it can bill for it
        self.failed = False
        self.text: Dict[bool, str] = {False: "", True: ""}  # by whether it is thinking
        self.full_text = ""
        self.pieces = 0
        self.calls: Dict[int, Dict[str, Any]] = {}
        self._call_index: Dict[Any, int] = {}
        self._finish: Optional[str] = None
        self.usage: Dict[str, Any] = {
            "input_tokens": prompt_tokens,
            "output_tokens": 0,
            "cache_read_input_tokens": 0,
            "cache_write_input_tokens": 0,
            "reasoning_tokens": 0,
            "metadata_usage_received": False,
        }

    def stop(self) -> None:
        self.stopped = True
        self.cancel_event.set()

    def settle(self) -> None:
        """Count the reply. One that its reader left still cost its input, so it isn't given back."""
        nothing = self.pieces == 0 and (self.failed or not self.sent)
        usage = self.usage
        if not usage["metadata_usage_received"]:
            arguments = "".join(call["function"]["arguments"] for call in self.calls.values())
            size = len(f"{self.full_text}{arguments}".encode("utf-8", "replace"))
            usage["output_tokens"] = max(self.pieces, ceil_div(size, 4))
        llm_units = cost_units(
            self.spec,
            usage["input_tokens"],
            usage["output_tokens"],
            usage["cache_read_input_tokens"],
            usage["cache_write_input_tokens"],
        )
        free_of_llm_cost = nothing and not usage["metadata_usage_received"]
        total_units = (0 if free_of_llm_cost else llm_units) + self.search_billed_units
        # Once a web search succeeded, never refund its billed cost or daily search count.
        FREE_QUOTA.settle(
            self.hold,
            total_units,
            give_back=nothing,
            give_back_search=False if self.web_search_used else nothing,
        )

    def _read(self, event: UpstreamStreamEvent) -> Iterator[Piece]:
        if event.kind in ("text", "reasoning") and event.text:
            yield event.text, None, event.kind == "reasoning"
        elif event.kind == "tool_start":
            index = self._call_index[event.block_key] = len(self._call_index)
            function = {"name": event.tool_name, "arguments": event.arguments_delta or ""}
            yield "", {"index": index, "id": event.tool_id, "type": "function", "function": function}, False
        elif event.kind == "tool_args" and event.arguments_delta and event.block_key in self._call_index:
            index = self._call_index[event.block_key]
            yield "", {"index": index, "function": {"arguments": event.arguments_delta}}, False
        elif event.kind == "stop":
            self._finish = event.finish_reason
        elif event.kind == "usage":
            for name in (
                "input_tokens",
                "output_tokens",
                "cache_read_input_tokens",
                "cache_write_input_tokens",
                "reasoning_tokens",
            ):
                if getattr(event, name) is not None:
                    self.usage[name] = getattr(event, name)
            self.usage["metadata_usage_received"] |= event.output_tokens is not None

    async def _pieces(self, events: AsyncGenerator[UpstreamStreamEvent, None]) -> AsyncGenerator[Piece, None]:
        async with aclosing(events):
            async for event in events:
                for piece in self._read(event):
                    if self.stopped:
                        return
                    if self.pieces >= self.max_tokens:
                        self._finish = "length"
                        self.cancel_event.set()
                        return
                    yield piece
        for index, call in sorted(self.calls.items()):
            if not self.stopped and not call["function"]["arguments"] and self.pieces < self.max_tokens:
                yield "", {"index": index, "function": {"arguments": "{}"}}, False

    def _finish_reason(self) -> str:
        if self.stopped:
            return "stop"
        if self._finish == "length" or (not self._finish and self.pieces >= self.max_tokens):
            return "length"
        if self.calls:
            return "tool_calls"
        return "stop" if self._finish in (None, "tool_calls") else self._finish

    async def frames(
        self,
        events: AsyncGenerator[UpstreamStreamEvent, None],
        turn: Dict[str, Any],
        prompt_hash: str,
        trace_root: Callable[[str, int, Dict[str, Any]], str],
    ) -> AsyncGenerator[str, None]:
        started = time.monotonic()
        caller, spec = self.hold.caller, self.spec
        turn = {
            **turn,
            "stream_id": self.stream_id,
            "channel_id": 0,
            "prior_channel_tokens": 0,
            "turn_index": self.hold.turn,
            "prompt_tokens": self.usage["input_tokens"],
            "free_tier": True,
            "free_tier_mode": caller.mode,
        }
        yield format_sse(
            "meta",
            {
                **turn,
                "price_per_token_stroops": 0,
                "deposit_stroops": 0,
                "voucher_cadence_tokens": 0,
                "strict_vouchers": False,
                "max_new_tokens": self.max_tokens,
                "simulate_fraud": False,
                "free_quota": FREE_QUOTA.snapshot(caller, spec),
                **(
                    {"web_search": True, "search_provider": self.search_provider}
                    if self.web_search_used
                    else {}
                ),
            },
        )
        if self.web_search_used:
            yield format_sse(
                "sources",
                {
                    "stream_id": self.stream_id,
                    "provider": self.search_provider,
                    "sources": list(self.sources),
                },
            )
        try:
            # Closed here and not by the garbage collector: a reader who leaves must not keep the
            # provider's connection.
            async with aclosing(self._pieces(events)) as pieces:
                async for text, call, thinking in pieces:
                    self.pieces += 1
                    self.full_text += text
                    self.text[thinking] += text
                    if call is not None:
                        add_tool_call_delta(self.calls, call)
                    yield format_sse(
                        "token",
                        {
                            "stream_id": self.stream_id,
                            "seq": self.pieces,
                            "token_text": text,
                            "turn_tokens": self.pieces,
                            "cumulative_tokens": self.pieces,
                            "cumulative_amount_stroops": 0,
                            "elapsed_ms": max(1, int((time.monotonic() - started) * 1000)),
                            "in_think": thinking,
                            "needs_voucher": False,
                            **({} if call is None else {"tool_call_delta": call}),
                        },
                    )
        except Exception as exc:
            self.failed = True
            known = isinstance(exc, UpstreamRequestError)
            detail = exc.detail if known else sanitize_upstream_error(str(exc), fallback="The reply failed.")
            code = exc.error_code if known else "stream_failed"
            self.settle()  # first, so that the count already has a reply without a word back
            yield format_sse(
                "error",
                {
                    "stream_id": self.stream_id,
                    "error": code,
                    "detail": detail,
                    "free_quota": FREE_QUOTA.snapshot(caller, spec),
                },
            )
            return

        self.settle()  # before the receipt, so the next message can go out as soon as it arrives
        calls = [self.calls[index] for index in sorted(self.calls)]
        full_text = self.full_text.strip()
        response_hash = compute_canonical_response_hash(full_text, calls)
        elapsed_ms = max(1, int((time.monotonic() - started) * 1000))
        yield format_sse(
            "receipt",
            {
                **turn,
                "prompt_tokens": self.usage["input_tokens"],
                "turn_tokens": self.pieces,
                "tokens_streamed": self.pieces,
                "channel_cumulative_tokens": self.pieces,
                "turn_amount_stroops": 0,
                "channel_cumulative_amount_stroops": 0,
                "cumulative_amount_stroops": 0,
                "stopped": self.stopped,
                "finish_reason": self._finish_reason(),
                "latest_voucher": None,
                "prompt_hash": prompt_hash,
                "response_hash": response_hash,
                "trace_root": trace_root(response_hash, self.pieces, self.usage),
                "layer_hashes": [],
                "elapsed_ms": elapsed_ms,
                "trace_ms": 0,
                "tok_per_sec": round(self.pieces * 1000 / elapsed_ms, 2),
                "bait_and_switch_tampered": False,
                "tampered_layer": None,
                "tampered_row": None,
                "fraud_delta_q10": 0,
                "full_text": full_text,
                "think_text": self.text[True].strip(),
                "answer_text": self.text[False].strip(),
                "bedrock_usage": self.usage,
                "free_quota": FREE_QUOTA.snapshot(caller, spec),
                **(
                    {"sources": list(self.sources), "search_provider": self.search_provider}
                    if self.web_search_used
                    else {}
                ),
                **({"tool_calls": calls} if calls else {}),
            },
        )
