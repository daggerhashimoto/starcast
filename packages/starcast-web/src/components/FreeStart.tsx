import type { FreeRelayHook } from "../hooks/index.js";
import { daily, firstFree } from "./relayWords.js";
import { Icon } from "./StarcastIcon.js";
import { RelayBadge } from "./ui.js";

/** The way in without a wallet. It says what it is before anybody types. */
export function FreeStart({ relay, choose }: { relay: FreeRelayHook; choose: (id: string) => void }) {
  const model = firstFree(relay.models);
  if (!model?.guest) return null;
  return (
    <button type="button" className="free-start cut" onClick={() => choose(model.id)}>
      <Icon name="relay" size={22} />
      <span className="free-text">
        <strong>Chat free right away</strong>
        <span>{daily(model.guest)}, no wallet</span>
      </span>
      <RelayBadge />
      <Icon name="send" size={16} className="next" />
    </button>
  );
}
