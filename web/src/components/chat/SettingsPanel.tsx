import { useEffect, useState } from "react";
import { PROOF } from "../../config/labels";
import { replyCap } from "../../lib/mppChat";
import type { ChatController } from "../../lib/useChats";
import { buildDefaultSystemPrompt, type SystemPromptMode } from "../../lib/systemPrompt";
import { DismissButton, Notice, PanelLink, Sheet } from "../Controls";
import { Icon } from "../Icon";
import type { PanelProps } from "./ChatPanels";

export function SettingsPanel({ chat, nav, panel }: PanelProps) {
  const { settings } = chat.current;
  const maxLayer = Math.max(0, chat.activeModel.numLayers - 1);
  const maxRow = Math.max(0, chat.activeModel.dModel - 1);
  const maxTokensCap = chat.maxTokensCap;
  const [limit, setLimit] = useState(String(settings.maxTokens));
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
              Replies from this relay can’t be disputed. To run this test, switch to a model marked
              “{PROOF.OpmlVerified.label}”.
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
                    ? "cancel payment for every reply this provider hasn’t been paid for yet."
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

export function HistoryPreference({ chat }: { chat: ChatController }) {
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
