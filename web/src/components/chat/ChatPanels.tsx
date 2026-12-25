import type { ChatController } from "../../lib/useChats";
import type { MppProbeState, OpmlProbeState, WalletState } from "../../types/soroban";
import { DismissButton, Notice, Sheet } from "../Controls";
import { ChannelPanel, SettleSheet, TopUp } from "./ChannelPanel";
import { ChatList } from "./ChatList";
import { Commands } from "./Commands";
import { FreePanel, FreeReceipt } from "./FreeReplies";
import { DepositSheet } from "./FirstMessage";
import { ModelPanel } from "./ModelPanel";
import type { Navigation, Panel } from "./navigation";
import { ReplyReceipt, Vouchers } from "./ReceiptPanels";
import { HistoryPreference, SettingsPanel } from "./SettingsPanel";
import { VaultDispute, VaultDrawer } from "./VaultPanels";
import { VaultReceipt } from "./VaultReceipt";

export interface PanelProps {
  chat: ChatController;
  nav: Navigation;
  panel: Panel;
  wallet: WalletState;
  mppProbe: MppProbeState;
  opmlProbe: OpmlProbeState;
  reprobe: () => void;
}

export function ChatPanels(props: PanelProps) {
  const { chat, nav, panel, wallet } = props;
  const close = () => nav.show(null);
  const shown = nav.receiptStream
    ? chat.current.turns.find((t) => t.streamId === nav.receiptStream)
    : [...chat.current.turns].reverse().find((t) => t.payment && t.receipt);
  if (shown?.free && (panel === "receipt" || panel === "vouchers"))
    return <FreeReceipt chat={chat} nav={nav} turn={shown} />;
  switch (panel) {
    case "commands":
      return <Commands chat={chat} nav={nav} />;
    case "history":
      return (
        <Sheet title="Starcast" drawer onClose={close}>
          <ChatList chat={chat} nav={nav} wallet={wallet} />
        </Sheet>
      );
    case "model":
      return (
        <Sheet
          compact
          className="sc-model-modal"
          title="Model and provider"
          icon="model"
          onClose={close}
        >
          <ModelPanel {...props} />
        </Sheet>
      );
    case "free":
      return <FreePanel chat={chat} nav={nav} />;
    case "vault":
      return <VaultDrawer chat={chat} nav={nav} wallet={wallet} />;
    case "channel":
      return chat.fromVault ? (
        <VaultDrawer chat={chat} nav={nav} wallet={wallet} />
      ) : !chat.current.channel ? (
        <DepositSheet chat={chat} onClose={close} />
      ) : (
        <Sheet title="Payment channel" icon="channel" onClose={close}>
          <ChannelPanel {...props} />
        </Sheet>
      );
    case "vouchers":
      if (shown?.payment) return <VaultReceipt chat={chat} nav={nav} turn={shown} />;
      return <Vouchers key={nav.receiptStream} chat={chat} nav={nav} />;
    case "receipt":
      if (shown?.payment) return <VaultReceipt chat={chat} nav={nav} turn={shown} />;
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
          {chat.webSearchInfo?.enabled && (
            <p>
              When a free model needs current facts, it may query {chat.webSearchInfo.providerName}{" "}
              automatically without sending attached files or chat history.
              {chat.webSearchInfo.privacyUrl && (
                <>
                  {" "}
                  <a
                    className="sc-mint"
                    href={chat.webSearchInfo.privacyUrl}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                  >
                    Privacy policy
                  </a>
                </>
              )}
            </p>
          )}
          <HistoryPreference chat={chat} />
          <Notice>
            {chat.storage.unavailable
              ? "Recovery is unavailable. "
              : chat.fromVault
                ? "A reload restores your vault, and the drafts and chats in this tab. "
                : "A reload restores saved drafts and channels in this tab. "}
            {chat.fromVault && !chat.unsettled
              ? "Finish any payment before reloading."
              : "Finish any payment before reloading and settle before closing the tab."}
          </Notice>
          <DismissButton className="sc-button">Got it</DismissButton>
        </Sheet>
      );
    case "topup":
      return <TopUp {...props} />;
    case "settle":
      return chat.current.channel ? <SettleSheet {...props} /> : <VaultDispute chat={chat} nav={nav} />;
    case "dispute":
    case "settings":
      return <SettingsPanel {...props} />;
    default:
      return null;
  }
}
