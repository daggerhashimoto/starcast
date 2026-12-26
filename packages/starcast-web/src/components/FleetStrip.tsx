import type { DirectoryHook, V2ChatHook } from "../hooks/index.js";
import { gpuName, gpuSpecs, number, rate } from "./format.js";
import { Icon } from "./StarcastIcon.js";

/** The GPUs that answer right now. Choosing one makes it the model of the new chat. */
export function FleetStrip({ directory, chat }: { directory: DirectoryHook; chat: V2ChatHook }) {
  const offerings = directory.offerings.filter(item => item.isReachable);
  if (offerings.length === 0) {
    return directory.loading ? (
      <div className="fleet" aria-hidden="true"><div className="fleet-node cut waiting" /><div className="fleet-node cut waiting" /></div>
    ) : null;
  }
  return (
    <div className="fleet" role="group" aria-label="GPUs online now">
      {offerings.map(item => {
        const { offering } = item;
        return (
          <button type="button" key={item.id} className="fleet-node cut" aria-pressed={chat.selectedOffering?.id === item.id}
            onClick={() => chat.selectModel(item.id)}>
            <span className="fleet-gpu">
              <span className="dot live" /><strong>{gpuName(item)}</strong><span>{gpuSpecs(item)}</span>
              <Icon name={item.supportsE2ee ? "guard" : "exposed"} size={14} className={item.supportsE2ee ? "positive" : "warning"}
                label={item.supportsE2ee ? "Encrypted" : "Plaintext"} />
            </span>
            <span className="fleet-model truncate">{offering.service_id}</span>
            <span className="fleet-facts mono">
              <span>{number(item.tokensPerSec)} tok/s</span>
              <span>{rate(offering.pricing_nusd.input)} in</span><span>{rate(offering.pricing_nusd.output)} out</span>
            </span>
          </button>
        );
      })}
      <a className="fleet-all cut" href="#models">All sellers<Icon name="send" size={14} /></a>
    </div>
  );
}
