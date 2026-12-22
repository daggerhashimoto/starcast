// A Lease Coordinator and the vault half of each gateway, for the UI tests.
// It checks every signature the way the real services do, and never leaves this process.
import { createHash } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

export const VAULT_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const TTL = 360;
const GRACE = 60;
const ZERO_HASH = "0".repeat(64);
const keyHex = (key) => Buffer.from(key.rawPublicKey()).toString("hex");
const sign = (key, message) => Buffer.from(key.sign(Buffer.from(message))).toString("hex");
const verify = (pkHex, message, sigHex) =>
  Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(pkHex, "hex"))).verify(
    Buffer.from(message),
    Buffer.from(sigHex, "hex"),
  );

class Refusal extends Error {
  constructor(status, code, extras = {}) {
    super(code);
    this.status = status;
    this.body = { error: code, error_code: code, detail: `Fixture: ${code}`, ...extras };
  }
}

/** `lib` is the app's own `vault.ts`. `vault.test.mjs` pins its bytes to the shared vectors. */
export function vaultFixture({ config, lib }) {
  const router = Keypair.random();
  const state = {};
  function reset() {
    const host = () => {
      const key = Keypair.random();
      return { key, address: key.publicKey(), offline: false, untrusted: false };
    };
    Object.assign(state, {
      enabled: false,
      coordinatorDown: false,
      advertisedSigner: undefined,
      router: keyHex(router),
      // Set to { key, validUntil } once the contract has moved on to another Router key.
      rotated: undefined,
      // Written by the simulated contract in the page.
      ledger: 1000,
      vaults: new Map(),
      hosts: { "": host(), "/slot4": host(), "/bedrock": host() },
      defaultLease: 5_000_000,
      nextLease: 4211,
      leases: [],
      vouchers: [],
      withdrawals: [],
      forgeLeases: false,
      overbill: 0,
      hintsRenewal: true,
      // The token the Coordinator leases in; null leaves `token_contract_id` out (older Coordinator).
      token: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    });
  }
  reset();

  const domain = (vaultId) => ({
    networkPassphrase: config.networkPassphrase,
    vaultContractId: VAULT_CONTRACT,
    vaultId: BigInt(vaultId),
  });
  const terms = (l) => ({
    provider: l.provider,
    leaseId: BigInt(l.lease_id),
    tier: l.tier === "unverified_relay" ? "UnverifiedRelay" : "OpmlVerified",
    cap: BigInt(l.cap_stroops),
    expiryLedger: l.expiry_ledger,
  });
  const unlock = (l) => l.expiry_ledger + GRACE + 1;
  const hostOf = (provider) => Object.values(state.hosts).find((h) => h.address === provider);
  // A release frees nothing early unless the Coordinator trusts that provider.
  const held = (l) =>
    state.ledger >= unlock(l) || l.claimed
      ? 0
      : hostOf(l.provider)?.untrusted
        ? l.cap_stroops
        : (l.final ?? l.cap_stroops);
  const listed = (vaultId) =>
    state.leases
      .filter((l) => l.vault_id === vaultId && held(l) > 0)
      .map((l) => ({
        provider: l.provider,
        provider_url: l.provider_url,
        lease_id: l.lease_id,
        tier: l.tier,
        tier_u32: l.tier === "unverified_relay" ? 1 : 0,
        cap_stroops: l.cap_stroops,
        locked_stroops: held(l),
        expiry_ledger: l.expiry_ledger,
        unlock_ledger: unlock(l),
        released: l.final !== undefined,
        final_amount_stroops: l.final ?? null,
      }));
  const headroom = (vault) =>
    vault.available - listed(vault.id).reduce((n, l) => n + l.locked_stroops, 0);

  function authorize(req, path, body, expected) {
    const pk = req.headers["x-vault-client-pk"];
    const time = req.headers["x-vault-timestamp"];
    const sig = req.headers["x-vault-signature"];
    if (!pk || !time || !sig) throw new Refusal(401, "vault_auth_required");
    if (Math.abs(Date.now() / 1000 - Number(time)) > 60)
      throw new Refusal(401, "vault_auth_expired");
    const digest = createHash("sha256").update(body).digest("hex");
    const message = ["STARCAST_VLT_AUTH1", req.method, path, time, digest].join("\n");
    if (!verify(pk, message, sig)) throw new Refusal(401, "vault_auth_invalid");
    if (pk !== expected) throw new Refusal(403, "client_key_mismatch");
  }
  function active(id) {
    const vault = state.vaults.get(Number(id));
    if (!vault) throw new Refusal(404, "vault_not_found");
    return vault;
  }

  async function coordinator(req, path, body) {
    if (path === "/api/vault/info")
      return {
        protocol: "starcast-mpp-vault",
        protocol_version: 1,
        vault_contract_id: VAULT_CONTRACT,
        opml_judge_id: config.opmlJudgeId,
        lease_signer_pk_hex: state.advertisedSigner ?? state.router,
        network_id_hex: createHash("sha256").update(config.networkPassphrase).digest("hex"),
        default_lease_stroops: state.defaultLease,
        max_lease_stroops: 50_000_000,
        ...(state.token !== null ? { token_contract_id: state.token, asset_code: "USDC" } : {}),
      };
    const p = body ? JSON.parse(body) : {};
    if (path === "/api/vault/lease/release") {
      const lease = state.leases.find(
        (l) =>
          l.vault_id === p.vault_id && l.lease_id === p.lease_id && l.provider === p.provider,
      );
      if (!lease) throw new Refusal(404, "lease_not_found");
      const host = hostOf(p.provider);
      const message = await lib.buildVaultReleasePreimage(domain(p.vault_id), {
        provider: p.provider,
        leaseId: BigInt(p.lease_id),
        finalAmount: BigInt(p.final_amount_stroops),
      });
      if (
        p.provider_ed25519_pk_hex !== keyHex(host.key) ||
        !verify(p.provider_ed25519_pk_hex, message, p.release_sig_hex)
      )
        throw new Refusal(401, "invalid_release_signature");
      lease.final = p.final_amount_stroops;
      return {
        released: true,
        trusted_early_free: !host.untrusted,
        freed_stroops: lease.cap_stroops - held(lease),
      };
    }
    const vault = active(path.match(/^\/api\/vault\/(\d+)\/state$/)?.[1] ?? p.vault_id);
    authorize(req, path, body, vault.clientPk);
    if (path.endsWith("/state"))
      return {
        vault_id: vault.id,
        withdrawable_now: headroom(vault),
        active_leases: listed(vault.id),
        current_ledger: state.ledger,
      };
    if (vault.status !== "Active") throw new Refusal(409, "vault_not_active");
    if (path === "/api/vault/lease") {
      const cap = p.requested_cap_stroops ?? state.defaultLease;
      if (cap > headroom(vault))
        throw new Refusal(409, "insufficient_vault_balance", {
          available_headroom_stroops: headroom(vault),
        });
      const lease = {
        vault_id: vault.id,
        vault_contract_id: VAULT_CONTRACT,
        provider: p.provider,
        provider_url: p.provider_url,
        lease_id: state.nextLease++,
        tier: p.tier,
        cap_stroops: cap,
        expiry_ledger: state.ledger + TTL,
      };
      const message = await lib.buildVaultLeasePreimage(domain(vault.id), terms(lease));
      Object.assign(lease, {
        router_signer_pk_hex: state.router,
        router_sig_hex: sign(state.forgeLeases ? Keypair.random() : router, message),
      });
      state.leases.push({ ...lease, spent: 0, tokens: 0, seq: 0 });
      return { ...lease, current_ledger: state.ledger };
    }
    if (path === "/api/vault/prepare-withdraw") {
      const available = headroom(vault);
      if (available <= 0)
        throw new Refusal(409, "nothing_withdrawable", {
          locked_leases: listed(vault.id),
          current_ledger: state.ledger,
        });
      const ticket = {
        vault_id: vault.id,
        withdraw_nonce: vault.nonce,
        max_withdraw_amount: Math.min(p.requested_amount_stroops ?? available, available),
        expiry_ledger: state.ledger + 24,
        locked_leases: listed(vault.id),
        current_ledger: state.ledger,
      };
      const message = lib.buildVaultWithdrawPreimage(domain(vault.id), {
        withdrawNonce: BigInt(ticket.withdraw_nonce),
        maxWithdrawAmount: BigInt(ticket.max_withdraw_amount),
        expiryLedger: ticket.expiry_ledger,
      });
      state.withdrawals.push(ticket);
      return {
        ...ticket,
        router_signer_pk_hex: state.router,
        router_sig_hex: sign(router, message),
      };
    }
    throw new Refusal(404, "not_found");
  }

  /** The gateway keeps its own total for a lease, and accepts only the exact next one. */
  async function leaseAt(name, ticket, clientPk) {
    const host = state.hosts[name];
    const lease = state.leases.find(
      (l) => l.lease_id === ticket.lease_id && l.vault_id === ticket.vault_id,
    );
    const message = await lib.buildVaultLeasePreimage(domain(ticket.vault_id), terms(ticket));
    if (
      !lease ||
      ticket.vault_contract_id !== VAULT_CONTRACT ||
      ticket.provider !== host.address ||
      ticket.cap_stroops !== lease.cap_stroops
    )
      throw new Refusal(400, "vault_lease_invalid");
    if (
      ticket.router_signer_pk_hex !== state.router ||
      !verify(ticket.router_signer_pk_hex, message, ticket.router_sig_hex)
    )
      throw new Refusal(401, "invalid_router_signature");
    if (active(ticket.vault_id).clientPk !== clientPk)
      throw new Refusal(403, "client_key_mismatch");
    if (state.ledger >= ticket.expiry_ledger) throw new Refusal(400, "vault_lease_expired");
    return lease;
  }
  const renewal = (l) => ({
    lease_remaining_stroops: l.cap_stroops - l.spent,
    lease_renew_suggested: state.hintsRenewal && l.spent * 5 >= l.cap_stroops * 4,
  });

  return {
    state,
    reset,
    /** The Router keys as the contract stores them. */
    routerKeys: () => ({
      current: state.rotated?.key ?? state.router,
      previous: state.rotated ? state.router : ZERO_HASH,
      validUntil: state.rotated?.validUntil ?? 0,
    }),
    async coordinator(req, res, path, body) {
      if (state.coordinatorDown) return res.destroy();
      await answer(res, () => coordinator(req, path, body));
    },
    advertise: (name) =>
      state.enabled
        ? {
            supports_vault: true,
            vault_contract_id: VAULT_CONTRACT,
            lease_signer_pk_hex: state.router,
            provider_address: state.hosts[name].address,
          }
        : {},
    async begin(name, p, isRelay) {
      if (p.channel_id !== undefined) throw new Refusal(400, "vault_lease_invalid");
      const lease = await leaseAt(name, p.vault_lease, p.client_ed25519_pk_hex);
      if (p.vault_lease.tier !== (isRelay ? "unverified_relay" : "opml_verified"))
        throw new Refusal(400, "vault_tier_mismatch");
      if (active(lease.vault_id).status !== "Active") throw new Refusal(409, "vault_not_active");
      if (lease.final !== undefined) throw new Refusal(409, "lease_released");
      if (lease.busy) throw new Refusal(409, "lease_busy");
      if (p.expected_prior_lease_amount_stroops !== lease.spent)
        throw new Refusal(409, "lease_total_mismatch");
      lease.busy = true;
      const prior = lease.spent;
      const priorTokens = lease.tokens;
      lease.price = p.price_per_token_stroops;
      return {
        lease,
        limit: Math.floor((lease.cap_stroops - prior) / p.price_per_token_stroops),
        meta: {
          channel_id: null,
          vault_id: lease.vault_id,
          lease_id: lease.lease_id,
          cap_stroops: lease.cap_stroops,
          prior_lease_amount_stroops: prior,
          prior_lease_tokens: priorTokens,
          ...renewal(lease),
        },
        /** Bills one more token and returns the lease-wide totals. */
        bill(price) {
          lease.spent += price;
          lease.tokens++;
          return {
            cumulative_tokens: lease.tokens,
            cumulative_amount_stroops: lease.spent + state.overbill,
          };
        },
        totals: () => ({
          cumulative_amount_stroops: lease.spent,
          lease_cumulative_amount_stroops: lease.spent,
          lease_cumulative_tokens: lease.tokens,
          ...renewal(lease),
        }),
      };
    },
    async voucher(name, p, modelSlot) {
      const lease = state.leases.find(
        (l) => l.lease_id === p.lease_id && l.vault_id === p.vault_id,
      );
      if (!lease || lease.provider !== state.hosts[name].address)
        throw new Refusal(404, "lease_not_found");
      const message = await lib.buildVaultVoucherPreimage(domain(p.vault_id), {
        ...terms(lease),
        modelSlot,
        voucherSeq: p.voucher_seq,
        cumulativeAmount: BigInt(p.cumulative_amount_stroops),
        traceRootHex: p.trace_root_hex,
        responseHashHex: p.response_hash_hex,
      });
      if (!verify(active(p.vault_id).clientPk, message, p.client_sig_hex))
        throw new Refusal(401, "invalid_voucher_signature");
      // A final voucher may also pay the final charge the gateway offered with the receipt.
      const final = p.trace_root_hex !== ZERO_HASH;
      const full = lease.spent + (final ? (lease.offered ?? 0) : 0);
      if (
        p.voucher_seq <= lease.seq ||
        p.cumulative_amount_stroops <= 0 ||
        p.cumulative_amount_stroops > full
      )
        throw new Refusal(400, "vault_voucher_invalid");
      lease.seq = p.voucher_seq;
      if (p.cumulative_amount_stroops > lease.spent) {
        lease.tokens += (full - lease.spent) / lease.price;
        lease.spent = full;
      }
      if (final) lease.offered = 0;
      state.vouchers.push(p);
      return {
        ...p,
        ok: true,
        model_slot: modelSlot,
        verified_ed25519: true,
        is_final_settlement_voucher: p.trace_root_hex !== ZERO_HASH,
        ...renewal(lease),
      };
    },
    async release(name, req, path, body) {
      const p = JSON.parse(body);
      const { key, address } = state.hosts[name];
      authorize(req, path, body, active(p.vault_id).clientPk);
      const lease = await leaseAt(name, p.vault_lease, p.client_ed25519_pk_hex);
      // An offered charge stays held until its voucher arrives.
      const kept = lease.spent + (lease.offered ?? 0);
      const message = await lib.buildVaultReleasePreimage(domain(p.vault_id), {
        provider: address,
        leaseId: BigInt(p.lease_id),
        finalAmount: BigInt(kept),
      });
      return {
        vault_id: p.vault_id,
        provider: address,
        lease_id: p.lease_id,
        final_amount_stroops: kept,
        provider_ed25519_pk_hex: keyHex(key),
        release_sig_hex: sign(key, message),
      };
    },
  };
}

export async function answer(res, task) {
  let status = 200;
  let value;
  try {
    value = await task();
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    ({ status, body: value } = error);
  }
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}
export { Refusal };
