import { truncateId } from "../../config/contracts";
import { channelProof, priceLabel } from "../../config/labels";
import { TOP_UP } from "../../lib/useChats";
import { DismissButton, Fact, Notice, PanelLink, Sheet, TxLink } from "../Controls";
import { Icon } from "../Icon";
import { amount, ChatError } from "./Composer";
import type { PanelProps } from "./ChatPanels";
import { BigAmount, Reservoir, Stroke, TechnicalDetails } from "./Money";
import { TierBadge } from "./VaultPanels";

/** What the provider can claim now, from the newest receipt or accepted voucher, and what returns. */
function settlementOf(chat: PanelProps["chat"]) {
  const receipt = chat.tampered ?? chat.lastReceipt;
  const verified = chat.current.vouchers.reduce(
    (m, v) => (v.verifiedByServer ? Math.max(m, v.cumulativeTokens) : m),
    0,
  );
  const tokens =
    receipt && !chat.addsCost ? Math.max(receipt.channel_cumulative_tokens, verified) : chat.total;
  const spent = BigInt(tokens) * chat.price;
  return { tokens, spent, remaining: chat.deposit - spent };
}

export function ChannelPanel({ chat, nav, wallet }: PanelProps) {
  const { channel, settlement, expiredRefund, vouchers, turns } = chat.current;
  if (!channel) return null;
  const { meter, unit } = chat.money;
  const proof = channelProof(channel);
  const left = expiredRefund ? channel.deposit : chat.remaining;
  const settles = chat.open && chat.canSettle && !chat.tampered ? settlementOf(chat) : undefined;
  // A reply that ended without a receipt is metered, but settling doesn't pay for it.
  const { remaining, spent } = settles ?? chat;
  const unpaid = chat.spent - spent;
  // A chat can begin with free replies, before it opens a channel.
  const paid = turns.filter((t) => !t.free);
  // No provider's answer holds a refund up.
  const busy = chat.busy && !chat.waiting;
  const refund = (
    <details className="sc-disclosure sc-hatch" open={!chat.lastReceipt}>
      <summary>
        <span className="sc-row">
          <Icon name="refund" size={17} />
          <span>Emergency refund (expired channel)</span>
        </span>
        <Icon name="down" size={15} />
      </summary>
      <p className="sc-small">
        If the provider disappears before it gives you a receipt, you can take back the full
        deposit on Stellar Testnet once the channel expires.
      </p>
      <button
        type="button"
        className="sc-button"
        disabled={busy || wallet.busy}
        onClick={() => void chat.emergencyRefund()}
      >
        <Icon name="returned" size={15} />
        {busy ? "Refunding…" : "Claim emergency refund"}
      </button>
    </details>
  );
  return (
    <>
      <section className="sc-purse">
        <BigAmount
          value={left}
          unit={unit}
          format={meter}
          note={
            <p>
              {expiredRefund
                ? "Refunded to your wallet"
                : chat.closed
                  ? "Unspent"
                  : `Left of the ${meter(chat.deposit)} ${unit} you put in`}
            </p>
          }
        />
        <Reservoir
          free={expiredRefund ? left : remaining}
          spent={expiredRefund ? 0n : spent}
          full={chat.deposit}
          role="progressbar"
          aria-label="Deposit spent"
          aria-valuemax={Number(chat.deposit)}
          aria-valuenow={Number(expiredRefund ? 0n : spent)}
          aria-valuetext={`${meter(expiredRefund ? 0n : spent)} of ${meter(chat.deposit)} ${unit}`}
        />
        {!expiredRefund && (
          <dl className="sc-key">
            <Fact label={settles ? "Comes back when you settle" : chat.closed ? "Unspent" : "Left"}>
              <Stroke kind="free" />
              {meter(remaining)} {unit}
            </Fact>
            <Fact label={settles ? "Goes to the provider" : "Metered cost"}>
              <Stroke kind="spent" />
              {meter(spent)} {unit}
            </Fact>
            {unpaid > 0n && (
              <Fact label="Metered, but not paid">
                {meter(unpaid)} {unit}
              </Fact>
            )}
            <Fact label="Replies">
              <TierBadge tier={proof} />
            </Fact>
          </dl>
        )}
      </section>
      {chat.open && (
        <>
          <Notice warning>
            Keep this tab open until settlement. Closing the tab clears the vouchers needed to close
            this channel.
          </Notice>
          {!chat.lastReceipt && (
            <p className="sc-small">
              {chat.canSettle
                ? "Settling asks the provider for the final cost of your reply first. If it doesn’t come, use the emergency refund once the channel expires."
                : "Finish a reply to get a valid receipt before settling. If you can’t, use the emergency refund once the channel expires."}
            </p>
          )}
          <ChatError chat={chat} nav={nav} />
          <div className="sc-pair">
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
          {!chat.lastReceipt && refund}
        </>
      )}
      {expiredRefund && (
        <div className="sc-stack">
          <Notice>
            <strong>Expired · Full deposit refunded.</strong>{" "}
            {meter(expiredRefund.result.depositStroops)} {unit} returned to your wallet.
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
        {chat.open && chat.lastReceipt && refund}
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
      {/* A relay or an outside provider changes who gets paid and how, so its details start open. */}
      <TechnicalDetails open={proof === "UnverifiedRelay" || channel.externalProvider}>
        <Fact label="Channel">
          <span>Channel #{String(channel.channelId)}</span>
          <TxLink hash={channel.opening.txHash} />
        </Fact>
        <Fact label="Model">{chat.activeModel.name}</Fact>
        {expiredRefund && (
          <Fact label="Replies">
            <TierBadge tier={proof} />
          </Fact>
        )}
        <Fact label="Price">{priceLabel(chat.price, chat.money)}</Fact>
        <Fact label="Conversation">
          {paid.length} replies · {paid.reduce((n, t) => n + t.tokens, 0)} tokens
        </Fact>
        {!chat.closed && (
          <Fact label="Available tokens">
            {(chat.remaining / chat.price).toLocaleString("en-US")}
          </Fact>
        )}
        <Fact label="Total deposit">
          {meter(chat.deposit)} {unit}
        </Fact>
        <Fact label="Metered cost">
          {meter(chat.spent)} {unit}
        </Fact>
        <Fact label="Provider payout">
          {channel.externalProvider ? "External" : "Demo Testnet"} ·{" "}
          {truncateId(channel.provider.address)}
        </Fact>
        <Fact label="Voucher format">
          {channel.voucherVersion === 2 ? "Version 2" : "Version 1"}
        </Fact>
        <Fact label="Vouchers signed">{vouchers.length}</Fact>
      </TechnicalDetails>
      <p className="sc-fees">
        Opening, topping up or closing a channel on Stellar can cost a small network fee.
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
          <BigAmount
            value={chat.remaining}
            unit={chat.money.unit}
            format={chat.money.meter}
            note={<p className="sc-gold">Waiting for the provider to confirm</p>}
          />
          <p>
            The provider hasn’t confirmed the new balance. Check again using the existing top-up.
          </p>
          <dl className="sc-lines">
            <Fact label="New deposit">
              {chat.money.meter(chat.deposit)} {chat.money.unit}
            </Fact>
            <Fact label="Provider sync">
              <span className="sc-gold">Pending</span>
            </Fact>
          </dl>
        </>
      ) : (
        <>
          <BigAmount value={chat.remaining + TOP_UP} note={<p>Available after top-up</p>} />
          <Reservoir
            free={chat.remaining}
            held={TOP_UP}
            spent={chat.spent}
            full={next}
            role="img"
            aria-label={`${amount(chat.remaining)} USDC now, plus ${amount(TOP_UP)} USDC`}
          />
          <p>
            This raises the deposit in channel #{String(channel.channelId)} from{" "}
            {amount(chat.deposit)} to {amount(next)} USDC. The price stays at{" "}
            {priceLabel(chat.price, chat.money)}.
          </p>
          <p className="sc-fees">Stellar network fees are separate.</p>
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
  const { tokens: settleTokens, spent: settleSpent, remaining: settleRemaining } = settlementOf(chat);
  const channelTier = chat.current.channel?.channelTier ?? "OpmlVerified";
  const isExternal = Boolean(chat.current.channel?.externalProvider);
  return (
    <Sheet
      compact
      title={`${chat.tampered ? "Dispute" : "Settle"} channel #${chat.current.channel?.channelId}?`}
      onClose={() => nav.show(null)}
    >
      <BigAmount
        value={chat.tampered ? chat.deposit : settleRemaining}
        unit={chat.money.unit}
        format={chat.money.meter}
        note={
          <p className="sc-said">
            {chat.tampered
              ? "Back in your wallet if the mismatch is proven"
              : "Comes back to your wallet"}
          </p>
        }
      />
      <Reservoir
        free={chat.tampered ? chat.deposit : settleRemaining}
        spent={chat.tampered ? 0n : settleSpent}
        full={chat.deposit}
        role="img"
        aria-label={
          chat.tampered
            ? `${chat.money.meter(chat.deposit)} ${chat.money.unit} returned if the mismatch is proven`
            : `${chat.money.meter(settleRemaining)} ${chat.money.unit} returned, ${chat.money.meter(settleSpent)} ${chat.money.unit} paid to the provider`
        }
      />
      <p>
        {chat.tampered
          ? `Challenge the mismatch on reply ${chat.tampered.turn_index}. If a contract on Stellar proves it, you recover the full deposit.`
          : `This ends the chat and pays the provider ${
              chat.current.turns.some((t) => !!t.charge?.units)
                ? "for every reply, final charges included"
                : `for ${settleTokens} tokens`
            }.`}{" "}
        {chat.addsCost &&
          "The final cost of your last reply is added first, so less may come back than shown here. This can take up to 30 seconds. "}
        {chat.missesCost &&
          "A message got no answer, and what it may have cost isn’t included. Send another message first to settle that too. "}
        Keep this tab open until settlement finishes.
      </p>
      <dl className="sc-lines">
        <Fact label="Deposit">
          {chat.money.meter(chat.deposit)} {chat.money.unit}
        </Fact>
        <Fact label={chat.tampered ? "Metered cost" : "Pay provider"}>
          {chat.money.meter(settleSpent)} {chat.money.unit}
        </Fact>
        <Fact label="Replies">
          <TierBadge tier={channelProof(chat.current.channel!)} />
        </Fact>
      </dl>
      {isExternal && (
        <Notice warning>
          External provider mode: the provider gateway submits channel close. Once closing is on
          Stellar, retry here to finalize settlement, or use Emergency refund after expiry.
        </Notice>
      )}
      <p className="sc-fees">Stellar network fees are separate.</p>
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
