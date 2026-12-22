/** One deposit drawn as one ribbon, split between the provider and the buyer. */
export function MoneyRibbon({
  share,
  paid,
  back,
  note,
  expected = false,
}: {
  /** The provider's part, from 0 to 1. */
  share: number;
  paid: [label: string, amount: string];
  back: [label: string, amount: string];
  note: string;
  expected?: boolean;
}) {
  return (
    <div className={expected ? "sc-money is-expected" : "sc-money"}>
      <div className="sc-transfer" aria-hidden="true">
        {share > 0 && <i className="sc-payment" style={{ flexGrow: share }} />}
        {share < 1 && <i className="sc-return" style={{ flexGrow: 1 - share }} />}
      </div>
      <dl>
        {[paid, back].map(([label, amount]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{amount}</dd>
          </div>
        ))}
      </dl>
      <div className="sc-caption">{note}</div>
    </div>
  );
}
