#!/usr/bin/env python3
"""Starcast Lease Coordinator: the thin Router layer of the unified vault (`mpp-vault`).

The buyer funds one on-chain vault. This service splits it into small per-host leases that never
add up to more than the vault holds. It never holds funds, and signs only two things:

- `STARCAST_VLT_LS1` lease tickets, which let one host claim up to a cap until a deadline.
- `STARCAST_VLT_WD1` withdraw tickets, for the balance no lease can still claim.

Every signature is a promise about the same balance, so each one is committed to SQLite in an
exclusive write transaction before it is returned. See `docs/VAULT_SPEC.md` sections 3.6 and 4.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import ipaddress
import json
import os
import socket
import sqlite3
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Dict, Iterator, List, Mapping, Optional, Tuple, TypeVar
from urllib.parse import urlsplit

import httpx
from fastapi import Depends, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator

from mpp_wire import (
    CHANNEL_TIER_OPML_VERIFIED,
    DEFAULT_OPML_JUDGE_V2_ID,
    DEFAULT_PAYMENT_TOKEN_ID,
    DEFAULT_PROVIDER_ADDRESS,
    MAX_LEDGER_KEYS,
    MOCK_PROVIDER_RELEASE_SEED,
    VAULT_STATUS_NAMES,
    LeaseKey,
    MaxBodySizeMiddleware,
    OnChainVaultRecord,
    SorobanVaultVerifier,
    VaultError,
    VaultSnapshot,
    check_vault_active,
    check_vault_owner,
    check_vault_spendable,
    configured_judge_window,
    configured_mock_ledger,
    configured_network_passphrase,
    configured_vault_contract_id,
    cors_middleware_kwargs,
    decode_ed25519_address,
    decode_stellar_contract_id_32,
    ed25519_public_key,
    encode_address_xdr,
    env_flag,
    network_id_from_passphrase,
    parse_ed25519_seed,
    parse_fixed_hex,
    payment_token_info_fields,
    provider_xdr_hash,
    sign_vault_lease,
    sign_vault_withdraw,
    vault_tier_name,
    vault_tier_u32,
    verify_vault_auth_headers,
    verify_vault_release,
)

VAULT_PROTOCOL_NAME = "starcast-mpp-vault"
VAULT_PROTOCOL_VERSION = 1
WITHDRAW_TICKET_TTL_LEDGERS = 24
# The contract rejects a lease that expires more than the maximum TTL from *its* ledger, so a
# ticket needs slack for an RPC node that is a few ledgers behind.
LEASE_TTL_MARGIN_LEDGERS = 6
# One snapshot must cover the vault and every active lease of it.
MAX_ACTIVE_LEASES_PER_VAULT = MAX_LEDGER_KEYS - 1
WITHDRAW_PAUSE_SEC = 2.0
RELEASE_TIMEOUT_SEC = 0.2
RELEASE_MAX_CALLS = 32
RELEASE_MAX_RESPONSE_BYTES = 8192
SQLITE_MAX_INT = 2**63

T = TypeVar("T")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS vaults (
    vault_id INTEGER PRIMARY KEY,
    last_ledger INTEGER NOT NULL,
    paused_until REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS lease_counters (
    vault_id INTEGER NOT NULL,
    provider TEXT NOT NULL,
    last_lease_id INTEGER NOT NULL,
    PRIMARY KEY (vault_id, provider)
);
CREATE TABLE IF NOT EXISTS leases (
    vault_id INTEGER NOT NULL,
    provider TEXT NOT NULL,
    lease_id INTEGER NOT NULL,
    provider_url TEXT,
    tier TEXT NOT NULL,
    cap_stroops INTEGER NOT NULL,
    expiry_ledger INTEGER NOT NULL,
    unlock_ledger INTEGER NOT NULL,
    router_signer_pk_hex TEXT NOT NULL,
    router_sig_hex TEXT NOT NULL,
    final_amount_stroops INTEGER,
    release_pk_hex TEXT,
    release_sig_hex TEXT,
    PRIMARY KEY (vault_id, provider, lease_id)
);
CREATE TABLE IF NOT EXISTS withdraw_tickets (
    vault_id INTEGER NOT NULL,
    withdraw_nonce INTEGER NOT NULL,
    max_withdraw_amount INTEGER NOT NULL,
    expiry_ledger INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS withdraw_tickets_by_vault ON withdraw_tickets (vault_id);
CREATE TABLE IF NOT EXISTS mock_vaults (vault_id INTEGER PRIMARY KEY, record TEXT NOT NULL);
"""


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------


def _env(name: str) -> str:
    return os.environ.get(name, "").strip()


def _env_int(name: str, default: int, upper: int) -> int:
    value = int(_env(name) or default)
    if not 0 < value < upper:
        raise ValueError(f"{name} is out of range")
    return value


def _env_entries(name: str) -> Iterator[Tuple[str, str]]:
    """Parse a comma-separated list of `ADDRESS` or `ADDRESS=value` entries."""
    for entry in _env(name).split(","):
        address, _, value = entry.strip().partition("=")
        if address:
            encode_address_xdr(address)  # rejects a mistyped address at startup
            yield address, value.strip()


def _trusted_providers(mock_mode: bool) -> Dict[str, str]:
    """Map each trusted provider to the only key whose releases free headroom early."""
    trusted: Dict[str, str] = {}
    for address, pinned in _env_entries("VAULT_TRUSTED_PROVIDERS"):
        if address.startswith("G"):
            trusted[address] = decode_ed25519_address(address).hex()
        elif pinned:
            trusted[address] = parse_fixed_hex(pinned, 32, "VAULT_TRUSTED_PROVIDERS key").hex()
        else:
            raise ValueError(f"VAULT_TRUSTED_PROVIDERS: contract provider {address} needs a pinned key (C...=<pk hex>)")
    if mock_mode and not trusted:
        trusted[DEFAULT_PROVIDER_ADDRESS] = decode_ed25519_address(DEFAULT_PROVIDER_ADDRESS).hex()
    return trusted


def _provider_urls(allow_private: bool) -> Dict[str, str]:
    urls: Dict[str, str] = {}
    for address, url in _env_entries("VAULT_PROVIDER_URLS"):
        parts = urlsplit(url)
        schemes = ("https", "http") if allow_private else ("https",)
        if parts.scheme not in schemes or not parts.hostname or "@" in parts.netloc or parts.query or parts.fragment:
            raise ValueError(f"VAULT_PROVIDER_URLS: entry for {address} must be a plain {'/'.join(schemes)} URL")
        urls[address] = url.rstrip("/")
    return urls


@dataclass(frozen=True)
class CoordinatorConfig:
    mock_mode: bool
    verify_onchain: bool
    db_path: str
    contract_id: str
    judge_id: str
    network_passphrase: str
    signer_seed: bytes = field(repr=False)
    prev_signer_pk_hex: str
    default_lease_stroops: int
    max_lease_stroops: int
    max_lease_ttl_ledgers: int
    claim_grace_ledgers: int
    trusted_providers: Mapping[str, str]
    provider_urls: Mapping[str, str]
    allow_private_urls: bool
    gateway_token: str = field(repr=False)

    @classmethod
    def from_env(cls) -> "CoordinatorConfig":
        mock_mode = env_flag("VAULT_MOCK_MODE") is True
        contract_id = configured_vault_contract_id(mock_mode)
        if not contract_id:
            raise ValueError("VAULT_CONTRACT_ID is required unless VAULT_MOCK_MODE=1")
        decode_stellar_contract_id_32(contract_id)

        raw_secret = _env("VAULT_LEASE_SIGNER_SECRET_HEX")
        if raw_secret:
            seed = parse_ed25519_seed(raw_secret, "VAULT_LEASE_SIGNER_SECRET_HEX")
        elif mock_mode:
            seed = os.urandom(32)
        else:
            raise ValueError("VAULT_LEASE_SIGNER_SECRET_HEX is required unless VAULT_MOCK_MODE=1")

        prev_pk = _env("VAULT_PREV_LEASE_SIGNER_PK_HEX")
        default_lease = _env_int("VAULT_DEFAULT_LEASE_STROOPS", 5_000_000, SQLITE_MAX_INT)
        max_ttl = _env_int("VAULT_MAX_LEASE_TTL_LEDGERS", 360, 2**31)
        if max_ttl <= LEASE_TTL_MARGIN_LEDGERS:
            raise ValueError(f"VAULT_MAX_LEASE_TTL_LEDGERS must exceed {LEASE_TTL_MARGIN_LEDGERS}")
        allow_private = mock_mode or env_flag("VAULT_ALLOW_PRIVATE_PROVIDER_URLS") is True
        db_path = _env("STARCAST_VAULT_COORDINATOR_DB")
        if not db_path:
            folder = tempfile.mkdtemp(prefix="starcast-vault-") if mock_mode else "~/.starcast"
            db_path = str(Path(folder).expanduser() / "vault-coordinator.db")
        return cls(
            mock_mode=mock_mode,
            # Live leases without chain data would be blank cheques, so only mock mode can skip it.
            verify_onchain=not mock_mode or env_flag("VAULT_VERIFY_ONCHAIN") is True,
            db_path=db_path,
            contract_id=contract_id,
            judge_id=_env("OPML_JUDGE_ID") or DEFAULT_OPML_JUDGE_V2_ID,
            network_passphrase=configured_network_passphrase(),
            signer_seed=seed,
            prev_signer_pk_hex=parse_fixed_hex(prev_pk, 32, "VAULT_PREV_LEASE_SIGNER_PK_HEX").hex() if prev_pk else "",
            default_lease_stroops=default_lease,
            max_lease_stroops=max(
                default_lease, _env_int("VAULT_MAX_LEASE_STROOPS", default_lease, SQLITE_MAX_INT)
            ),
            max_lease_ttl_ledgers=max_ttl,
            claim_grace_ledgers=_env_int("VAULT_CLAIM_GRACE_LEDGERS", 60, 2**31),
            trusted_providers=_trusted_providers(mock_mode),
            provider_urls=_provider_urls(allow_private),
            allow_private_urls=allow_private,
            gateway_token=_env("VAULT_COORDINATOR_TOKEN"),
        )


# ---------------------------------------------------------------------------
# Requests
# ---------------------------------------------------------------------------


class _ProviderRequest(BaseModel):
    vault_id: int = Field(..., ge=0, lt=SQLITE_MAX_INT)
    provider: str = Field(..., max_length=56)

    @field_validator("provider")
    @classmethod
    def _valid_address(cls, value: str) -> str:
        encode_address_xdr(value)
        return value


class LeaseRequest(_ProviderRequest):
    tier: str
    requested_cap_stroops: Optional[int] = Field(default=None, ge=1, lt=SQLITE_MAX_INT)
    provider_url: Optional[str] = Field(default=None, max_length=512)

    @field_validator("tier")
    @classmethod
    def _known_tier(cls, value: str) -> str:
        return vault_tier_name(vault_tier_u32(value))


class LeaseReleaseRequest(_ProviderRequest):
    lease_id: int = Field(..., ge=0, lt=SQLITE_MAX_INT)
    final_amount_stroops: int = Field(..., ge=0, lt=SQLITE_MAX_INT)
    provider_ed25519_pk_hex: str = Field(..., min_length=64, max_length=66)
    release_sig_hex: str = Field(..., min_length=128, max_length=130)


class PrepareWithdrawRequest(BaseModel):
    vault_id: int = Field(..., ge=0, lt=SQLITE_MAX_INT)
    requested_amount_stroops: Optional[int] = Field(default=None, ge=1, lt=SQLITE_MAX_INT)


class MockVaultRequest(BaseModel):
    """A stand-in for `open_vault`. Registering the same id again replaces the vault."""

    vault_id: int = Field(..., ge=0, lt=SQLITE_MAX_INT)
    client_ed25519_pk_hex: str = Field(..., min_length=64, max_length=66)
    deposit_stroops: int = Field(..., ge=0, lt=SQLITE_MAX_INT)
    available_balance: Optional[int] = Field(default=None, ge=0, lt=SQLITE_MAX_INT)
    client: str = DEFAULT_PAYMENT_TOKEN_ID  # any address that is not a provider
    token: str = DEFAULT_PAYMENT_TOKEN_ID
    challenge_window_ledgers: int = Field(default=120, ge=1, lt=2**32)
    withdraw_nonce: int = Field(default=0, ge=0, lt=SQLITE_MAX_INT)
    status: str = "Active"

    @field_validator("status")
    @classmethod
    def _known_status(cls, value: str) -> str:
        if value not in VAULT_STATUS_NAMES.values():
            raise ValueError(f"status must be one of {sorted(VAULT_STATUS_NAMES.values())}")
        return value


# ---------------------------------------------------------------------------
# Coordinator
# ---------------------------------------------------------------------------


def _withdraw_in_progress(retry_after_ledger: Optional[int]) -> VaultError:
    return VaultError(
        409,
        "withdraw_in_progress",
        "A pending withdrawal holds this balance.",
        retry_after_ledger=retry_after_ledger,
    )


class LeaseCoordinator:
    """Issues leases and withdraw tickets against one `mpp-vault` contract."""

    def __init__(self, config: CoordinatorConfig, verifier: Optional[SorobanVaultVerifier] = None) -> None:
        self.config = config
        # Uncached: a reused balance could be older than a claim or withdrawal that already landed.
        self.verifier = verifier or SorobanVaultVerifier(cache_ttl_sec=0.0)
        self.signer_pk_hex = ed25519_public_key(config.signer_seed).hex()
        self.domain = {
            "network_id_bytes": network_id_from_passphrase(config.network_passphrase),
            "vault_contract_id_32": decode_stellar_contract_id_32(config.contract_id),
        }
        self._ssl_context = httpx.create_ssl_context()  # too slow to build inside the release deadline
        self._open_database()

    # -- Storage ------------------------------------------------------------

    def _open_database(self) -> None:
        path = Path(self.config.db_path)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.close(os.open(path, os.O_CREAT | os.O_RDWR, 0o600))
        with contextlib.closing(self._connect()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(_SCHEMA)
        # Lease ids restart above any id issued before a lost database, so an old on-chain claim
        # can never collide with a new lease.
        binding = f"{self.config.contract_id}:{self.domain['network_id_bytes'].hex()}"
        with self._transaction() as db:
            db.execute("INSERT OR IGNORE INTO meta VALUES ('binding', ?)", (binding,))
            db.execute("INSERT OR IGNORE INTO meta VALUES ('first_lease_id', ?)", (str(int(time.time())),))
            meta = dict(db.execute("SELECT key, value FROM meta").fetchall())
        if meta["binding"] != binding:
            raise ValueError("STARCAST_VAULT_COORDINATOR_DB belongs to another vault contract or network")
        self._first_lease_id = int(meta["first_lease_id"])

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.config.db_path, timeout=5.0, isolation_level=None)
        db.row_factory = sqlite3.Row
        return db

    @contextlib.contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        """Hold SQLite's single write lock from the first read to the commit, across processes."""
        with contextlib.closing(self._connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                yield db
            except BaseException:
                db.execute("ROLLBACK")
                raise
            db.execute("COMMIT")

    # -- Vault state --------------------------------------------------------

    def _snapshot(self, vault_id: int, lease_keys: List[LeaseKey]) -> VaultSnapshot:
        if self.config.verify_onchain:
            return self.verifier.get_snapshot(
                vault_id=vault_id, contract_id=self.config.contract_id, lease_keys=lease_keys
            )
        with contextlib.closing(self._connect()) as db:
            row = db.execute("SELECT record FROM mock_vaults WHERE vault_id = ?", (vault_id,)).fetchone()
        if row is None:
            raise VaultError(404, "vault_not_found", f"Mock vault #{vault_id} is not registered.")
        record = json.loads(row["record"])
        vault = OnChainVaultRecord(**{**record, "client_ed25519_pk": bytes.fromhex(record["client_ed25519_pk"])})
        return VaultSnapshot(vault=vault, latest_ledger=configured_mock_ledger())

    def _with_vault(self, vault_id: int, client_pk: str, action: Callable[[sqlite3.Connection, VaultSnapshot], T]) -> T:
        """Run `action` in a write transaction, on chain state at least as new as any used before.

        Going back in time is unsafe: a lagging RPC node could show a balance from before a claim
        or withdrawal whose reservation has since been dropped here.
        """
        for _attempt in range(3):
            with contextlib.closing(self._connect()) as db:
                rows = db.execute("SELECT provider, lease_id FROM leases WHERE vault_id = ?", (vault_id,)).fetchall()
            # A lease added after this read has no claim in the snapshot, so its full cap is held back.
            snapshot = self._snapshot(vault_id, [(r["provider"], r["lease_id"]) for r in rows])
            check_vault_owner(snapshot.vault, client_pk)
            ledger = snapshot.latest_ledger
            with self._transaction() as db:
                fresh = db.execute(
                    "INSERT INTO vaults (vault_id, last_ledger) VALUES (?, ?) ON CONFLICT (vault_id) DO UPDATE "
                    "SET last_ledger = excluded.last_ledger WHERE excluded.last_ledger >= last_ledger",
                    (vault_id, ledger),
                ).rowcount
                if fresh:
                    db.execute("DELETE FROM leases WHERE vault_id = ? AND unlock_ledger <= ?", (vault_id, ledger))
                    db.execute(
                        "DELETE FROM withdraw_tickets WHERE vault_id = ? AND (expiry_ledger < ? OR withdraw_nonce < ?)",
                        (vault_id, ledger, snapshot.vault.withdraw_nonce),
                    )
                    return action(db, snapshot)
        raise VaultError(503, "vault_rpc_unavailable", "Soroban RPC is behind the last ledger seen. Try again.")

    def _is_trusted_release(self, provider: str, release_pk_hex: Optional[str]) -> bool:
        if release_pk_hex is None or provider not in self.config.trusted_providers:
            return False
        return release_pk_hex == self.config.trusted_providers[provider] or self._is_mock_release_key(release_pk_hex)

    def _is_mock_release_key(self, pk_hex: str) -> bool:
        return self.config.mock_mode and pk_hex == ed25519_public_key(MOCK_PROVIDER_RELEASE_SEED).hex()

    def _active_leases(self, db: sqlite3.Connection, snapshot: VaultSnapshot) -> List[Dict[str, Any]]:
        """List every lease that can still draw on `available_balance`, and by how much."""
        leases = []
        rows = db.execute(
            "SELECT * FROM leases WHERE vault_id = ? ORDER BY unlock_ledger, provider, lease_id",
            (snapshot.vault.vault_id,),
        )
        for row in rows:
            limit = row["cap_stroops"]
            if self._is_trusted_release(row["provider"], row["release_pk_hex"]):
                limit = row["final_amount_stroops"]
            claim = snapshot.claims.get((row["provider"], row["lease_id"]))
            if claim is None:
                locked = limit
            elif claim.status == "ClosingPending":
                # The claim already left `available_balance`. A cooperative settle can still raise it.
                locked = max(0, limit - claim.claimed_amount)
            else:
                locked = 0
            if locked:
                leases.append(
                    {
                        "provider": row["provider"],
                        "provider_url": row["provider_url"],
                        "lease_id": row["lease_id"],
                        "tier": row["tier"],
                        "tier_u32": vault_tier_u32(row["tier"]),
                        "cap_stroops": row["cap_stroops"],
                        "locked_stroops": locked,
                        "expiry_ledger": row["expiry_ledger"],
                        "unlock_ledger": row["unlock_ledger"],
                        "released": row["release_pk_hex"] is not None,
                        "final_amount_stroops": row["final_amount_stroops"],
                    }
                )
        return leases

    @staticmethod
    def _pending_withdraw(db: sqlite3.Connection, vault_id: int) -> Tuple[int, Optional[int]]:
        """Return the balance promised to live withdraw tickets, and the last ledger they work.

        Live tickets all carry the vault's current nonce, so at most one of them can execute.
        """
        amount, expiry = db.execute(
            "SELECT MAX(max_withdraw_amount), MAX(expiry_ledger) FROM withdraw_tickets WHERE vault_id = ?", (vault_id,)
        ).fetchone()
        return amount or 0, expiry

    # -- Leases -------------------------------------------------------------

    def info(self) -> Dict[str, Any]:
        cfg = self.config
        return {
            "protocol": VAULT_PROTOCOL_NAME,
            "protocol_version": VAULT_PROTOCOL_VERSION,
            "vault_contract_id": cfg.contract_id,
            "opml_judge_id": cfg.judge_id,
            "lease_signer_pk_hex": self.signer_pk_hex,
            "prev_lease_signer_pk_hex": cfg.prev_signer_pk_hex,
            "default_lease_stroops": cfg.default_lease_stroops,
            "max_lease_stroops": cfg.max_lease_stroops,
            "max_lease_ttl_ledgers": cfg.max_lease_ttl_ledgers,
            "claim_grace_ledgers": cfg.claim_grace_ledgers,
            "network_passphrase": cfg.network_passphrase,
            "network_id_hex": self.domain["network_id_bytes"].hex(),
            **payment_token_info_fields(),
            "mock_mode": cfg.mock_mode,
        }

    def issue_lease(self, req: LeaseRequest, client_pk: str) -> Dict[str, Any]:
        cfg = self.config
        cap = req.requested_cap_stroops or cfg.default_lease_stroops
        if cap > cfg.max_lease_stroops:
            raise VaultError(
                400,
                "lease_cap_too_large",
                f"requested_cap_stroops exceeds {cfg.max_lease_stroops}.",
                max_lease_stroops=cfg.max_lease_stroops,
            )
        if req.tier == CHANNEL_TIER_OPML_VERIFIED and not cfg.mock_mode and configured_judge_window() is None:
            raise VaultError(
                503, "vault_not_configured", "Tier A leases need VAULT_JUDGE_CHALLENGE_WINDOW_LEDGERS on this Coordinator."
            )

        def issue(db: sqlite3.Connection, snapshot: VaultSnapshot) -> Dict[str, Any]:
            vault, ledger = snapshot.vault, snapshot.latest_ledger
            check_vault_spendable(vault, client_pk_hex=client_pk, provider=req.provider, tier=req.tier)
            paused_until = db.execute("SELECT paused_until FROM vaults WHERE vault_id = ?", (req.vault_id,)).fetchone()[0]
            if paused_until > time.time():
                raise _withdraw_in_progress(None)
            open_leases = db.execute("SELECT COUNT(*) FROM leases WHERE vault_id = ?", (req.vault_id,)).fetchone()[0]
            if open_leases >= MAX_ACTIVE_LEASES_PER_VAULT:
                raise VaultError(409, "too_many_active_leases", "This vault has too many open leases. Wait for some to expire.")

            locked = sum(lease["locked_stroops"] for lease in self._active_leases(db, snapshot))
            withdrawing, ticket_expiry = self._pending_withdraw(db, req.vault_id)
            unleased = vault.available_balance - locked
            if cap > unleased:
                raise VaultError(
                    409,
                    "insufficient_vault_balance",
                    "Active leases already cover too much of this vault's balance.",
                    available_headroom_stroops=max(0, unleased - withdrawing),
                )
            if cap > unleased - withdrawing:
                raise _withdraw_in_progress(ticket_expiry + 1)

            lease_id = db.execute(
                "INSERT INTO lease_counters VALUES (?, ?, ?) ON CONFLICT (vault_id, provider) "
                "DO UPDATE SET last_lease_id = last_lease_id + 1 RETURNING last_lease_id",
                (req.vault_id, req.provider, self._first_lease_id),
            ).fetchone()[0]
            expiry = ledger + cfg.max_lease_ttl_ledgers - LEASE_TTL_MARGIN_LEDGERS
            signature = sign_vault_lease(
                cfg.signer_seed,
                **self.domain,
                vault_id=req.vault_id,
                provider=req.provider,
                lease_id=lease_id,
                tier=req.tier,
                cap_stroops=cap,
                expiry_ledger=expiry,
            ).hex()
            db.execute(
                "INSERT INTO leases (vault_id, provider, lease_id, provider_url, tier, cap_stroops, expiry_ledger, "
                "unlock_ledger, router_signer_pk_hex, router_sig_hex) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    req.vault_id,
                    req.provider,
                    lease_id,
                    req.provider_url,
                    req.tier,
                    cap,
                    expiry,
                    expiry + cfg.claim_grace_ledgers + 1,
                    self.signer_pk_hex,
                    signature,
                ),
            )
            return {
                "vault_id": req.vault_id,
                "provider": req.provider,
                "provider_xdr_hash_hex": provider_xdr_hash(req.provider).hex(),
                "lease_id": lease_id,
                "tier": req.tier,
                "tier_u32": vault_tier_u32(req.tier),
                "cap_stroops": cap,
                "expiry_ledger": expiry,
                "claim_grace_ledgers": cfg.claim_grace_ledgers,
                "current_ledger": ledger,
                "router_signer_pk_hex": self.signer_pk_hex,
                "router_sig_hex": signature,
                "vault_contract_id": cfg.contract_id,
                "network_id_hex": self.domain["network_id_bytes"].hex(),
            }

        return self._with_vault(req.vault_id, client_pk, issue)

    def record_release(self, req: LeaseReleaseRequest) -> Dict[str, Any]:
        """Record a provider's `STARCAST_VLT_RL1`. Only a trusted provider's release frees headroom.

        The contract does not enforce releases, so any other provider could still claim its cap.
        """
        invalid = VaultError(401, "invalid_release_signature", "This release was not signed by the provider's key.")
        try:
            pk = parse_fixed_hex(req.provider_ed25519_pk_hex, 32, "provider_ed25519_pk_hex")
            sig = parse_fixed_hex(req.release_sig_hex, 64, "release_sig_hex")
        except ValueError as exc:
            raise invalid from exc
        known_key = self.config.trusted_providers.get(req.provider)
        if req.provider.startswith("G"):
            known_key = decode_ed25519_address(req.provider).hex()
        if known_key not in (None, pk.hex()) and not self._is_mock_release_key(pk.hex()):
            raise invalid
        if not verify_vault_release(
            pk,
            sig,
            **self.domain,
            vault_id=req.vault_id,
            provider=req.provider,
            lease_id=req.lease_id,
            final_amount_stroops=req.final_amount_stroops,
        ):
            raise invalid

        trusted = self._is_trusted_release(req.provider, pk.hex())
        lease_key = (req.vault_id, req.provider, req.lease_id)
        with self._transaction() as db:
            row = db.execute(
                "SELECT * FROM leases WHERE vault_id = ? AND provider = ? AND lease_id = ?", lease_key
            ).fetchone()
            if row is None:
                raise VaultError(404, "lease_not_found", "No open lease matches this release.")
            if req.final_amount_stroops > row["cap_stroops"]:
                raise VaultError(400, "release_exceeds_cap", "final_amount_stroops exceeds the lease cap.")
            if (
                self._is_trusted_release(req.provider, row["release_pk_hex"])
                and row["final_amount_stroops"] != req.final_amount_stroops
            ):
                raise VaultError(409, "release_conflict", "This lease was already released with another amount.")
            db.execute(
                "UPDATE leases SET final_amount_stroops = ?, release_pk_hex = ?, release_sig_hex = ? "
                "WHERE vault_id = ? AND provider = ? AND lease_id = ?",
                (req.final_amount_stroops, pk.hex(), sig.hex(), *lease_key),
            )
        return {
            "released": True,
            "vault_id": req.vault_id,
            "lease_id": req.lease_id,
            "final_amount_stroops": req.final_amount_stroops,
            "freed_stroops": row["cap_stroops"] - req.final_amount_stroops if trusted else 0,
            "trusted_early_free": trusted,
        }

    def vault_state(self, vault_id: int, client_pk: str) -> Dict[str, Any]:
        def describe(db: sqlite3.Connection, snapshot: VaultSnapshot) -> Dict[str, Any]:
            vault = snapshot.vault
            leases = self._active_leases(db, snapshot)
            locked = sum(lease["locked_stroops"] for lease in leases)
            return {
                "vault_id": vault_id,
                "status": vault.status,
                "total_deposited": vault.total_deposited,
                "total_pending": vault.total_pending,
                "total_settled": vault.total_settled,
                "total_withdrawn": vault.total_withdrawn,
                "available_balance": vault.available_balance,
                "active_leases_total": locked,
                "withdrawable_now": max(0, vault.available_balance - locked) if vault.status == "Active" else 0,
                "pending_withdraw_stroops": self._pending_withdraw(db, vault_id)[0],
                "withdraw_nonce": vault.withdraw_nonce,
                "exit_unlock_ledger": vault.exit_unlock_ledger,
                "current_ledger": snapshot.latest_ledger,
                "active_leases": leases,
            }

        return self._with_vault(vault_id, client_pk, describe)

    # -- Withdraw -----------------------------------------------------------

    async def prepare_withdraw(self, req: PrepareWithdrawRequest, client_pk: str) -> Dict[str, Any]:
        targets = await asyncio.to_thread(self._pause_leases, req.vault_id, client_pk)
        await asyncio.gather(*(self._collect_release(target, client_pk) for target in targets[:RELEASE_MAX_CALLS]))
        return await asyncio.to_thread(self._sign_withdraw, req, client_pk)

    def _pause_leases(self, vault_id: int, client_pk: str) -> List[Dict[str, Any]]:
        """Pause new leases briefly, and list the lease tickets worth asking a host to release."""

        def pause(db: sqlite3.Connection, snapshot: VaultSnapshot) -> List[Dict[str, Any]]:
            check_vault_active(snapshot.vault)
            db.execute(
                "UPDATE vaults SET paused_until = ? WHERE vault_id = ?", (time.time() + WITHDRAW_PAUSE_SEC, vault_id)
            )
            rows = db.execute("SELECT * FROM leases WHERE vault_id = ? AND release_pk_hex IS NULL", (vault_id,))
            return [
                {
                    "vault_id": vault_id,
                    "vault_contract_id": self.config.contract_id,
                    "provider": row["provider"],
                    "lease_id": row["lease_id"],
                    "tier": row["tier"],
                    "cap_stroops": row["cap_stroops"],
                    "expiry_ledger": row["expiry_ledger"],
                    "router_signer_pk_hex": row["router_signer_pk_hex"],
                    "router_sig_hex": row["router_sig_hex"],
                }
                for row in rows
                if row["provider"] in self.config.trusted_providers and row["provider"] in self.config.provider_urls
            ]

        return self._with_vault(vault_id, client_pk, pause)

    async def _collect_release(self, ticket: Dict[str, Any], client_pk: str) -> None:
        """Ask one operator-registered host for its release. A slow or offline host just stays locked."""
        try:
            async with asyncio.timeout(RELEASE_TIMEOUT_SEC):
                raw = await self._call_gateway(
                    self.config.provider_urls[ticket["provider"]] + "/api/mpp/lease/release",
                    {
                        "vault_id": ticket["vault_id"],
                        "lease_id": ticket["lease_id"],
                        "client_ed25519_pk_hex": client_pk,
                        "vault_lease": ticket,
                    },
                )
            release = LeaseReleaseRequest.model_validate_json(raw)
            if any(getattr(release, name) != ticket[name] for name in ("vault_id", "provider", "lease_id")):
                raise ValueError("release is for another lease")
            await asyncio.to_thread(self.record_release, release)
        except Exception as exc:  # every failure has the same safe outcome: the lease keeps its lock
            print(
                f"[starcast-vault] No release from {ticket['provider']} lease={ticket['lease_id']}: "
                f"{type(exc).__name__}",
                file=sys.stderr,
                flush=True,
            )

    async def _call_gateway(self, url: str, payload: Dict[str, Any]) -> bytes:
        """POST to a gateway, connecting only to an address that passed the check (no DNS rebinding)."""
        parts = urlsplit(url)
        host = parts.hostname or ""
        port = parts.port or (443 if parts.scheme == "https" else 80)
        infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
        addresses = [ipaddress.ip_address(info[4][0]) for info in infos]
        for address in addresses:
            address = getattr(address, "ipv4_mapped", None) or address
            public = address.is_global and not address.is_multicast and not address.is_reserved
            if not public and not self.config.allow_private_urls:
                raise ValueError("provider URL resolves to a non-public address")
        pinned = f"[{addresses[0]}]" if addresses[0].version == 6 else str(addresses[0])
        # Uncompressed only, so the size cap below bounds what is parsed.
        headers = {
            "Host": parts.netloc,
            "Content-Type": "application/json",
            "Accept-Encoding": "identity",
            "User-Agent": "starcast-vault-coordinator/1.0",
        }
        if self.config.gateway_token:
            headers["Authorization"] = f"Bearer {self.config.gateway_token}"
        async with httpx.AsyncClient(
            verify=self._ssl_context, trust_env=False, follow_redirects=False, timeout=RELEASE_TIMEOUT_SEC
        ) as client:
            async with client.stream(
                "POST",
                f"{parts.scheme}://{pinned}:{port}{parts.path}",
                content=json.dumps(payload).encode("utf-8"),
                headers=headers,
                extensions={"sni_hostname": host},
            ) as response:
                if response.status_code != 200:
                    raise ValueError(f"gateway returned HTTP {response.status_code}")
                if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                    raise ValueError("gateway ignored the requested identity encoding")
                body = b""
                async for chunk in response.aiter_raw():
                    body += chunk
                    if len(body) > RELEASE_MAX_RESPONSE_BYTES:
                        raise ValueError("gateway response is too large")
                return body

    def _sign_withdraw(self, req: PrepareWithdrawRequest, client_pk: str) -> Dict[str, Any]:
        def sign(db: sqlite3.Connection, snapshot: VaultSnapshot) -> Dict[str, Any]:
            vault, ledger = snapshot.vault, snapshot.latest_ledger
            check_vault_active(vault)
            db.execute("UPDATE vaults SET paused_until = 0 WHERE vault_id = ?", (req.vault_id,))
            leases = self._active_leases(db, snapshot)
            withdrawable = max(0, vault.available_balance - sum(lease["locked_stroops"] for lease in leases))
            amount = min(req.requested_amount_stroops or withdrawable, withdrawable)
            if amount == 0:
                return {"locked_leases": leases, "current_ledger": ledger}
            ticket = {
                "vault_id": req.vault_id,
                "withdraw_nonce": vault.withdraw_nonce,
                "max_withdraw_amount": amount,
                "expiry_ledger": ledger + WITHDRAW_TICKET_TTL_LEDGERS,
            }
            db.execute("INSERT INTO withdraw_tickets VALUES (?, ?, ?, ?)", tuple(ticket.values()))
            return {
                **ticket,
                "current_ledger": ledger,
                "router_signer_pk_hex": self.signer_pk_hex,
                "router_sig_hex": sign_vault_withdraw(self.config.signer_seed, **self.domain, **ticket).hex(),
                "locked_leases": leases,
            }

        result = self._with_vault(req.vault_id, client_pk, sign)
        if "router_sig_hex" not in result:  # raised here so that lifting the pause is committed
            raise VaultError(409, "nothing_withdrawable", "Open leases still hold this vault's whole balance.", **result)
        return result

    # -- Mock mode ----------------------------------------------------------

    def register_mock_vault(self, req: MockVaultRequest) -> Dict[str, Any]:
        available = req.deposit_stroops if req.available_balance is None else req.available_balance
        record = {
            "vault_id": req.vault_id,
            "client": req.client,
            "client_ed25519_pk": parse_fixed_hex(req.client_ed25519_pk_hex, 32, "client_ed25519_pk_hex").hex(),
            "token": req.token,
            "total_deposited": req.deposit_stroops,
            "available_balance": available,
            "total_pending": 0,
            "total_settled": 0,
            "total_withdrawn": 0,
            "challenge_window_ledgers": req.challenge_window_ledgers,
            "withdraw_nonce": req.withdraw_nonce,
            "pending_claim_count": 0,
            "status": req.status,
            "exit_unlock_ledger": 0,
            "opened_at_ms": int(time.time() * 1000),
        }
        with self._transaction() as db:
            db.execute("INSERT OR REPLACE INTO mock_vaults VALUES (?, ?)", (req.vault_id, json.dumps(record)))
        return {"ok": True, **record, "current_ledger": configured_mock_ledger()}


# ---------------------------------------------------------------------------
# HTTP API
# ---------------------------------------------------------------------------


@contextlib.asynccontextmanager
async def _lifespan(application: FastAPI) -> AsyncIterator[None]:
    coordinator = LeaseCoordinator(CoordinatorConfig.from_env())
    application.state.coordinator = coordinator
    print(
        f"[starcast-vault] contract={coordinator.config.contract_id} signer={coordinator.signer_pk_hex} "
        f"mock={coordinator.config.mock_mode}",
        flush=True,
    )
    yield


app = FastAPI(title="Starcast Vault Lease Coordinator", lifespan=_lifespan)
app.add_middleware(MaxBodySizeMiddleware)
app.add_middleware(CORSMiddleware, **cors_middleware_kwargs("VAULT_CORS_ALLOW_ORIGINS"))


@app.exception_handler(VaultError)
async def _vault_error_response(_request: Request, exc: VaultError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content=exc.body())


@app.exception_handler(sqlite3.OperationalError)
async def _database_error_response(_request: Request, exc: sqlite3.OperationalError) -> JSONResponse:
    print(f"[starcast-vault] SQLite error: {exc}", file=sys.stderr, flush=True)
    error = VaultError(503, "coordinator_busy", "The Coordinator database is busy. Try again.")
    return JSONResponse(status_code=503, content=error.body())


def _coordinator(request: Request) -> LeaseCoordinator:
    return request.app.state.coordinator


async def _signed_client(request: Request) -> str:
    """Authenticate `STARCAST_VLT_AUTH1` and return the client key that signed this request."""
    return verify_vault_auth_headers(request.headers, request.method, request.url.path, await request.body())


@app.get("/api/vault/info")
def vault_info(coordinator: LeaseCoordinator = Depends(_coordinator)) -> Dict[str, Any]:
    return coordinator.info()


@app.post("/api/vault/lease")
def vault_lease(
    req: LeaseRequest,
    client_pk: str = Depends(_signed_client),
    coordinator: LeaseCoordinator = Depends(_coordinator),
) -> Dict[str, Any]:
    return coordinator.issue_lease(req, client_pk)


@app.post("/api/vault/lease/release")
def vault_lease_release(
    req: LeaseReleaseRequest, coordinator: LeaseCoordinator = Depends(_coordinator)
) -> Dict[str, Any]:
    return coordinator.record_release(req)


@app.post("/api/vault/prepare-withdraw")
async def vault_prepare_withdraw(
    req: PrepareWithdrawRequest,
    client_pk: str = Depends(_signed_client),
    coordinator: LeaseCoordinator = Depends(_coordinator),
) -> Dict[str, Any]:
    return await coordinator.prepare_withdraw(req, client_pk)


@app.get("/api/vault/{vault_id}/state")
def vault_state(
    vault_id: int,
    client_pk: str = Depends(_signed_client),
    coordinator: LeaseCoordinator = Depends(_coordinator),
) -> Dict[str, Any]:
    if not 0 <= vault_id < SQLITE_MAX_INT:
        raise VaultError(404, "vault_not_found", "No such vault.")
    return coordinator.vault_state(vault_id, client_pk)


@app.post("/api/vault/mock/register")
def vault_mock_register(
    req: MockVaultRequest, coordinator: LeaseCoordinator = Depends(_coordinator)
) -> Dict[str, Any]:
    if not coordinator.config.mock_mode:
        raise VaultError(404, "not_found", "Mock vaults exist only when VAULT_MOCK_MODE=1.")
    try:
        return coordinator.register_mock_vault(req)
    except ValueError as exc:
        raise VaultError(400, "invalid_mock_vault", str(exc)) from exc


def main() -> None:
    parser = argparse.ArgumentParser(description="Starcast vault Lease Coordinator")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8095, help="Listen port (default: 8095)")
    args = parser.parse_args()

    import uvicorn

    uvicorn.run(app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
