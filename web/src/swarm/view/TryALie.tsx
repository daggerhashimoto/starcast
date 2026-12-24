import { Icon } from "../../components/Icon";
import { chain, type State } from "../state";
import { isCalled } from "./calls";
import { useSwarm } from "./useSwarm";
import { isUnchecked } from "./words";

/** A good star for a lie. Only those of this page do that when somebody asks. One in the middle is best. */
function liarOf(state: State): string | undefined {
  const able = chain(state.devices).filter((d) => d.canLie && d.step === "ready");
  const others = able.filter((d) => d.id !== state.me);
  return (others[Math.floor(others.length / 2)] ?? able[0])?.id;
}

interface Props {
  away: boolean;
  onPick: (id: string) => void;
  onAdd: () => void;
}

/** Nobody has to believe that a lie is caught. Anybody can try it here. */
export function TryALie({ away, onPick, onAdd }: Props) {
  const liar = useSwarm(liarOf);
  const isMine = useSwarm((s) => s.me === liar);
  const nobodyWouldNotice = useSwarm(isUnchecked);
  const strangers = useSwarm((s) => chain(s.devices).some((d) => !d.here));
  // Whoever has seen a lie being caught may wonder about this.
  const wonders = useSwarm((s) => s.catches.length > 0 && !s.catches.some((c) => isCalled(c) || c.judge === "silent"));
  if (!liar && !nobodyWouldNotice) return null;
  return (
    <aside className="sw-try-a-lie" data-away={away || undefined}>
      <p>{wonders && liar ? "What if a liar just stays silent?" : `Don’t trust ${strangers ? "strangers" : "it"}? Good.`}</p>
      {liar ? (
        <button className="sc-button" onClick={() => onPick(liar)}>
          Make {isMine ? "your" : "a"} star lie
          <Icon name="spark" size={14} />
        </button>
      ) : (
        <p>
          <button className="sc-link" onClick={onAdd}>
            Add a device
          </button>
          , then one of them can lie.
        </p>
      )}
    </aside>
  );
}
