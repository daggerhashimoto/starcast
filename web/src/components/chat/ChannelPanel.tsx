import { formatUsdcMeter as usdc, truncateId } from "../../config/contracts";
import { channelProof, PROOF, priceLabel } from "../../config/labels";
import { TOP_UP } from "../../lib/useChats";
import { DismissButton, Fact, Notice, PanelLink, Sheet, TxLink } from "../Controls";
import { Icon } from "../Icon";
import { amount, ChatError } from "./Composer";
import type { PanelProps } from "./ChatPanels";

export function ChannelPanel({ chat, nav, wallet }: PanelProps) {
  const { channel, settlement, expiredRefund, vouchers, turns } = chat.current;
  if (!channel) return null;
  return (
    <>
      <div className="sc-split">
        <strong>Channel #{String(channel.channelId)}</strong>
        <TxLink hash={channel.opening.txHash} />
      </div>
      <div className="sc-ticket">
        <h3>
          {chat.money.meter(expiredRefund ? channel.deposit : chat.remaining)}{" "}
          <small>
            {chat.money.unit} {expiredRefund ? "refunded" : chat.closed ? "unspent" : "left"}
          </small>
        </h3>
        <progress
          max={Number(chat.deposit)}
          value={Number(expiredRefund ? 0n : chat.spent)}
          aria-label="Deposit spent"
        />
      </div>
      <dl>
        <Fact label="Model">{chat.activeModel.name}</Fact>
        <Fact label="Replies">{PROOF[channelProof(channel)].label}</Fact>
        <Fact label="Voucher format">
          {channel.voucherVersion === 2 ? "Version 2" : "Version 1"}
        </Fact>
        <Fact label="Provider payout">
          {channel.externalProvider ? "External" : "Demo Testnet"} ·{" "}
          {truncateId(channel.provider.address)}
        </Fact>
        <Fact label="Total deposit">{chat.money.meter(chat.deposit)} {chat.money.unit}</Fact>
        <Fact label="Metered cost">{chat.money.meter(chat.spent)} {chat.money.unit}</Fact>
        <Fact label="Conversation">
          {turns.length} replies · {chat.total} tokens
        </Fact>
        <Fact label="Vouchers signed">{vouchers.length}</Fact>
        <Fact label="Price">{priceLabel(chat.price, chat.money)}</Fact>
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
              disabled={chat.busy || wallet.busy || !chat.canSettle}
              onClick={() => nav.show("settle")}
            >
              {chat.tampered ? "Dispute" : "Review settlement"} <Icon name="send" size={16} />
            </button>
          </div>
          {!chat.canSettle && (
            <p className="sc-small">
              Finish a reply to get a valid receipt before settling, or use emergency refund once
              the channel TTL expires.
            </p>
          )}
          <ChatError chat={chat} nav={nav} />
          <details className="sc-disclosure" open={!chat.canSettle}>
            <summary>
              Emergency refund (expired channel)
              <Icon name="down" size={15} />
            </summary>
            <p className="sc-small">
              If a provider becomes unreachable before issuing a receipt, the buyer can reclaim the
              full deposit on Stellar Testnet once the channel’s TTL expires.
            </p>
            <button
              type="button"
              className="sc-button"
              disabled={chat.busy || wallet.busy}
              onClick={() => void chat.emergencyRefund()}
            >
              <Icon name="returned" size={15} />
              {chat.busy ? "Refunding…" : "Claim emergency refund"}
            </button>
          </details>
          <Notice>
            Keep this tab open until settlement. Closing the tab clears the vouchers needed to close
            this channel.
          </Notice>
        </>
      )}
      {expiredRefund && (
        <div className="sc-stack">
          <Notice>
            <strong>Expired · Full deposit refunded.</strong>{" "}
            {chat.money.meter(expiredRefund.result.depositStroops)} {chat.money.unit} returned to the buyer wallet.
          </Notice>
          <button className="sc-primary" onClick={nav.newChat}>
            New chat <Icon name="compose" size={16} />
          </button>
        </div>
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

export function TopUp({ chat, nav, wallet }: PanelProps) {
  const { channel, syncPending, transactions } = chat.current;
  const close = () => nav.show(null);
  const topUpTx = transactions
    .slice()
    .reverse()
    .find((t) => t.method === "top_up");
  if (!channel) return null;
  if (!chat.money.isPayment && !syncPending)
    return (
      <Sheet compact title="Can’t top up this channel" onClose={close}>
        <p>
          Channel #{String(channel.channelId)} was opened in {chat.money.unit}. Starcast now pays
          in USDC, so you can’t add to it. Settle it to get the unused balance back.
        </p>
        <DismissButton className="sc-button">Got it</DismissButton>
      </Sheet>
    );
  const next = chat.deposit + TOP_UP;
  const tooLarge = !syncPending && next > BigInt(Number.MAX_SAFE_INTEGER);
  return (
    <Sheet
      compact
      title={
        syncPending
          ? `${chat.money.amount(TOP_UP)} ${chat.money.unit} added on Stellar`
          : "Add 2 test USDC"
      }
      onClose={close}
    >
      {syncPending ? (
        <>
          <p>
            The provider hasn’t confirmed the new balance. Check again using the existing top-up.
          </p>
          <dl>
            <Fact label="New deposit">{chat.money.meter(chat.deposit)} {chat.money.unit}</Fact>
            <Fact label="Channel balance">{chat.money.meter(chat.remaining)} {chat.money.unit}</Fact>
            <Fact label="Provider sync">
              <span className="sc-gold">Pending</span>
            </Fact>
          </dl>
        </>
      ) : (
        <>
          <p>
            Increase the deposit in channel #{String(channel.channelId)} from {amount(chat.deposit)}{" "}
            to {amount(next)} USDC. The token rate stays the same.
          </p>
          <dl>
            <Fact label="Available after top-up">{usdc(chat.remaining + TOP_UP)} USDC</Fact>
            <Fact label="Price">{priceLabel(chat.price, chat.money)}</Fact>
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
      {chat.current.fundsNeeded !== undefined && (
        <button className="sc-button" disabled={chat.busy} onClick={() => void chat.getTestUsdc()}>
          Get test USDC
        </button>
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

export function SettleSheet({ chat, nav, wallet }: PanelProps) {
  const targetReceipt = chat.tampered ?? chat.lastReceipt;
  const maxVerifiedTokens = chat.current.vouchers.reduce(
    (m, v) => (v.verifiedByServer ? Math.max(m, v.cumulativeTokens) : m),
    0,
  );
  const settleTokens = targetReceipt
    ? Math.max(targetReceipt.channel_cumulative_tokens, maxVerifiedTokens)
    : chat.total;
  const settleSpent = BigInt(settleTokens) * chat.price;
  const settleRemaining = chat.deposit - settleSpent;
  const channelTier = chat.current.channel?.channelTier ?? "OpmlVerified";
  const isExternal = Boolean(chat.current.channel?.externalProvider);
  return (
    <Sheet
      compact
      title={`${chat.tampered ? "Dispute" : "Settle"} channel #${chat.current.channel?.channelId}?`}
      onClose={() => nav.show(null)}
    >
      <p>
        {chat.tampered
          ? `Challenge the mismatch on reply ${chat.tampered.turn_index}. If the judge proves it on Stellar, you recover the full deposit.`
          : `This ends the chat and pays the provider for ${settleTokens} tokens.`}{" "}
        Keep this tab open until settlement finishes.
      </p>
      <dl>
        <Fact label="Replies">{PROOF[channelProof(chat.current.channel!)].label}</Fact>
        <Fact label="Deposit">{chat.money.meter(chat.deposit)} {chat.money.unit}</Fact>
        <Fact label={chat.tampered ? "Metered cost" : "Pay provider"}>
          {chat.money.meter(settleSpent)} {chat.money.unit}
        </Fact>
        <Fact label={chat.tampered ? "Return if proven" : "Expected return"}>
          <span className="sc-mint">
            {chat.money.meter(chat.tampered ? chat.deposit : settleRemaining)} {chat.money.unit}
          </span>
        </Fact>
      </dl>
      {isExternal && (
        <Notice warning>
          External provider mode: the provider gateway submits channel close. Once closing is on
          Stellar, retry here to finalize settlement, or use Emergency refund after expiry.
        </Notice>
      )}
      <p className="sc-small">Stellar network fees are separate.</p>
      <div className="sc-actions">
        <DismissButton className="sc-text-action">Cancel</DismissButton>
        {!chat.tampered && !isExternal && channelTier === "UnverifiedRelay" && (
          <button
            className="sc-button"
            disabled={!chat.open || chat.busy || wallet.busy || !chat.canSettle}
            onClick={nav.cooperativeSettle}
          >
            Cooperative close
          </button>
        )}
        <button
          className="sc-primary"
          disabled={!chat.open || chat.busy || wallet.busy || !chat.canSettle}
          onClick={nav.settle}
        >
          {chat.tampered ? "Prove mismatch" : "Settle channel"}
          <Icon name="send" size={16} />
        </button>
      </div>
    </Sheet>
  );
}
