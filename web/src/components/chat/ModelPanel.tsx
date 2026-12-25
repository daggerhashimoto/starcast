import { useCallback, useEffect, useRef, useState } from "react";
import { isValidEndpointUrl, stellarExpertAccountUrl, truncateId } from "../../config/contracts";
import { PROOF, inputRate, priceLabel, publishedRate } from "../../config/labels";
import { providerRate } from "../../lib/mpp";
import { describeGatewayInfo, normalizeWorkerUrl } from "../../config/models";
import { CopyButton, DismissButton, Notice } from "../Controls";
import { Icon } from "../Icon";
import { amount } from "./Composer";
import type { PanelProps } from "./ChatPanels";
import {
  choicePrice,
  pickModel,
  switchModel,
  useModelChoices,
  type ModelChoice,
} from "./modelChoices";
import { listKeys, ModelGroups, ModelSearch, useModelFilter, useReveal } from "./ModelList";

export function ModelPanel({ chat, nav, mppProbe, reprobe, wallet }: PanelProps) {
  const channel = chat.current.channel;
  const choices = useModelChoices(chat);
  const filter = useModelFilter(choices);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [editingUrl, setEditingUrl] = useState(false);
  const [urlDraft, setUrlDraft] = useState("");
  const [urlError, setUrlError] = useState("");
  const [showDetails, setShowDetails] = useState(false);
  const endpointRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const active = choices.find((choice) => choice.selected) ?? choices[0];
  const pending = channel
    ? choices.find((choice) => choice.key === pendingKey && !choice.selected)
    : undefined;
  const shown = pending ?? active;
  const option = shown && chat.modelOptions.find(({ slot }) => slot === shown.slot);

  useEffect(() => {
    setEditingUrl(false);
    setUrlError("");
  }, [shown?.key]);

  // A model without a provider is fixed in the technical details, so they open. They stay open
  // after the fix, to show what the new provider reports.
  const needsProvider = !!option && !option.loading && option.status === "mismatch";
  useEffect(() => {
    if (needsProvider) setShowDetails(true);
  }, [needsProvider]);

  const latest = useRef(chat);
  latest.current = chat;
  const pick = useCallback((choice: ModelChoice) => {
    const chat = latest.current;
    if (chat.busy) return;
    if (chat.current.channel) setPendingKey(choice.selected ? null : choice.key);
    else pickModel(chat, choice);
  }, []);

  const long = filter.searchable;
  useReveal(listRef, filter, pending?.key);

  if (!shown || !option) return null;

  const { model, disputable } = shown;
  const { onChain, liveInfo, endpointInfo, slot, loading } = option;
  const isRelay =
    model.verificationMode === "unverified_relay" || (shown === active && chat.isRelay);
  const root =
    liveInfo?.weights_root ??
    onChain?.modelWeightsRootHex ??
    model.weightsRoot ??
    chat.config.deepseekWeightsRoot;
  const onChainVerified =
    !isRelay &&
    !!onChain &&
    !!liveInfo &&
    onChain.modelSlot === liveInfo.model_slot &&
    onChain.modelWeightsRootHex.toLowerCase() === liveInfo.weights_root.toLowerCase() &&
    onChain.numLayers === liveInfo.num_layers &&
    onChain.dModel === liveInfo.d_model;
  const buyer = channel?.buyer.address ?? wallet.address;
  const pinned =
    option.boundToChannel &&
    !liveInfo &&
    !!mppProbe.mppInfo &&
    normalizeWorkerUrl(channel!.config.opmlWorkerUrl) !==
      normalizeWorkerUrl(chat.config.opmlWorkerUrl);
  const mismatchModel =
    !isRelay && option.status === "mismatch" && endpointInfo
      ? describeGatewayInfo(endpointInfo)
      : null;
  const available = !!shown.price || (!isRelay && providerRate(liveInfo) > 0n);
  // A provider that charges in another token shows its own rate.
  const price = shown.price
    ? choicePrice(shown)
    : available && option.priceStroops && !option.money.isPayment
      ? priceLabel(option.priceStroops, option.money)
      : null;
  const status = pinned
    ? "Original provider"
    : liveInfo?.mock_mode
      ? "Simulated provider"
      : shown.status;
  const command = `node cli/dist/index.js stream \\
  --provider "\${SC_PROVIDER:?}" \\
  --budget ${amount(chat.nextDeposit)} --max-tokens ${chat.current.settings.maxTokens} \\
  --prompt "\${SC_PROMPT:?}"`;

  function startEditingUrl(scroll = false) {
    setShowDetails(true);
    setUrlDraft(option!.workerUrl);
    setUrlError("");
    setEditingUrl(true);
    requestAnimationFrame(() => {
      const field = endpointRef.current;
      const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (scroll) field?.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "nearest" });
      field?.querySelector("input")?.focus({ preventScroll: true });
    });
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

  function startWith(choice: ModelChoice, branch: boolean) {
    switchModel(chat, choice, branch);
    setPendingKey(null);
    nav.go("stream");
  }

  return (
    <>
      <section className="sc-model-lead" aria-label="Selected model details">
        <div>
          <h3>{model.name}</h3>
          <p className={`sc-model-price${price ? "" : " is-off"}`}>
            {price ?? (pinned ? status : shown.status)}
            {shown.price && shown.money.isPayment && <small> / 1M tokens</small>}
          </p>
        </div>
        <p>
          {shown.price && shown.money.isPayment && (
            <>
              {shown.usageRates
                ? `You pay for output as it arrives. Input, at ${inputRate(shown.usageRates)}, and hidden thinking are added at the end, even if you stop the reply. `
                : `You pay for output tokens only. Input is ${publishedRate(0)}. `}
            </>
          )}
          <strong className={disputable ? "sc-mint" : undefined}>
            {PROOF[disputable ? "OpmlVerified" : "UnverifiedRelay"].label}.
          </strong>{" "}
          {PROOF[disputable ? "OpmlVerified" : "UnverifiedRelay"].detail}
          {model.abliterated && (
            <>
              {" "}
              <strong>Abliterated:</strong> trained not to refuse, so check its answers.
            </>
          )}
        </p>
      </section>

      {mismatchModel && (
        <div className="sc-model-mismatch-box">
          <Notice warning>
            This provider serves {mismatchModel.name}, not {model.name}.
          </Notice>
          <div className="sc-row">
            {!channel ? (
              <button
                type="button"
                className="sc-button"
                disabled={chat.busy}
                onClick={() => chat.selectModel(mismatchModel.slot)}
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
                  setPendingKey(null);
                  nav.go("stream");
                }}
              >
                <Icon name="compose" size={15} />
                New chat with {mismatchModel.shortName}
              </button>
            ) : null}
            {!option.boundToChannel && (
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
                Set a provider for {model.shortName}
              </button>
            )}
          </div>
        </div>
      )}
      {!pinned && !loading && !available && !mismatchModel && (
        <Notice warning>
          {liveInfo?.ready
            ? "The provider didn’t quote a valid token rate."
            : "The model is unavailable."}{" "}
          Check the provider URL in Settings or try again.
        </Notice>
      )}

      <div
        className={`sc-model-switch${long ? " is-long" : ""}`}
        onKeyDown={(e) =>
          listKeys(e, listRef.current, long ? searchRef.current : null, { click: true })
        }
      >
        {long && <ModelSearch filter={filter} input={searchRef} onEnter={pick} />}
        <div ref={listRef} className="sc-model-rows" role="radiogroup" aria-label="Choose model">
          <ModelGroups
            filter={filter}
            role="radio"
            dense={long}
            pendingKey={pending?.key}
            disabled={chat.busy}
            onPick={pick}
          />
        </div>
        {channel &&
          (pending ? (
            <div className="sc-menu-handoff" role="region" aria-label="Switch model for new chat">
              <p>
                This chat’s deposit is locked to {chat.activeModel.shortName}. Start another chat
                with <strong>{pending.model.shortName}</strong>?
              </p>
              <div className="sc-row">
                <button
                  type="button"
                  className="sc-primary"
                  disabled={chat.busy}
                  onClick={() => startWith(pending, false)}
                >
                  New chat
                  <Icon name="compose" size={15} />
                </button>
                {chat.current.turns.length > 0 && (
                  <button
                    type="button"
                    className="sc-button"
                    disabled={chat.busy}
                    onClick={() => startWith(pending, true)}
                  >
                    Branch thread
                    <Icon name="branch" size={15} />
                  </button>
                )}
                <button
                  type="button"
                  className="sc-text-action"
                  onClick={() => setPendingKey(null)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <p className="sc-model-locked">
              This chat stays on {chat.activeModel.shortName}. Pick another model to start or branch
              a new chat.
            </p>
          ))}
      </div>

      <details
        className="sc-disclosure sc-model-tech"
        open={showDetails}
        onToggle={(e) => setShowDetails(e.currentTarget.open)}
      >
        <summary>
          Technical details
          <Icon name="down" size={16} />
        </summary>
        <div className="sc-model-url" ref={endpointRef}>
          <div className="sc-split">
            <span>
              Provider URL
              {option.hasCustomEndpoint ? " · This model only" : " · Shared default"}
            </span>
            {!option.boundToChannel && !editingUrl && (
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
            <div className="sc-model-endpoint sc-field">
              <input
                type="url"
                aria-label={`Provider URL for ${model.name}`}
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
                    // Leaves the field. The panel stays open.
                    e.preventDefault();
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
                {option.hasCustomEndpoint && (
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
            <span className="sc-mono">{option.workerUrl}</span>
          )}
        </div>
        <dl className="sc-model-facts">
          <div>
            <dt>Model ID</dt>
            <dd className="sc-mono">{model.bedrockModelId ?? model.modelId}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>{status}</dd>
          </div>
          {!isRelay && onChain && (
            <div>
              <dt>Registration</dt>
              <dd className={onChainVerified ? "sc-mint" : undefined}>
                {onChainVerified ? "Matches its Stellar registration" : "Registered on Stellar"}
              </dd>
            </div>
          )}
          <div>
            <dt>{isRelay ? "Runs in" : "Model size"}</dt>
            <dd>
              {isRelay
                ? [model.region ?? "Provider’s cloud", shown.context && `${shown.context} context`]
                    .filter(Boolean)
                    .join(" · ")
                : `${model.numLayers} layers × ${model.dModel.toLocaleString("en-US")}`}
            </dd>
          </div>
          <div>
            <dt>{isRelay ? "Served by" : "GPU"}</dt>
            <dd>
              {liveInfo?.gpu_name ||
                (isRelay ? model.provider || "Amazon Bedrock" : "Unavailable")}
            </dd>
          </div>
          <div>
            <dt>{isRelay ? "Relay root" : onChain ? "On-chain root" : "Expected root"}</dt>
            <dd className="sc-mono">
              <span title={root}>{root ? truncateId(root) : "Unavailable"}</span>
              {root && <CopyButton value={root} label="Copy weights root" />}
            </dd>
          </div>
          <div>
            <dt>{chat.externalProvider ? "External provider" : "Demo Testnet provider"}</dt>
            <dd className="sc-mono">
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
          {channel && (
            <div>
              <dt>Channel for this chat</dt>
              <dd className="sc-mono">#{String(channel.channelId)}</dd>
            </div>
          )}
          <div>
            <dt>Buyer · HTTP 402</dt>
            <dd>
              <span className="sc-mono">{buyer ? truncateId(buyer) : "Connect wallet"}</span> ·{" "}
              {option.boundToChannel ? "Accepted" : "On first send"}
            </dd>
          </div>
        </dl>
      </details>
      <details className="sc-disclosure sc-cli sc-model-code">
        <summary>
          Use in code
          <Icon name="down" size={16} />
        </summary>
        <p>
          {isRelay
            ? "Each receipt commits to hashes of your prompt and the reply. After building the CLI, run this from the repository root to open a separate Testnet channel."
            : `Each receipt commits to ${model.numLayers} layer hashes (up to 256 context tokens). After building the CLI, run this from the repository root to open a separate Testnet channel.`}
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
        {!pending && <DismissButton className="sc-button">Done</DismissButton>}
      </div>
    </>
  );
}
