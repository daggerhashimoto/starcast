import type { Catch } from "../state";
import { timeLeft } from "./calls";
import { Clock, inWords, useSeconds } from "./Clock";

/** What the contract waits for, second by second. A screen reader says it only once. */
export function TimeLeft({ call, name }: { call: Catch; name: string }) {
  useSeconds();
  const time = timeLeft(call);
  if (!time) return `Stellar calls ${name}`;
  if (!time.left) return `${name}’s time is up`;
  return (
    <>
      <span aria-hidden="true">
        {name} has <Clock until={call.until!} /> to show its work
      </span>
      <span className="sr-only">
        {name} has {inWords(time.all)} to show its work
      </span>
    </>
  );
}
