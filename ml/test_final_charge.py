#!/usr/bin/env python3
"""Offline tests for the relay's final charge (docs/SPEC.md, "Final charge for relay replies").

Run with: `uv run python test_final_charge.py`
"""

from __future__ import annotations

import contextlib
import asyncio
import json
import os
import struct
import sys
import threading
import time
import traceback
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

import bedrock_catalog as cat
import bedrock_relay_server as brs
import mpp_wire as wire
import test_vault_coordinator as tvc
from relay_upstreams import UpstreamStreamEvent, stream_openai_compat_events
from test_bedrock_relay_server import (
    _FakeBedrockClient,
    ed25519_keypair_from_seed,
    ed25519_sign,
    sign_mpp_voucher,
    signed_status,
)

RELAY = tvc.RELAY
ZERO32 = "00" * 32
SOL, FLASH = "gpt-6.2-sol", "deepseek-flash"
SPECS = {m.alias: m for group in cat.DIRECT_PROVIDER_CATALOGS.values() for m in group}
MESSAGES = [{"role": "user", "content": "Explain rolling leases."}]


@contextlib.contextmanager
def relay(**env: str) -> Iterator[str]:
    """A started relay with per-model prices, the final charge on, and no wait for late vouchers."""
    settings = {
        "MPP_MOCK_MODE": "1",
        "MPP_MOCK_TOKEN_DELAY_MS": "0",
        "MPP_DYNAMIC_PRICING": "1",
        "MPP_FINAL_CHARGE": "optional",
        "MPP_MOCK_HIDDEN_THINKING_TOKENS": "50",
        "STARCAST_BEDROCK_ENABLED": "0",
        "STARCAST_DIRECT_PROVIDERS": "openai,deepseek",
        "OPENAI_API_KEY": "sk-test-openai",
        "DEEPSEEK_API_KEY": "sk-test-deepseek",
        **tvc.GATEWAY_ENV,
        **env,
    }
    for registry in (brs.VAULT_LEASES, brs.MPP_CHANNELS, brs.MPP_STREAMS, brs.UNPAID_FINAL_CHARGES):
        registry.clear()
    with (
        tvc.clean_env(**settings),
        patch.object(brs, "FINAL_CHARGE_GRACE_SEC", 0.0),
        TestClient(brs.app),
        tvc.serve(brs.app) as url,
    ):
        yield url


def rates(alias: str = SOL) -> Dict[str, Any]:
    return json.loads(json.dumps(SPECS[alias].usage_rates(1.1)))


def price(alias: str = SOL) -> int:
    return SPECS[alias].output_price_per_token_stroops(1.1)


def lease(url: str, lease_id: int, cap: int = 5_000_000) -> tvc.LeaseBuyer:
    return tvc.LeaseBuyer(url, tvc.lease_ticket(RELAY, lease_id, cap))


def charged_reply(buyer: tvc.LeaseBuyer, **fields: Any) -> Dict[str, Any]:
    """Stream a reply that agrees to the charge and return its receipt, with the final voucher unsent."""
    return paid_events(buyer, **fields)["receipt"]


def paid_events(buyer: tvc.LeaseBuyer, **fields: Any) -> Dict[str, Dict[str, Any]]:
    """The last event of each kind, paying every interim voucher."""

    def pay(name: str, data: Dict[str, Any]) -> None:
        if name == "token" and data["needs_voucher"]:
            assert buyer.voucher(data["stream_id"], data["cumulative_amount_stroops"]).status_code == 200

    body = {"price": price(), "max_tokens": 200, "model": SOL, "usage_rates": rates(), **fields}
    status, events = buyer.stream(on_event=pay, **body)
    assert status == 200, events
    return dict(events)


def pay_final(buyer: tvc.LeaseBuyer, receipt: Dict[str, Any], amount: Optional[int] = None) -> httpx.Response:
    total = receipt["cumulative_amount_stroops"] if amount is None else amount
    return buyer.voucher(receipt["stream_id"], total, receipt["trace_root"], receipt["response_hash"])


def refused(buyer: tvc.LeaseBuyer, code: str, **fields: Any) -> Dict[str, Any]:
    body = {"price": price(), "max_tokens": 8, "model": SOL, "usage_rates": rates(), **fields}
    status, reply = buyer.stream(**body)
    assert (status, reply.get("error_code") if status != 200 else "streamed") == (402, code), (status, reply)
    return reply


# ---------------------------------------------------------------------------
# Arithmetic and published rates
# ---------------------------------------------------------------------------


def test_shared_vectors() -> None:
    cases = json.loads((Path(__file__).parent / "testdata" / "final-charge-vectors.json").read_text())["cases"]
    assert len(cases) >= 9
    for case in cases:
        spec = SPECS[SOL if case["name"].startswith("sol") else FLASH]
        assert spec.usage_rates(1.1) == case["usage_rates"], case["name"]
        usage, expect = case["usage"], case["expect"]
        cached, written = usage["cache_read_tokens"], usage["cache_write_tokens"]
        remaining = case["remaining_units_after_stream"]
        charge = brs._final_charge(
            spec,
            case["usage_rates"],
            {
                "input_tokens": usage["input_tokens"] + cached + written,  # as OpenAI and DeepSeek report it
                "cache_read_input_tokens": cached,
                "cache_write_input_tokens": written,
                "output_tokens": case["reported_output_tokens"],
                "reasoning_tokens": usage["hidden_thinking_tokens"],
                "reasoning_chunks": 0,
            },
            price=case["price_per_token_stroops"],
            streamed_units=case["streamed_units"],
            max_new_tokens=case["max_new_tokens"],
            affordable_units=10**12 if remaining is None else remaining,
        )
        assert charge["usage"] == usage, case["name"]
        for key in ("units", "amount_stroops", "cost_stroops", "long_prompt_applied"):
            assert charge[key] == expect[key], (case["name"], key, charge[key])


def test_every_model_has_rates_that_clients_accept() -> None:
    bedrock = cat.load_catalog_from_env(region="eu-north-1", model_slot=3)
    for spec in [*SPECS.values(), *bedrock.models]:
        published = spec.usage_rates(1.1)
        assert published["output_stroops_per_1m"] <= spec.output_price_per_token_stroops(1.1) * 1_000_000
        tiers = [published] + ([published["long_prompt"]] if published["long_prompt"] else [])
        for tier in tiers:
            for name in ("input", "cache_read", "cache_write", "output"):
                rate = tier[f"{name}_stroops_per_1m"]
                assert isinstance(rate, int) and 0 <= rate <= tier["output_stroops_per_1m"], (spec.alias, name)
                assert rate <= 10 * published[f"{name}_stroops_per_1m"], (spec.alias, name)


def test_switch() -> None:
    def mode(**env: str) -> str:
        with tvc.clean_env(MPP_DYNAMIC_PRICING="1", **env):
            return brs._final_charge_mode()

    assert [mode(), mode(MPP_FINAL_CHARGE="optional"), mode(MPP_FINAL_CHARGE="Required")] == [
        "off", "optional", "required",
    ]
    assert mode(MPP_FINAL_CHARGE="required", MPP_PRICE_PER_TOKEN_STROOPS="10") == "off"
    try:
        mode(MPP_FINAL_CHARGE="yes")
    except ValueError as exc:
        assert "MPP_FINAL_CHARGE" in str(exc)
    else:
        raise AssertionError("a misspelled switch must not start the relay")


def test_published_everywhere() -> None:
    with relay() as url:
        info = httpx.get(f"{url}/api/mpp/info").json()
        listed = httpx.get(f"{url}/v1/models").json()["data"]
        challenge = httpx.post(f"{url}/api/mpp/stream", json={"model": SOL, "messages": MESSAGES}).json()["mpp_challenge"]
        assert info["final_charge"] == challenge["final_charge"] == "optional"
        assert challenge["usage_rates"] == rates()
        assert next(m for m in info["models"] if m["id"] == FLASH)["usage_rates"] == rates(FLASH)
        assert next(m for m in listed if m["id"] == SOL)["starcast"]["usage_rates"] == rates()


# ---------------------------------------------------------------------------
# Agreeing, paying and declining on a vault lease
# ---------------------------------------------------------------------------


def test_only_with_consent() -> None:
    with relay() as url:
        buyer = lease(url, 1)
        old_app = charged_reply(buyer, usage_rates=None)
        assert "final_charge" not in old_app
        assert old_app["cumulative_amount_stroops"] == old_app["turn_tokens"] * price()
        assert pay_final(buyer, old_app).status_code == 200

        stale = {**rates(), "input_stroops_per_1m": 1}
        reply = refused(buyer, "usage_rates_changed", usage_rates=stale)
        assert reply["mpp_challenge"]["usage_rates"] == rates()
        assert buyer.http.get("/api/mpp/info").json()["final_charge"] == "optional"

    with relay(MPP_FINAL_CHARGE="required") as url:
        refused(lease(url, 1), "app_update_required", usage_rates=None)
        assert charged_reply(lease(url, 1))["final_charge"]["units"] > 0

    with relay(MPP_FINAL_CHARGE="off") as url:
        assert "final_charge" not in charged_reply(lease(url, 1))


def test_paid_on_a_lease() -> None:
    with relay() as url:
        buyer = lease(url, 1)
        receipt = charged_reply(buyer)
        charge, streamed = receipt["final_charge"], receipt["turn_tokens"]
        usage = charge["usage"]
        assert (usage["hidden_thinking_tokens"], usage["output_tokens"]) == (50, streamed + 50)
        assert usage["input_tokens"] + usage["cache_read_tokens"] == receipt["prompt_tokens"]
        assert charge["cost_stroops"] == cat.usage_cost_stroops(
            rates(), **{k: v for k, v in usage.items() if k != "hidden_thinking_tokens"}
        )
        assert charge["units"] == cat.ceil_div(charge["cost_stroops"] - streamed * price(), price())
        assert receipt["turn_amount_stroops"] == (streamed + charge["units"]) * price()
        assert receipt["cumulative_amount_stroops"] == receipt["lease_cumulative_amount_stroops"]
        assert receipt["cumulative_amount_stroops"] == receipt["turn_amount_stroops"]
        assert receipt["lease_cumulative_tokens"] == streamed + charge["units"]
        assert receipt["lease_remaining_stroops"] == 5_000_000 - receipt["cumulative_amount_stroops"]
        assert (charge["streamed_cumulative_tokens"], charge["streamed_cumulative_amount_stroops"]) == (
            streamed, streamed * price(),
        )
        assert receipt["pricing"]["billed_stroops"] == receipt["turn_amount_stroops"]

        # Offered is not delivered: nothing but the final voucher may reach past the streamed total.
        session = brs.VAULT_LEASES[(42, 1, tvc.PKS["client"])]
        assert session.cumulative_amount_delivered == streamed * price()
        full = receipt["cumulative_amount_stroops"]
        tvc.expect_error(buyer.voucher(receipt["stream_id"], full), 400, "vault_voucher_invalid")
        for wrong in (full - price(), full + price(), (streamed + 1) * price(), (streamed - 1) * price()):
            tvc.expect_error(pay_final(buyer, receipt, wrong), 400, "vault_voucher_invalid")

        ack = pay_final(buyer, receipt)
        assert ack.status_code == 200, ack.text
        assert ack.json()["lease_remaining_stroops"] == receipt["lease_remaining_stroops"]
        assert session.cumulative_amount_delivered == full
        tvc.expect_error(pay_final(buyer, receipt, streamed * price()), 400, "vault_voucher_invalid")  # no refund

        second = charged_reply(buyer, expected_prior_lease_amount_stroops=full)
        assert second["prior_lease_amount_stroops"] == full
        assert second["cumulative_amount_stroops"] == full + second["turn_amount_stroops"]
        assert pay_final(buyer, second).status_code == 200


def test_declined_then_refused_until_paid() -> None:
    with relay() as url:
        buyer = lease(url, 1)
        receipt = charged_reply(buyer)
        streamed = receipt["final_charge"]["streamed_cumulative_amount_stroops"]
        declined = pay_final(buyer, receipt, streamed)
        assert declined.status_code == 200 and declined.json()["is_final_settlement_voucher"], declined.text
        session = brs.VAULT_LEASES[(42, 1, tvc.PKS["client"])]
        assert session.latest_settlement_voucher["cumulative_amount_stroops"] == streamed

        # The key is refused, not just this lease, and old apps with the same key are too.
        for other in (buyer, lease(url, 2)):
            reply = refused(other, "final_charge_unpaid")
            assert reply["unpaid_stream_id"] == receipt["stream_id"]
            assert reply["unpaid_amount_stroops"] == receipt["final_charge"]["amount_stroops"]
        refused(lease(url, 3), "final_charge_unpaid", usage_rates=None)

        assert pay_final(buyer, receipt).status_code == 200
        assert charged_reply(lease(url, 2))["final_charge"]["units"] > 0


def test_late_vouchers() -> None:
    with relay() as url:
        # The voucher never arrived, but the next request brings it along.
        buyer = lease(url, 1)
        receipt = charged_reply(buyer)
        full, sent = receipt["cumulative_amount_stroops"], {}

        class Lost:
            def post(self, _path: str, json: Dict[str, Any]) -> httpx.Response:
                sent.update(json)
                return httpx.Response(200)

        with patch.object(buyer, "http", Lost()):
            pay_final(buyer, receipt)
        fields = ("voucher_seq", "cumulative_amount_stroops", "trace_root_hex", "response_hash_hex", "client_sig_hex")
        prior = {k: sent[k] for k in fields}
        refused(buyer, "final_charge_unpaid", prior_voucher={**prior, "client_sig_hex": "00" * 64})
        second = charged_reply(buyer, prior_voucher=prior, expected_prior_lease_amount_stroops=full)
        assert second["prior_lease_amount_stroops"] == full
        assert pay_final(buyer, second).status_code == 200

        # A parallel chat waits for a voucher that is still in flight.
        third = charged_reply(buyer)
        with patch.object(brs, "FINAL_CHARGE_GRACE_SEC", 10.0):
            timer = threading.Timer(0.4, pay_final, (buyer, third))
            timer.start()
            t0 = time.monotonic()
            parallel = charged_reply(lease(url, 2))
            timer.join()
        assert 0.3 < time.monotonic() - t0 < 5 and parallel["final_charge"]["units"] > 0


def test_a_debt_can_be_paid_days_later() -> None:
    """The key stays refused until it pays, so the relay must not forget the reply it has to pay for."""
    with relay() as url:
        buyer = lease(url, 1)
        receipt = charged_reply(buyer)
        with patch.object(brs.MPP_STREAMS, "ttl_sec", 0.0):
            time.sleep(0.01)
            kept = buyer.http.post("/api/mpp/receipt", json={"stream_id": receipt["stream_id"]})
            assert kept.status_code == 200 and kept.json() == receipt, kept.text
            assert pay_final(buyer, receipt).status_code == 200
            # Once paid, it expires like any other reply.
            assert brs._unpaid_final_charge(tvc.PKS["client"]) is None
            time.sleep(0.01)
            gone = buyer.http.post("/api/mpp/receipt", json={"stream_id": receipt["stream_id"]})
            assert gone.status_code == 404, gone.text


def test_release_keeps_room_for_the_charge() -> None:
    with relay() as url:
        # Releasing cannot be used to get out of paying, and the voucher stays good afterwards.
        buyer = lease(url, 1)
        receipt = charged_reply(buyer)
        release = buyer.release().json()
        assert release["final_amount_stroops"] == receipt["cumulative_amount_stroops"]
        assert tvc.verify_release_signature(release)
        refused(lease(url, 2), "final_charge_unpaid")
        assert pay_final(buyer, receipt).status_code == 200
        assert buyer.release().json()["final_amount_stroops"] == release["final_amount_stroops"]

        # After a decline the release frees the charge, so it can no longer be paid from that lease.
        buyer = lease(url, 3)
        receipt = charged_reply(buyer)
        streamed = receipt["final_charge"]["streamed_cumulative_amount_stroops"]
        assert pay_final(buyer, receipt, streamed).status_code == 200
        assert buyer.release().json()["final_amount_stroops"] == streamed
        tvc.expect_error(pay_final(buyer, receipt), 400, "vault_voucher_invalid")


def test_input_and_output_fit_in_what_is_left() -> None:
    long_prompt = [{"role": "user", "content": "word " * 6_000}]  # 30 kB, so about 10,000 tokens set aside
    reserve, _rate = brs._input_reserve(rates(), long_prompt, None)
    assert reserve == cat.ceil_div(cat.ceil_div(len(json.dumps({"messages": long_prompt, "tools": []}, separators=(",", ":"))), 3) * 27_500_000, 1_000_000)
    with relay() as url:
        cap = reserve + 100 * price()
        buyer = lease(url, 1, cap)
        events = paid_events(buyer, max_tokens=4_096, messages=long_prompt)
        assert events["meta"]["max_new_tokens"] == 100 and events["meta"]["usage_rates"] == rates()
        assert events["receipt"]["cumulative_amount_stroops"] <= cap
        assert pay_final(buyer, events["receipt"]).status_code == 200

        # Too little for the input: refused before the provider is called, so the app renews.
        refused(lease(url, 2, reserve), "lease_exhausted", messages=long_prompt)
        assert charged_reply(lease(url, 3, reserve), messages=long_prompt, usage_rates=None)["turn_tokens"] > 0

        # Even if the provider reports far more than was set aside, the total stays within the lease.
        with patch.dict(os.environ, {"MPP_MOCK_HIDDEN_THINKING_TOKENS": "0"}), patch.object(
            brs, "_input_reserve", lambda *_a: (0, 110_000_000)
        ):
            small = lease(url, 4, 100 * price())
            receipt = charged_reply(small, messages=long_prompt, max_tokens=20)
            assert receipt["cumulative_amount_stroops"] == 100 * price()
            assert receipt["lease_remaining_stroops"] == 0
            assert receipt["final_charge"]["cost_stroops"] > receipt["cumulative_amount_stroops"]
            assert pay_final(small, receipt).status_code == 200


# ---------------------------------------------------------------------------
# Channel mode
# ---------------------------------------------------------------------------


class ChannelBuyer:
    def __init__(self, url: str, channel_id: int, seed_byte: int) -> None:
        self.http, self.channel_id = httpx.Client(base_url=url, timeout=20), channel_id
        self.seed, self.pk = ed25519_keypair_from_seed(bytes([seed_byte]) * 32)
        self.seq = 0

    def voucher(self, stream_id: str, tokens: int, trace: str = ZERO32, response: str = ZERO32) -> httpx.Response:
        amount = tokens * price()
        signature = sign_mpp_voucher(self.seed, self.channel_id, self.seq + 1, tokens, amount, trace, response)
        reply = self.http.post(
            "/api/mpp/voucher",
            json={
                "stream_id": stream_id,
                "channel_id": self.channel_id,
                "voucher_seq": self.seq + 1,
                "cumulative_tokens": tokens,
                "cumulative_amount_stroops": amount,
                "trace_root_hex": trace,
                "response_hash_hex": response,
                "client_sig_hex": signature.hex(),
            },
        )
        self.seq += reply.status_code == 200
        return reply

    def key_headers(self, seed: Optional[bytes] = None) -> Dict[str, str]:
        now = int(time.time())
        preimage = wire.MPP_STATUS_DOMAIN_TAG + struct.pack(">QQ", self.channel_id, now)
        return {"x-mpp-timestamp": str(now), "x-mpp-signature": ed25519_sign(seed or self.seed, preimage).hex()}

    def body(self, **fields: Any) -> Dict[str, Any]:
        return {
            "model": SOL,
            "messages": MESSAGES,
            "channel_id": self.channel_id,
            "client_ed25519_pk_hex": self.pk.hex(),
            "deposit_stroops": 5_000_000,
            "price_per_token_stroops": price(),
            "max_new_tokens": 200,
            "usage_rates": rates(),
            **fields,
        }

    def leave(self, after: int, how: str, **fields: Any) -> Dict[str, Any]:
        """Stop or drop a reply once `after` pieces are here. The last event of each kind."""
        events: Dict[str, Any] = {}
        name = ""
        with self.http.stream("POST", "/api/mpp/stream", json=self.body(**fields), headers=self.key_headers()) as reply:
            assert reply.status_code == 200, reply.read()
            for line in reply.iter_lines():
                if line.startswith("event:"):
                    name = line[len("event:"):].strip()
                elif line.startswith("data:"):
                    events[name] = json.loads(line[len("data:"):])
                    if name == "token" and events[name]["seq"] == after:
                        if how == "drop":
                            break
                        self.http.post(f"/api/mpp/stream/{events[name]['stream_id']}/stop")
        return events

    def chat(self, headers: Optional[Dict[str, str]] = None, **fields: Any) -> Any:
        headers = self.key_headers() if headers is None else headers
        reply = self.http.post("/api/mpp/stream", json=self.body(**fields), headers=headers)
        if reply.status_code != 200:
            return reply
        frames = [f for f in reply.text.split("\n\n") if f.startswith("event: receipt")]
        return json.loads(frames[0].split("data: ", 1)[1])

    def delivered(self) -> int:
        return signed_status(self.http, self.seed, self.pk, self.channel_id).json()["cumulative_tokens"]


def test_channel_mode() -> None:
    with relay() as url:
        buyer = ChannelBuyer(url, 801, 0x51)
        first = buyer.chat()
        streamed, units = first["turn_tokens"], first["final_charge"]["units"]
        final = (first["trace_root"], first["response_hash"])
        assert units > 0 and first["channel_cumulative_tokens"] == first["tokens_streamed"] == streamed + units
        assert first["cumulative_amount_stroops"] == (streamed + units) * price()
        assert buyer.delivered() == streamed
        assert buyer.http.post("/api/mpp/receipt", json={"stream_id": first["stream_id"]}).json() == first
        assert buyer.http.post("/api/mpp/receipt", json={"stream_id": "unknown"}).status_code == 404

        assert buyer.voucher(first["stream_id"], streamed + units).status_code == 400  # interim
        for tokens in (streamed - 1, streamed + 1, streamed + units + 1):
            assert buyer.voucher(first["stream_id"], tokens, *final).status_code == 400, tokens
        refusal = buyer.chat(expected_prior_channel_tokens=streamed)
        assert (refusal.status_code, refusal.json()["error_code"]) == (402, "final_charge_unpaid")
        assert buyer.voucher(first["stream_id"], streamed + units, *final).status_code == 200
        assert buyer.delivered() == streamed + units

        second = buyer.chat(expected_prior_channel_tokens=streamed + units)
        total = second["final_charge"]["streamed_cumulative_tokens"]
        assert total == streamed + units + second["turn_tokens"]
        declined = buyer.voucher(second["stream_id"], total, second["trace_root"], second["response_hash"])
        assert declined.status_code == 200 and declined.json()["is_final_settlement_voucher"]
        assert buyer.delivered() == total
        # Another channel does not get this key around what it owes.
        buyer.channel_id = 802
        assert buyer.chat().json()["error_code"] == "final_charge_unpaid"
        # Someone else is not affected.
        assert ChannelBuyer(url, 803, 0x52).chat()["final_charge"]["units"] > 0


def test_only_the_key_holder_can_owe() -> None:
    """Channel ids and client keys are public on-chain, so knowing them must not be enough."""
    with relay() as url:
        victim, stranger = ChannelBuyer(url, 811, 0x61), ChannelBuyer(url, 812, 0x62)
        for channel_id in (811, 812):
            stranger.channel_id = channel_id
            as_victim = {"client_ed25519_pk_hex": victim.pk.hex()}
            assert stranger.chat(headers={}, **as_victim).status_code == 400
            assert stranger.chat(headers=stranger.key_headers(), **as_victim).status_code == 401
        assert not brs.UNPAID_FINAL_CHARGES

        # The victim owes a charge. A stranger who names that key does not learn which reply it is.
        receipt = victim.chat()
        assert victim.chat().json()["unpaid_stream_id"] == receipt["stream_id"]
        peek = stranger.chat(headers={}, usage_rates=None, client_ed25519_pk_hex=victim.pk.hex()).json()
        assert peek["error_code"] == "final_charge_unpaid" and "unpaid_stream_id" not in peek


def test_the_last_piece_settles_it() -> None:
    """Once the last piece is out, no move by the buyer makes the charge go away."""
    with relay(MPP_VOUCHER_TIMEOUT_SEC="2") as url:
        for n, move in enumerate(("stop", "withhold", "disconnect", "release"), start=1):
            brs.UNPAID_FINAL_CHARGES.clear()
            buyer, seen, released = lease(url, n), [], {}

            def on_event(name: str, data: Dict[str, Any]) -> None:
                if name != "token":
                    return
                seen.append(data)
                if data["seq"] < 16:
                    if data["needs_voucher"]:
                        assert buyer.voucher(data["stream_id"], data["cumulative_amount_stroops"]).status_code == 200
                    return
                assert brs.MPP_STREAMS[data["stream_id"]].receipt is not None, "the last piece came first"
                if move == "stop":
                    buyer.http.post(f"/api/mpp/stream/{data['stream_id']}/stop")
                elif move == "disconnect":
                    raise ConnectionAbortedError
                elif move == "release":
                    released.update(buyer.release().json())

            with contextlib.suppress(ConnectionAbortedError):
                # 16 pieces with a voucher due every 8, so the last piece is also waiting for one.
                buyer.stream(price=price(), max_tokens=16, model=SOL, usage_rates=rates(), on_event=on_event)
            stream_id = seen[-1]["stream_id"]
            receipt = buyer.http.post("/api/mpp/receipt", json={"stream_id": stream_id}).json()
            assert len(seen) == receipt["turn_tokens"] == 16 and receipt["stopped"] is False, (move, len(seen))
            assert receipt["final_charge"]["units"] > 0, move
            if move == "release":
                assert released["final_amount_stroops"] == receipt["cumulative_amount_stroops"]
            assert refused(lease(url, 100 + n), "final_charge_unpaid")["unpaid_stream_id"] == stream_id, move
            assert pay_final(buyer, receipt).status_code == 200, move
            assert brs._unpaid_final_charge(tvc.PKS["client"]) is None


def test_leaving_after_the_relay_finished() -> None:
    """The relay runs ahead of the reader, so a buyer can leave pieces unread and still owe the charge."""
    with relay(MPP_VOUCHER_TIMEOUT_SEC="2") as url:
        buyer, seen = lease(url, 1), []

        def on_event(name: str, data: Dict[str, Any]) -> None:
            if name != "token":
                return
            seen.append(data)
            if data["needs_voucher"]:
                assert buyer.voucher(data["stream_id"], data["cumulative_amount_stroops"]).status_code == 200
            if data["seq"] == 13:
                deadline = time.monotonic() + 5
                while brs.MPP_STREAMS[data["stream_id"]].receipt is None and time.monotonic() < deadline:
                    time.sleep(0.01)
                raise ConnectionAbortedError

        with contextlib.suppress(ConnectionAbortedError):
            buyer.stream(price=price(), max_tokens=16, model=SOL, usage_rates=rates(), on_event=on_event)
        stream_id = seen[-1]["stream_id"]
        receipt = buyer.http.post("/api/mpp/receipt", json={"stream_id": stream_id}).json()
        assert len(seen) == 13 and receipt["turn_tokens"] == 16 and receipt["final_charge"]["units"] > 0
        assert refused(lease(url, 101), "final_charge_unpaid")["unpaid_stream_id"] == stream_id
        assert pay_final(buyer, receipt).status_code == 200
        assert brs._unpaid_final_charge(tvc.PKS["client"]) is None


# ---------------------------------------------------------------------------
# What providers send
# ---------------------------------------------------------------------------


def provider(*events: UpstreamStreamEvent) -> Any:
    async def stream(*, cancel_event: threading.Event, **_kwargs: Any):
        for event in events:
            if cancel_event.is_set():
                return
            yield event

    return patch.object(brs, "iter_direct_upstream_events", stream)


def text(*pieces: str, kind: str = "text") -> List[UpstreamStreamEvent]:
    return [UpstreamStreamEvent(kind=kind, text=piece) for piece in pieces]


def usage(inp: int, out: int, **more: int) -> UpstreamStreamEvent:
    return UpstreamStreamEvent(kind="usage", input_tokens=inp, output_tokens=out, **more)


def test_provider_usage() -> None:
    done = UpstreamStreamEvent(kind="stop", raw_stop_reason="completed", finish_reason="stop")
    ids = iter(range(900, 1000))

    def reply(alias: str, *events: UpstreamStreamEvent, limit: int = 100) -> Dict[str, Any]:
        n = next(ids)
        buyer = ChannelBuyer(url, n, n - 800)
        with provider(*events):
            return buyer.chat(
                model=alias, usage_rates=rates(alias), max_new_tokens=limit, price_per_token_stroops=price(SOL)
            )

    with relay(MPP_MOCK_MODE="0", MPP_VERIFY_ONCHAIN="0", MPP_ALLOW_UNSTRICT_VOUCHERS="1") as url:
        # OpenAI: the thinking is hidden, and cached input is inside the total.
        receipt = reply(
            SOL, *text("Hel", "lo"), done, usage(1_000, 80, cache_read_input_tokens=600, reasoning_tokens=78)
        )
        assert receipt["final_charge"]["usage"] == {
            "input_tokens": 400, "cache_read_tokens": 600, "cache_write_tokens": 0,
            "output_tokens": 80, "hidden_thinking_tokens": 78,
        }
        assert receipt["bedrock_usage"]["input_tokens"] == receipt["prompt_tokens"] == 1_000  # as reported
        assert receipt["bedrock_usage"]["reasoning_tokens"] == 78

        # A streamed summary is not the thinking itself, so that stays hidden.
        receipt = reply(SOL, *text("Plan.", kind="reasoning"), *text("Hi"), done, usage(10, 60, reasoning_tokens=55))
        assert receipt["final_charge"]["usage"]["hidden_thinking_tokens"] == 55

        # DeepSeek streams its thinking: paid while it streams, and never a second time.
        receipt = reply(
            FLASH, *text(*"abcdefghij", kind="reasoning"), *text("Hi"), done, usage(1, 11, reasoning_tokens=10)
        )
        assert receipt["final_charge"]["usage"]["hidden_thinking_tokens"] == 0
        assert (receipt["turn_tokens"], receipt["final_charge"]["units"]) == (11, 0)
        assert receipt["cumulative_amount_stroops"] == 11 * price(SOL)

        # Thinking that used up the limit: nothing visible, still owed.
        receipt = reply(SOL, UpstreamStreamEvent(kind="stop", finish_reason="length"), usage(10, 100, reasoning_tokens=100))
        assert (receipt["turn_tokens"], receipt["full_text"], receipt["finish_reason"]) == (0, "", "length")
        assert receipt["final_charge"]["units"] == 102 and receipt["final_charge"]["streamed_cumulative_tokens"] == 0

        # More pieces than the limit (OpenAI allows no limit under 16): the rest is dropped, the usage is not.
        receipt = reply(SOL, *text(*"abcdefgh"), done, usage(1_000, 16), limit=5)
        assert (receipt["full_text"], receipt["finish_reason"]) == ("abcde", "length")
        assert receipt["final_charge"]["usage"]["output_tokens"] == 5  # never above the limit asked for

        # No charge without a real end and full usage: a cut-off stream just stops arriving.
        for events in (
            [*text("Hi"), done],
            [usage(100_000, 1), *text("Hi")],
            [*text("Hi"), done, UpstreamStreamEvent(kind="usage", output_tokens=9)],
            [*text("Hi"), done, UpstreamStreamEvent(kind="usage", input_tokens=100_000)],
        ):
            receipt = reply(SOL, *events)
            assert "final_charge" not in receipt and receipt["cumulative_amount_stroops"] == price(SOL), events

        # Usage may arrive in two parts, as Anthropic sends it.
        parts = [UpstreamStreamEvent(kind="usage", input_tokens=100), *text("Hi"), done]
        receipt = reply(SOL, *parts, UpstreamStreamEvent(kind="usage", output_tokens=1))
        assert receipt["final_charge"]["usage"]["input_tokens"] == 100

        # A provider that ignores the limit is cut off after a while, and then there is no charge.
        with patch.object(brs, "USAGE_WAIT_SEC", 0.0):
            receipt = reply(SOL, *text(*"abcdefgh"), done, usage(1_000, 16), limit=5)
            assert receipt["full_text"] == "abcde" and "final_charge" not in receipt

        # A reply the relay fails to finish leaves no debt behind: half an emoji cannot be hashed.
        n = next(ids)
        broken = ChannelBuyer(url, n, n - 800)
        with provider(*text("Hi", "\ud83d"), done, usage(1_000, 5)):
            reply_text = broken.http.post(
                "/api/mpp/stream",
                headers=broken.key_headers(),
                json={
                    "model": SOL, "messages": MESSAGES, "channel_id": n, "client_ed25519_pk_hex": broken.pk.hex(),
                    "deposit_stroops": 5_000_000, "price_per_token_stroops": price(), "usage_rates": rates(),
                },
            ).text
        assert "stream_failed" in reply_text and brs._unpaid_final_charge(broken.pk.hex()) is None


def read_compat(alias: str, *chunks: Dict[str, Any]) -> List[UpstreamStreamEvent]:
    """What the relay makes of these chunks from an OpenAI-compatible provider."""
    body = "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n"

    async def read() -> List[UpstreamStreamEvent]:
        answer = httpx.Response(200, headers={"content-type": "text/event-stream"}, text=body)
        async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _request: answer)) as client:
            events = stream_openai_compat_events(
                client=client, spec=SPECS[alias], payload={}, stream_id="s", cancel_event=threading.Event()
            )
            return [event async for event in events]

    with patch.dict(os.environ, {"XAI_API_KEY": "xai-test", "DEEPSEEK_API_KEY": "sk-test-deepseek"}):
        return asyncio.run(read())


def test_thinking_outside_completion_tokens() -> None:
    """xAI's documented usage object: 32 + 9 + 110 = 151, so its thinking is not in completion_tokens."""

    def output_tokens(completion: int, total: int) -> int:
        reported = {
            "prompt_tokens": 32, "completion_tokens": completion, "total_tokens": total,
            "completion_tokens_details": {"reasoning_tokens": 110},
        }
        events = read_compat("grok-4.7", {"choices": [], "usage": reported})
        return next(e.output_tokens for e in events if e.kind == "usage")

    assert output_tokens(completion=9, total=151) == 119
    assert output_tokens(completion=119, total=151) == 119  # OpenAI and DeepSeek include it


def test_a_provider_that_gives_up_is_a_failure() -> None:
    """DeepSeek documents both values for a generation that was interrupted. That is no normal end to charge for."""

    def end(reason: str) -> Dict[str, Any]:
        return {"choices": [{"delta": {"content": "Hi"}, "finish_reason": reason}]}

    for reason in ("insufficient_system_resource", "aborted"):
        try:
            read_compat(FLASH, end(reason))
        except brs.UpstreamRequestError as exc:
            assert exc.error_code == "stream_failed" and reason in exc.detail
        else:
            raise AssertionError(f"{reason} passed as a normal end")
    assert [e.kind for e in read_compat(FLASH, end("stop"))] == ["text", "stop"]


def leave_early(url: str, buyer: tvc.LeaseBuyer, move: str, after: int = 3, **fields: Any) -> Dict[str, Any]:
    """Leave a reply after so many pieces and return what the buyer got, with the receipt if there is one."""
    seen: List[Dict[str, Any]] = []
    out: Dict[str, Any] = {"seen": seen}

    def on_event(name: str, data: Dict[str, Any]) -> None:
        if name in ("meta", "receipt", "error"):
            out[name] = data
        if name != "token":
            return
        seen.append(data)
        if data["needs_voucher"] and move != "withhold":
            assert buyer.voucher(data["stream_id"], data["cumulative_amount_stroops"]).status_code == 200
        if data["seq"] != after:
            return
        if move == "stop":
            assert buyer.http.post(f"/api/mpp/stream/{data['stream_id']}/stop").status_code == 200
        elif move == "disconnect":
            raise ConnectionAbortedError
        elif move == "release":
            tvc.expect_error(buyer.release(), 409, "lease_busy")

    body = {"price": price(), "max_tokens": 60, "model": SOL, "usage_rates": rates(), **fields}
    with contextlib.suppress(ConnectionAbortedError):
        status, _events = buyer.stream(on_event=on_event, **body)
        assert status == 200
    return out


def fetch_receipt(buyer: tvc.LeaseBuyer, stream_id: str) -> httpx.Response:
    return buyer.http.post("/api/mpp/receipt", json={"stream_id": stream_id})


def test_leaving_early_still_pays() -> None:
    """However the buyer leaves, input and thinking are owed, and text they never got is not."""
    sizes = [len(piece.encode()) for piece in brs._mock_stream_tokens(SPECS[SOL], 200)[0]]
    with relay(MPP_MOCK_TOKEN_DELAY_MS="10", MPP_VOUCHER_TIMEOUT_SEC="0.1") as url:
        for n, move in enumerate(("stop", "disconnect", "withhold", "release"), start=1):
            buyer = lease(url, n)
            left = leave_early(url, buyer, move, max_tokens=200)
            stream_id = left["meta"]["stream_id"]
            receipt = fetch_receipt(buyer, stream_id).json()
            assert ("receipt" in left) is (move in ("stop", "release")), move
            if "receipt" in left:
                assert left["receipt"]["final_charge"] == receipt["final_charge"]
            charge, sent = receipt["final_charge"], receipt["turn_tokens"]
            assert receipt["stopped"] is True and receipt["finish_reason"] == "stop", move
            assert 3 <= sent < len(sizes) and sent >= len(left["seen"]), (move, sent)
            assert charge["usage"]["hidden_thinking_tokens"] == 50, move
            # Every piece of the mock is one token, and the bytes sent say how many of them to bill.
            visible = len(sizes) * sum(sizes[:sent]) // sum(sizes)
            assert charge["usage"]["output_tokens"] == 50 + visible, (move, charge["usage"], sent)
            assert charge["units"] > 50 and charge["streamed_cumulative_tokens"] == sent, move
            assert refused(lease(url, 100 + n), "final_charge_unpaid")["unpaid_stream_id"] == stream_id, move
            assert pay_final(buyer, receipt).status_code == 200, move
            assert brs._unpaid_final_charge(tvc.PKS["client"]) is None
            assert buyer.release().json()["final_amount_stroops"] == receipt["cumulative_amount_stroops"]
        assert not brs.CLOSING_REPLIES
        assert charged_reply(lease(url, 50))["final_charge"]["units"] > 0


def test_leaving_twice_changes_nothing() -> None:
    """A stopped reader who then drops the connection owes the same, once."""
    with relay(MPP_MOCK_TOKEN_DELAY_MS="10") as url:
        buyer = lease(url, 1)

        def on_event(name: str, data: Dict[str, Any]) -> None:
            if name == "token" and data["seq"] == 3:
                for _ in range(2):
                    buyer.http.post(f"/api/mpp/stream/{data['stream_id']}/stop")
                raise ConnectionAbortedError

        with contextlib.suppress(ConnectionAbortedError):
            buyer.stream(price=price(), max_tokens=60, model=SOL, usage_rates=rates(), on_event=on_event)
        # The next request waits until the reply is priced, then names it.
        stream_id = refused(lease(url, 2), "final_charge_unpaid")["unpaid_stream_id"]
        assert len(brs.UNPAID_FINAL_CHARGES[tvc.PKS["client"]]) == 1
        assert pay_final(buyer, fetch_receipt(buyer, stream_id).json()).status_code == 200
        assert charged_reply(buyer)["final_charge"]["units"] > 0  # the lease goes on from there


def test_a_provider_that_takes_too_long_is_cut_off() -> None:
    with relay(MPP_MOCK_TOKEN_DELAY_MS="30", MPP_STOP_WAIT_SEC="0.2") as url:
        stopped = lease(url, 1)
        receipt = leave_early(url, stopped, "stop")["receipt"]
        assert receipt["stopped"] is True and "final_charge" not in receipt
        assert receipt["cumulative_amount_stroops"] == receipt["turn_tokens"] * price()
        assert pay_final(stopped, receipt).status_code == 200

        dropped = lease(url, 2)
        stream_id = leave_early(url, dropped, "disconnect")["meta"]["stream_id"]
        assert fetch_receipt(dropped, stream_id).status_code == 404
        assert charged_reply(lease(url, 3), max_tokens=10)["final_charge"]["units"] > 0


def test_leaving_without_agreeing_to_a_charge() -> None:
    """Nothing changes for a buyer who pays for streamed pieces only."""
    with relay(MPP_MOCK_TOKEN_DELAY_MS="300") as url:
        started = time.monotonic()
        receipt = leave_early(url, lease(url, 1), "stop", usage_rates=None)["receipt"]
        assert receipt["stopped"] is True and "final_charge" not in receipt
        assert time.monotonic() - started < 5  # the whole reply takes 6.6 s: the provider was cut off


def test_unsent_text_is_not_billed() -> None:
    """The share of the output that came after the buyer left is taken out, hidden thinking is not."""

    def billed(alias: str, sent: int, unsent: int, reasoning_chunks: int) -> Tuple[int, int]:
        reported = {
            "input_tokens": 100, "cache_read_input_tokens": 0, "cache_write_input_tokens": 0,
            "output_tokens": 1_000, "reasoning_tokens": 600, "reasoning_chunks": reasoning_chunks,
        }
        result = brs._final_charge(
            SPECS[alias], rates(alias), reported, price=price(alias), streamed_units=1, max_new_tokens=4_096,
            affordable_units=10**9, bytes_sent=sent, bytes_unsent=unsent,
        )["usage"]
        return result["output_tokens"], result["hidden_thinking_tokens"]

    # 600 hidden tokens, and 400 visible ones of which the buyer got 3 bytes in 8. A streamed summary of the
    # thinking changes nothing: OpenAI, Anthropic, xAI and Google never stream the thinking itself.
    for alias in (SOL, "claude-opus-5.5", "grok-4.7", "gemini-4-neon"):
        for summary_chunks in (0, 40):
            assert billed(alias, 3, 5, summary_chunks) == (600 + 150, 600), alias
            assert billed(alias, 0, 5, summary_chunks) == (600, 600), alias
            assert billed(alias, 7, 0, summary_chunks) == (1_000, 600), alias
    # DeepSeek streams its thinking in full, so all of the output counts by what was sent.
    assert billed(FLASH, 1, 3, 40) == (250, 0)
    assert billed(FLASH, 1, 3, 0) == (700, 600)


def leaving(before: List[UpstreamStreamEvent], after: List[Any]) -> Any:
    """A provider that sends the rest only once the buyer has left, and hangs if there is no rest."""

    async def stream(cancel_event: threading.Event, stream_id: str, **_kwargs: Any) -> Any:
        for event in before:
            yield event
        while not brs.MPP_STREAMS[stream_id].left:
            await asyncio.sleep(0.005)
        if not after:
            await asyncio.sleep(60)
        for event in after:
            if isinstance(event, Exception):
                raise event
            yield event

    return patch.object(brs, "iter_direct_upstream_events", stream)


def test_leaving_real_providers() -> None:
    done = UpstreamStreamEvent(kind="stop", raw_stop_reason="completed", finish_reason="stop")
    live = dict(MPP_MOCK_MODE="0", MPP_VERIFY_ONCHAIN="0", MPP_ALLOW_UNSTRICT_VOUCHERS="1", MPP_STOP_WAIT_SEC="0.5")
    ids = iter(range(900, 1000))

    def buyer() -> ChannelBuyer:
        n = next(ids)
        return ChannelBuyer(url, n, n - 800)

    with relay(**live) as url:
        # A streamed summary of hidden thinking is no visible output: 2 of 4 text pieces were sent.
        start = [*text("Plan.", "Then", kind="reasoning"), *text("a", "b", "c")]
        rest = [*text("d"), done, usage(100, 60, reasoning_tokens=40)]
        expected = {
            "input_tokens": 100, "cache_read_tokens": 0, "cache_write_tokens": 0,
            "output_tokens": 40 + 10, "hidden_thinking_tokens": 40,
        }
        with leaving(start, rest):
            stopped = buyer()
            receipt = stopped.leave(4, "stop")["receipt"]
            assert (receipt["full_text"], receipt["stopped"], receipt["turn_tokens"]) == ("Plan.Thenab", True, 4)
            assert receipt["final_charge"]["usage"] == expected
            assert stopped.voucher(
                receipt["stream_id"], receipt["channel_cumulative_tokens"], receipt["trace_root"], receipt["response_hash"]
            ).status_code == 200

            # A dropped connection is found out by the next request, and only its key is refused.
            dropped = buyer()
            stream_id = dropped.leave(4, "drop")["meta"]["stream_id"]
            refusal = dropped.chat()
            assert refusal.status_code == 402 and refusal.json()["unpaid_stream_id"] == stream_id, refusal.json()
            receipt = dropped.http.post("/api/mpp/receipt", json={"stream_id": stream_id}).json()
            assert receipt["final_charge"]["usage"] == expected and receipt["stopped"] is True
            assert dropped.voucher(
                stream_id, receipt["channel_cumulative_tokens"], receipt["trace_root"], receipt["response_hash"]
            ).status_code == 200
        with provider(*text("Hi"), done, usage(10, 1)):
            assert dropped.chat()["final_charge"]["usage"]["input_tokens"] == 10  # the channel goes on from there

        # A provider that fails after the buyer left is no reason to bill. A stopped buyer still gets a receipt.
        for rest in ([RuntimeError("upstream broke")], [done], [usage(100, 60)], []):
            with leaving(text("a", "b"), rest):
                started = time.monotonic()
                left = buyer().leave(1, "stop")
                assert left["receipt"]["full_text"] == "a" and "final_charge" not in left["receipt"], (rest, left)
                gone = buyer()
                stream_id = gone.leave(1, "drop")["meta"]["stream_id"]
                assert gone.http.post("/api/mpp/receipt", json={"stream_id": stream_id}).status_code == 404
                assert brs._unpaid_final_charge(gone.pk.hex()) is None
                assert time.monotonic() - started < 4  # a silent provider is cut off too


def test_a_whole_tool_call_in_one_piece() -> None:
    """xAI sends a tool call in a single chunk, so counting pieces would bill the wrong half of the reply."""
    done = UpstreamStreamEvent(kind="stop", raw_stop_reason="stop", finish_reason="tool_calls")
    call = UpstreamStreamEvent(
        kind="tool_start", block_key=0, tool_id="call_1", tool_name="save", arguments_delta='{"text":"' + "x" * 885 + '"}'
    )
    live = dict(MPP_MOCK_MODE="0", MPP_VERIFY_ONCHAIN="0", MPP_ALLOW_UNSTRICT_VOUCHERS="1")
    with relay(**live) as url:
        # 100 bytes of text, then a call of 900: "save" and 896 bytes of arguments.
        with leaving(text("a" * 50, "b" * 50), [call, done, usage(100, 500)]):
            receipt = ChannelBuyer(url, 940, 140).leave(1, "stop", max_new_tokens=1_000)["receipt"]
            assert receipt["final_charge"]["usage"]["output_tokens"] == 500 * 50 // 1_000, receipt["final_charge"]
        with leaving([call, *text("a" * 50)], [*text("b" * 50), done, usage(100, 500)]):
            receipt = ChannelBuyer(url, 941, 141).leave(1, "stop", max_new_tokens=1_000)["receipt"]
            assert receipt["final_charge"]["usage"]["output_tokens"] == 500 * 900 // 1_000, receipt["final_charge"]


def ending_on(go: threading.Event, *end: UpstreamStreamEvent) -> Any:
    """A provider that sends two pieces, and the end only once `go` is set."""

    async def stream(**_kwargs: Any) -> Any:
        deadline = time.monotonic() + 30  # a reply let in by mistake has to end, or its test would hang
        for event in text("a", "b"):
            yield event
        while not go.is_set() and time.monotonic() < deadline:
            await asyncio.sleep(0.005)
        for event in end:
            yield event

    return patch.object(brs, "iter_direct_upstream_events", stream)


def test_text_past_the_limit_after_leaving() -> None:
    """The provider can write more than the limit. No buyer gets that part, so it lowers the share of one who left."""
    done = UpstreamStreamEvent(kind="stop", raw_stop_reason="completed", finish_reason="stop")
    call = UpstreamStreamEvent(
        kind="tool_start", block_key=0, tool_id="call_1", tool_name="save", arguments_delta="{}"
    )
    live = dict(MPP_MOCK_MODE="0", MPP_VERIFY_ONCHAIN="0", MPP_ALLOW_UNSTRICT_VOUCHERS="1")
    with relay(**live) as url:
        # The buyer got 3 of 16 bytes. A streamed summary of hidden thinking is no part of them.
        rest = [*text("e", "fghij"), *text("Plan.", kind="reasoning"), call, done, usage(1_000, 16)]
        with leaving(text(*"abcd"), rest):
            receipt = ChannelBuyer(url, 942, 142).leave(3, "stop", max_new_tokens=5)["receipt"]
            assert receipt["full_text"] == "abc" and receipt["final_charge"]["usage"]["output_tokens"] == 3, receipt
        # Even a tiny share takes nothing back of what was paid while it streamed.
        with leaving(text(*"abcd"), [*text("e", "x" * 1_000), done, usage(0, 16)]):
            receipt = ChannelBuyer(url, 943, 143).leave(3, "stop", max_new_tokens=5)["receipt"]
            assert receipt["final_charge"]["usage"]["output_tokens"] == receipt["final_charge"]["units"] == 0, receipt
            assert receipt["cumulative_amount_stroops"] == 3 * price()
        # A buyer who stays got all that the limit allows, and pays for that much.
        with provider(*text(*"abcde", "x" * 1_000), done, usage(0, 16)):
            receipt = ChannelBuyer(url, 944, 144).chat(max_new_tokens=5)
            assert receipt["final_charge"]["usage"]["output_tokens"] == 5, receipt


def wait_for(done: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 5
    while not done():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.005)


def test_nothing_is_sent_for_a_buyer_who_left() -> None:
    """A request can wait for a free connection or worker. Once its buyer is gone it must not start, nor be owed."""
    live = dict(MPP_MOCK_MODE="0", MPP_VERIFY_ONCHAIN="0", MPP_ALLOW_UNSTRICT_VOUCHERS="1")
    done = UpstreamStreamEvent(kind="stop", raw_stop_reason="completed", finish_reason="stop")
    asked: List[str] = []
    go = threading.Event()

    async def stream(stream_id: str, **_kwargs: Any) -> Any:
        asked.append(stream_id)
        yield UpstreamStreamEvent(kind="text", text="a")
        while not go.is_set():
            await asyncio.sleep(0.005)
        yield done
        yield usage(100_000, 1)

    class Bedrock(_FakeBedrockClient):
        def converse_stream(self, **kwargs: Any) -> Dict[str, Any]:
            asked.append("bedrock")
            go.wait(5)
            return super().converse_stream(**kwargs)

    bedrock = Bedrock()
    bedrock.next_events = [
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "a"}}},
        {"messageStop": {"stopReason": "end_turn"}},
        {"metadata": {"usage": {"inputTokens": 100_000, "outputTokens": 1, "totalTokens": 100_001}}},
    ]
    for n, alias in enumerate((SOL, "claude-haiku-4-5")):
        asked.clear()
        go.clear()
        with (
            relay(**live, STARCAST_BEDROCK_ENABLED="1", STARCAST_BEDROCK_MAX_WORKERS="1") as url,
            patch.object(brs, "iter_direct_upstream_events", stream),
            patch.object(brs.runtime, "bedrock_client", bedrock),
        ):
            brs.runtime.ensure_http_client()
            brs.runtime.http_slots = asyncio.Semaphore(1)
            spec = brs.runtime.catalog.resolve(alias)
            fields = {
                "model": alias, "usage_rates": json.loads(json.dumps(spec.usage_rates(1.1))),
                "price_per_token_stroops": spec.output_price_per_token_stroops(1.1),
            }
            busy, late = ChannelBuyer(url, 950 + 2 * n, 150 + 2 * n), ChannelBuyer(url, 951 + 2 * n, 151 + 2 * n)
            first = threading.Thread(target=busy.chat, kwargs=fields)
            first.start()
            wait_for(lambda: len(asked) == 1)
            with late.http.stream("POST", "/api/mpp/stream", json=late.body(**fields), headers=late.key_headers()) as reply:
                meta = next(line for line in reply.iter_lines() if line.startswith("data:"))
            state = brs.MPP_STREAMS[json.loads(meta[len("data:"):])["stream_id"]]
            wait_for(lambda: state.left)
            go.set()
            first.join()
            wait_for(lambda: state.closing.done())
            assert len(asked) == 1 and state.receipt is None, (alias, asked)
            assert brs._unpaid_final_charge(late.pk.hex()) is None and brs._unpaid_final_charge(busy.pk.hex()) is not None


def test_room_for_other_buyers() -> None:
    """The relay reads on for a few replies at a time. It cuts off the rest at once, and those owe nothing."""
    live = dict(MPP_MOCK_MODE="0", MPP_VERIFY_ONCHAIN="0", MPP_ALLOW_UNSTRICT_VOUCHERS="1")
    end = [UpstreamStreamEvent(kind="stop", raw_stop_reason="completed", finish_reason="stop"), usage(100, 2)]
    go = threading.Event()

    def leave_together(numbers: List[int], seed_byte: int) -> List[Any]:
        """Leave parallel replies of one key once all of them run, and return what the relay keeps of them."""
        streams: List[Any] = []
        with contextlib.ExitStack() as connections:
            for n in numbers:
                buyer = ChannelBuyer(url, n, seed_byte)
                answer = connections.enter_context(
                    buyer.http.stream("POST", "/api/mpp/stream", json=buyer.body(), headers=buyer.key_headers())
                )
                streams.append(brs.MPP_STREAMS[answer.headers["x-mpp-stream-id"]])
            wait_for(lambda: all(state.tokens_streamed for state in streams))
        wait_for(lambda: all(state.closing for state in streams))
        return streams

    with (
        relay(**live) as url,
        ending_on(go, *end),
        patch.object(brs, "MAX_CLOSING_PER_KEY", 2),
        patch.object(brs, "MAX_CLOSING", 3),
    ):
        mine = leave_together([970, 971, 972], 170)
        wait_for(lambda: sum(state.closing.done() for state in mine) == 1)  # past the limit per key
        theirs = leave_together([973, 974], 171)
        wait_for(lambda: sum(state.closing.done() for state in theirs) == 1)  # past the limit of three in all
        go.set()
        wait_for(lambda: all(state.closing.done() for state in mine + theirs))
        assert sum(state.receipt is not None for state in mine) == 2
        assert sum(state.receipt is not None for state in theirs) == 1


def test_the_next_request_after_a_stop() -> None:
    """It waits for the stopped reply. When that ends without a charge the lease is free, not still busy."""
    with relay(MPP_MOCK_TOKEN_DELAY_MS="60", MPP_STOP_WAIT_SEC="0.4") as url:
        for n in range(1, 4):
            buyer = lease(url, n)
            answers: List[Any] = []

            def ask_again() -> None:
                other = tvc.LeaseBuyer(url, buyer.ticket)
                answers.append(other.stream(price=price(), max_tokens=3, model=SOL))

            asking = threading.Thread(target=ask_again)

            def on_event(name: str, data: Dict[str, Any]) -> None:
                if name == "token" and data["seq"] == 3:
                    buyer.http.post(f"/api/mpp/stream/{data['stream_id']}/stop")
                    asking.start()

            _status, events = buyer.stream(price=price(), max_tokens=60, model=SOL, usage_rates=rates(), on_event=on_event)
            asking.join()
            assert "final_charge" not in dict(events)["receipt"]
            assert answers[0][0] == 200, answers


def test_asking_again_while_the_first_copy_runs() -> None:
    """A client whose connection broke asks again at once, often before the relay has seen the break."""
    for vault, breaks in ((True, True), (True, False), (False, True), (False, False)):
        with relay(MPP_MOCK_TOKEN_DELAY_MS="40") as url, patch.object(
            brs, "BROKEN_CONNECTION_GRACE_SEC", 5.0 if breaks else 0.1
        ):
            answers: List[Tuple[int, Dict[str, Any]]] = []
            buyer = lease(url, 1) if vault else ChannelBuyer(url, 90, 90)

            def ask_again() -> None:
                while not any(state.tokens_streamed > 1 for state in list(brs.MPP_STREAMS.values())):
                    time.sleep(0.01)
                if vault:
                    body = {"price": price(), "max_tokens": 60, "model": SOL, "usage_rates": rates()}
                    answers.append(buyer.stream(**body))
                else:
                    reply = buyer.chat()
                    answers.append((reply.status_code, reply.json()))

            asking = threading.Thread(target=ask_again)
            asking.start()
            after = 8 if breaks else 1_000
            if vault:
                leave_early(url, lease(url, 1), "disconnect", after)
            else:
                ChannelBuyer(url, 90, 90).leave(after, "drop")
            asking.join()
            status, body = answers[0]
            if breaks:
                assert (status, body.get("error_code")) == (402, "final_charge_unpaid"), (vault, status, body)
                assert body["unpaid_stream_id"] in dict(brs.MPP_STREAMS.items())
            else:
                assert status == 409 and body.get("error_code") == ("lease_busy" if vault else None), (vault, status, body)


@contextlib.contextmanager
def arrivals() -> Iterator[List[str]]:
    """The keys of all requests that got as far as waiting for an earlier reply."""
    arrived: List[str] = []
    wait = brs._await_final_charge

    async def noted(req: Any, client_pk_hex: str, *rest: Any) -> Any:
        arrived.append(client_pk_hex)
        return await wait(req, client_pk_hex, *rest)

    with patch.object(brs, "_await_final_charge", noted):
        yield arrived


def test_both_copies_wait_for_an_earlier_reply() -> None:
    """The copy that is let in first can be the one whose connection broke. The other then has to find that out."""
    live = dict(MPP_MOCK_MODE="0", MPP_VERIFY_ONCHAIN="0", MPP_ALLOW_UNSTRICT_VOUCHERS="1")
    end = [UpstreamStreamEvent(kind="stop", raw_stop_reason="completed", finish_reason="stop"), usage(100, 2)]
    for owes in (True, False):  # the earlier reply waits to be paid, or it is still being read and ends without a charge
        go = threading.Event()
        let_in: List[str] = []
        refusals: List[Tuple[int, Dict[str, Any]]] = []

        def ask() -> None:
            buyer = ChannelBuyer(url, 981, 180)
            with buyer.http.stream("POST", "/api/mpp/stream", json=buyer.body(), headers=buyer.key_headers()) as answer:
                if answer.status_code != 200:
                    refusals.append((answer.status_code, json.loads(answer.read())))
                    return
                let_in.append(answer.headers["x-mpp-stream-id"])
                wait_for(lambda: brs.MPP_STREAMS[let_in[0]].tokens_streamed)
                time.sleep(0.3)  # the other copy looks before this connection breaks

        with (
            relay(**live) as url,
            arrivals() as arrived,
            patch.object(brs, "FINAL_CHARGE_GRACE_SEC", 10.0),
            patch.object(brs, "BROKEN_CONNECTION_GRACE_SEC", 5.0),
        ):
            first = ChannelBuyer(url, 980, 180)
            with provider(*text("a"), *end) if owes else ending_on(go):
                receipt = first.chat() if owes else first.leave(1, "drop")
            wait_for(lambda: brs.UNPAID_FINAL_CHARGES if owes else brs.CLOSING_REPLIES)
            with leaving(text("a", "b"), end):
                copies = [threading.Thread(target=ask) for _ in range(2)]
                for copy in copies:
                    copy.start()
                wait_for(lambda: len(arrived) == 3)
                go.set()
                if owes:
                    total = receipt["channel_cumulative_tokens"]
                    paid = first.voucher(receipt["stream_id"], total, receipt["trace_root"], receipt["response_hash"])
                    assert paid.status_code == 200, paid.text
                for copy in copies:
                    copy.join()
            assert [(status, body.get("unpaid_stream_id")) for status, body in refusals] == [(402, let_in[0])], refusals


def test_a_broken_connection_is_refused_at_once() -> None:
    """Nobody has the receipt yet, so no voucher for it can be on its way."""
    with relay(MPP_MOCK_TOKEN_DELAY_MS="10") as url, patch.object(brs, "FINAL_CHARGE_GRACE_SEC", 60.0):
        stream_id = leave_early(url, lease(url, 1), "disconnect")["meta"]["stream_id"]
        wait_for(lambda: brs.MPP_STREAMS[stream_id].left)
        # The client gives up after 20 seconds.
        assert refused(lease(url, 2), "final_charge_unpaid")["unpaid_stream_id"] == stream_id


def test_a_fetched_receipt_gets_time_to_be_paid() -> None:
    """Once the client has it, a voucher can be on its way, so a parallel chat waits for that."""
    with (
        relay(MPP_MOCK_TOKEN_DELAY_MS="10") as url,
        arrivals() as arrived,
        patch.object(brs, "FINAL_CHARGE_GRACE_SEC", 10.0),
    ):
        buyer, answers = lease(url, 1), []
        stream_id = leave_early(url, buyer, "disconnect")["meta"]["stream_id"]
        wait_for(lambda: brs.MPP_STREAMS[stream_id].reader_gone)
        receipt = fetch_receipt(buyer, stream_id).json()

        def chat() -> None:
            answers.append(lease(url, 2).stream(price=price(), max_tokens=3, model=SOL))

        parallel = threading.Thread(target=chat)
        parallel.start()
        wait_for(lambda: len(arrived) == 2)
        assert pay_final(buyer, receipt).status_code == 200
        parallel.join()
        assert answers[0][0] == 200, answers


def test_asking_again_without_a_charge() -> None:
    """Such a reply is not billed when its connection breaks, so there is nothing to wait for."""
    with relay(MPP_MOCK_TOKEN_DELAY_MS="10") as url, patch.object(brs, "BROKEN_CONNECTION_GRACE_SEC", 60.0):
        buyer, answers = lease(url, 1), []

        def ask_again(name: str, _data: Dict[str, Any]) -> None:
            if name == "token":
                # The first copy can't end meanwhile, as it needs a voucher for its eighth piece.
                body = {"price": price(), "max_tokens": 60, "model": SOL, "usage_rates": rates()}
                answers.append(tvc.LeaseBuyer(url, buyer.ticket).stream(**body))
                raise ConnectionAbortedError

        with contextlib.suppress(ConnectionAbortedError):
            buyer.stream(price=price(), max_tokens=60, model=SOL, on_event=ask_again)
        status, body = answers[0]
        assert status == 409 and body["error_code"] == "lease_busy", (status, body)


def test_every_request_is_answered_in_time() -> None:
    """Clients give up after 45 seconds. Before that they get to know what is true by then."""
    live = dict(MPP_MOCK_MODE="0", MPP_VERIFY_ONCHAIN="0", MPP_ALLOW_UNSTRICT_VOUCHERS="1")
    end = [UpstreamStreamEvent(kind="stop", raw_stop_reason="completed", finish_reason="stop"), usage(100, 2)]
    go = threading.Event()
    with ending_on(go, *end), relay(**live) as url, patch.object(brs, "FINAL_CHARGE_GRACE_SEC", 60.0):
        buyer = ChannelBuyer(url, 982, 182)
        stream_id = buyer.leave(1, "drop")["meta"]["stream_id"]
        state = brs.MPP_STREAMS[stream_id]
        wait_for(lambda: state.closing)
        with patch.object(brs, "ANSWER_WITHIN_SEC", 0.2):  # only now, as the relay also reads on no longer than that
            for asking in (buyer, ChannelBuyer(url, 983, 182)):
                refusal = asking.chat()
                assert (refusal.status_code, refusal.json()["error_code"]) == (409, "final_charge_pending"), refusal.text
                assert not state.closing.done()
            go.set()
            assert buyer.http.post("/api/mpp/receipt", json={"stream_id": stream_id}).status_code == 200
            refusal = buyer.chat()
            assert (refusal.status_code, refusal.json()["error_code"]) == (402, "final_charge_unpaid"), refusal.text


def test_how_long_the_relay_reads_on() -> None:
    """No longer than a client waits for its answer. Anything but a number of 0 or more means the default."""
    wanted = {"": 30, "soon": 30, "-1": 30, "nan": 30, "inf": 30, "0": 0, "12.5": 12.5, "40": 40, "41": 40}
    for raw, seconds in wanted.items():
        with tvc.clean_env(MPP_STOP_WAIT_SEC=raw):
            assert brs._stop_wait_sec() == seconds, raw


def test_asking_for_the_receipt_ends_a_running_reply() -> None:
    """A tunnel can hide a broken connection from the relay. The buyer's question for the bill shows it."""
    with relay(MPP_MOCK_TOKEN_DELAY_MS="40") as url:
        buyer, bills = lease(url, 1), []

        def on_event(name: str, data: Dict[str, Any]) -> None:
            if name == "token" and data["seq"] == 3:
                bills.append(fetch_receipt(tvc.LeaseBuyer(url, buyer.ticket), data["stream_id"]))

        _status, events = buyer.stream(price=price(), max_tokens=60, model=SOL, usage_rates=rates(), on_event=on_event)
        assert bills[0].status_code == 200, bills[0].text
        receipt = bills[0].json()
        assert receipt["stopped"] is True and receipt["final_charge"]["units"] > 50 and receipt["turn_tokens"] < 10
        assert dict(events)["receipt"]["cumulative_amount_stroops"] == receipt["cumulative_amount_stroops"]
        assert pay_final(buyer, receipt).status_code == 200

        # Without a charge nothing hangs on when the reader left, so the reply goes on.
        plain = lease(url, 2)

        def ask(name: str, data: Dict[str, Any]) -> None:
            if name == "token" and data["seq"] == 3:
                assert fetch_receipt(plain, data["stream_id"]).status_code == 404
            if name == "token" and data["needs_voucher"]:
                assert plain.voucher(data["stream_id"], data["cumulative_amount_stroops"]).status_code == 200

        _status, events = plain.stream(price=price(), max_tokens=60, model=SOL, on_event=ask)
        assert dict(events)["receipt"]["turn_tokens"] > 10


def test_asking_for_the_receipt_of_a_reply_that_is_cut_off() -> None:
    """There is no charge then, but the buyer gets the receipt all the same, as after a stop."""
    with relay(MPP_MOCK_TOKEN_DELAY_MS="40", MPP_STOP_WAIT_SEC="0.1") as url:
        buyer, bills = lease(url, 1), []

        def on_event(name: str, data: Dict[str, Any]) -> None:
            if name == "token" and data["seq"] == 3:
                bills.append(fetch_receipt(tvc.LeaseBuyer(url, buyer.ticket), data["stream_id"]))

        _status, events = buyer.stream(price=price(), max_tokens=60, model=SOL, usage_rates=rates(), on_event=on_event)
        assert bills[0].status_code == 200, bills[0].text
        receipt = bills[0].json()
        assert receipt["stopped"] is True and "final_charge" not in receipt
        assert receipt == dict(events)["receipt"]


def test_a_release_as_the_first_reply_starts() -> None:
    """The relay looks up a lease it hasn't seen before it releases it, and a reply can start in the meantime."""
    with relay(MPP_MOCK_TOKEN_DELAY_MS="10") as url:
        buyer = lease(url, 1)
        real = brs.vault_gate.check_unseen_release
        started = threading.Event()
        events: List[Any] = []

        def on_event(name: str, _data: Dict[str, Any]) -> None:
            if name == "token":
                started.set()

        def reply() -> None:
            body = {"price": price(), "max_tokens": 60, "model": SOL, "usage_rates": rates()}
            events.extend(tvc.LeaseBuyer(url, buyer.ticket).stream(on_event=on_event, **body)[1])

        replying = threading.Thread(target=reply)

        def check(*args: Any) -> Any:
            ledger = real(*args)
            replying.start()
            assert started.wait(5)
            return ledger

        with patch.object(brs.vault_gate, "check_unseen_release", check):
            tvc.expect_error(buyer.release(), 409, "lease_busy")
        replying.join()
        receipt = dict(events)["receipt"]
        assert receipt["stopped"] is True and receipt["final_charge"]["units"] > 0


def test_leaving_a_bedrock_reply() -> None:
    """Bedrock has a reading loop of its own, and reports its usage after the stop event."""
    haiku = "claude-haiku-4-5"
    env = dict(
        MPP_MOCK_MODE="0", MPP_VERIFY_ONCHAIN="0", MPP_ALLOW_UNSTRICT_VOUCHERS="1", STARCAST_BEDROCK_ENABLED="1",
    )
    client = _FakeBedrockClient()
    client.delay_sec = 0.02
    client.next_events = [
        *({"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": f" word{i:02d}"}}} for i in range(20)),
        {"messageStop": {"stopReason": "end_turn"}},
        {"metadata": {"usage": {"inputTokens": 500, "outputTokens": 40, "totalTokens": 540}}},
    ]
    with relay(**env) as url, patch.object(brs.runtime, "bedrock_client", client):
        spec = brs.runtime.catalog.resolve(haiku)
        fields = {
            "model": haiku, "usage_rates": json.loads(json.dumps(spec.usage_rates(1.1))),
            "price_per_token_stroops": spec.output_price_per_token_stroops(1.1),
        }
        for n, how in enumerate(("stop", "drop")):
            buyer = ChannelBuyer(url, 910 + n, 110 + n)
            stream_id = buyer.leave(3, how, **fields)["meta"]["stream_id"]
            receipt = buyer.http.post("/api/mpp/receipt", json={"stream_id": stream_id}).json()
            sent, usage_ = receipt["turn_tokens"], receipt["final_charge"]["usage"]
            assert 3 <= sent < 20 and usage_["input_tokens"] == 500, receipt
            assert usage_["output_tokens"] == 40 * sent // 20, (sent, usage_)


def test_a_relay_that_breaks_a_reply_adds_nothing() -> None:
    real = brs.format_sse

    def format_sse(event: str, data: Dict[str, Any]) -> str:
        if event == "token" and data["seq"] == 3:
            raise RuntimeError("the relay broke")
        return real(event, data)

    with relay(MPP_MOCK_TOKEN_DELAY_MS="5") as url:
        buyer = lease(url, 1)
        with patch.object(brs, "format_sse", format_sse):
            _status, events = buyer.stream(price=price(), max_tokens=60, model=SOL, usage_rates=rates())
        assert events[-1][0] == "error" and events[-1][1]["error"] == "stream_failed", events[-1]
        assert fetch_receipt(buyer, events[0][1]["stream_id"]).status_code == 404
        assert charged_reply(buyer)["final_charge"]["units"] > 0  # neither owed nor busy


def test_stop_before_a_tool_call_without_arguments() -> None:
    """The provider is done, but the relay still owes the buyer the `{}` it adds. A stop then changes nothing."""
    events = [
        UpstreamStreamEvent(kind="tool_start", block_key=0, tool_id="call_1", tool_name="now", arguments_delta=""),
        UpstreamStreamEvent(kind="stop", raw_stop_reason="completed", finish_reason="tool_calls"),
        usage(20, 80, reasoning_tokens=70),
    ]
    tool = {"type": "function", "function": {"name": "now", "parameters": {"type": "object", "properties": {}}}}
    real = brs.format_sse

    def format_sse(event: str, data: Dict[str, Any]) -> str:
        if stopping and event == "token" and data["seq"] == 1:
            brs._request_stop(brs.MPP_STREAMS[data["stream_id"]])
        return real(event, data)

    with relay(MPP_MOCK_MODE="0", MPP_VERIFY_ONCHAIN="0", MPP_ALLOW_UNSTRICT_VOUCHERS="1") as url:
        for n, stopping in enumerate((True, False), start=1):
            buyer = ChannelBuyer(url, 900 + n, 100 + n)
            with provider(*events), patch.object(brs, "format_sse", format_sse):
                receipt = buyer.chat(
                    model=SOL, usage_rates=rates(), max_new_tokens=200, price_per_token_stroops=price(), tools=[tool]
                )
            assert receipt["stopped"] is stopping, receipt
            assert receipt["final_charge"]["usage"]["hidden_thinking_tokens"] == 70
            assert receipt["final_charge"]["usage"]["output_tokens"] == (76 if stopping else 80), receipt


TESTS = [
    test_shared_vectors,
    test_every_model_has_rates_that_clients_accept,
    test_switch,
    test_published_everywhere,
    test_only_with_consent,
    test_paid_on_a_lease,
    test_declined_then_refused_until_paid,
    test_late_vouchers,
    test_a_debt_can_be_paid_days_later,
    test_release_keeps_room_for_the_charge,
    test_input_and_output_fit_in_what_is_left,
    test_channel_mode,
    test_only_the_key_holder_can_owe,
    test_the_last_piece_settles_it,
    test_leaving_after_the_relay_finished,
    test_provider_usage,
    test_thinking_outside_completion_tokens,
    test_a_provider_that_gives_up_is_a_failure,
    test_leaving_early_still_pays,
    test_leaving_twice_changes_nothing,
    test_a_provider_that_takes_too_long_is_cut_off,
    test_leaving_without_agreeing_to_a_charge,
    test_unsent_text_is_not_billed,
    test_leaving_real_providers,
    test_a_whole_tool_call_in_one_piece,
    test_text_past_the_limit_after_leaving,
    test_leaving_a_bedrock_reply,
    test_nothing_is_sent_for_a_buyer_who_left,
    test_room_for_other_buyers,
    test_the_next_request_after_a_stop,
    test_asking_again_while_the_first_copy_runs,
    test_both_copies_wait_for_an_earlier_reply,
    test_a_broken_connection_is_refused_at_once,
    test_a_fetched_receipt_gets_time_to_be_paid,
    test_asking_again_without_a_charge,
    test_every_request_is_answered_in_time,
    test_how_long_the_relay_reads_on,
    test_asking_for_the_receipt_ends_a_running_reply,
    test_asking_for_the_receipt_of_a_reply_that_is_cut_off,
    test_a_release_as_the_first_reply_starts,
    test_a_relay_that_breaks_a_reply_adds_nothing,
    test_stop_before_a_tool_call_without_arguments,
]


def main() -> int:
    failed = 0
    for test in TESTS:
        t0 = time.monotonic()
        try:
            test()
            print(f"[PASS] {test.__name__} ({(time.monotonic() - t0) * 1000:.0f} ms)")
        except Exception:
            failed += 1
            print(f"[FAIL] {test.__name__}")
            traceback.print_exc()
    print(f"\n{len(TESTS) - failed}/{len(TESTS)} final charge tests passed.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
