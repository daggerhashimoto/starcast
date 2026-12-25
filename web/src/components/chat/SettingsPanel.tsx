import { useEffect, useId, useState } from "react";
import { PROOF } from "../../config/labels";
import type { ChatController } from "../../lib/useChats";
import { buildDefaultSystemPrompt, type SystemPromptMode } from "../../lib/systemPrompt";
import { DismissButton, Notice, Sheet } from "../Controls";
import { Icon, type IconName } from "../Icon";
import type { PanelProps } from "./ChatPanels";
import "../../styles/settings.css";

/** A link to another panel, with one line about what is there. */
function SettingLink({
  icon,
  title,
  about,
  value,
  onClick,
}: {
  icon: IconName;
  title: string;
  about: string;
  value?: string;
  onClick: () => void;
}) {
  const id = useId();
  return (
    <button
      type="button"
      className="sc-setting-link"
      aria-labelledby={id}
      aria-describedby={`${id}-about ${id}-value`}
      onClick={onClick}
    >
      <Icon name={icon} size={18} />
      <span>
        <strong id={id}>{title}</strong>
        <span id={`${id}-about`}>{about}</span>
      </span>
      <span id={`${id}-value`} className="sc-setting-value">
        {value}
      </span>
      <Icon name="down" size={13} className="sc-next" />
    </button>
  );
}

/** The dispute test in three steps. The first one lights up once the test is on. */
function DisputeSteps({ on, fromVault }: { on: boolean; fromVault: boolean }) {
  const steps = [
    [
      "Ask for a wrong calculation",
      "The provider changes one number in the calculation behind your next reply.",
    ],
    ["Catch it", "The receipt shows where the numbers don’t match, and a Dispute button appears."],
    [
      "Get your money back",
      `Stellar checks the step that doesn’t match and returns ${
        fromVault ? "the payment to your vault" : "your whole deposit"
      }.`,
    ],
  ];
  return (
    <ol className={on ? "sc-dispute-steps is-on" : "sc-dispute-steps"}>
      {steps.map(([title, about]) => (
        <li key={title}>
          <strong>{title}</strong>
          <span>{about}</span>
        </li>
      ))}
    </ol>
  );
}

export function SettingsPanel({ chat, nav, panel }: PanelProps) {
  const limitId = useId();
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
      className="sc-settings-sheet"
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
          <div className="sc-stack">
            <h3 className="sc-setting-lead">See a wrong calculation get caught</h3>
            <p>
              A practice run with test money. You ask for a mistake on purpose, then prove it and
              take your money back.
            </p>
          </div>
          {chat.isRelay && (
            <>
              <Notice warning>
                Replies from this relay can’t be disputed. To run this test, switch to a model
                marked “{PROOF.OpmlVerified.label}”.
              </Notice>
              <button className="sc-button" onClick={() => nav.show("model")}>
                <Icon name="model" size={16} />
                Choose a model
              </button>
            </>
          )}
          <DisputeSteps on={effectiveFraud} fromVault={chat.fromVault} />
          <div className="sc-choices" role="group" aria-label="Next reply">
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
              Mismatch on next reply
            </button>
          </div>
          {effectiveFraud && (
            <div className="sc-stack sc-mistake">
              <strong>Where to put the mistake</strong>
              <p>
                The model works through {maxLayer + 1} layers of numbers. Keep this spot or pick
                your own.
              </p>
              <div className="sc-row sc-flex">
                <label className="sc-field">
                  Layer (0–{maxLayer})
                  <input
                    type="number"
                    inputMode="numeric"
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
                    inputMode="numeric"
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
            </div>
          )}
        </>
      ) : (
        <>
          <section className="sc-setting">
            <label htmlFor={limitId}>Reply limit</label>
            <p id={limitId + "-about"}>
              The longest a reply can get{!chat.free && ", which also sets the most it can cost"}.
            </p>
            <div className="sc-limit">
              <span className="sc-control">
                <input
                  id={limitId}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={maxTokensCap}
                  value={limit}
                  aria-invalid={!validLimit}
                  aria-describedby={limitId + "-about"}
                  onChange={(e) => setLimit(e.target.value)}
                  disabled={!editable}
                />
                <span>tokens</span>
              </span>
              <p className={validLimit ? undefined : "sc-gold"} aria-live="polite">
                {validLimit &&
                  (chat.free ? (
                    <strong>Free</strong>
                  ) : !chat.price ? (
                    <strong>Cost available when the provider connects.</strong>
                  ) : (
                    // Measuring reads the whole conversation, so not on every token of a reply.
                    !chat.busy && (
                      <strong>
                        Up to{" "}
                        {chat.money.meter(chat.replyLimits(Number(limit), chat.remaining).cost)}{" "}
                        {chat.money.unit}
                      </strong>
                    )
                  ))}
                <span>Choose 1 to {maxTokensCap.toLocaleString("en-US")} tokens.</span>
              </p>
            </div>
          </section>
          <section className="sc-setting">
            <strong id={limitId + "-prompt"}>System prompt</strong>
            <p>Instructions the model reads before your first message.</p>
            <div className="sc-choices" role="group" aria-labelledby={limitId + "-prompt"}>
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
                <p>
                  Tells the model its name and today’s date, and asks for short, formatted answers.
                  Adds about 95 tokens.
                </p>
                <details className="sc-disclosure sc-prompt-preview">
                  <summary>
                    Preview default prompt
                    <Icon name="down" size={15} />
                  </summary>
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
                <p>Replaces Starcast’s instructions. Leave it blank to send none.</p>
              </>
            )}
            {promptMode === "off" && (
              <p>The model gets only your conversation, with no instructions from Starcast.</p>
            )}
          </section>
          <div className="sc-setting-links">
            <SettingLink
              icon="model"
              title="Model and provider"
              about="Who answers, and the price"
              value={chat.activeModel.shortName}
              onClick={() => nav.show("model")}
            />
            <SettingLink
              icon="guard"
              title="Privacy and data"
              about="Who can read this, and what is saved"
              value={
                chat.storage.unavailable
                  ? "Unavailable"
                  : chat.storage.remember
                    ? "Saving on"
                    : "Saving off"
              }
              onClick={() => nav.show("privacy")}
            />
            <SettingLink
              icon="network"
              title="Network and contracts"
              about="Where Starcast connects"
              onClick={() => nav.show("config")}
            />
            <SettingLink
              icon="dispute"
              title="Dispute test"
              about="Catch a wrong calculation on purpose"
              value={
                chat.isRelay
                  ? "Not on relays"
                  : invalidTest
                    ? "Check values"
                    : effectiveFraud
                      ? "On"
                      : "Off"
              }
              onClick={() => nav.show("dispute")}
            />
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
        browser profile can read them. Your vouchers aren’t included.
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
