import type { FreeRelayHook, RelayModel } from "../hooks/index.js";
import { compact, number } from "./format.js";
import { daily } from "./relayWords.js";
import { Icon } from "./StarcastIcon.js";

const UNCENSORED_PATTERN = /uncensored|abliterated|obliterated/i;

export function isUncensoredOffering(offering: { service_id: string; aliases?: readonly string[] }): boolean {
  return UNCENSORED_PATTERN.test(offering.service_id) ||
    Boolean(offering.aliases?.some(alias => UNCENSORED_PATTERN.test(alias)));
}

export function UncensoredBadge() {
  return <span className="badge badge-uncensored" title="Modified to decline fewer requests">Uncensored</span>;
}

/** What the relay says a free model can do. */
export function RelayAbilities({ model, showUncensored = true }: { model: RelayModel; showUncensored?: boolean }) {
  return (
    <>
      {model.canSearch && <span className="badge">Web search</span>}
      {model.takesEffort && <span className="badge">Reasoning</span>}
      {showUncensored && model.isUncensored && <UncensoredBadge />}
    </>
  );
}

// A seller model ID cannot start with @. A free and a paid model can share a display name.
export const freeSavedId = (model: RelayModel) => "@" + model.id;

export function SaveModel({ name, saved, toggle }: { name: string; saved: boolean; toggle: () => void }) {
  return (
    <button type="button" className="save-model" aria-label={`Save ${name}`} aria-pressed={saved}
      title={saved ? "Remove from saved" : "Save model"} onClick={toggle}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill={saved ? "currentColor" : "none"} aria-hidden="true">
        <path d="M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

export function FreeModelRow({ model, relay, chosen, saved, toggle, startChat }: {
  model: RelayModel; relay: FreeRelayHook; chosen: boolean; saved: boolean; toggle: () => void; startChat: (id: string) => void;
}) {
  const allowance = relay.allowance(model);
  const quota = relay.quota(model);
  return (
    <tr className="free-row" data-chosen={chosen}>
      <th scope="row">
        <span className="free-name">{model.name}{chosen && <Icon name="check" size={14} />}{model.isUncensored && <UncensoredBadge />}</span>
        <small>{quota ? `${number(quota.turnsLeft)} left today` : daily(allowance)}</small>
      </th>
      <td className="task-price" data-title="Cost">Free</td>
      <td data-title="Context">{compact(model.contextTokens)}</td>
      <td colSpan={4} className="free-details">
        <div>
          {allowance && <span className="reply-size">{number(allowance.maxTokens)} tokens<span> per reply</span></span>}
          <RelayAbilities model={model} showUncensored={false} />
        </div>
      </td>
      <td className="row-action">
        <SaveModel name={model.name} saved={saved} toggle={toggle} />
        <button type="button" className="btn compact" aria-label={`Chat free with ${model.name}`}
          disabled={quota?.turnsLeft === 0} onClick={() => startChat(model.id)}>Chat<Icon name="send" size={14} /></button>
      </td>
    </tr>
  );
}
