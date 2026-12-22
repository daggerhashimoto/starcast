import { useEffect, useRef, useState } from "react";
import { providerRate } from "../../lib/mpp";
import { isValidEndpointUrl, stellarExpertAccountUrl, truncateId } from "../../config/contracts";
import { PROOF, priceLabel } from "../../config/labels";
import { describeGatewayInfo, describeRelayModel, normalizeWorkerUrl } from "../../config/models";
import type { ModelOption } from "../../lib/useChats";
import type { MppRelayModelInfo } from "../../types/soroban";
import { CopyButton, DismissButton, Notice } from "../Controls";
import { Icon } from "../Icon";
import { amount } from "./Composer";
import type { PanelProps } from "./ChatPanels";

function optionStatusLabel(option: ModelOption, pinned: boolean) {
  if (pinned) return "Original provider";
  if (option.status === "checking") return "Checking…";
  if (option.status === "mismatch" && option.endpointInfo)
    return "Needs provider";
  if (option.status !== "ready") return "Unavailable";
  if (option.liveInfo?.mock_mode) return "Preview";
  return "Ready";
}

export function ModelPanel({ chat, nav, mppProbe, reprobe, wallet }: PanelProps) {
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
      ? priceLabel(relayPriceStroops)
      : "Unavailable"
    : inspected.priceStroops
      ? priceLabel(inspected.priceStroops, inspected.money)
      : inspected.status === "checking"
        ? "Checking…"
        : mismatchModel
          ? "Needs provider"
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
                        {isBound ? "This chat" : PROOF.UnverifiedRelay.label}
                      </span>
                    </span>
                    <span className="sc-model-meta">
                      {desc.summary}
                      {desc.maxContextTokens
                        ? ` · ${Math.round(desc.maxContextTokens / 1000)}k context`
                        : ""}
                    </span>
                  </span>
                  <span className="sc-model-state">
                    <span className="sc-model-status is-ready">
                      <i className="sc-led" />
                      {specPrice ? priceLabel(specPrice) : "Ready"}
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
                        ? "This chat"
                        : PROOF[option.descriptor.supportsOpmlDispute ? "OpmlVerified" : "UnverifiedRelay"].label}
                    </span>
                  </span>
                  <span className="sc-model-meta">
                    {option.descriptor.summary}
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
                        ? priceLabel(option.priceStroops, option.money)
                        : "Ready"
                      : option.status === "checking"
                        ? "Checking…"
                        : option.status === "mismatch" && option.endpointInfo
                          ? "Needs provider"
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
              {chat.activeModel.shortName}. Start a fresh chat or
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
            This provider serves {mismatchModel.name}, not {descriptor.name}.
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
                Set a provider for {descriptor.shortName}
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
              <span className="sc-model-badge">{PROOF.UnverifiedRelay.label}</span>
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
            <dt>Price</dt>
            <dd>{rateText}</dd>
          </div>
          <div className="sc-model-spec">
            <dt>{isUnverified ? "Runs in" : "Model size"}</dt>
            <dd>
              {isUnverified
                ? [
                    descriptor.region ?? "Provider’s cloud",
                    descriptor.maxContextTokens
                      ? `${Math.round(descriptor.maxContextTokens / 1000)}k context`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : `${layers} layers × ${dModel.toLocaleString("en-US")}`}
            </dd>
          </div>
          <div className="sc-model-spec">
            <dt>{isUnverified ? "Served by" : "GPU"}</dt>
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
            {inspected.hasCustomEndpoint ? " · This model only" : " · Shared default"}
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
              aria-label={`Provider URL for ${descriptor.name}`}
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
            ? "Each receipt commits to hashes of your prompt and the reply. After building the CLI, run this from the repository root to open a separate Testnet channel."
            : `Each receipt commits to ${layers} layer hashes (up to 256 context tokens). After building the CLI, run this from the repository root to open a separate Testnet channel.`}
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
