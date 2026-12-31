#!/usr/bin/env python3
"""Offline tests for free replies on the Tier B relay (`free_tier.py`)."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
import pathlib
import sys
import tempfile
import traceback
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple
from unittest.mock import patch

ML_DIR = pathlib.Path(__file__).resolve().parent
if str(ML_DIR) not in sys.path:
    sys.path.insert(0, str(ML_DIR))

import httpx
from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

import bedrock_catalog as cat
import bedrock_relay_server as brs
import free_tier
import mpp_wire as wire
from test_bedrock_relay_server import ed25519_keypair_from_seed, ed25519_sign, parse_sse_events

KEY = "rc_0123456789abcdef0123456789abcdef"
GLM, GEMMA, LLAMA_8B, LLAMA_70B, MUSE = (
    "open-glm-4.7-flash",
    "gemma-4-31b-abliterated",
    "llama-3.1-8b-abliterated",
    "llama-3.3-70b-abliterated",
    "muse-glimmer-30b-uncensored",
)
ME = free_tier.Caller("testclient", free_tier.utc_day())
Events = List[Tuple[str, Dict[str, Any]]]


@contextlib.contextmanager
def relay(provider: Optional[Callable[[httpx.Request], httpx.Response]] = None, **env: str) -> Iterator[TestClient]:
    """A relay with only the hosted open models. It is a mock one unless `provider` answers for them."""
    settings = {
        "FEATHERLESS_API_KEY": KEY,
        "STARCAST_FREE_TIER_ENABLED": "1",
        "STARCAST_FREE_RPM_PER_IP": "1000",
        "MPP_MOCK_MODE": "0" if provider else "1",
        "MPP_MOCK_TOKEN_DELAY_MS": "0",
        "MPP_VERIFY_ONCHAIN": "0",
        **env,
    }
    with patch.dict(os.environ, settings, clear=True), TestClient(brs.app) as client:
        for registry in (brs.MPP_CHANNELS, brs.MPP_STREAMS, brs.VAULT_LEASES):
            registry.clear()
        free_tier.FREE_QUOTA.reset()
        if provider:
            brs.runtime.http_client = httpx.AsyncClient(transport=httpx.MockTransport(provider))
        yield client


def ask(client: TestClient, model: str = GLM, **body: Any) -> httpx.Response:
    return client.post("/api/mpp/stream", json={"model": model, "prompt": "Hi", "free_tier": True, **body})


def events(response: httpx.Response) -> Events:
    assert response.status_code == 200, response.text
    return parse_sse_events(response)


def frame(found: Events, name: str) -> Dict[str, Any]:
    return next(payload for event, payload in found if event == name)


def proof(day: Optional[str] = None, seed: bytes = b"\x11" * 32) -> Dict[str, str]:
    secret, public = ed25519_keypair_from_seed(seed)
    day = day or free_tier.utc_day()
    return {
        "free_wallet_pk_hex": public.hex(),
        "free_wallet_sig_hex": ed25519_sign(secret, free_tier.quota_preimage(public, day)).hex(),
        "free_wallet_day": day,
    }


def sse(*chunks: Dict[str, Any]) -> httpx.Response:
    body = "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n"
    return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=body.encode())


def delta(finish: Optional[str] = None, **fields: Any) -> Dict[str, Any]:
    return {"choices": [{"delta": fields, "finish_reason": finish}]}


def usage(prompt: int, completion: int) -> Dict[str, Any]:
    return {"choices": [], "usage": {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion}}


def spec(alias: str) -> cat.BedrockModelSpec:
    return next(m for m in cat.OPEN_MODELS if m.alias == alias)


# ---------------------------------------------------------------------------


def test_replies_are_paid_unless_the_operator_opts_in() -> None:
    with relay(STARCAST_FREE_TIER_ENABLED="") as client:
        info = client.get("/api/mpp/info").json()
        assert info["free_tier"]["enabled"] is False
        assert not any(m["free_tier_enabled"] for m in info["models"])
        refused = ask(client)
        assert refused.status_code == 402
        assert refused.json()["error_code"] == "free_tier_unavailable"
        assert refused.json()["mpp_challenge"]["price_per_token_stroops"] >= 1
        assert free_tier.FREE_QUOTA.total_units() == 0


def test_only_models_that_say_so_are_free() -> None:
    with relay(OPENAI_API_KEY="sk-test-openai-key", STARCAST_BEDROCK_ENABLED="1") as client:
        info = client.get("/api/mpp/info").json()
        listed = {m["id"]: m for m in info["models"]}
        assert len(listed) == len(info["models"]) == 3 + len(cat.OPEN_MODELS) + 17  # no alias clash with Bedrock or OpenAI
        assert {m for m, entry in listed.items() if entry["free_tier_enabled"]} == {
            m.alias for m in cat.OPEN_MODELS
        }
        assert listed[LLAMA_70B]["guest_daily_turns"] == 8 and listed[LLAMA_70B]["wallet_daily_turns"] == 35
        assert listed[GEMMA]["display_name"] == "Gemma 4 31B Abliterated" and listed[GEMMA]["is_abliterated"]
        v1 = {m["id"]: m["starcast"] for m in client.get("/v1/models").json()["data"]}
        for alias, entry in listed.items():
            for name in ("free_tier_enabled", "display_name", "is_abliterated", "guest_daily_turns", "wallet_max_tokens"):
                assert v1[alias].get(name) == entry.get(name), (alias, name)
        for paid in ("gpt-6.2-sol", "gpt-oss-120b"):
            assert ask(client, paid).json()["error_code"] == "free_tier_unavailable"


def test_free_only_relay_sells_nothing() -> None:
    paid_only = {
        "alias": "paid-only",
        "upstream_model_id": "example/paid-only",
        "display_name": "Paid only",
        "provider": "Example",
        "backend": "openai_compat",
        "api_key_env": "FEATHERLESS_API_KEY",
        "upstream_base_url": "https://api.example.com/v1",
        "input_usd_per_million": 1,
        "output_usd_per_million": 1,
        "max_context_tokens": 8192,
        "max_output_tokens": 1024,
    }
    limits = {"guest_daily_turns": 1, "guest_max_tokens": 256, "wallet_daily_turns": 2, "wallet_max_tokens": 512}
    free_too = {**paid_only, "alias": "free-too", "upstream_model_id": "example/free-too", "free": limits}
    with tempfile.TemporaryDirectory() as directory:
        path = pathlib.Path(directory) / "models.json"
        only = {"STARCAST_FREE_ONLY": "1", "STARCAST_FREE_TIER_ENABLED": "", "STARCAST_RELAY_MODELS_FILE": str(path)}
        path.write_text(json.dumps([paid_only, free_too]))
        with relay(**only) as client:
            info = client.get("/api/mpp/info").json()
            assert info["free_tier"]["enabled"] and info["free_tier"]["only"]
            assert [m["id"] for m in info["models"]] == ["free-too"] and info["model_id"] == "free-too"
            assert ask(client, "paid-only").status_code == 400

            # Neither asking for terms, nor a channel, nor a lease gets to a provider.
            pk = "11" * 32
            lease = {
                "vault_id": 1,
                "vault_contract_id": wire.DEFAULT_MPP_CHANNEL_ID,
                "provider": wire.DEFAULT_PROVIDER_ADDRESS,
                "lease_id": 1,
                "tier": "unverified_relay",
                "cap_stroops": 5_000_000,
                "expiry_ledger": 1000,
                "router_signer_pk_hex": pk,
                "router_sig_hex": "22" * 64,
            }
            for body in (
                {"free_tier": False},
                {"free_tier": False, "channel_id": 7, "client_ed25519_pk_hex": pk},
                {"channel_id": 7, "client_ed25519_pk_hex": pk},
                {"vault_lease": lease, "client_ed25519_pk_hex": pk},
            ):
                refused = ask(client, "free-too", **body)
                assert (refused.status_code, refused.json()["error"]) == (403, "free_replies_only"), refused.text
                assert "mpp_challenge" not in refused.json()
            assert not brs.MPP_CHANNELS and not brs.VAULT_LEASES

            assert ask(client, "free-too").status_code == 200
            used_up = ask(client, "free-too")
            assert (used_up.status_code, used_up.json()["error"]) == (429, "free_guest_quota_exceeded")
            assert "mpp_challenge" not in used_up.json() and used_up.json()["free_quota"]["turns_remaining"] == 0

        path.write_text(json.dumps([paid_only]))
        try:
            with relay(**only):
                raise AssertionError("a relay with nothing to offer must not start")
        except RuntimeError as exc:
            assert "STARCAST_FREE_ONLY" in str(exc)


def test_json_catalog_needs_complete_limits() -> None:
    limits = {"guest_daily_turns": 1, "guest_max_tokens": 64, "wallet_daily_turns": 2, "wallet_max_tokens": 128}
    entry = {
        "alias": "mine",
        "upstream_model_id": "org/mine",
        "backend": "openai_compat",
        "upstream_base_url": "https://gpu.example.com/v1",
    }

    def load(**extra: Any) -> cat.BedrockModelSpec:
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder, "models.json")
            path.write_text(json.dumps([{**entry, **extra}]))
            with patch.dict(os.environ, {"STARCAST_RELAY_MODELS_FILE": str(path)}, clear=True):
                return cat.load_catalog_from_env().default_spec

    assert load().free is None
    assert load(free=limits).free == cat.FreeLimits(1, 64, 2, 128)
    for bad in (
        {"free": True},
        {"free": {"guest_daily_turns": 1}},
        {"free": {**limits, "guest_daily_turns": True}},
        {"free": {**limits, "guest_max_tokens": 0}},
        {"free": limits, "backend": "bedrock"},
    ):
        try:
            load(**bad)
        except ValueError as exc:
            assert "mine" in str(exc)
        else:
            raise AssertionError(f"accepted {bad}")


def test_guest_then_wallet() -> None:
    with relay(STARCAST_FREE_GUEST_DAILY_TURNS="2", STARCAST_FREE_WALLET_DAILY_TURNS="3") as client:
        quota = client.post("/api/mpp/free/quota", json={"model": GLM}).json()
        assert (quota["mode"], quota["turns_remaining"], quota["wallet_turns_limit"]) == ("guest", 2, 3)

        first = events(ask(client, max_new_tokens=64))
        meta, receipt = frame(first, "meta"), frame(first, "receipt")
        assert meta["free_tier"] and meta["free_tier_mode"] == "guest"
        assert meta["price_per_token_stroops"] == receipt["turn_amount_stroops"] == 0
        assert meta["free_quota"]["turns_remaining"] == receipt["free_quota"]["turns_remaining"] == 1
        assert receipt["response_hash"] == hashlib.sha256(receipt["full_text"].encode()).hexdigest()
        assert receipt["turn_tokens"] == sum(name == "token" for name, _ in first)
        events(ask(client))

        used_up = ask(client)
        assert used_up.status_code == 402 and used_up.json()["error_code"] == "free_guest_quota_exceeded"
        assert used_up.json()["free_quota"]["turns_remaining"] == 0
        assert used_up.json()["mpp_challenge"]["model_id"] == GLM

        assert ask(client, **{**proof(), "free_wallet_sig_hex": "00" * 64}).status_code == 401
        assert ask(client, **proof("2020-01-01")).status_code == 401
        assert ask(client, **{**proof(), "free_wallet_pk_hex": "zz"}).status_code == 400
        assert ask(client, free_wallet_day=free_tier.utc_day()).status_code == 400

        quota = client.post("/api/mpp/free/quota", json={"model": GLM, **proof()}).json()
        assert (quota["mode"], quota["turns_remaining"], quota["wallet_unlocked"]) == ("wallet", 3, True)
        for left in (2, 1, 0):
            reply = frame(events(ask(client, **proof())), "receipt")
            assert (reply["free_tier_mode"], reply["free_quota"]["turns_remaining"]) == ("wallet", left)
        assert ask(client, **proof()).json()["error_code"] == "free_wallet_quota_exceeded"


def test_nothing_reaches_the_paid_side() -> None:
    with relay() as client:
        stream_id = frame(events(ask(client)), "meta")["stream_id"]
        assert not len(brs.MPP_STREAMS) and not len(brs.MPP_CHANNELS) and not len(brs.VAULT_LEASES)
        assert not brs.FREE_REPLIES
        assert client.post("/api/mpp/receipt", json={"stream_id": stream_id}).status_code == 404
        # Whoever names a channel pays from it, even if the request also asks for a free reply.
        paying = ask(client, channel_id=7, client_ed25519_pk_hex="11" * 32, deposit_stroops=10_000_000)
        assert frame(events(paying), "meta").get("free_tier") is None
        assert free_tier.FREE_QUOTA.snapshot(ME, spec(GLM))["turns_used"] == 1


def test_models_are_counted_apart_and_share_one_budget() -> None:
    with relay() as client:
        for _ in range(8):
            events(ask(client, LLAMA_70B, max_new_tokens=32))
        assert ask(client, LLAMA_70B).json()["error_code"] == "free_guest_quota_exceeded"
        assert frame(events(ask(client, GEMMA)), "receipt")["free_quota"]["turns_remaining"] == 24

        tool = {"type": "function", "function": {"name": "ping", "parameters": {"type": "object"}}}
        assert ask(client, MUSE, tools=[tool]).status_code == 400

        free_tier.FREE_QUOTA._add(ME, 300_000)  # $0.03, a guest's whole day
        refused = ask(client, LLAMA_8B).json()
        assert refused["error_code"] == "free_guest_quota_exceeded"
        assert refused["free_quota"]["identity_cap_reached"] and refused["free_quota"]["turns_remaining"] == 0


def test_long_prompt_is_told_apart_from_an_empty_allowance() -> None:
    with relay(STARCAST_FREE_GUEST_DAILY_USD_CAP="0.002") as client:
        refused = ask(client, prompt="word " * 40_000).json()
        assert refused["error_code"] == "free_guest_quota_exceeded"
        assert "too long" in refused["detail"] and refused["free_quota"]["turns_remaining"] == 25
        events(ask(client))


def test_replies_at_the_same_time_stay_under_the_daily_cap() -> None:
    model = spec(LLAMA_70B)
    most = free_tier.cost_units(model, 1_000, 1_024)
    cap = most * 5 + most // 2
    with relay(STARCAST_FREE_DAILY_USD_CAP=str(cap / 10_000_000)):
        people = [free_tier.Caller(f"10.0.0.{n}", ME.day) for n in range(9)]
        results = [free_tier.FREE_QUOTA.reserve(person, model, most) for person in people]
        holds = [hold for hold, _ in results if hold]
        assert len(holds) == 5 and {code for hold, code in results if not hold} == {"free_global_cap_reached"}
        assert free_tier.FREE_QUOTA.total_units() == most * 5 <= cap
        for hold in holds:
            free_tier.FREE_QUOTA.settle(hold, 10, give_back=False)
            free_tier.FREE_QUOTA.settle(hold, 10, give_back=True)  # the second one must not count
        assert free_tier.FREE_QUOTA.total_units() == 50
        assert not free_tier.FREE_QUOTA._running
        assert free_tier.FREE_QUOTA.reserve(people[8], model, most)[0]


def test_daily_cap_closes_the_free_tier() -> None:
    with relay(STARCAST_FREE_DAILY_USD_CAP="0") as client:
        refused = ask(client)
        assert refused.status_code == 402 and refused.json()["error_code"] == "free_global_cap_reached"
        assert refused.json()["free_quota"]["global_cap_reached"] is True
        assert client.get("/api/mpp/info").json()["free_tier"]["global_cap_reached"] is True


def test_rate_and_concurrency() -> None:
    with relay(STARCAST_FREE_RPM_PER_IP="2") as client:
        events(ask(client))
        events(ask(client, **proof()))  # a wallet doesn't get around the limit for its address
        limited = ask(client)
        assert limited.status_code == 429 and limited.json()["error_code"] == "rate_limited"
    with relay():
        quota, model = free_tier.FREE_QUOTA, spec(GLM)
        first, _ = quota.reserve(ME, model, 1)
        assert first and quota.reserve(ME, model, 1)[0]
        assert quota.reserve(ME, model, 1) == (None, "free_concurrent_limit")
        quota.settle(first, 1, give_back=False)
        assert quota.reserve(ME, model, 1)[0]


def test_who_a_guest_is() -> None:
    def ip(host: str, **headers: str) -> str:
        raw = [(name.replace("_", "-").encode(), value.encode()) for name, value in headers.items()]
        return free_tier.client_ip(Request({"type": "http", "client": (host, 1), "headers": raw}))

    with patch.dict(os.environ, {}, clear=True):
        assert ip("203.0.113.9", x_forwarded_for="1.2.3.4", cf_connecting_ip="1.2.3.4") == "203.0.113.9"
        assert ip("2001:db8:1:2:aaaa::1") == ip("2001:db8:1:2:bbbb::9") == "2001:db8:1:2::/64"
        assert ip("::ffff:203.0.113.9") == "203.0.113.9"
    with patch.dict(os.environ, {"STARCAST_CLIENT_IP_HEADER": "X-Forwarded-For"}, clear=True):
        # The first entry is whatever the visitor sent, and the last is what the proxy saw.
        assert ip("127.0.0.1", x_forwarded_for="6.6.6.6, 203.0.113.9", cf_connecting_ip="7.7.7.7") == "203.0.113.9"
        assert ip("127.0.0.1") == "127.0.0.1"


def test_wallet_proof_around_midnight() -> None:
    request = Request({"type": "http", "client": ("127.0.0.1", 1), "headers": []})

    def counted_on(day: str, now: datetime) -> str:
        return free_tier.identify(request, *proof(day).values(), now=now).day

    just_after = datetime(2026, 12, 26, 0, 3, tzinfo=timezone.utc)
    assert counted_on("2026-12-25", just_after) == counted_on("2026-12-26", just_after) == "2026-12-26"
    assert counted_on("2026-12-27", datetime(2026, 12, 26, 23, 58, tzinfo=timezone.utc)) == "2026-12-26"
    try:
        counted_on("2026-12-25", datetime(2026, 12, 26, 0, 6, tzinfo=timezone.utc))
    except HTTPException as exc:
        assert exc.status_code == 401
    else:
        raise AssertionError("accepted yesterday's proof")
    # The browser signs the same bytes (packages/starcast-web/src/lib/free_relay.ts).
    assert free_tier.quota_preimage(b"\x07" * 32, "2026-12-25") == (
        b"STARCAST_FREE_QUOTA_V1\x00" + b"\x07" * 32 + b"2026-12-25"
    )


def test_provider_stream_and_its_cost() -> None:
    seen: List[httpx.Request] = []

    def provider(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        call = {"index": 0, "id": "call_1", "type": "function", "function": {"name": "get_price", "arguments": '{"asset":'}}
        return sse(
            delta(reasoning_content="Thinking... "),
            delta(content="Hello "),
            delta(content="Starcast!"),
            delta(tool_calls=[call]),
            delta("tool_calls", tool_calls=[{"index": 0, "function": {"arguments": '"XLM"}'}}]),
            usage(4_000, 1_000),
        )

    tool = {"type": "function", "function": {"name": "get_price", "parameters": {"type": "object"}}}
    with relay(provider) as client:
        found = events(ask(client, tools=[tool], max_new_tokens=4_096))
        receipt = frame(found, "receipt")
        assert receipt["think_text"] == "Thinking..." and receipt["answer_text"] == "Hello Starcast!"
        assert receipt["full_text"] == "Thinking... Hello Starcast!"
        assert receipt["finish_reason"] == "tool_calls" and receipt["prompt_tokens"] == 4_000
        assert receipt["tool_calls"][0]["function"] == {"name": "get_price", "arguments": '{"asset":"XLM"}'}
        assert receipt["response_hash"] == wire.compute_canonical_response_hash(
            receipt["full_text"], receipt["tool_calls"]
        )
        assert [p["in_think"] for n, p in found if n == "token"] == [True, False, False, False, False]
        assert seen[0].headers["authorization"] == f"Bearer {KEY}"
        assert str(seen[0].url) == "https://api.featherless.ai/v1/chat/completions"
        assert json.loads(seen[0].content)["max_tokens"] == 2_048  # a guest's limit, not the 4,096 asked for
        # 4,000 input tokens at $0.0653 and 1,000 output tokens at $0.40 per million, without a margin.
        assert free_tier.FREE_QUOTA.total_units() == 6_612


def test_failed_reply_is_given_back_and_hides_the_key() -> None:
    def provider(_request: httpx.Request) -> httpx.Response:
        message = f"No capacity for {KEY} or rc_ffffffffffffffffffffffffffffffff at https://internal.host/v1"
        return httpx.Response(503, json={"error": {"message": message}})

    with relay(provider) as client:
        found = events(ask(client))
        assert "rc_" not in json.dumps(found) and "internal.host" not in json.dumps(found)
        assert [name for name, _ in found] == ["meta", "error"]
        assert frame(found, "meta")["free_quota"]["turns_used"] == 1
        assert frame(found, "error")["free_quota"]["turns_used"] == 0
        assert free_tier.FREE_QUOTA.snapshot(ME, spec(GLM))["turns_used"] == 0
        assert free_tier.FREE_QUOTA.total_units() == 0


def test_host_is_never_named() -> None:
    """Buyers see who made a model, not which service hosts it."""

    def clean(value: Any) -> str:
        text = value if isinstance(value, str) else json.dumps(value)
        assert "featherless" not in text.lower(), text
        return text

    with relay() as client:
        for path in ("/api/mpp/info", "/v1/models"):
            clean(client.get(path).text)
        for model in cat.OPEN_MODELS:
            clean(events(ask(client, model.alias)))
            clean(client.post("/api/mpp/stream", json={"model": model.alias, "prompt": "Hi"}).text)
        makers = {m["id"]: m["provider"] for m in client.get("/api/mpp/info").json()["models"]}
        assert makers[GLM] == "Z.AI"
        assert set(makers.values()) <= {"Z.AI", "DeepSeek", "Qwen", "Google", "OpenAI", "Open community"}

    signed = {"error": {"message": "Featherless is busy, see https://featherless.ai/docs. Ask hello@featherless.ai"}}
    for status in (301, 400, 401, 402, 403, 404, 418, 422, 429, 500, 503):
        with relay(lambda _request, status=status: httpx.Response(status, json=signed)) as client:
            assert "provider" in clean(frame(events(ask(client)), "error"))

    def lost(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("api.featherless.ai refused", request=request)

    for provider in (lost, lambda _request: sse(delta(content="Hi"), signed)):
        with relay(provider) as client:
            clean(events(ask(client)))
    with relay(lost, FEATHERLESS_API_KEY="", STARCAST_DIRECT_PROVIDERS="open-models") as client:
        clean(events(ask(client)))


async def _read_until(pieces: int, then: Callable[[str, Callable[[], None]], None]) -> Events:
    """Ask over plain ASGI, as the test client can't act in the middle of a reply.

    `then` gets the stream's id and a function that hangs up."""
    body = json.dumps({"model": GLM, "prompt": "Hi " * 400, "free_tier": True}).encode()
    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "scheme": "http",
        "path": "/api/mpp/stream", "raw_path": b"/api/mpp/stream", "query_string": b"", "root_path": "",
        "headers": [(b"content-type", b"application/json")], "client": ("testclient", 1), "server": ("relay", 80),
    }  # fmt: skip
    asked, gone, text, acted = False, asyncio.Event(), "", False

    async def receive() -> Dict[str, Any]:
        nonlocal asked
        if not asked:
            asked = True
            return {"type": "http.request", "body": body, "more_body": False}
        await gone.wait()
        return {"type": "http.disconnect"}

    async def send(message: Dict[str, Any]) -> None:
        nonlocal text, acted
        text += message.get("body", b"").decode()
        started = message["type"] == "http.response.body" and "event: meta" in text
        if started and not acted and text.count("event: token") >= pieces:
            acted = True
            then(next(iter(brs.FREE_REPLIES)), gone.set)

    await asyncio.wait_for(brs.app(scope, receive, send), 20)
    return [
        (block.split("\n")[0].removeprefix("event: "), json.loads(block.split("\ndata: ")[1]))
        for block in text.strip().split("\n\n")
        if block.startswith("event: ")
    ]


def _endless(_request: httpx.Request) -> httpx.Response:
    async def body():
        for _ in range(500):
            yield f"data: {json.dumps(delta(content='word '))}\n\n".encode()
            await asyncio.sleep(0.005)

    return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=body())


def test_hanging_up_still_counts() -> None:
    """Otherwise anyone could spend the operator's money without limit by never reading a reply."""
    asked = asyncio.Event()

    def silent(_request: httpx.Request) -> httpx.Response:
        async def body():
            asked.set()
            await asyncio.sleep(30)
            yield b""

        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=body())

    def leave_now(_stream_id: str, hang_up: Callable[[], None]) -> None:
        hang_up()

    def leave_once_asked(_stream_id: str, hang_up: Callable[[], None]) -> None:
        async def wait() -> None:
            await asked.wait()
            hang_up()

        tasks.append(asyncio.ensure_future(wait()))

    tasks: List[Any] = []
    for provider, pieces, leave in ((_endless, 3, leave_now), (silent, 0, leave_once_asked)):
        with relay(provider):
            slots = brs.runtime.http_slots._value
            found = asyncio.run(_read_until(pieces, leave))
            assert "receipt" not in [name for name, _ in found]
            assert free_tier.FREE_QUOTA.snapshot(ME, spec(GLM))["turns_used"] == 1
            least = free_tier.cost_units(spec(GLM), 250, pieces)
            assert free_tier.FREE_QUOTA.total_units() >= least > 0
            assert not brs.FREE_REPLIES and not free_tier.FREE_QUOTA._running
            assert brs.runtime.http_slots._value == slots  # the provider's connection is free again


def test_stop_ends_a_reply_with_its_receipt() -> None:
    with relay(_endless):
        def stop(stream_id: str, _hang_up: Callable[[], None]) -> None:
            asyncio.ensure_future(brs.mpp_stop(stream_id))

        found = asyncio.run(_read_until(3, stop))
        receipt = frame(found, "receipt")
        assert receipt["stopped"] and receipt["finish_reason"] == "stop"
        assert 3 <= receipt["turn_tokens"] < 50
        assert free_tier.FREE_QUOTA.snapshot(ME, spec(GLM))["turns_used"] == 1


def test_turnstile_is_asked_about_guests_only() -> None:
    answers = {"good": True, "bad": False}

    def provider(request: httpx.Request) -> httpx.Response:
        if request.url.host == "challenges.cloudflare.com":
            token = httpx.QueryParams(request.content.decode())["response"]
            return httpx.Response(200, json={"success": answers[token]})
        return sse(delta("stop", content="Hi"), usage(5, 1))

    with relay(provider, STARCAST_TURNSTILE_SECRET_KEY="secret") as client:
        assert client.get("/api/mpp/info").json()["free_tier"]["turnstile_required"] is True
        assert ask(client).status_code == 403
        assert ask(client, cf_turnstile_token="bad").status_code == 403
        assert frame(events(ask(client, cf_turnstile_token="good")), "receipt")["answer_text"] == "Hi"
        assert frame(events(ask(client, **proof())), "receipt")["free_tier_mode"] == "wallet"


def test_quota_snapshot_exposes_search_sublimits() -> None:
    with relay(
        STARCAST_SEARCH_URL="http://127.0.0.1:8890",
        STARCAST_FREE_GUEST_DAILY_SEARCHES="4",
        STARCAST_FREE_WALLET_DAILY_SEARCHES="15",
    ) as client:
        info = client.get("/api/mpp/info").json()
        assert info["web_search"]["enabled"] is True
        assert info["web_search"]["mode"] == "tool"
        quota = client.post("/api/mpp/free/quota", json={"model": GLM}).json()
        assert quota["search_turns_limit"] == 4
        assert quota["search_turns_remaining"] == 4
        assert quota["wallet_search_turns_limit"] == 15

        # Direct non-search reply spends 0 search quota even when search is enabled.
        direct = events(ask(client, GLM, prompt="Write a haiku about rain"))
        assert "status" not in [n for n, _ in direct]
        assert "sources" not in [n for n, _ in direct]
        assert frame(direct, "receipt")["free_quota"]["search_turns_remaining"] == 4


def test_two_hop_reservation_clamps_on_search_limit_and_usd_cap() -> None:
    model = spec(GEMMA)
    with relay(
        STARCAST_SEARCH_URL="http://127.0.0.1:8890",
        STARCAST_FREE_GUEST_DAILY_SEARCHES="2",
        STARCAST_FREE_DAILY_USD_CAP="1.00",
        STARCAST_FREE_GUEST_DAILY_USD_CAP="0.03",
    ):
        quota = free_tier.FREE_QUOTA
        # 2 searches remaining + plenty of USD headroom -> granted 2 hops.
        h2, code = quota.reserve(
            ME,
            model,
            10_000,
            auto_search_most_units=20_000,
            auto_search_2hop_most_units=35_000,
            max_search_hops=2,
        )
        assert code == "" and h2 is not None and h2.search_offered and h2.search_max_hops == 2
        assert quota.can_run_extra_search(ME)
        assert quota.try_claim_search(ME)
        assert quota.can_run_extra_search(ME)  # 1 left
        assert quota.try_claim_search(ME)
        assert not quota.can_run_extra_search(ME)  # 0 left
        quota.settle(h2, 10_000, give_back=False, give_back_search=False)

        # Reset and leave only 1 daily search -> clamps automatically to 1 hop.
        quota.reset()
        assert quota.try_claim_search(ME)
        h1, code = quota.reserve(
            ME,
            model,
            10_000,
            auto_search_most_units=20_000,
            auto_search_2hop_most_units=35_000,
            max_search_hops=2,
        )
        assert code == "" and h1 is not None and h1.search_offered and h1.search_max_hops == 1
        quota.settle(h1, 10_000, give_back=False, give_back_search=False)

        # USD headroom covers 1 hop (20k) but NOT 2 hops (35k) -> clamps automatically to 1 hop.
        quota.reset()
        quota._add(ME, 275_000)  # 25k remaining under $0.03 (300k) guest cap
        h_cap, code = quota.reserve(
            ME,
            model,
            10_000,
            auto_search_most_units=20_000,
            auto_search_2hop_most_units=35_000,
            max_search_hops=2,
        )
        assert code == "" and h_cap is not None and h_cap.search_offered and h_cap.search_max_hops == 1
        quota.settle(h_cap, 10_000, give_back=False, give_back_search=False)


def main() -> None:
    tests = [fn for name, fn in globals().items() if name.startswith("test_") and callable(fn)]
    failed = 0
    for fn in tests:
        try:
            fn()
            print(f"PASS  {fn.__name__}")
        except Exception:
            failed += 1
            print(f"FAIL  {fn.__name__}")
            traceback.print_exc()
    if failed:
        sys.exit(1)
    print(f"\nAll {len(tests)} free-reply tests passed.")


if __name__ == "__main__":
    main()
