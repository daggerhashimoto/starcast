import { useEffect, useRef, useState } from "react";
import { ReplyReceipt, Vouchers } from "./ReceiptPanels";
import { VaultDispute, VaultDrawer, VaultReceipt } from "./VaultPanels";
import { DepositSheet } from "./FirstMessage";
import { providerRate } from "../../lib/mpp";
import { replyCap } from "../../lib/mppChat";
import {
  formatUsdcMeter as usdc,
  isValidEndpointUrl,
  stellarExpertAccountUrl,
  truncateId,
} from "../../config/contracts";
import { describeGatewayInfo, describeRelayModel, normalizeWorkerUrl } from "../../config/models";
import { TOP_UP, type ChatController, type ModelOption } from "../../lib/useChats";
import type {
  MppProbeState,
  MppRelayModelInfo,
  OpmlProbeState,
  WalletState,
} from "../../types/soroban";
import { CopyButton, DismissButton, Fact, Notice, PanelLink, Sheet, TxLink } from "../Controls";
import { Icon } from "../Icon";
import { amount, ChatError } from "./Composer";
import { ChatList } from "./ChatList";
import { Commands } from "./Commands";
import type { Navigation, Panel } from "./navigation";
import { buildDefaultSystemPrompt, type SystemPromptMode } from "../../lib/systemPrompt";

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
        <Fact label="Model">
          {chat.isRelay
            ? `${chat.activeModel.name} · UNVERIFIED_RELAY`
            : `${chat.activeModel.name} · Slot #${channel.model.modelSlot}`}
        </Fact>
        <Fact label="Channel tier">
          {channel.channelTier ?? "OpmlVerified"}
        </Fact>
        <Fact label="Voucher format">
          {channel.voucherVersion === 2 ? "v2 · 184B (BTSR_MPP_VOUCH_2)" : "v1 · 120B"}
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
        <Fact label="Price per token">{chat.money.meter(chat.price)} {chat.money.unit}</Fact>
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

function optionStatusLabel(option: ModelOption, pinned: boolean) {
  if (pinned) return "Original provider";
  if (option.status === "checking") return "Checking…";
  if (option.status === "mismatch" && option.endpointInfo)
    return `Slot #${option.endpointInfo.model_slot} live`;
  if (option.status !== "ready") return "Unavailable";
  if (option.liveInfo?.mock_mode) return "Preview";
  return "Ready";
}

function Model({ chat, nav, mppProbe, reprobe, wallet }: Props) {
  const channel = chat.current.channel;
  const [pendingSlot, setPendingSlot] = useState<number | null>(null);
  const [pendingRelayId, setPendingRelayId] = useState<string | null>(null);
  const [editingUrl, setEditingUrl] = useState(false);
  const [urlDraft, setUrlDraft] = useState("");
  const [urlError, setUrlError] = useState("");
  const endpointRef = useRef<HTMLDivElement>(null);
  const radioGroupRef = useRef<HTMLDivElement>(null);

  const showRelayCatalog = chat.isRelay && chat.relayModels.length > 0 && !!chat.info;
  const activeOption = chat.modelOptions.find((m) => m.selected) ?? chat.modelOptions[0];
  const pendingOption =
    !showRelayCatalog && pendingSlot !== null
      ? (chat.modelOptions.find((m) => m.slot === pendingSlot) ?? null)
      : null;
  const pendingRelay =
    showRelayCatalog && pendingRelayId !== null
      ? (chat.relayModels.find((m) => m.id === pendingRelayId) ?? null)
      : null;
  const inspected = pendingOption ?? activeOption;

  useEffect(() => {
    if (!channel && pendingSlot !== null) setPendingSlot(null);
    if (!channel && pendingRelayId !== null) setPendingRelayId(null);
  }, [channel, pendingSlot, pendingRelayId]);

  useEffect(() => {
    setEditingUrl(false);
    setUrlError("");
  }, [inspected?.slot, pendingRelayId]);

  if (!inspected) return null;

  const inspectedRelaySpec: MppRelayModelInfo | undefined = showRelayCatalog
    ? (pendingRelay ??
      chat.relayModels.find((m) => m.id === chat.selectedRelayModel) ??
      chat.relayModels[0])
    : undefined;
  const descriptor =
    showRelayCatalog && inspectedRelaySpec && chat.info
      ? describeRelayModel(inspectedRelaySpec, chat.info)
      : inspected.descriptor;
  const isUnverified = descriptor.verificationMode === "unverified_relay" || chat.isRelay;
  const { onChain, liveInfo, endpointInfo } = inspected;
  const slot = inspected.slot;
  const layers = descriptor.numLayers;
  const dModel = descriptor.dModel;
  const root =
    liveInfo?.weights_root ??
    onChain?.modelWeightsRootHex ??
    descriptor.weightsRoot ??
    chat.config.deepseekWeightsRoot;
  const onChainVerified =
    !isUnverified &&
    !!onChain &&
    !!liveInfo &&
    onChain.modelSlot === liveInfo.model_slot &&
    onChain.modelWeightsRootHex.toLowerCase() === liveInfo.weights_root.toLowerCase() &&
    onChain.numLayers === liveInfo.num_layers &&
    onChain.dModel === liveInfo.d_model;
  const buyer = channel?.buyer.address ?? wallet.address;
  const loading = inspected.loading;
  const pinned =
    inspected.boundToChannel &&
    !liveInfo &&
    !!mppProbe.mppInfo &&
    normalizeWorkerUrl(channel!.config.opmlWorkerUrl) !==
      normalizeWorkerUrl(chat.config.opmlWorkerUrl);
  const available = isUnverified ? chat.price > 0n : providerRate(liveInfo) > 0n;
  const status = isUnverified ? "Relay ready" : optionStatusLabel(inspected, pinned);
  const mismatchModel =
    !isUnverified && inspected.status === "mismatch" && endpointInfo
      ? describeGatewayInfo(endpointInfo)
      : null;
  const relayPriceStroops =
    inspectedRelaySpec?.price_per_token_stroops &&
    Number.isSafeInteger(inspectedRelaySpec.price_per_token_stroops) &&
    inspectedRelaySpec.price_per_token_stroops > 0
      ? BigInt(inspectedRelaySpec.price_per_token_stroops)
      : chat.price > 0n && chat.money.isPayment
        ? chat.price
        : null;
  const rateText = isUnverified
    ? relayPriceStroops
      ? `${usdc(relayPriceStroops)} USDC`
      : "Unavailable"
    : inspected.priceStroops
      ? `${inspected.money.meter(inspected.priceStroops)} ${inspected.money.unit}`
      : inspected.status === "checking"
        ? "Checking…"
        : mismatchModel
          ? `Slot #${mismatchModel.slot} live`
          : "Unavailable";
  const command = `node cli/dist/index.js stream \\
  --provider "\${SC_PROVIDER:?}" \\
  --budget ${amount(chat.nextDeposit)} --max-tokens ${chat.current.settings.maxTokens} \\
  --prompt "\${SC_PROMPT:?}"`;

  function handleOptionClick(option: ModelOption) {
    if (chat.busy) return;
    if (!channel) {
      setPendingSlot(null);
      chat.selectModel(option.slot);
      return;
    }
    if (option.boundToChannel) {
      setPendingSlot(null);
    } else {
      setPendingSlot(option.slot);
    }
  }

  function handleRelayClick(spec: MppRelayModelInfo) {
    if (chat.busy) return;
    if (!channel) {
      setPendingRelayId(null);
      chat.selectRelayModel(spec.id);
      return;
    }
    if (spec.id === chat.selectedRelayModel) {
      setPendingRelayId(null);
    } else {
      setPendingRelayId(spec.id);
    }
  }

  function handleRadioGroupKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;
    const radios = Array.from(
      radioGroupRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)') ??
        [],
    );
    if (!radios.length) return;
    e.preventDefault();
    const index = radios.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? radios.length - 1
          : ((index < 0 ? 0 : index) + (/Down|Right/.test(e.key) ? 1 : -1) + radios.length) %
            radios.length;
    radios[next].focus();
    radios[next].click();
  }

  function startEditingUrl(scroll = false) {
    setUrlDraft(inspected.workerUrl);
    setUrlError("");
    setEditingUrl(true);
    if (scroll) {
      requestAnimationFrame(() => {
        endpointRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }
  }

  function saveUrl() {
    const trimmed = urlDraft.trim();
    if (trimmed && !isValidEndpointUrl(trimmed)) {
      setUrlError(
        "Enter an https:// URL (or http://localhost for local testing), or leave blank for the shared default.",
      );
      return;
    }
    chat.setModelEndpoint(slot, trimmed);
    setEditingUrl(false);
    setUrlError("");
  }

  return (
    <>
      <div className="sc-model-picker">
        <div
          ref={radioGroupRef}
          className="sc-model-list"
          role="radiogroup"
          aria-label="Choose model"
          onKeyDown={handleRadioGroupKeyDown}
        >
          {showRelayCatalog &&
            chat.relayModels.map((spec) => {
              const desc = describeRelayModel(spec, chat.info!);
              const isSelected = spec.id === chat.selectedRelayModel;
              const isBound = Boolean(channel && isSelected);
              const isPending = pendingRelay?.id === spec.id;
              const specPrice =
                spec.price_per_token_stroops &&
                Number.isSafeInteger(spec.price_per_token_stroops) &&
                spec.price_per_token_stroops > 0
                  ? BigInt(spec.price_per_token_stroops)
                  : chat.price > 0n && chat.money.isPayment
                    ? chat.price
                    : null;
              return (
                <button
                  key={spec.id}
                  type="button"
                  role="radio"
                  className="sc-model-option"
                  aria-checked={isSelected}
                  data-pending={isPending ? "true" : undefined}
                  disabled={chat.busy}
                  onClick={() => handleRelayClick(spec)}
                >
                  <span className="sc-model-main">
                    <span className="sc-model-title">
                      <strong>{desc.name}</strong>
                      <span className={isBound ? "sc-model-chip is-bound" : "sc-model-chip"}>
                        {isBound ? "Channel · Relay" : "UNVERIFIED_RELAY"}
                      </span>
                    </span>
                    <span className="sc-model-meta">
                      {desc.summary}
                      {desc.maxContextTokens
                        ? ` · ${Math.round(desc.maxContextTokens / 1000)}k ctx`
                        : ""}
                    </span>
                  </span>
                  <span className="sc-model-state">
                    <span className="sc-model-status is-ready">
                      <i className="sc-led" />
                      {specPrice ? `${usdc(specPrice)} USDC` : "Ready"}
                    </span>
                  </span>
                </button>
              );
            })}
          {(showRelayCatalog ? chat.otherProviders : chat.modelOptions).map((option) => {
            const isPending = pendingOption?.slot === option.slot;
            return (
              <button
                key={option.slot}
                type="button"
                role="radio"
                className="sc-model-option"
                aria-checked={option.selected}
                data-pending={isPending ? "true" : undefined}
                disabled={chat.busy}
                onClick={() => handleOptionClick(option)}
              >
                <span className="sc-model-main">
                  <span className="sc-model-title">
                    <strong>{option.descriptor.name}</strong>
                    <span
                      className={
                        option.boundToChannel ? "sc-model-chip is-bound" : "sc-model-chip"
                      }
                    >
                      {option.boundToChannel
                        ? `Channel · Slot #${option.slot}`
                        : `Slot #${option.slot}`}
                    </span>
                  </span>
                  <span className="sc-model-meta">
                    {option.descriptor.summary}
                    {option.descriptor.numLayers > 0
                      ? ` · ${option.descriptor.numLayers}L`
                      : ""}
                  </span>
                </span>
                <span className="sc-model-state">
                  <span
                    className={
                      option.status === "ready"
                        ? "sc-model-status is-ready"
                        : option.status === "mismatch"
                          ? "sc-model-status is-warn"
                          : option.status === "offline"
                            ? "sc-model-status is-off"
                            : "sc-model-status"
                    }
                  >
                    <i
                      className={
                        option.status === "ready"
                          ? "sc-led"
                          : option.status === "mismatch"
                            ? "sc-led is-warn"
                            : "sc-led is-off"
                      }
                    />
                    {option.status === "ready"
                      ? option.priceStroops
                        ? `${option.money.meter(option.priceStroops)} ${option.money.unit}`
                        : "Ready"
                      : option.status === "checking"
                        ? "Checking…"
                        : option.status === "mismatch" && option.endpointInfo
                          ? `Slot #${option.endpointInfo.model_slot} live`
                          : "Offline"}
                  </span>
                  {option.hasCustomEndpoint && (
                    <small className="sc-model-endpoint-tag">Custom URL</small>
                  )}
                </span>
              </button>
            );
          })}
        </div>
        {channel && pendingOption && (
          <div className="sc-model-handoff" role="region" aria-label="Switch model for new chat">
            <strong>Switch to {pendingOption.descriptor.name}?</strong>
            <p>
              Channel #{String(channel.channelId)} is locked on Stellar to{" "}
              {chat.activeModel.shortName} (Slot #{channel.model.modelSlot}). Start a fresh chat or
              branch this conversation onto a new channel.
            </p>
            <div className="sc-row">
              <button
                type="button"
                className="sc-primary"
                disabled={chat.busy}
                onClick={() => {
                  chat.newChatWithModel(pendingOption.slot);
                  setPendingSlot(null);
                  nav.go("stream");
                }}
              >
                New chat
                <Icon name="compose" size={15} />
              </button>
              {chat.current.turns.length > 0 && (
                <button
                  type="button"
                  className="sc-button"
                  disabled={chat.busy}
                  onClick={() => {
                    chat.branchWithModel(pendingOption.slot);
                    setPendingSlot(null);
                    nav.go("stream");
                  }}
                >
                  Branch thread
                  <Icon name="branch" size={15} />
                </button>
              )}
              <button
                type="button"
                className="sc-text-action"
                onClick={() => setPendingSlot(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
        {channel && pendingRelay && chat.info && (
          <div className="sc-model-handoff" role="region" aria-label="Switch model for new chat">
            <strong>Switch to {describeRelayModel(pendingRelay, chat.info).name}?</strong>
            <p>
              Channel #{String(channel.channelId)} is locked to {chat.activeModel.shortName}. Start
              a fresh chat or branch this conversation onto a new channel.
            </p>
            <div className="sc-row">
              <button
                type="button"
                className="sc-primary"
                disabled={chat.busy}
                onClick={() => {
                  chat.newChatWithRelayModel(pendingRelay.id);
                  setPendingRelayId(null);
                  nav.go("stream");
                }}
              >
                New chat
                <Icon name="compose" size={15} />
              </button>
              {chat.current.turns.length > 0 && (
                <button
                  type="button"
                  className="sc-button"
                  disabled={chat.busy}
                  onClick={() => {
                    chat.branchWithRelayModel(pendingRelay.id);
                    setPendingRelayId(null);
                    nav.go("stream");
                  }}
                >
                  Branch thread
                  <Icon name="branch" size={15} />
                </button>
              )}
              <button
                type="button"
                className="sc-text-action"
                onClick={() => setPendingRelayId(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
        {channel && !pendingOption && !pendingRelay && (
          <p className="sc-small">
            Channel #{String(channel.channelId)} stays on {chat.activeModel.shortName}. Select
            another model above to start or branch a new chat.
          </p>
        )}
      </div>

      {mismatchModel && (
        <div className="sc-model-mismatch-box">
          <Notice warning>
            This endpoint is serving {mismatchModel.name} (Slot #{mismatchModel.slot}), not Slot #
            {slot}.
          </Notice>
          <div className="sc-row">
            {!channel ? (
              <button
                type="button"
                className="sc-button"
                disabled={chat.busy}
                onClick={() => {
                  setPendingSlot(null);
                  chat.selectModel(mismatchModel.slot);
                }}
              >
                <Icon name="model" size={15} />
                Use live {mismatchModel.shortName}
              </button>
            ) : mismatchModel.slot !== channel.model.modelSlot ? (
              <button
                type="button"
                className="sc-button"
                disabled={chat.busy}
                onClick={() => {
                  chat.newChatWithModel(mismatchModel.slot);
                  setPendingSlot(null);
                  nav.go("stream");
                }}
              >
                <Icon name="compose" size={15} />
                New chat with {mismatchModel.shortName}
              </button>
            ) : null}
            {!inspected.boundToChannel && (
              <button
                type="button"
                className={
                  channel && mismatchModel.slot === channel.model.modelSlot
                    ? "sc-button"
                    : "sc-text-action"
                }
                onClick={() => startEditingUrl(true)}
              >
                <Icon name="network" size={15} />
                Set Slot #{slot} URL
              </button>
            )}
          </div>
        </div>
      )}

      <section className="sc-model-details" aria-label="Selected model details">
        <div className="sc-split">
          <div className="sc-model-heading-row">
            <h3>{descriptor.name}</h3>
            {isUnverified ? (
              <span className="sc-model-badge">UNVERIFIED_RELAY</span>
            ) : onChainVerified ? (
              <span className="sc-model-badge is-verified">Verified on-chain</span>
            ) : onChain ? (
              <span className="sc-model-badge">Registered on-chain</span>
            ) : null}
          </div>
          <span
            className="sc-kicker"
            title={liveInfo?.mock_mode ? "Simulated provider" : undefined}
          >
            {status}
          </span>
        </div>
        <p className="sc-mono sc-model-id">{descriptor.bedrockModelId ?? descriptor.modelId}</p>
        <dl className="sc-model-specs">
          <div className="sc-model-spec">
            <dt>Price / token</dt>
            <dd>{rateText}</dd>
          </div>
          <div className="sc-model-spec">
            <dt>{isUnverified ? "Verification" : "Architecture"}</dt>
            <dd>
              {isUnverified
                ? [
                    "Tier B · Unverified relay",
                    descriptor.region,
                    descriptor.maxContextTokens
                      ? `${Math.round(descriptor.maxContextTokens / 1000)}k ctx`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : `Slot #${slot} · ${layers}L · d=${dModel}`}
            </dd>
          </div>
          <div className="sc-model-spec">
            <dt>{isUnverified ? "Backend" : "GPU"}</dt>
            <dd>
              {isUnverified
                ? liveInfo?.gpu_name || descriptor.provider || "Amazon Bedrock"
                : liveInfo?.gpu_name || "Unavailable"}
            </dd>
          </div>
          <div className="sc-model-spec">
            <dt>{isUnverified ? "Relay root" : onChain ? "On-chain root" : "Expected root"}</dt>
            <dd>
              <span title={root}>{root ? truncateId(root) : "Unavailable"}</span>
              {root && <CopyButton value={root} label="Copy weights root" />}
            </dd>
          </div>
          <div className="sc-model-spec">
            <dt>{chat.externalProvider ? "External provider" : "Demo Testnet provider"}</dt>
            <dd>
              <a
                href={stellarExpertAccountUrl(chat.payoutAddress)}
                className="sc-link"
                target="_blank"
                rel="noreferrer"
              >
                {truncateId(chat.payoutAddress)}
                <Icon name="launch" size={13} />
              </a>
            </dd>
          </div>
          <div className="sc-model-spec">
            <dt>Buyer · HTTP 402</dt>
            <dd>
              {buyer ? truncateId(buyer) : "Connect wallet"} ·{" "}
              {inspected.boundToChannel ? "Accepted" : "On first send"}
            </dd>
          </div>
        </dl>
      </section>
      <div className="sc-field sc-model-url-field" ref={endpointRef}>
        <div className="sc-split">
          <span>
            Provider URL
            {inspected.hasCustomEndpoint ? ` · Slot #${slot}` : " · Shared default"}
          </span>
          {!inspected.boundToChannel && !editingUrl && (
            <button
              type="button"
              className="sc-text-action sc-mint"
              onClick={() => startEditingUrl(false)}
            >
              Edit URL
            </button>
          )}
        </div>
        {editingUrl ? (
          <div className="sc-model-endpoint">
            <input
              type="url"
              aria-label={`Provider URL for Slot #${slot}`}
              placeholder={chat.config.opmlWorkerUrl}
              value={urlDraft}
              onChange={(e) => {
                setUrlDraft(e.target.value);
                setUrlError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  saveUrl();
                } else if (e.key === "Escape") {
                  e.stopPropagation();
                  setEditingUrl(false);
                }
              }}
            />
            {urlError && (
              <p role="alert" className="sc-small sc-gold">
                {urlError}
              </p>
            )}
            <div className="sc-row">
              <button type="button" className="sc-button" onClick={saveUrl}>
                Save URL
              </button>
              {inspected.hasCustomEndpoint && (
                <button
                  type="button"
                  className="sc-text-action"
                  onClick={() => {
                    chat.setModelEndpoint(slot, "");
                    setEditingUrl(false);
                  }}
                >
                  Use shared default
                </button>
              )}
              <button
                type="button"
                className="sc-text-action"
                onClick={() => setEditingUrl(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <span className="sc-mono sc-model-url-value">{inspected.workerUrl}</span>
        )}
      </div>
      {!pinned && !loading && !available && !mismatchModel && (
        <Notice warning>
          {liveInfo?.ready
            ? "The provider didn’t quote a valid token rate."
            : "The model is unavailable."}{" "}
          Check the provider URL in Settings or try again.
        </Notice>
      )}
      <details className="sc-disclosure sc-cli">
        <summary>
          Use in code
          <Icon name="down" size={16} />
        </summary>
        <p>
          {isUnverified
            ? "Each Tier B relay receipt commits SHA-256 prompt and response hashes (no OPML layer trace). After building the CLI, run this from the repository root to open a separate Testnet channel."
            : `Each receipt commits ${layers} layer hashes (up to 256 context tokens). After building the CLI, run this from the repository root to open a separate Testnet channel.`}
        </p>
        <code>{command}</code>
        <p className="sc-small">
          Set SC_PROVIDER and SC_PROMPT locally. The example leaves your conversation out.
        </p>
        <CopyButton value={command} showLabel label="Copy command" />
      </details>
      <div className="sc-actions sc-model-footer">
        <div className="sc-row">
          {!pinned && (
            <button type="button" className="sc-text-action" disabled={loading} onClick={reprobe}>
              <Icon name="refresh" size={15} className={loading ? "sc-spin" : ""} />
              Check again
            </button>
          )}
          <button type="button" className="sc-text-action" onClick={() => nav.show("config")}>
            <Icon name="tune" size={15} />
            Settings
          </button>
        </div>
        {!pendingOption && !pendingRelay && <DismissButton className="sc-button">Done</DismissButton>}
      </div>
    </>
  );
}

function Settings({ chat, nav, panel }: Props) {
  const { settings } = chat.current;
  const maxLayer = Math.max(0, chat.activeModel.numLayers - 1);
  const maxRow = Math.max(0, chat.activeModel.dModel - 1);
  const maxTokensCap = chat.maxTokensCap;
  const [limit, setLimit] = useState(String(settings.maxTokens));
  const [cadence, setCadence] = useState(settings.cadence);
  const [fraud, setFraud] = useState(chat.isRelay ? false : settings.fraud);
  const [layer, setLayer] = useState(String(Math.min(settings.layer, maxLayer)));
  const [row, setRow] = useState(String(Math.min(settings.row, maxRow)));
  const [promptMode, setPromptMode] = useState<SystemPromptMode>(
    settings.systemPromptMode ?? "default",
  );
  const [customPrompt, setCustomPrompt] = useState(settings.customSystemPrompt ?? "");
  const defaultPromptPreview = buildDefaultSystemPrompt({
    modelId: chat.isRelay ? chat.selectedRelayModel : chat.activeModel.modelId,
    modelName: chat.activeModel.name,
    provider: chat.isRelay ? chat.selectedRelaySpec?.provider : undefined,
  });
  useEffect(() => {
    setLayer((prev) => (/^\d+$/.test(prev) && Number(prev) > maxLayer ? String(maxLayer) : prev));
    setRow((prev) => (/^\d+$/.test(prev) && Number(prev) > maxRow ? String(maxRow) : prev));
  }, [maxLayer, maxRow]);
  useEffect(() => {
    if (chat.isRelay && fraud) setFraud(false);
  }, [chat.isRelay, fraud]);
  const valid = (v: string, low: number, max: number) =>
    /^\d+$/.test(v) && Number(v) >= low && Number(v) <= max;
  const validLimit = valid(limit, 1, maxTokensCap);
  const test = panel === "dispute";
  const effectiveFraud = chat.isRelay ? false : fraud;
  const invalidTest = effectiveFraud && (!valid(layer, 0, maxLayer) || !valid(row, 0, maxRow));
  const invalid = invalidTest || !validLimit;
  const close = () => nav.show(null);
  const editable = !chat.busy && !chat.current.settlement && !chat.current.expiredRefund;
  function apply() {
    if (invalid || !editable) return;
    chat.change({
      maxTokens: Number(limit),
      cadence,
      fraud: effectiveFraud,
      systemPromptMode: promptMode,
      customSystemPrompt: promptMode === "custom" ? customPrompt : settings.customSystemPrompt,
      ...(effectiveFraud ? { layer: Number(layer), row: Number(row) } : {}),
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
          {chat.isRelay ? (
            <Notice warning>
              OPML fraud disputes are unavailable on Tier B unverified relays. Switch to a Tier A
              vLLM OPML gateway to run dispute tests.
            </Notice>
          ) : (
            <p>
              Ask the provider for a deliberately altered trace on the next reply. Use that receipt
              to challenge the result on Stellar Testnet.
            </p>
          )}
          <div className="sc-choices">
            <button
              aria-pressed={!effectiveFraud}
              disabled={!editable}
              onClick={() => setFraud(false)}
            >
              Normal
            </button>
            <button
              aria-pressed={effectiveFraud}
              disabled={!editable || chat.isRelay}
              onClick={() => setFraud(true)}
            >
              Mismatch next turn
            </button>
          </div>
          {effectiveFraud && (
            <>
              <div className="sc-row sc-flex">
                <label className="sc-field">
                  Layer (0–{maxLayer})
                  <input
                    type="number"
                    min={0}
                    max={maxLayer}
                    disabled={!editable}
                    value={layer}
                    onChange={(e) => setLayer(e.target.value)}
                  />
                </label>
                <label className="sc-field">
                  Row (0–{maxRow})
                  <input
                    type="number"
                    min={0}
                    max={maxRow}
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
                  Test mismatch on the next reply only. A successful dispute will{" "}
                  {chat.fromVault
                    ? "cancel payment for every reply on the same lease."
                    : "close the entire channel."}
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
                  max={maxTokensCap}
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
                  ? `Up to ${chat.money.meter(replyCap(Number(limit), chat.price, chat.remaining))} ${chat.money.unit} at this token limit. `
                  : "Cost available when the provider connects. ")}
              Choose 1 to {maxTokensCap.toLocaleString("en-US")} tokens.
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
          <div className="sc-stack">
            <strong>System prompt</strong>
            <div className="sc-choices">
              {(
                [
                  ["default", "Starcast"],
                  ["custom", "Custom"],
                  ["off", "Off"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  disabled={!editable}
                  aria-pressed={promptMode === mode}
                  onClick={() => setPromptMode(mode)}
                >
                  {label}
                </button>
              ))}
            </div>
            {promptMode === "default" && (
              <>
                <p className="sc-small">
                  Anchors model identity, today’s date, and concise Markdown formatting (~95 tokens).
                </p>
                <details className="sc-disclosure sc-prompt-preview">
                  <summary>Preview default prompt</summary>
                  <pre>{defaultPromptPreview}</pre>
                </details>
              </>
            )}
            {promptMode === "custom" && (
              <>
                <textarea
                  className="sc-sheet-textarea"
                  aria-label="Custom system prompt"
                  rows={4}
                  maxLength={4000}
                  disabled={!editable}
                  value={customPrompt}
                  onChange={(e) => setCustomPrompt(e.target.value)}
                  placeholder="Write custom instructions for the model…"
                />
                <p className="sc-small">
                  Sent as the system message before Turn 1. Leave blank to send no system message.
                </p>
              </>
            )}
            {promptMode === "off" && (
              <p className="sc-small">
                Raw model mode. Sends only your conversation messages with no system prompt.
              </p>
            )}
          </div>
          <div className="sc-settings-links">
            <PanelLink
              icon="model"
              detail={chat.activeModel.shortName}
              onClick={() => nav.show("model")}
            >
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
              detail={
                chat.isRelay
                  ? "Unavailable (Relay)"
                  : invalidTest
                    ? "Check values"
                    : effectiveFraud
                      ? "On"
                      : "Off"
              }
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
            <Fact label="Price per token">{chat.money.meter(chat.price)} {chat.money.unit}</Fact>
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
  const paid = nav.receiptStream
    ? chat.current.turns.find((t) => t.streamId === nav.receiptStream)
    : [...chat.current.turns].reverse().find((t) => t.payment && t.receipt);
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
          <Model {...props} />
        </Sheet>
      );
    case "vault":
      return <VaultDrawer chat={chat} nav={nav} wallet={wallet} />;
    case "channel":
      return chat.fromVault ? (
        <VaultDrawer chat={chat} nav={nav} wallet={wallet} />
      ) : !chat.current.channel ? (
        <DepositSheet chat={chat} onClose={close} />
      ) : (
        <Sheet title="Payment channel" icon="channel" onClose={close}>
          <Channel {...props} />
        </Sheet>
      );
    case "vouchers":
      if (paid?.payment) return <VaultReceipt chat={chat} nav={nav} turn={paid} />;
      return <Vouchers key={nav.receiptStream} chat={chat} nav={nav} />;
    case "receipt":
      if (paid?.payment) return <VaultReceipt chat={chat} nav={nav} turn={paid} />;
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
    case "settle": {
      if (!chat.current.channel) return <VaultDispute chat={chat} nav={nav} />;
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
          onClose={close}
        >
          <p>
            {chat.tampered
              ? `Challenge the mismatch on reply ${chat.tampered.turn_index}. If the judge proves it on Stellar, you recover the full deposit.`
              : channelTier === "UnverifiedRelay"
                ? `This ends the Tier B relay chat and settles ${settleTokens} tokens via unilateral relay close (initiate_relay_close → settle_channel).`
                : `This ends the chat and pays the provider for ${settleTokens} tokens.`}{" "}
            Keep this tab open until settlement finishes.
          </p>
          <dl>
            <Fact label="Channel tier">{channelTier}</Fact>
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
    case "dispute":
    case "settings":
      return <Settings {...props} />;
    default:
      return null;
  }
}
