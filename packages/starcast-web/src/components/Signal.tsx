import { memo } from "react";
import type { DirectoryOffering, OfferingTelemetry } from "../hooks/index.js";
import { scoreOf } from "./fleet.js";
import { number, percent } from "./format.js";
import { Icon, type IconName } from "./StarcastIcon.js";

interface SignalProps {
  item: DirectoryOffering | null;
  probe?: OfferingTelemetry;
  streaming: boolean;
  /** The next message will be end-to-end encrypted. Lights the lowest point on the rim. */
  locked: boolean;
}

/** The GPU in use, as points on the glass rim. They share the rim's box, so they stay on it at any size. */
export const Signal = memo(function Signal({ item, probe, streaming, locked }: SignalProps) {
  if (!item) return null;
  const points: { icon: IconName; label: string; value: string; lit?: boolean }[] = [
    { icon: "proof", label: "Secret Shopper", value: percent(scoreOf(item, probe)) },
    { icon: "meter", label: "Speed", value: `${number(item.tokensPerSec)} tok/s` },
    { icon: "stream", label: "First token", value: item.ttftMs === null ? "—" : `${number(item.ttftMs)} ms` },
    { icon: "guard", label: "Cipher", value: locked ? "AES-256-GCM" : "none", lit: locked },
  ];
  return (
    <div className="signal" data-state={streaming ? "streaming" : "idle"} data-locked={locked} aria-hidden="true">
      {points.map(({ icon, label, value, lit }) => (
        <div className="orbit-point" data-lit={lit} key={label}>
          <span className="orb"><Icon name={icon} size={21} /></span>
          <span className="orbit-label"><small>{label}</small><span>{value}</span></span>
        </div>
      ))}
    </div>
  );
});
