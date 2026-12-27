import type { FreeRelayHook, RelayModel } from "../hooks/index.js";
import { compact } from "./format.js";
import { daily, replyLimit } from "./relayWords.js";
import { Icon } from "./StarcastIcon.js";
import { RelayBadge } from "./ui.js";

/** What the relay says a free model can do. */
export function RelayAbilities({ model }: { model: RelayModel }) {
  return (
    <>
      {model.canSearch && <span className="badge"><Icon name="globe" size={12} />Web search</span>}
      {model.takesEffort && <span className="badge">Reasoning</span>}
      {model.isUncensored && <span className="badge" title="Altered to refuse less">Uncensored</span>}
    </>
  );
}

/** The free models next to those for sale, and plainly not one of them. */
export function RelayModels({ relay, models, selected, startChat }: {
  relay: FreeRelayHook; models: RelayModel[]; selected?: string; startChat: (id: string) => void;
}) {
  return (
    <section className="relay-models" aria-labelledby="relay-title">
      <div className="relay-intro">
        <h2 id="relay-title">Free on the relay</h2>
        <RelayBadge />
        <p>No wallet and no payment. Starcast’s relay reads each message to pass it on, so take a paid GPU for anything private.</p>
      </div>
      <ul className="relay-cards" aria-label="Free relay models">
        {models.map(model => {
          const allowance = relay.allowance(model);
          return (
            <li key={model.id} className="relay-card cut" data-chosen={model.id === selected}>
              <h3>{model.name}</h3>
              <p>{[daily(allowance), replyLimit(allowance), `${compact(model.contextTokens)} context`].filter(Boolean).join(" · ")}</p>
              <div className="badges"><RelayAbilities model={model} /></div>
              <button type="button" className="btn secondary compact" aria-label={`Chat free with ${model.name}`}
                onClick={() => startChat(model.id)}>Chat free <Icon name="send" size={14} /></button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
