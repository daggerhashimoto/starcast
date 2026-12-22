import { useEffect, useState } from "react";
import {
  amount,
  formatHostLabel,
  formatUsdcMeter as usdc,
  hasNonDefaultContracts,
  truncateId,
} from "../../config/contracts";
import { describeOnChainModel } from "../../config/models";
import { parseDeposit, type ChatTurn } from "../../lib/mppChat";
import { FIRST_VAULT_DEPOSIT, type ChatController } from "../../lib/useChats";
import type { LeaseRow, VaultController } from "../../lib/useVault";
import type { ChannelTier, WalletState } from "../../types/soroban";
import { CopyButton, DismissButton, Fact, Notice, PanelLink, Sheet } from "../Controls";
import { Icon } from "../Icon";
import { FinalChargeBill } from "./FinalChargeBill";
import { LayerTrace } from "./LayerTrace";
import type { Navigation } from "./navigation";
import "../../styles/vault.css";

/** Rounds down, so the pill never promises more than the vault holds. */
export function shortUsdc(value: bigint) {
  if (value > 0n && value < 100_000n) return "<0.01";
  const [whole, fraction] = usdc(value).split(".");
  return `${whole}.${fraction.slice(0, 2)}`;
}

function waitFor(ledgers: number) {
  const minutes = Math.max(1, Math.ceil((ledgers * 5) / 60));
  return minutes < 90 ? `about ${minutes} min` : `about ${Math.round(minutes / 60)} hours`;
}

export function TierBadge({ tier }: { tier: ChannelTier | "Mixed" }) {
  const verified = tier === "OpmlVerified";
  return (
    <span
      className={`sc-tier${verified ? " is-verified" : ""}`}
      title={
        verified
          ? "Tier A: replies commit to a model trace that you can dispute on Stellar"
          : tier === "Mixed"
            ? "Some replies came from a Tier B relay and can’t be disputed"
            : "Tier B: replies commit to hashes only and can’t be disputed"
      }
    >
      {verified ? "OPML Verified" : tier === "Mixed" ? "Part unverified" : "Unverified Relay"}
    </span>
  );
}

/** The weakest tier wins: one relay reply makes the whole chat only partly verified. */
export function chatTier(turns: ChatTurn[]): ChannelTier | "Mixed" | undefined {
  const tiers = new Set(turns.flatMap((t) => (t.payment ? [t.payment.tier] : [])));
  return tiers.size > 1 ? "Mixed" : [...tiers][0];
}

export function VaultPill({ vault, nav }: { vault: VaultController; nav: Navigation }) {
  if (!vault.enabled || !vault.loaded) return null;
  const closed = !vault.status || vault.status === "Closed";
  const warning = !closed && !vault.ready;
  const balance = `${shortUsdc(vault.balance)} USDC`;
  return (
    <button
      className={`sc-vault-pill${warning ? " is-warning" : ""}`}
      aria-label={
        closed
          ? "Fund Vault"
          : `Vault · ${balance}${vault.status === "Exiting" ? " · Exiting" : warning ? " · Needs attention" : ""}`
      }
      aria-expanded={nav.panel === "vault"}
      title={closed ? "Fund once to chat with every model" : `${usdc(vault.balance)} USDC`}
      onClick={() => nav.show(nav.panel === "vault" ? null : "vault")}
    >
      <Icon
        name={vault.busy ? "loading" : "credits"}
        className={vault.busy ? "sc-spin" : ""}
        size={16}
      />
      <span>
        {closed ? (
          "Fund Vault"
        ) : (
          <>
            <span className="sc-vault-word">Vault · </span>
            {balance}
          </>
        )}
      </span>
    </button>
  );
}

/** Required whenever a link or custom settings decide where the deposit goes. */
export function OverrideCheck({
  chat,
  checked,
  onChange,
}: {
  chat: ChatController;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { config } = chat;
  const custom = hasNonDefaultContracts(config);
  return (
    <Notice warning>
      <p>
        <strong>Custom endpoint or contract override active.</strong> Verify before depositing: host{" "}
        <code>{formatHostLabel(chat.activeWorkerUrl)}</code>
        {chat.fromVault && config.mppVaultId && (
          <>
            {" "}
            · vault <code>{truncateId(config.mppVaultId)}</code> · Coordinator{" "}
            <code>{formatHostLabel(config.vaultCoordinatorUrl ?? "")}</code>
          </>
        )}
        {custom && (
          <>
            {" "}
            · channel <code>{truncateId(config.mppChannelId)}</code> · judge{" "}
            <code>{truncateId(config.opmlJudgeId)}</code>
          </>
        )}
        .
      </p>
      <label className="sc-row sc-small">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span>I trust this custom provider and contract configuration</span>
      </label>
    </Notice>
  );
}

function AmountField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="sc-control">
      <input
        type="number"
        step="any"
        min="0"
        inputMode="decimal"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <span>test USDC</span>
    </label>
  );
}

export function VaultAmount({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const chosen = parseDeposit(value);
  return (
    <div className="sc-stack">
      <AmountField label="Vault deposit in test USDC" value={value} onChange={onChange} />
      <div className="sc-choices">
        {[2, 5, 10].map((n) => (
          <button
            key={n}
            type="button"
            aria-pressed={chosen === BigInt(n) * 10_000_000n}
            onClick={() => onChange(String(n))}
          >
            {n} USDC
          </button>
        ))}
      </div>
    </div>
  );
}

/** A Freighter voucher key lives in memory only, so say what a reload costs before funding. */
export function KeyNotice({ vault }: { vault: VaultController }) {
  if (!vault.keyInMemory) return null;
  return (
    <Notice warning>
      Freighter users: this tab keeps the vault’s signing key in memory only. After a reload you
      can’t chat from this vault, and only the exit hatch returns its balance. Withdraw before you
      close or reload the tab.
    </Notice>
  );
}

function Leases({ rows, ledger }: { rows: LeaseRow[]; ledger: number }) {
  return (
    <ul className="sc-leases">
      {rows.map((l) => (
        <li key={l.id}>
          <div className="sc-split">
            <span title={l.provider}>{truncateId(l.provider)}</span>
            <span className={l.tier === "OpmlVerified" ? "sc-mint" : "sc-gold"}>
              {l.tier === "OpmlVerified" ? "Tier A OPML" : "Tier B Relay"}
            </span>
          </div>
          <div className="sc-split sc-caption">
            <span>
              {l.spent === undefined ? "Other browser" : usdc(l.spent)} / {usdc(l.cap)} USDC
            </span>
            <span title={`Ledger ${l.expiryLedger.toLocaleString("en-US")}`}>
              {l.expiryLedger > ledger
                ? `Expires in ${waitFor(l.expiryLedger - ledger)}`
                : "Expired · claim window open"}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

function ExitHatch({ vault, disabled }: { vault: VaultController; disabled: boolean }) {
  const exiting = vault.status === "Exiting";
  const wait = vault.exitUnlockLedger - vault.ledger;
  const stuck = vault.online === false || !vault.canSign;
  return (
    <details className="sc-disclosure" open={exiting || stuck}>
      <summary>
        Trustless exit hatch
        <Icon name="down" size={15} />
      </summary>
      <p className="sc-small">
        {exiting
          ? "Providers can still claim what you signed for. After that, one transaction returns everything else."
          : "Recover your balance with your wallet alone, even if the Coordinator is gone. This closes the vault after a waiting period, when providers can still claim what you signed for."}
      </p>
      {exiting && (
        <dl>
          <Fact label="Unlocks">
            {wait > 0 ? `in ${waitFor(wait)}` : "Now"} · ledger{" "}
            {vault.exitUnlockLedger.toLocaleString("en-US")}
          </Fact>
          {vault.pendingClaims > 0 && <Fact label="Pending claims">{vault.pendingClaims}</Fact>}
        </dl>
      )}
      {exiting ? (
        <button
          type="button"
          className="sc-primary"
          disabled={disabled || wait > 0}
          onClick={() => void vault.run("Closing your vault on Stellar…", vault.finalizeVaultExit)}
        >
          <Icon name="returned" size={16} />
          Finalize exit
        </button>
      ) : (
        <button
          type="button"
          className="sc-button"
          disabled={disabled}
          onClick={() => void vault.run("Starting the exit countdown…", vault.requestVaultExit)}
        >
          <Icon name="refund" size={16} />
          Request exit
        </button>
      )}
    </details>
  );
}

function WithdrawOutcome({ vault, returned }: { vault: VaultController; returned?: bigint }) {
  const held = vault.lockedLeases;
  if (returned === undefined && !held.length) return null;
  const locked = held.reduce((sum, l) => sum + l.locked - (l.finalAmount ?? 0n), 0n);
  const last = Math.max(0, ...held.map((l) => l.unlockLedger));
  return (
    <div role="status" className="sc-stack">
      {returned !== undefined && (
        <p className={returned ? "sc-success sc-row" : "sc-small"}>
          {returned ? (
            <>
              <Icon name="check" size={16} />
              {amount(returned)} USDC returned to your wallet
            </>
          ) : (
            "Nothing can be withdrawn yet."
          )}
        </p>
      )}
      {held.length > 0 && (
        <Notice warning>
          {amount(locked)} USDC is still held for {held.length}{" "}
          {held.length === 1 ? "provider" : "providers"} that may claim it. Withdraw the rest in{" "}
          {waitFor(last - vault.ledger)}.
        </Notice>
      )}
    </div>
  );
}

export function VaultDrawer({
  chat,
  nav,
  wallet,
}: {
  chat: ChatController;
  nav: Navigation;
  wallet: WalletState;
}) {
  const { vault } = chat;
  const [custom, setCustom] = useState("");
  const [deposit, setDeposit] = useState(FIRST_VAULT_DEPOSIT);
  const [returned, setReturned] = useState<bigint>();
  const [trusted, setTrusted] = useState(false);
  const closed = !vault.status || vault.status === "Closed";
  const busy = chat.busy || wallet.busy;
  // Settings from a link decide which contract and network an approval reaches.
  const disabled = busy || (!closed && !chat.trusted);
  useEffect(() => {
    if (!closed && !chat.busy) void vault.refresh().catch(() => undefined);
  }, []);
  const checkFirst =
    chat.urlOverrides.hasUntrustedOverride || hasNonDefaultContracts(chat.config);
  const other = parseDeposit(custom);
  const topUp = async (extra: bigint) => {
    setReturned(undefined);
    const done = await vault.run(`Adding ${amount(extra)} USDC to your vault…`, async () => {
      await vault.topUpVault(extra);
      return true;
    });
    if (done) setCustom("");
  };
  const withdraw = async (value?: bigint) => {
    setReturned(undefined);
    const done = await vault.run("Asking your providers to release their leases…", () =>
      vault.withdrawVault(value),
    );
    if (done !== undefined) {
      setReturned(done);
      setCustom("");
    }
  };
  const feedback = (
    <>
      {vault.busy && (
        <p role="status" className="sc-row sc-small">
          <Icon name="loading" className="sc-spin" size={15} />
          {vault.busy}
        </p>
      )}
      {vault.error && (
        <p role="alert" className="sc-small sc-gold">
          {vault.error}
        </p>
      )}
      {vault.fundsNeeded !== undefined && (
        <button className="sc-button" disabled={busy} onClick={() => void vault.getTestUsdc()}>
          Get test USDC
        </button>
      )}
    </>
  );
  const lane = (vault.mode === "channel" || chat.takesChannels) && (
    <button
      type="button"
      className="sc-text-action"
      disabled={busy}
      onClick={() => vault.usePerChat(vault.mode === "vault")}
    >
      <Icon name="channel" size={15} />
      {vault.mode === "vault" ? "Use a channel per chat instead" : "Turn vault payments on"}
    </button>
  );

  if (!vault.enabled)
    return (
      <Sheet title="Starcast Vault" icon="credits" onClose={() => nav.show(null)}>
        <p>Add a vault contract and its Coordinator in Settings to pay for every chat from one balance.</p>
        <PanelLink icon="network" onClick={() => nav.show("config")}>
          Provider and contracts
        </PanelLink>
      </Sheet>
    );

  if (closed) {
    const first = parseDeposit(deposit);
    return (
      <Sheet title="Starcast Vault" icon="credits" onClose={() => nav.show(null)}>
        <div className="sc-stack">
          <h3 className="sc-heading">Fund once. Chat with every model.</h3>
          <p>
            One deposit pays for all your chats and providers. After this, messages need no wallet
            approval. Withdraw what you don’t use at any time.
          </p>
        </div>
        <VaultAmount value={deposit} onChange={setDeposit} />
        <KeyNotice vault={vault} />
        {chat.storage.unavailable && (
          <Notice warning>
            Browser storage is off, so keep this tab open until you withdraw.
          </Notice>
        )}
        {checkFirst && <OverrideCheck chat={chat} checked={trusted} onChange={setTrusted} />}
        {feedback}
        <button
          type="button"
          className="sc-primary"
          disabled={disabled || first <= 0n || (checkFirst && !trusted)}
          onClick={() =>
            void vault.run("Checking the vault…", async (status) => {
              await vault.openVault(first, status);
              chat.trustOverrides();
            })
          }
        >
          Fund vault with {first > 0n ? amount(first) : "—"} USDC
          <Icon name="send" size={16} />
        </button>
        {lane}
      </Sheet>
    );
  }

  const total = Number(vault.balance) || 1;
  const spent = vault.availableBalance - vault.balance;
  const reserved = vault.leased > spent ? vault.leased - spent : 0n;
  // Once a provider fails to release its lease, stop offering that part.
  const payout = vault.lockedLeases.length ? vault.withdrawableNow : vault.balance;
  return (
    <Sheet title="Starcast Vault" icon="credits" onClose={() => nav.show(null)}>
      <div className="sc-split">
        <strong>Vault #{String(vault.vaultId)}</strong>
        <span className={vault.ready ? "sc-mint sc-small" : "sc-gold sc-small"}>
          {vault.status === "Exiting" ? "Exiting" : vault.canSign ? "Active" : "Signing key lost"}
        </span>
      </div>
      <div className="sc-vault-balance">
        <h3>
          {amount(vault.balance)} <small>USDC</small>
        </h3>
        <div
          className="sc-vault-bar"
          role="img"
          aria-label={`${amount(vault.withdrawableNow)} USDC available, ${amount(reserved)} USDC in active leases`}
        >
          <i style={{ flexGrow: Number(vault.withdrawableNow) / total }} />
          <i className="is-leased" style={{ flexGrow: Number(reserved) / total }} />
        </div>
        <dl>
          <Fact label="Available">
            <span className="sc-mint">{usdc(vault.withdrawableNow)} USDC</span>
          </Fact>
          <Fact label="Active leases">
            <span className="sc-gold">{usdc(reserved)} USDC</span>
          </Fact>
          {spent > 0n && <Fact label="Spent, not yet claimed">{usdc(spent)} USDC</Fact>}
        </dl>
      </div>
      {vault.online === false && vault.status === "Active" && (
        <Notice warning>
          The Coordinator is offline. Current leases keep working. If it doesn’t return, use the
          exit hatch below.
        </Notice>
      )}
      {!vault.canSign && vault.status === "Active" && (
        <Notice warning>
          This browser no longer holds the vault’s signing key, so it can’t chat or withdraw
          instantly. Use the exit hatch to recover the balance.
        </Notice>
      )}
      {!chat.trusted && (
        <OverrideCheck chat={chat} checked={false} onChange={() => chat.trustOverrides()} />
      )}
      {feedback}
      <WithdrawOutcome vault={vault} returned={returned} />
      {vault.status === "Active" && (
        <section className="sc-stack">
          <strong>Top up</strong>
          <div className="sc-choices">
            {[2, 5, 10].map((n) => (
              <button
                key={n}
                type="button"
                aria-label={`Add ${n} USDC`}
                disabled={disabled}
                onClick={() => void topUp(BigInt(n) * 10_000_000n)}
              >
                +{n} USDC
              </button>
            ))}
          </div>
          {vault.canSign && (
            <button
              type="button"
              className="sc-primary"
              disabled={disabled || vault.balance <= 0n}
              onClick={() => void withdraw()}
            >
              <Icon name="returned" size={16} />
              {payout > 0n || !vault.balance
                ? `Withdraw ${amount(payout)} USDC`
                : "Ask providers again"}
            </button>
          )}
          <details className="sc-disclosure">
            <summary>
              Another amount
              <Icon name="down" size={15} />
            </summary>
            <AmountField label="Custom amount in test USDC" value={custom} onChange={setCustom} />
            <div className="sc-row sc-flex">
              <button
                type="button"
                className="sc-button"
                disabled={disabled || other <= 0n}
                onClick={() => void topUp(other)}
              >
                Add
              </button>
              <button
                type="button"
                className="sc-button"
                disabled={disabled || !vault.canSign || other <= 0n || other > vault.balance}
                onClick={() => void withdraw(other)}
              >
                Withdraw
              </button>
            </div>
          </details>
        </section>
      )}
      {vault.activeLeases.length > 0 && (
        <section className="sc-stack">
          <div className="sc-split">
            <strong>Active leases</strong>
            <span className="sc-caption">Spent / Cap</span>
          </div>
          <Leases rows={vault.activeLeases} ledger={vault.ledger} />
        </section>
      )}
      <ExitHatch vault={vault} disabled={disabled} />
      <div className="sc-settings-links">
        <PanelLink icon="ledger" onClick={() => nav.show("activity")}>
          Activity
        </PanelLink>
        <PanelLink icon="network" onClick={() => nav.show("config")}>
          Provider and contracts
        </PanelLink>
      </div>
      {lane}
    </Sheet>
  );
}

function Hash({ label, value }: { label: string; value: string }) {
  return (
    <Fact label={label}>
      <span title={value}>{truncateId(value, 7, 7)}</span>
      <CopyButton label={"Copy " + label.toLowerCase()} value={value} />
    </Fact>
  );
}

export function VaultReceipt({
  chat,
  nav,
  turn,
}: {
  chat: ChatController;
  nav: Navigation;
  turn: ChatTurn;
}) {
  const { receipt, payment } = turn;
  if (!receipt || !payment) return null;
  const { voucher, tier } = payment;
  const relay = tier === "UnverifiedRelay";
  const reply = chat.current.turns.indexOf(turn) + 1;
  const model = turn.modelLabel ?? describeOnChainModel(payment.model).name;
  return (
    <Sheet title="Reply receipt" className="sc-reply" icon="voucher" onClose={() => nav.show(null)}>
      <div className="sc-split sc-caption">
        <span>
          Vault #{String(payment.vaultId)} <span className="sc-sep">/</span> Reply {reply}
        </span>
        <TierBadge tier={tier} />
      </div>
      <div className="sc-ticket">
        <h3>
          {usdc(receipt.turn_amount_stroops)} <small>USDC</small>
        </h3>
        <p>
          {turn.charge?.units
            ? `${turn.tokens} streamed tokens plus a final charge`
            : `${turn.tokens} tokens at ${usdc(payment.price)} USDC each`}
          {receipt.stopped ? " · Stopped" : ""} · <span className="sc-whole">{model}</span>
        </p>
      </div>
      <FinalChargeBill turn={turn} price={payment.price} unit="USDC" meter={usdc} />
      <section className="sc-track">
        <div className="sc-split">
          <strong>{relay ? "Relay commitment" : "Model trace"}</strong>
          <span className="sc-small">
            {relay ? "UNVERIFIED_RELAY" : `${receipt.layer_hashes.length} layers`}
          </span>
        </div>
        {relay ? (
          <p>
            Tier B closed-weight relay. The final voucher commits SHA-256 prompt and response hashes
            only, so this reply can’t be disputed.
          </p>
        ) : (
          <>
            <LayerTrace
              layer={
                receipt.bait_and_switch_tampered ? (receipt.tampered_layer ?? undefined) : undefined
              }
              count={receipt.layer_hashes.length}
            />
            <p>
              The final voucher links the reply to these {receipt.layer_hashes.length} layer hashes.
              It records what the provider returned.
            </p>
          </>
        )}
      </section>
      <section className="sc-verify">
        {voucher ? (
          <div className="sc-stack">
            <div className="sc-split">
              <strong className="sc-row">
                <Icon name="signature" size={17} />
                Final voucher #{voucher.voucherSeq}
              </strong>
              <span className="sc-mint">Acknowledged</span>
            </div>
            <p>
              It covers {usdc(voucher.cumulativeAmount)} USDC in total on lease #
              {String(payment.leaseId)}, across every chat with this provider.
            </p>
            <details className="sc-disclosure" open={nav.panel === "vouchers"}>
              <summary>
                Hashes and signature
                <Icon name="down" size={15} />
              </summary>
              <dl>
                <Fact label="Format">VC1 · 224B</Fact>
                <Hash label="Provider" value={payment.provider} />
                <Hash label="Trace root" value={voucher.traceRootHex} />
                <Hash label="Response hash" value={voucher.responseHashHex} />
                <Hash label="Prompt hash" value={receipt.prompt_hash} />
                <Hash label="Weights root" value={receipt.weights_root} />
                <Hash label="Signature" value={voucher.clientSigHex} />
              </dl>
            </details>
          </div>
        ) : (
          <p>The provider hasn’t acknowledged a final voucher for this reply.</p>
        )}
      </section>
      <PanelLink icon="credits" onClick={() => nav.show("vault")}>
        Starcast Vault
      </PanelLink>
    </Sheet>
  );
}

export function VaultDispute({ chat, nav }: { chat: ChatController; nav: Navigation }) {
  const [streamId] = useState(chat.tampered?.stream_id);
  const turn = chat.current.turns.find((t) => t.streamId === streamId);
  if (!turn?.payment || !turn.receipt) return null;
  const { dispute, payment, receipt } = turn;
  const { voucher } = payment;
  const refund = dispute?.result?.claimedAmount ?? voucher?.cumulativeAmount ?? 0n;
  return (
    <Sheet
      compact
      title={dispute?.result ? "Mismatch proven" : "Dispute this reply?"}
      icon="dispute"
      onClose={() => nav.show(null)}
    >
      <p>
        {dispute?.result
          ? "The judge slashed the provider’s bond and voided its claim. The money is back in your vault."
          : `Challenge layer ${receipt.tampered_layer}, row ${receipt.tampered_row} on Stellar. A provider makes one claim per lease, so proving this mismatch cancels payment for every reply on lease #${payment.leaseId}.`}
      </p>
      <dl>
        <Fact label="Reply cost">{usdc(receipt.turn_amount_stroops)} USDC</Fact>
        <Fact label={dispute?.result ? "Returned to vault" : "Return if proven"}>
          <span className="sc-mint">{usdc(refund)} USDC</span>
        </Fact>
        {dispute && <Fact label="Dispute steps confirmed">{dispute.rounds.length}</Fact>}
      </dl>
      {chat.busy && (
        <p role="status" className="sc-row sc-small">
          <Icon name="loading" className="sc-spin" size={15} />
          {chat.status}
        </p>
      )}
      {chat.current.error && (
        <p role="alert" className="sc-small sc-gold">
          {chat.current.error}
        </p>
      )}
      {!dispute?.result && <p className="sc-small">Stellar network fees and the challenger bond are separate.</p>}
      <div className="sc-actions">
        <DismissButton className={dispute?.result ? "sc-button" : "sc-text-action"}>
          {dispute?.result ? "Done" : "Cancel"}
        </DismissButton>
        {!dispute?.result && (
          <button
            className="sc-primary"
            disabled={chat.busy || !voucher}
            onClick={() => void chat.disputeReply(receipt)}
          >
            {dispute ? "Continue dispute" : "Prove mismatch"}
            <Icon name="send" size={16} />
          </button>
        )}
      </div>
    </Sheet>
  );
}
