import type { State } from "../state";
import { Live } from "./Live";
import { usdc, whole } from "./words";

/** What a device has done, earned and put at stake, as it changes. */
export function Figures({ id }: { id: string }) {
  const of = (state: State) => state.devices.find((d) => d.id === id);
  return (
    <dl className="sw-figures">
      <div>
        <dt>Words</dt>
        <dd>
          <Live read={(s) => whole(of(s)?.words ?? 0)} />
        </dd>
      </div>
      <div>
        <dt>Earned</dt>
        <dd>
          <Live read={(s) => usdc(of(s)?.earned ?? 0)} /> <small>USDC</small>
        </dd>
      </div>
      <div>
        <dt>Loses if it lies</dt>
        <dd className="sw-stake">
          <Live read={(s) => usdc(of(s)?.stake ?? 0)} /> <small>USDC</small>
        </dd>
      </div>
    </dl>
  );
}
