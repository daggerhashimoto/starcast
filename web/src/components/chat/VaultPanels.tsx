import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  amount,
  formatHostLabel,
  formatUsdcMeter as usdc,
  hasNonDefaultContracts,
  truncateId,
} from "../../config/contracts";
import { PROOF, priceLabel } from "../../config/labels";
import { parseDeposit, type ChatTurn } from "../../lib/mppChat";
import { FIRST_VAULT_DEPOSIT, type ChatController } from "../../lib/useChats";
import type { LeaseRow, VaultController } from "../../lib/useVault";
import type { ChannelTier, WalletState } from "../../types/soroban";
import { DismissButton, Fact, Notice, PanelLink, Sheet } from "../Controls";
import { Icon } from "../Icon";
import {
  AmountPlate,
  Assurance,
  BigAmount,
  Covers,
  Reservoir,
  Stroke,
  strokes,
  TechnicalDetails,
  tokenCount,
} from "./Money";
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
  return (
    <span
      className={`sc-tier${tier === "OpmlVerified" ? " is-verified" : tier === "Mixed" ? " is-mixed" : ""}`}
      title={PROOF[tier].detail}
    >
      {PROOF[tier].label}
    </span>
  );
}

/** The weakest tier wins: one relay reply makes the whole chat only partly verified. */
export function chatTier(turns: ChatTurn[]): ChannelTier | "Mixed" | undefined {
  const tiers = new Set(turns.flatMap((t) => (t.payment ? [t.payment.tier] : [])));
  return tiers.size > 1 ? "Mixed" : [...tiers][0];
}

/** A full reservoir is the usual first deposit, or everything ever put in when that was less. */
function fullLevel(vault: VaultController) {
  const usual = parseDeposit(FIRST_VAULT_DEPOSIT);
  const mark = vault.totalDeposited < usual ? vault.totalDeposited : usual;
  return vault.availableBalance > mark ? vault.availableBalance : mark;
}

interface VaultPillProps {
  vault: VaultController;
  nav: Navigation;
  /** The relay sells nothing, so there is no reason to ask for a first deposit. */
  freeOnly?: boolean;
}

export function VaultPill({ vault, nav, freeOnly }: VaultPillProps) {
  if (!vault.enabled || !vault.loaded) return null;
  const closed = !vault.status || vault.status === "Closed";
  if (closed && freeOnly && !vault.busy) return null;
  const warning = !closed && !vault.ready;
  const balance = `${shortUsdc(vault.balance)} USDC`;
  const [level] = strokes([vault.balance], fullLevel(vault), 4);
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
      {vault.busy || closed ? (
        <Icon
          name={vault.busy ? "loading" : "credits"}
          className={vault.busy ? "sc-spin" : ""}
          size={16}
        />
      ) : (
        <span className="sc-vault-level" aria-hidden="true">
          {[0, 1, 2, 3].map((i) => (
            <i key={i} className="sc-stroke" data-level={i < level ? "free" : undefined} />
          ))}
        </span>
      )}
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

/** Required whenever a link or custom settings decide where the deposit, or a free message, goes. */
export function OverrideCheck({
  chat,
  checked,
  onChange,
  before = "depositing",
}: {
  chat: ChatController;
  checked: boolean;
  onChange: (checked: boolean) => void;
  before?: "depositing" | "sending" | "signing";
}) {
  const { config } = chat;
  const custom = hasNonDefaultContracts(config);
  return (
    <div className="sc-override">
      <Notice warning>
        <p>
          <strong>Custom endpoint or contract override active.</strong> Verify before {before}: host{" "}
          <code>{formatHostLabel(chat.activeWorkerUrl)}</code>
          {chat.fromVault && config.mppVaultId && (
            <>
              {" "}
              · vault <code>{truncateId(config.mppVaultId)}</code> · vault service{" "}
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
    </div>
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

export function VaultAmount({
  title,
  value,
  onChange,
  children,
}: {
  title: string;
  value: string;
  onChange: (v: string) => void;
  children?: ReactNode;
}) {
  return (
    <AmountPlate
      title={title}
      value={value}
      choices={[2, 5, 10]}
      chosen={parseDeposit(value)}
      onChange={onChange}
      field={
        <input
          type="number"
          step="any"
          min="0"
          inputMode="decimal"
          aria-label="Vault deposit in test USDC"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      }
    >
      {children}
    </AmountPlate>
  );
}

/** A Freighter voucher key lives in memory only, so say what a reload costs before funding. */
export function KeyNotice({ vault }: { vault: VaultController }) {
  if (!vault.keyInMemory) return null;
  return (
    <Notice warning>
      Freighter users: this tab keeps the vault’s signing key in memory only. After a reload you
      can’t chat from this vault, and only an emergency withdrawal returns its balance. Withdraw before you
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
            <strong>
              {l.spent === undefined ? "Other browser" : usdc(l.spent)} / {usdc(l.cap)} USDC
            </strong>
            <TierBadge tier={l.tier} />
          </div>
          <div className="sc-split">
            <code title={l.provider}>{truncateId(l.provider)}</code>
            <span title={`Ledger ${l.expiryLedger.toLocaleString("en-US")}`}>
              {l.expiryLedger > ledger
                ? `Expires in ${waitFor(l.expiryLedger - ledger)}`
                : "Expired · the provider can still claim"}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

function ExitHatch({ chat, disabled }: { chat: ChatController; disabled: boolean }) {
  const { vault } = chat;
  const exiting = vault.status === "Exiting";
  const wait = vault.exitUnlockLedger - vault.ledger;
  const stuck = vault.online === false || !vault.canSign;
  async function exit() {
    if (chat.waiting) await chat.stopWaiting();
    if (exiting) await vault.run("Closing your vault on Stellar…", vault.finalizeVaultExit);
    else await vault.run("Starting the exit countdown…", vault.requestVaultExit);
  }
  return (
    <details className="sc-disclosure sc-hatch" open={exiting || stuck}>
      <summary>
        <span className="sc-row">
          <Icon name="refund" size={17} />
          <span>Emergency withdrawal</span>
        </span>
        <Icon name="down" size={15} />
      </summary>
      <p className="sc-small">
        {exiting
          ? "Providers can still claim what you signed for. After that, one transaction returns everything else."
          : "Recover your balance with your wallet alone, even if Starcast is gone. This closes the vault after a waiting period, when providers can still claim what you signed for."}
      </p>
      {exiting && (
        <dl>
          <Fact label="Unlocks">
            {wait > 0 ? `in ${waitFor(wait)}` : "Now"}{" "}
            <small>· ledger {vault.exitUnlockLedger.toLocaleString("en-US")}</small>
          </Fact>
          {vault.pendingClaims > 0 && <Fact label="Pending claims">{vault.pendingClaims}</Fact>}
        </dl>
      )}
      {exiting ? (
        <button
          type="button"
          className="sc-primary"
          disabled={disabled || wait > 0}
          onClick={() => void exit()}
        >
          <Icon name="returned" size={16} />
          Finalize exit
        </button>
      ) : (
        <button
          type="button"
          className="sc-button"
          disabled={disabled}
          onClick={() => void exit()}
        >
          <Icon name="refund" size={16} />
          Request exit
        </button>
      )}
    </details>
  );
}

/** What providers still hold after a withdrawal, and until when. */
function StillHeld({ vault }: { vault: VaultController }) {
  const held = vault.lockedLeases;
  if (!held.length) return null;
  const locked = held.reduce((sum, l) => sum + l.locked - (l.finalAmount ?? 0n), 0n);
  const last = Math.max(0, ...held.map((l) => l.unlockLedger));
  return (
    <div role="status">
      <Notice warning>
        {amount(locked)} USDC is still held for {held.length}{" "}
        {held.length === 1 ? "provider" : "providers"} that may claim it. Withdraw the rest in{" "}
        {waitFor(last - vault.ledger)}.
      </Notice>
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
  const [added, setAdded] = useState<bigint>();
  const [trusted, setTrusted] = useState(false);
  const closed = !vault.status || vault.status === "Closed";
  const busy = chat.busy || wallet.busy;
  // The scale only grows while the panel is open, so a withdrawal is seen to leave.
  const full = useRef(0n);
  const mark = fullLevel(vault);
  if (closed || mark > full.current) full.current = closed ? 0n : mark;
  // A vault funded from this panel fills up from empty.
  const from = useRef(closed ? 0n : undefined).current;
  // Settings from a link decide which contract and network an approval reaches.
  const untrusted = !closed && !chat.trusted;
  const disabled = busy || untrusted;
  useEffect(() => {
    if (!closed && !chat.busy) void vault.refresh().catch(() => undefined);
  }, []);
  const checkFirst =
    chat.urlOverrides.hasUntrustedOverride || hasNonDefaultContracts(chat.config);
  const other = parseDeposit(custom);
  const { price } = chat;
  const topUp = async (extra: bigint) => {
    setReturned(undefined);
    setAdded(undefined);
    const done = await vault.run(`Adding ${amount(extra)} USDC to your vault…`, async () => {
      await vault.topUpVault(extra);
      return true;
    });
    if (done) {
      setAdded(extra);
      setCustom("");
    }
  };
  const withdraw = async (value?: bigint) => {
    setReturned(undefined);
    setAdded(undefined);
    const done = await vault.run("Asking your providers to release what they hold…", () =>
      vault.withdrawVault(value),
    );
    if (done !== undefined) {
      setReturned(done);
      setCustom("");
    }
  };
  const getTestUsdc = (
    <button className="sc-button" disabled={busy} onClick={() => void vault.getTestUsdc()}>
      Get test USDC
    </button>
  );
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
      {vault.fundsNeeded !== undefined && getTestUsdc}
    </>
  );
  const service = (
    <>
      <Fact label="Vault contract">
        <code title={vault.contractId}>{truncateId(vault.contractId ?? "")}</code>
      </Fact>
      <Fact label="Vault service">
        <code>{formatHostLabel(vault.coordinatorUrl ?? "")}</code>
      </Fact>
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
        <p>Add a vault contract and its vault service in Settings to pay for every chat from one balance.</p>
        <PanelLink icon="network" onClick={() => nav.show("config")}>
          Provider and contracts
        </PanelLink>
      </Sheet>
    );

  if (closed) {
    const first = parseDeposit(deposit);
    return (
      <Sheet title="Starcast Vault" icon="credits" onClose={() => nav.show(null)}>
        <VaultAmount
          title="Fund once. Chat with every model."
          value={deposit}
          onChange={setDeposit}
        >
          {price > 0n && first >= price && (
            <Covers tokens={first / price} price={priceLabel(price, chat.money)} />
          )}
        </VaultAmount>
        <Assurance detail="One deposit pays for all your chats and providers. After this, messages need no wallet approval.">
          Withdraw what you don’t use at any time.
        </Assurance>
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
        <TechnicalDetails open={checkFirst}>{service}</TechnicalDetails>
        {lane}
      </Sheet>
    );
  }

  const spent = vault.availableBalance - vault.balance;
  const reserved = vault.leased > spent ? vault.leased - spent : 0n;
  // Once a provider fails to release its lease, stop offering that part.
  const payout = vault.lockedLeases.length ? vault.withdrawableNow : vault.balance;
  // Fewer than ten of the longest replies left with this model.
  const low =
    vault.balance <= 0n || vault.balance < price * BigInt(chat.current.settings.maxTokens) * 10n;
  // No provider's answer holds this up.
  const hatch = (
    <ExitHatch
      chat={chat}
      disabled={wallet.busy || (chat.busy && !chat.waiting) || untrusted}
    />
  );
  // The only way left to get the balance back, so it comes right after the balance.
  const leaving = vault.status === "Exiting" || !vault.canSign;
  const line = vault.busy ? (
    <p role="status" className="sc-row">
      <Icon name="loading" className="sc-spin" size={16} />
      {vault.busy}
    </p>
  ) : vault.error ? (
    <p role="alert" className="sc-gold">
      {vault.error}
    </p>
  ) : added !== undefined ? (
    <p role="status" className="sc-row sc-success">
      <Icon name="check" size={16} />
      {amount(added)} USDC added to your vault
    </p>
  ) : returned ? (
    <p role="status" className="sc-row sc-success">
      <Icon name="returned" size={17} />
      {amount(returned)} USDC returned to your wallet
    </p>
  ) : returned !== undefined ? (
    <p role="status">Nothing can be withdrawn yet.</p>
  ) : vault.status === "Exiting" ? (
    <p className="sc-gold">Exiting</p>
  ) : !vault.canSign ? (
    <p className="sc-gold">Signing key lost</p>
  ) : low ? (
    <p>{vault.balance > 0n ? "Running low." : "Your vault is empty."} Add funds to keep chatting.</p>
  ) : (
    <p>
      {price > 0n
        ? `Up to ${tokenCount(vault.balance / price)} tokens with this model`
        : "Pays for every chat, with any model"}
    </p>
  );
  return (
    <Sheet title="Starcast Vault" icon="credits" onClose={() => nav.show(null)}>
      <section className="sc-purse">
        <BigAmount value={vault.balance} from={from} note={line} />
        <Reservoir
          free={vault.withdrawableNow}
          held={reserved}
          spent={spent}
          full={full.current}
          from={from}
          role="img"
          aria-label={`${amount(vault.withdrawableNow)} USDC available, ${amount(reserved)} USDC reserved for providers`}
        />
        <dl className="sc-key">
          <Fact label="Available">
            <Stroke kind="free" />
            {usdc(vault.withdrawableNow)} USDC
          </Fact>
          <Fact label="Reserved for providers">
            <Stroke kind="held" />
            {usdc(reserved)} USDC
          </Fact>
          {spent > 0n && (
            <Fact label="Spent, not yet claimed">
              <Stroke kind="spent" />
              {usdc(spent)} USDC
            </Fact>
          )}
        </dl>
      </section>
      {vault.online === false && vault.status === "Active" && (
        <Notice warning>
          The vault service is offline. You can keep chatting with your current providers. If it
          doesn’t return, use the emergency withdrawal below.
        </Notice>
      )}
      {!vault.canSign && vault.status === "Active" && (
        <Notice warning>
          This browser no longer holds the vault’s signing key, so it can’t chat or withdraw
          instantly. Use the emergency withdrawal to recover the balance.
        </Notice>
      )}
      {!chat.trusted && (
        <OverrideCheck chat={chat} checked={false} onChange={() => chat.trustOverrides()} />
      )}
      {vault.fundsNeeded !== undefined && getTestUsdc}
      <StillHeld vault={vault} />
      {leaving && hatch}
      {vault.status === "Active" && (
        <section className="sc-moves">
          <div className={`sc-move${low ? " is-wanted" : ""}`} role="group" aria-label="Add funds">
            <strong>
              Add funds <small>USDC</small>
            </strong>
            <div>
              {[2, 5, 10].map((n) => (
                <button
                  key={n}
                  type="button"
                  aria-label={`Add ${n} USDC`}
                  disabled={disabled}
                  onClick={() => void topUp(BigInt(n) * 10_000_000n)}
                >
                  +{n}
                </button>
              ))}
            </div>
          </div>
          {vault.canSign && (
            <button
              type="button"
              className="sc-move"
              disabled={disabled || vault.balance <= 0n}
              onClick={() => void withdraw()}
            >
              {payout > 0n || !vault.balance ? (
                <>
                  <strong>
                    Withdraw
                    <Icon name="returned" size={17} />
                  </strong>{" "}
                  <span>{amount(payout)} USDC</span>
                </>
              ) : (
                <strong>
                  Ask providers again
                  <Icon name="again" size={16} />
                </strong>
              )}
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
        <section className="sc-reserved">
          <div className="sc-split">
            <h3>Reserved for providers</h3>
            <span className="sc-caption">Spent / Limit</span>
          </div>
          <p>
            While you chat, a provider’s share is set aside, and whatever it doesn’t earn comes back.
          </p>
          <Leases rows={vault.activeLeases} ledger={vault.ledger} />
        </section>
      )}
      <div className="sc-settings-links">
        {!leaving && hatch}
        <PanelLink icon="ledger" onClick={() => nav.show("activity")}>
          Activity
        </PanelLink>
        <PanelLink icon="network" onClick={() => nav.show("config")}>
          Provider and contracts
        </PanelLink>
      </div>
      <TechnicalDetails>
        <Fact label="Vault">#{String(vault.vaultId)}</Fact>
        <Fact label="Status">
          {vault.status === "Exiting" ? "Exiting" : vault.canSign ? "Active" : "Signing key lost"}
        </Fact>
        {service}
      </TechnicalDetails>
      {lane}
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
  const won = !!dispute?.result;
  return (
    <Sheet
      compact
      title={won ? "Mismatch proven" : "Dispute this reply?"}
      icon="dispute"
      onClose={() => nav.show(null)}
    >
      <BigAmount
        value={refund}
        note={
          <p className="sc-said">
            {won ? "Returned to your vault" : "Back in your vault if the mismatch is proven"}
          </p>
        }
      />
      <p>
        {won
          ? "A contract on Stellar took the provider’s bond and cancelled its claim. The money is back in your vault."
          : "The provider’s calculation for this reply has a mismatch at one step. A contract on Stellar checks that step. If the mismatch is proven, payment is cancelled for every reply this provider hasn’t been paid for yet."}
      </p>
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
      {!won && <p className="sc-fees">Stellar network fees and the challenger bond are separate.</p>}
      <TechnicalDetails>
        <Fact label="Reply cost">{usdc(receipt.turn_amount_stroops)} USDC</Fact>
        <Fact label="Mismatch">
          Layer {receipt.tampered_layer}, row {receipt.tampered_row}
        </Fact>
        {dispute && <Fact label="Dispute steps confirmed">{dispute.rounds.length}</Fact>}
      </TechnicalDetails>
      <div className="sc-actions">
        <DismissButton className={won ? "sc-button" : "sc-text-action"}>
          {won ? "Done" : "Cancel"}
        </DismissButton>
        {!won && (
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
