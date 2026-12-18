import { useState } from "react";
import { ReplyReceipt, Vouchers } from "./ReceiptPanels";
import { DepositSheet } from "./FirstMessage";
import { providerRate } from "../../lib/mpp";
import { replyCap } from "../../lib/mppChat";
import {
  formatStroopsToXlm as xlm,
  stellarExpertAccountUrl,
  truncateId,
} from "../../config/contracts";
import type { ChatController } from "../../lib/useChats";
import type { MppProbeState, OpmlProbeState, WalletState } from "../../types/soroban";
import { CopyButton, DismissButton, Fact, Notice, PanelLink, Sheet, TxLink } from "../Controls";
import { Icon } from "../Icon";
import { amount, ChatError } from "./Composer";
import { ChatList } from "./ChatList";
import { Commands } from "./Commands";
import { ModelOptic } from "./ModelOptic";
import type { Navigation, Panel } from "./navigation";

interface Props {
  chat: ChatController;
  nav: Navigation;
  panel: Panel;
  wallet: WalletState;
  mppProbe: MppProbeState;
  opmlProbe: OpmlProbeState;
  reprobe: () => void;
}

function Channel({ chat, nav, wallet }: Props) {
  const { channel, settlement, vouchers, turns } = chat.current;
  if (!channel) return null;
  return (
    <>
      <div className="sc-split">
        <strong>Channel #{String(channel.channelId)}</strong>
        <TxLink hash={channel.opening.txHash} />
      </div>
      <div className="sc-ticket">
        <h3>
          {xlm(chat.remaining)} <small>XLM {chat.closed ? "unspent" : "left"}</small>
        </h3>
        <progress
          max={Number(chat.deposit)}
          value={Number(chat.spent)}
          aria-label="Deposit spent"
        />
      </div>
      <dl>
        <Fact label="Total deposit">{xlm(chat.deposit)} XLM</Fact>
        <Fact label="Metered cost">{xlm(chat.spent)} XLM</Fact>
        <Fact label="Conversation">
          {turns.length} replies · {chat.total} tokens
        </Fact>
        <Fact label="Vouchers signed">{vouchers.length}</Fact>
        <Fact label="Price per token">{xlm(chat.price)} XLM</Fact>
        {!chat.closed && (
          <Fact label="Available tokens">
            {(chat.remaining / chat.price).toLocaleString("en-US")}
          </Fact>
        )}
      </dl>
      {chat.open && (
        <>
          <div className="sc-split">
            <button
              className="sc-button"
              disabled={chat.busy || wallet.busy}
              onClick={() => nav.show("topup")}
            >
              <Icon name={chat.current.syncPending ? "refresh" : "plus"} size={15} />
              {chat.current.syncPending ? "Sync balance" : "Top up"}
            </button>
            <button
              className="sc-primary"
              disabled={chat.busy || wallet.busy || !chat.lastTurn?.receipt}
              onClick={() => nav.show("settle")}
            >
              {chat.tampered ? "Dispute" : "Review settlement"} <Icon name="send" size={16} />
            </button>
          </div>
          {!chat.lastTurn?.receipt && (
            <p className="sc-small">Finish a reply to get a valid receipt before settling.</p>
          )}
          <ChatError chat={chat} nav={nav} />
          <Notice>
            Keep this tab open until settlement. Closing the tab clears the vouchers needed to close
            this channel.
          </Notice>
        </>
      )}
      {settlement && (
        <button className="sc-primary" onClick={() => nav.go("settlement")}>
          {chat.closed ? "View receipt" : "View settlement"}
        </button>
      )}
      <div className="sc-settings-links">
        <PanelLink icon="voucher" onClick={() => nav.show("vouchers")}>
          Signed vouchers
        </PanelLink>
        <PanelLink icon="model" onClick={() => nav.show("model")}>
          Model and provider
        </PanelLink>
        <PanelLink icon="network" onClick={() => nav.show("config")}>
          Check connections
        </PanelLink>
      </div>
      <p className="sc-small">
        Stellar transactions to open, top up or close a channel can incur network fees.
      </p>
    </>
  );
}

function Model({ chat, nav, opmlProbe, mppProbe, reprobe, wallet }: Props) {
  const model = chat.current.channel?.model ?? opmlProbe.judgeConfig;
  const info = chat.info;
  const root = model?.modelWeightsRootHex ?? chat.config.deepseekWeightsRoot;
  const buyer = chat.current.channel?.buyer.address ?? wallet.address;
  const loading = mppProbe.infoLoading;
  const pinned = !!chat.current.channel && !info && !!mppProbe.mppInfo;
  const available = providerRate(info) > 0n;
  const status = pinned
    ? "Original provider"
    : loading
      ? "Checking…"
      : !available
        ? "Unavailable"
        : info?.mock_mode
          ? "Preview"
          : "Ready";
  const command = `node cli/dist/index.js stream \\
  --provider "\${SC_PROVIDER:?}" \\
  --budget ${amount(chat.deposit)} --max-tokens ${chat.current.settings.maxTokens} \\
  --prompt "\${SC_PROMPT:?}"`;
  return (
    <>
      <ModelOptic />
      <div className="sc-split">
        <h3>Qwen3 30B-A3B</h3>
        <span className="sc-kicker" title={info?.mock_mode ? "Simulated provider" : undefined}>
          {status}
        </span>
      </div>
      <p className="sc-mono">{info?.model_id ?? "Qwen/Qwen3-30B-A3B-Instruct-2507"}</p>
      <details className="sc-disclosure sc-cli">
        <summary>
          Use in code
          <Icon name="down" size={16} />
        </summary>
        <p>
          After building the CLI, run this from the repository root. It opens a separate Testnet
          channel.
        </p>
        <code>{command}</code>
        <p className="sc-small">
          Set SC_PROVIDER and SC_PROMPT locally. The example leaves your conversation out.
        </p>
        <CopyButton value={command} showLabel label="Copy command" />
      </details>
      <dl>
        <Fact label="Price per token">{chat.rateLabel}</Fact>
        <Fact label="Model slot">{chat.config.opmlModelSlot}</Fact>
        <Fact label="Layers">{model?.numLayers ?? 48}</Fact>
        <Fact label="Hidden size">{model?.dModel ?? 2048}</Fact>
        <Fact label="GPU">{info?.gpu_name || "Unavailable"}</Fact>
        <Fact label={model ? "On-chain root" : "Expected root"}>
          <span title={root}>{truncateId(root)}</span>
          <CopyButton value={root} label="Copy weights root" />
        </Fact>
        <Fact label="HTTP 402 challenge">
          {chat.current.channel ? "Accepted" : "On first send"}
        </Fact>
        <Fact label="Demo provider">
          <a
            href={stellarExpertAccountUrl(chat.provider.address)}
            className="sc-link"
            target="_blank"
            rel="noreferrer"
          >
            {truncateId(chat.provider.address)}
            <Icon name="launch" size={14} />
          </a>
        </Fact>
        <Fact label="Buyer">{buyer ? truncateId(buyer) : "Connect wallet"}</Fact>
      </dl>
      <div className="sc-field">
        <span>Provider URL</span>
        <span className="sc-mono">{chat.config.opmlWorkerUrl}</span>
      </div>
      {!pinned && !loading && !available && (
        <Notice warning>
          {info?.ready
            ? "The provider didn’t quote a valid token rate."
            : "The model is unavailable."}{" "}
          Check the provider URL in Settings or try again.
        </Notice>
      )}
      <div className="sc-row">
        {!pinned && (
          <button className="sc-button" disabled={loading} onClick={reprobe}>
            <Icon name="refresh" size={16} className={loading ? "sc-spin" : ""} />
            Check again
          </button>
        )}
        <button className="sc-button" onClick={() => nav.show("config")}>
          <Icon name="tune" size={16} />
          Settings
        </button>
      </div>
      <p className="sc-small">
        Each receipt commits 48 layer hashes. The GPU hook audits up to the last 256 context tokens.
      </p>
    </>
  );
}

function Settings({ chat, nav, panel }: Props) {
  const { settings } = chat.current;
  const [limit, setLimit] = useState(String(settings.maxTokens));
  const [cadence, setCadence] = useState(settings.cadence);
  const [fraud, setFraud] = useState(settings.fraud);
  const [layer, setLayer] = useState(String(settings.layer));
  const [row, setRow] = useState(String(settings.row));
  const valid = (v: string, low: number, max: number) =>
    /^\d+$/.test(v) && Number(v) >= low && Number(v) <= max;
  const validLimit = valid(limit, 1, 2048);
  const test = panel === "dispute";
  const invalidTest = fraud && (!valid(layer, 0, 47) || !valid(row, 0, 2047));
  const invalid = invalidTest || !validLimit;
  const close = () => nav.show(null);
  const editable = !chat.busy && !chat.current.settlement;
  function apply() {
    if (invalid || !editable) return;
    chat.change({
      maxTokens: Number(limit),
      cadence,
      fraud,
      ...(fraud ? { layer: Number(layer), row: Number(row) } : {}),
    });
  }
  return (
    <Sheet
      key={panel}
      title={test ? "Dispute test" : "Chat settings"}
      icon={test ? "dispute" : "tune"}
      onClose={close}
    >
      {test ? (
        <>
          <button className="sc-text-action" onClick={() => nav.show("settings")}>
            <Icon name="send" size={14} className="sc-back" />
            Chat settings
          </button>
          {!validLimit && (
            <p role="alert" className="sc-gold">
              Set a valid reply limit in Chat settings before applying.
            </p>
          )}
          <p>
            Ask the provider for a deliberately altered trace on the next reply. Use that receipt to
            challenge the result on Stellar Testnet.
          </p>
          <div className="sc-choices">
            <button aria-pressed={!fraud} disabled={!editable} onClick={() => setFraud(false)}>
              Normal
            </button>
            <button aria-pressed={fraud} disabled={!editable} onClick={() => setFraud(true)}>
              Mismatch next turn
            </button>
          </div>
          {fraud && (
            <>
              <div className="sc-row sc-flex">
                <label className="sc-field">
                  Layer (0–47)
                  <input
                    type="number"
                    min={0}
                    max={47}
                    disabled={!editable}
                    value={layer}
                    onChange={(e) => setLayer(e.target.value)}
                  />
                </label>
                <label className="sc-field">
                  Row (0–2047)
                  <input
                    type="number"
                    min={0}
                    max={2047}
                    disabled={!editable}
                    value={row}
                    onChange={(e) => setRow(e.target.value)}
                  />
                </label>
              </div>
              {invalidTest ? (
                <p role="alert" className="sc-gold">
                  Use whole numbers in the ranges above.
                </p>
              ) : (
                <Notice warning>
                  Test mismatch on the next reply only. A successful dispute will close the entire
                  channel.
                </Notice>
              )}
            </>
          )}
        </>
      ) : (
        <>
          <div className="sc-stack">
            <label className="sc-field">
              Reply limit
              <span className="sc-control">
                <input
                  aria-label="Reply limit"
                  type="number"
                  min={1}
                  max={2048}
                  value={limit}
                  aria-invalid={!validLimit}
                  onChange={(e) => setLimit(e.target.value)}
                  disabled={!editable}
                />
                <span>tokens</span>
              </span>
            </label>
            <p className={validLimit ? "sc-small" : "sc-small sc-gold"} aria-live="polite">
              {validLimit &&
                (chat.price
                  ? `Up to ${xlm(replyCap(Number(limit), chat.price, chat.remaining))} XLM per reply at this rate. `
                  : "Cost available when the provider connects. ")}
              Choose 1 to 2,048 tokens.
            </p>
          </div>
          <div className="sc-stack">
            <strong>Sign a voucher every</strong>
            <div className="sc-choices">
              {[8, 16, 32].map((n) => (
                <button
                  key={n}
                  disabled={!editable}
                  aria-pressed={cadence === n}
                  onClick={() => setCadence(n)}
                >
                  {n} tokens
                </button>
              ))}
            </div>
            <p className="sc-small">
              Each signature records the running total. Signing more often leaves fewer tokens
              between updates.
            </p>
          </div>
          <div className="sc-settings-links">
            <PanelLink icon="model" detail="Qwen3" onClick={() => nav.show("model")}>
              Model and provider
            </PanelLink>
            <PanelLink icon="guard" onClick={() => nav.show("privacy")}>
              Privacy and data
            </PanelLink>
            <PanelLink icon="network" onClick={() => nav.show("config")}>
              Network and contracts
            </PanelLink>
            <PanelLink
              icon="dispute"
              detail={invalidTest ? "Check values" : fraud ? "On" : "Off"}
              onClick={() => nav.show("dispute")}
            >
              Dispute test
            </PanelLink>
          </div>
          {invalidTest && (
            <p role="alert" className="sc-gold">
              Check the layer and row in Dispute test before applying.
            </p>
          )}
        </>
      )}
      <div className="sc-actions">
        <DismissButton className="sc-text-action">Cancel</DismissButton>
        <DismissButton className="sc-primary" disabled={!editable || invalid} onClick={apply}>
          Apply settings
          <Icon name="check" size={16} />
        </DismissButton>
      </div>
    </Sheet>
  );
}

function TopUp({ chat, nav, wallet }: Props) {
  const { channel, syncPending, transactions } = chat.current;
  const close = () => nav.show(null);
  const topUpTx = transactions
    .slice()
    .reverse()
    .find((t) => t.method === "top_up");
  if (!channel) return null;
  const next = chat.deposit + 20000000n;
  const tooLarge = !syncPending && next > BigInt(Number.MAX_SAFE_INTEGER);
  return (
    <Sheet
      compact
      title={syncPending ? "2 XLM added on Stellar" : "Add 2 test XLM"}
      onClose={close}
    >
      {syncPending ? (
        <>
          <p>
            The provider hasn’t confirmed the new balance. Check again using the existing top-up.
          </p>
          <dl>
            <Fact label="New deposit">{xlm(chat.deposit)} XLM</Fact>
            <Fact label="Channel balance">{xlm(chat.remaining)} XLM</Fact>
            <Fact label="Provider sync">
              <span className="sc-gold">Pending</span>
            </Fact>
          </dl>
        </>
      ) : (
        <>
          <p>
            Increase the deposit in channel #{String(channel.channelId)} from {amount(chat.deposit)}{" "}
            to {amount(next)} XLM. The token rate stays the same.
          </p>
          <dl>
            <Fact label="Available after top-up">{xlm(chat.remaining + 20000000n)} XLM</Fact>
            <Fact label="Price per token">{xlm(chat.price)} XLM</Fact>
          </dl>
          <p className="sc-small">Stellar network fees are separate.</p>
        </>
      )}
      {tooLarge && (
        <p className="sc-gold">This top-up would exceed the maximum supported deposit.</p>
      )}
      {chat.busy && <p role="status">{chat.status}</p>}
      {chat.current.error && (
        <p role="alert" className="sc-small sc-gold">
          {chat.current.error}
        </p>
      )}
      <div className="sc-actions">
        {syncPending && topUpTx?.txHash ? (
          <TxLink hash={topUpTx.txHash} label="View transaction" />
        ) : (
          <DismissButton className="sc-text-action">Cancel</DismissButton>
        )}
        <button
          className="sc-primary"
          disabled={!chat.open || chat.busy || wallet.busy || tooLarge}
          onClick={async (e) => {
            const button = e.currentTarget;
            const ok = await (syncPending ? chat.syncBalance() : chat.topUp());
            if (ok && button.isConnected) close();
          }}
        >
          {syncPending ? "Sync balance" : "Confirm top-up"}
          <Icon name="send" size={16} />
        </button>
      </div>
    </Sheet>
  );
}

function HistoryPreference({ chat }: { chat: ChatController }) {
  const [confirm, setConfirm] = useState(false);
  const { remember, saving, unavailable, setHistory } = chat.storage;
  if (unavailable)
    return <Notice warning>Storage unavailable. Keep this page open until you settle.</Notice>;
  return (
    <section className="sc-stack">
      <div className="sc-split">
        <strong>Save history on this device</strong>
        <button
          role="switch"
          className="sc-switch"
          aria-checked={remember}
          aria-label="Save history on this device"
          disabled={saving || confirm}
          onClick={() => (remember ? setConfirm(true) : void setHistory(true))}
        >
          <i />
        </button>
      </div>
      <p className="sc-small">
        Keep drafts and settled conversations between visits in this browser. Anyone using this
        browser profile can read them. Your vouchers stay in this tab.
      </p>
      {confirm && (
        <div className="sc-stack">
          <p>
            Erase saved history from this device? Chats already open in browser tabs stay there.
          </p>
          <div className="sc-actions">
            <button className="sc-text-action" onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button
              className="sc-button sc-danger"
              disabled={saving}
              onClick={async () => {
                await setHistory(false);
                setConfirm(false);
              }}
            >
              Erase and turn off
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

export function ChatPanels(props: Props) {
  const { chat, nav, panel, wallet } = props;
  const close = () => nav.show(null);
  switch (panel) {
    case "commands":
      return <Commands chat={chat} nav={nav} />;
    case "history":
      return (
        <Sheet title="Chats in this tab" icon="chats" onClose={close}>
          <ChatList chat={chat} nav={nav} />
        </Sheet>
      );
    case "model":
      return (
        <Sheet title="Model and provider" icon="model" onClose={close}>
          <Model {...props} />
        </Sheet>
      );
    case "channel":
      return !chat.current.channel ? (
        <DepositSheet chat={chat} onClose={close} />
      ) : (
        <Sheet title="Payment channel" icon="channel" onClose={close}>
          <Channel {...props} />
        </Sheet>
      );
    case "vouchers":
      return <Vouchers key={nav.receiptStream} chat={chat} nav={nav} />;
    case "receipt":
      return <ReplyReceipt key={nav.receiptStream} chat={chat} nav={nav} />;
    case "privacy":
      return (
        <Sheet title="Privacy and data" icon="guard" onClose={close}>
          <p>
            The GPU provider can read your full conversation. Use public or non-sensitive
            information. Only hashes of your messages and responses go on-chain.
          </p>
          <p>
            Starcast checks drafts for common secrets and omits detected sensitive text from saved
            chats. This check can miss sensitive data.
          </p>
          <HistoryPreference chat={chat} />
          <Notice>
            {chat.storage.unavailable
              ? "Recovery is unavailable. "
              : "A reload restores saved drafts and channels in this tab. "}
            Finish any payment before reloading and settle before closing the tab.
          </Notice>
          <DismissButton className="sc-button">Got it</DismissButton>
        </Sheet>
      );
    case "topup":
      return <TopUp {...props} />;
    case "settle":
      return (
        <Sheet
          compact
          title={`${chat.tampered ? "Dispute" : "Settle"} channel #${chat.current.channel?.channelId}?`}
          onClose={close}
        >
          <p>
            {chat.tampered
              ? `Challenge the mismatch on reply ${chat.tampered.turn_index}. If the judge proves it on Stellar, you recover the full deposit.`
              : `This ends the chat and pays the provider for ${chat.total} tokens.`}{" "}
            Keep this tab open until settlement finishes.
          </p>
          <dl>
            <Fact label="Deposit">{xlm(chat.deposit)} XLM</Fact>
            <Fact label={chat.tampered ? "Metered cost" : "Pay provider"}>
              {xlm(chat.spent)} XLM
            </Fact>
            <Fact label={chat.tampered ? "Return if proven" : "Expected return"}>
              <span className="sc-mint">
                {xlm(chat.tampered ? chat.deposit : chat.remaining)} XLM
              </span>
            </Fact>
          </dl>
          <p className="sc-small">Stellar network fees are separate.</p>
          <div className="sc-actions">
            <DismissButton className="sc-text-action">Cancel</DismissButton>
            <button
              className="sc-primary"
              disabled={!chat.open || chat.busy || wallet.busy || !chat.lastTurn?.receipt}
              onClick={nav.settle}
            >
              {chat.tampered ? "Prove mismatch" : "Settle channel"}
              <Icon name="send" size={16} />
            </button>
          </div>
        </Sheet>
      );
    case "dispute":
    case "settings":
      return <Settings {...props} />;
    default:
      return null;
  }
}
