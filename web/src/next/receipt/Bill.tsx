import type { ReceiptData } from "../sim";

/** Dims the zeros in front, so a very small amount can be read at a glance. */
export function Digits({ children, className = "" }: { children: string; className?: string }) {
  const [, zeros = "", rest = children] = /^(−?\$0\.0*)(.*)$/.exec(children) ?? [];
  return (
    <span className={`nx-money nx-rcpt-digits ${className}`}>
      {zeros && <i>{zeros}</i>}
      {rest}
    </span>
  );
}

// Money here is a whole number of $0.000000000001, which holds one token at any price exactly.
const PLACES = 12;
const perToken = (dollarsPerMillion: number) => BigInt(Math.round(dollarsPerMillion * 1e6));
const fromUnits = (units: number) => BigInt(units) * 100_000n;

function write(value: bigint, places: number) {
  const digits = (value < 0n ? -value : value).toString().padStart(PLACES + 1, "0");
  const whole = BigInt(digits.slice(0, -PLACES)).toLocaleString("en-US");
  return `${value < 0n ? "−" : ""}$${whole}.${digits.slice(-PLACES, -PLACES + places || undefined)}`;
}
/** The full price, never rounded, or the multiplication next to it would look wrong. */
const price = (perMillion: number) => {
  const [whole, cents = ""] = perMillion.toFixed(6).replace(/0+$/, "").split(".");
  return `$${whole}${cents && `.${cents.padEnd(2, "0")}`}`;
};

/** Tokens times price, line by line, with enough digits that the column really adds up. */
export function Bill({ data }: { data: ReceiptData }) {
  const { usage, rates, voucher, proof } = data;
  const lines = [
    { name: "Reading the question", tokens: usage.input, rate: rates.input },
    {
      name: "Rereading the chat",
      tokens: usage.cached,
      rate: rates.cached ?? rates.input,
    },
    { name: "Thinking", tokens: usage.thinking, rate: rates.output },
    { name: "Writing the reply", tokens: usage.output, rate: rates.output },
  ].map((l) => ({ ...l, cost: BigInt(l.tokens) * perToken(l.rate) }));
  const used = lines.filter((l) => l.tokens > 0);
  const total = fromUnits(voucher.amount);
  const rounding = total - lines.reduce((sum, l) => sum + l.cost, 0n);
  const places = Math.max(
    4,
    ...[...used.map((l) => l.cost), rounding, total].map(
      (v) => PLACES - (/0*$/.exec(v ? v.toString() : "0".repeat(PLACES))?.[0].length ?? 0),
    ),
  );
  const missing = [
    usage.cached === 0 && "rereading the chat",
    usage.thinking === 0 && "thinking",
  ].filter(Boolean);
  return (
    <>
      <table className="nx-rcpt-bill">
        <thead className="sr-only">
          <tr>
            <th>What</th>
            <th>Tokens times price</th>
            <th>Cost</th>
          </tr>
        </thead>
        <tbody>
          {used.map((l) => (
            <tr key={l.name}>
              <th scope="row">{l.name}</th>
              <td>
                {l.tokens.toLocaleString("en-US")} {l.tokens === 1 ? "token" : "tokens"} ×{" "}
                {l.rate === 0 ? "$0" : `${price(l.rate)} per million`}
              </td>
              <td>
                <Digits>{write(l.cost, places)}</Digits>
              </td>
            </tr>
          ))}
          {rounding !== 0n && (
            <tr className="is-rounding">
              <th scope="row">Rounding</th>
              <td>to a whole $0.0000001</td>
              <td>
                <Digits>{write(rounding, places)}</Digits>
              </td>
            </tr>
          )}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">Total</th>
            <td>{voucher.tokens.toLocaleString("en-US")} tokens</td>
            <td>
              <Digits>{write(total, places)}</Digits>
            </td>
          </tr>
          {proof.state === "refunded" && (
            <tr className="is-refund">
              <th scope="row">Refunded</th>
              <td>after the challenge</td>
              <td>
                <Digits>{write(-fromUnits(proof.refund), places)}</Digits>
              </td>
            </tr>
          )}
        </tfoot>
      </table>
      <p className="nx-rcpt-quiet">
        A token is a short piece of a word.
        {missing.length > 0 && ` No tokens went to ${missing.join(" or ")}.`}
      </p>
    </>
  );
}
