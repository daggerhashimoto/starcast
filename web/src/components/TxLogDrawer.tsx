import { useState } from "react";
import type { ContractConfig, TxLogEntry } from "../types/soroban";
import { chatMoney, type Conversation } from "../lib/useChats";
import { formatStroopsToXlm } from "../config/contracts";
import { CopyButton, Fact, Sheet, TxLink } from "./Controls";
import { Icon, type IconName } from "./Icon";

const events: Record<string, [string, IconName]> = {
  open_channel: ["Opened the channel", "channel"],
  open_relay_channel: ["Opened a relay channel", "channel"],
  top_up: ["Topped up", "plus"],
  verify_voucher_readonly: ["Checked signature", "validSignature"],
  submit_inference: ["Submitted inference", "proof"],
  initiate_close: ["Started closing", "channel"],
  initiate_relay_close: ["Started closing", "channel"],
  cooperative_close: ["Closed the channel together", "returned"],
  finalize_honest: ["Finalized result", "check"],
  open_dispute: ["Opened a dispute", "dispute"],
  worker_commit_mid: ["Submitted midpoint", "bisection"],
  challenger_select_half: ["Narrowed the range", "bisection"],
  resolve_single_row_fraud: ["Checked disputed row", "disputedRow"],
  settle_channel: ["Settled the channel", "returned"],
  emergency_refund: ["Claimed emergency refund", "returned"],
  open_vault: ["Funded the vault", "credits"],
  top_up_vault: ["Topped up the vault", "plus"],
  withdraw_instant: ["Withdrew from the vault", "returned"],
  request_exit: ["Requested exit", "refund"],
  finalize_exit: ["Closed the vault", "returned"],
  initiate_opml_lease_claim: ["Provider claimed payment", "channel"],
  settle_lease_claim: ["Settled the provider’s claim", "returned"],
  claim_timeout: ["Claimed a missed deadline", "dispute"],
};

function Transaction({ tx }: { tx: TxLogEntry }) {
  const [title, icon] = events[tx.method] ?? [tx.method.replaceAll("_", " "), "ledger"];
  const readOnly = tx.status === "SIMULATED";
  const confirmed = tx.status === "SUCCESS";
  const label = tx.signatureCheck ? `Checked voucher #${tx.signatureCheck.voucherSeq}` : title;
  return (
    <li>
      <details>
        <summary>
          <Icon name={tx.signatureCheck?.valid === false ? "attention" : icon} size={18} />
          <span>
            <strong>{label}</strong>
            <small>{tx.summary}</small>
          </span>
          <span className={confirmed ? "sc-mint" : readOnly ? "sc-muted" : "sc-gold"}>
            {confirmed ? "Confirmed" : readOnly ? "Simulation" : "Reverted"}
            <Icon name="down" size={13} />
          </span>
        </summary>
        <dl>
          <Fact label="Time">
            <time dateTime={tx.timestampIso}>{new Date(tx.timestampIso).toLocaleString()}</time>
          </Fact>
          {tx.jobId != null && <Fact label="Job">#{String(tx.jobId)}</Fact>}
          <Fact label="Contract">{tx.contract}</Fact>
          <Fact label="Method">{tx.method}</Fact>
          {tx.ledger != null && <Fact label="Ledger">{tx.ledger.toLocaleString()}</Fact>}
          {tx.feeStroops && (
            <Fact label={readOnly ? "Fee estimate" : "Fee"}>
              {formatStroopsToXlm(tx.feeStroops)} XLM
            </Fact>
          )}
        </dl>
        {tx.txHash && (
          <div className="sc-stack">
            <code>{tx.txHash}</code>
            <div className="sc-split">
              <CopyButton label="Copy hash" showLabel value={tx.txHash} />
              <TxLink hash={tx.txHash} label="Stellar Expert" />
            </div>
          </div>
        )}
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
  return (
    <section className="sc-activity-group">
      <h3>{title}</h3>
      {expiredRefund ? (
        <p>Refunded · {money.meter(expiredRefund.depositStroops)} {money.unit} returned</p>
      ) : result ? (
        <p>Settled · {money.meter(result.depositStroops - paid)} {money.unit} returned</p>
      ) : (
        chat && (
          <p>
            {chat.settlement ? "Closing" : "Open"} · {money.meter(chat.channel!.deposit)} {money.unit} deposited
          </p>
        )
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
    <Sheet title="Activity" icon="ledger" onClose={onClose}>
      <div className="sc-split">
        <span className="sc-row sc-small">
          <Icon name="chats" size={16} />
          This tab · Testnet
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
          <p>Opening a channel, checking a voucher or settling a chat will add a record here.</p>
        </div>
      )}
      <button className="sc-button" onClick={onRecord}>
        <Icon name="proof" />
        View a recorded dispute <Icon name="send" size={16} />
      </button>
    </Sheet>
  );
}
