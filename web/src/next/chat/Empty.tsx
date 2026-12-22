import { Icon } from "../../components/Icon";
import { BOND, costOf, countTokens, model, scripts } from "../sim";
import { scriptFor, tokenize } from "../sim/scripts";
import { Fine } from "./Fine";

/** These prompts always get the same reply, so their usual price is known before you ask. */
function usual(prompt: string, modelId: string) {
  const m = model(modelId);
  const { reply, thinking } = scriptFor(prompt);
  return costOf(m, {
    input: countTokens(prompt),
    cached: 0,
    thinking: m.thinks ? thinking : 0,
    output: tokenize(reply).length,
  }).total;
}

export function Empty({
  modelId,
  canCheat,
  disabled,
  onAsk,
  onCheat,
  onRunOut,
  runOutCap,
}: {
  modelId: string;
  canCheat: boolean;
  disabled: boolean;
  onAsk: (prompt: string) => void;
  onCheat: () => void;
  onRunOut: (() => void) | null;
  runOutCap: number;
}) {
  return (
    <div className="nx-chat-empty">
      <h1>
        Know the price before you ask
        <span className="nx-chat-stop" aria-hidden="true" />
      </h1>
      <p className="nx-chat-lead">
        Pick one or write your own. You pay only for what gets read and written.
      </p>
      <ul className="nx-chat-menu" aria-label={`Things to ask, priced for ${model(modelId).name}`}>
        {scripts.map((script) => (
          <li key={script.label}>
            <button type="button" disabled={disabled} onClick={() => onAsk(script.prompt)}>
              <span className="nx-chat-dish">{script.prompt}</span>
              <span className="nx-chat-leader" aria-hidden="true" />
              <span className="nx-chat-price">
                <Fine key={modelId} units={usual(script.prompt, modelId)} /> <small>usually</small>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <h2>Or try to break it</h2>
      <ul className="nx-chat-menu is-experiment">
        <li>
          <button type="button" disabled={disabled || !canCheat} onClick={onCheat}>
            <span className="nx-chat-dish">
              <Icon name="dispute" size={17} />
              Make the provider cheat, then catch it
            </span>
            <span className="nx-chat-leader" aria-hidden="true" />
            <span className="nx-chat-price">
              <Fine units={BOND} /> <small>deposit</small>
            </span>
          </button>
        </li>
        {onRunOut && (
          <li>
            <button type="button" onClick={onRunOut}>
              <span className="nx-chat-dish">
                <Icon name="meter" size={17} />
                Run a tiny budget out of money
              </span>
              <span className="nx-chat-leader" aria-hidden="true" />
              <span className="nx-chat-price">
                <Fine units={runOutCap} /> <small>budget</small>
              </span>
            </button>
          </li>
        )}
      </ul>
    </div>
  );
}
