import { useState } from "react";
import type { ContractConfig, TxLogEntry } from "../types/soroban";
import { chatMoney, chatTitle, type Conversation } from "../lib/useChats";
import { formatStroopsToXlm } from "../config/contracts";
import { CopyButton, Fact, Sheet, TxLink } from "./Controls";
import { Icon, type IconName } from "./Icon";

const events: Record<string, [string, IconName]> = {
  open_channel: ["Opened the channel", "channel"],
  open_relay_channel: ["Opened a relay channel", "channel"],
  top_up: ["Topped up", "plus"],
  verify_voucher_readonly: ["Checked signature", "validSignature"],
  submit_inference: ["Put the reply on record", "proof"],
  initiate_close: ["Started closing", "channel"],
  initiate_relay_close: ["Started closing", "channel"],
  cooperative_close: ["Closed the channel together", "returned"],
  finalize_honest: ["Finalized the record", "check"],
  open_dispute: ["Opened a dispute", "dispute"],
  worker_commit_mid: ["Provider answered with a hash", "bisection"],
  challenger_select_half: ["Narrowed the search", "bisection"],
  resolve_single_row_fraud: ["Checked the disputed row", "disputedRow"],
  settle_channel: ["Settled the channel", "returned"],
  emergency_refund: ["Claimed emergency refund", "returned"],
  open_vault: ["Funded the vault", "credits"],
  top_up_vault: ["Topped up the vault", "plus"],
  withdraw_instant: ["Withdrew from the vault", "returned"],
  request_exit: ["Asked to close the vault", "refund"],
  finalize_exit: ["Closed the vault", "returned"],
  initiate_opml_lease_claim: ["Provider claimed payment", "channel"],
  settle_lease_claim: ["Settled the provider’s claim", "returned"],
  claim_timeout: ["Claimed a missed deadline", "dispute"],
};

const clock = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function when(at: Date) {
  const today = at.toDateString() === new Date().toDateString();
  return today ? clock.format(at) : `${date.format(at)}, ${clock.format(at)}`;
}

/** Log summaries are short notes such as "5 USDC deposited". The amount, if there is one, comes first. */
function read(summary: string) {
  const text = summary
    .replace(/ · UnverifiedRelay$/, "")
    .replace(/^Voucher #/, "Signature #")
    .replace(/\[L(\d+)\.\.L(\d+)\]/, (_, lo, hi) => (lo === hi ? `layer ${lo}` : `layers ${lo} to ${hi}`));
  const [, amount, note] = /^(\d[\d.]* [A-Z][A-Za-z0-9]{1,11})\b ?(.*)$/.exec(text) ?? [];
  return amount ? { amount, note } : { note: text };
}

function Transaction({ tx }: { tx: TxLogEntry }) {
  const [title, icon] = events[tx.method] ?? [tx.method.replaceAll("_", " "), "ledger"];
  const readOnly = tx.status === "SIMULATED";
  const confirmed = tx.status === "SUCCESS";
  const label = tx.signatureCheck ? `Checked signature #${tx.signatureCheck.voucherSeq}` : title;
  const at = new Date(tx.timestampIso);
  const { amount, note } = read(tx.summary);
  return (
    <li>
      <details>
        <summary>
          <Icon name={tx.signatureCheck?.valid === false ? "attention" : icon} size={18} />
          <span className="sc-event">
            <strong>{label}</strong>
            <span className="sc-event-when">
              {!amount && note && <span>{note}</span>}
              <time dateTime={tx.timestampIso}>{when(at)}</time>
              {!confirmed && (
                <span className={readOnly ? undefined : "sc-gold"}>
                  {readOnly ? "Simulation" : "Reverted"}
                </span>
              )}
            </span>
          </span>
          {amount && (
            <span className="sc-event-amount">
              <strong>{amount}</strong>
              <span>{note}</span>
            </span>
          )}
          <Icon name="down" size={13} />
        </summary>
        <div className="sc-event-more">
          <dl>
            {confirmed && <Fact label="Status">Confirmed</Fact>}
            <Fact label="Time">{at.toLocaleString()}</Fact>
            {tx.jobId != null && <Fact label="Job">#{String(tx.jobId)}</Fact>}
            <Fact label="Contract">
              <code>{tx.contract}</code>
            </Fact>
            <Fact label="Method">
              <code>{tx.method}</code>
            </Fact>
            {tx.ledger != null && <Fact label="Ledger">{tx.ledger.toLocaleString()}</Fact>}
            {tx.feeStroops && (
              <Fact label={readOnly ? "Fee estimate" : "Fee"}>
                {formatStroopsToXlm(tx.feeStroops)} XLM
              </Fact>
            )}
          </dl>
          {tx.txHash && (
            <>
              <code>{tx.txHash}</code>
              <div className="sc-split">
                <CopyButton label="Copy hash" showLabel value={tx.txHash} />
                <TxLink hash={tx.txHash} label="Stellar Expert" />
              </div>
            </>
          )}
        </div>
      </details>
    </li>
  );
}

function ActivityGroup({
  title,
  entries,
  chat,
  config,
}: {
  title: string;
  entries: TxLogEntry[];
  chat?: Conversation;
  config: ContractConfig;
}) {
  const money = chatMoney(chat?.channel, config);
  const result = chat?.settlement?.result;
  const expiredRefund = chat?.expiredRefund?.result;
  const paid = result?.status === "SettledHonest" ? result.claimedAmountStroops : 0n;
  const state = expiredRefund
    ? `Refunded · ${money.meter(expiredRefund.depositStroops)} ${money.unit} returned`
    : result
      ? `Settled · ${money.meter(result.depositStroops - paid)} ${money.unit} returned`
      : chat &&
        `${chat.settlement ? "Closing" : "Open"} · ${money.meter(chat.channel!.deposit)} ${money.unit} deposited`;
  return (
    <section className="sc-activity-group">
      <h3>{chat ? chatTitle(chat) : title}</h3>
      {chat && (
        <p>
          {title} · {state}
        </p>
      )}
      <ol className="sc-activity">
        {entries.map((tx) => (
          <Transaction key={tx.id} tx={tx} />
        ))}
      </ol>
    </section>
  );
}

export function TxLogDrawer({
  entries,
  chats,
  config,
  onClose,
  onClear,
  onRecord,
}: {
  entries: TxLogEntry[];
  chats: Conversation[];
  config: ContractConfig;
  onClose: () => void;
  onClear: () => void;
  onRecord: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const groups = new Map<string, TxLogEntry[]>();
  for (const tx of entries) {
    const title =
      tx.vaultId != null
        ? `Vault #${tx.vaultId}`
        : tx.channelId != null
          ? `Channel #${tx.channelId}`
          : "Other activity";
    const list = groups.get(title) ?? [];
    list.push(tx);
    groups.set(title, list);
  }
  return (
    <Sheet title="Activity" className="sc-log" icon="ledger" onClose={onClose}>
      <div className="sc-split">
        <span className="sc-row sc-small">
          What this tab did on Stellar Testnet
        </span>
        {!!entries.length && !confirm && (
          <button className="sc-text-action" onClick={() => setConfirm(true)}>
            Clear log
          </button>
        )}
      </div>
      {confirm && (
        <div className="sc-stack">
          <p>
            Clear the activity list in this tab? Your channels and Stellar transactions stay
            unchanged.
          </p>
          <div className="sc-split">
            <button className="sc-text-action" onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button
              className="sc-button sc-danger"
              onClick={() => {
                onClear();
                setConfirm(false);
              }}
            >
              Confirm clear
            </button>
          </div>
        </div>
      )}
      {entries.length ? (
        <>
          {[...groups].map(([title, list]) => (
            <ActivityGroup
              key={title}
              title={title}
              entries={list}
              config={config}
              chat={
                list[0].channelId == null
                  ? undefined
                  : chats.find((c) => c.channel?.channelId === list[0].channelId)
              }
            />
          ))}
          <p className="sc-small">Open a transaction to see the ledger, fee and full hash.</p>
        </>
      ) : (
        <div className="sc-stack">
          <Icon name="ledger" size={34} />
          <h3>No activity yet</h3>
          <p>When you fund a vault, settle a chat or check a signature, it shows up here.</p>
        </div>
      )}
      <button className="sc-button" onClick={onRecord}>
        <Icon name="proof" />
        View a recorded dispute <Icon name="send" size={16} />
      </button>
    </Sheet>
  );
}
