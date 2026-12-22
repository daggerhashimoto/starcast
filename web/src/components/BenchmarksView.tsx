import { useState, type CSSProperties, type ReactNode } from "react";
import {
  ABLATION_DATA,
  CONFUSION_MATRIX,
  MPP_CHANNEL_ENTRYPOINTS,
  VERIFIED_TESTNET_PROOFS,
  WASM_BINARY_AUDIT,
  WASM_CPU_METER_DATA,
} from "../config/benchmarks";
import {
  DEFAULT_MPP_CHANNEL_ID,
  DEFAULT_OPML_JUDGE_ID,
  DEFAULT_DEEPSEEK_WEIGHTS_ROOT,
  stellarLabContractUrl,
} from "../config/contracts";
import { Fact, TxLink } from "./Controls";
import { Icon } from "./Icon";
import { LayerTrace } from "./chat/LayerTrace";
import { MoneyRibbon } from "./chat/MoneyRibbon";
import type { Navigation } from "./chat/navigation";

/** What each contract call does, in the words the rest of the app uses. */
const CALLS: Record<string, [title: string, detail: string]> = {
  open_channel: ["Open a channel", "Locks the deposit and checks that the model is registered."],
  verify_voucher_readonly: ["Check a signature", "Only reads, so it costs no network fee."],
  top_up: ["Top up", "Adds to the deposit without interrupting a reply."],
  initiate_close: ["Start closing", "The provider claims the total the buyer signed for."],
  settle_channel: ["Settle", "Pays the provider, or returns everything after a proven mismatch."],
  cooperative_close: ["Close together", "Both sides sign, so the split happens at once."],
  emergency_refund: [
    "Emergency refund",
    "Returns the full deposit if the provider disappears past the deadline.",
  ],
};

interface Column {
  label: string;
  /** Numbers line up on the right. */
  num?: boolean;
}

/** A table that turns into labelled rows on a phone when `stack` is set. */
function Table({
  columns,
  rows,
  stack = false,
}: {
  columns: Column[];
  rows: { key: string | number; cells: ReactNode[] }[];
  stack?: boolean;
}) {
  return (
    <div className={stack ? "sc-data is-stacked" : "sc-data"}>
      <table>
        <thead>
          <tr>
            {columns.map(({ label, num }) => (
              <th key={label} scope="col" className={num ? "is-num" : undefined}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, cells }) => (
            <tr key={key}>
              {cells.map((cell, i) => {
                const { label, num } = columns[i];
                return i ? (
                  <td key={label} data-label={label} className={num ? "is-num" : undefined}>
                    {cell}
                  </td>
                ) : (
                  <th key={label} scope="row">
                    {cell}
                  </th>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A ribbon that fills `value` of `of`, with an optional mark for a limit. */
function Bar({ value, of, limit, tone }: { value: number; of: number; limit?: number; tone?: "mint" }) {
  const at = (n: number) => `${(n / of) * 100}%`;
  return (
    <span className="sc-bar" aria-hidden="true">
      <i className={tone && "is-mint"} style={{ width: at(value) }} />
      {limit != null && <b style={{ left: at(limit) } as CSSProperties} />}
    </span>
  );
}

function Finding({ title, children }: { title: string; children: ReactNode }) {
  return (
    <header className="sc-finding">
      <h2>{title}</h2>
      <p>{children}</p>
    </header>
  );
}

function More({ title = "Technical details", children }: { title?: string; children: ReactNode }) {
  return (
    <details className="sc-disclosure">
      <summary>
        {title}
        <Icon name="down" />
      </summary>
      {children}
    </details>
  );
}

function Streaming({ nav }: { nav: Navigation }) {
  return (
    <>
      <section className="sc-result">
        <div className="sc-row sc-small">
          <span className="sc-stamp">Recorded run</span>Channel #10
        </div>
        <h2>
          68.39 <small>tokens/s</small>
        </h2>
        <p>
          Qwen3 30B-A3B on one NVIDIA L4 streamed 53 tokens in 0.77 seconds. The buyer signed for
          the running total six times along the way.
        </p>
        <img alt="" src="/starcast/optic.png" />
      </section>
      <section className="sc-paid">
        <h3>Payment breakdown</h3>
        <MoneyRibbon
          share={0.0053 / 2}
          paid={["53 tokens at 0.0001 XLM", "0.0053 XLM"]}
          back={["Returned", "1.9947 XLM"]}
          note="The deposit was 2.0000 XLM. The closing fee was 0.0009333 XLM. This run was paid in test XLM, before the move to test USDC."
        />
        <div className="sc-row">
          <TxLink
            hash="d7636411f9c5314ee3c633df7ce8f29fc8389de7ba976baad1e7088b3774b38e"
            label="Open transaction"
          />
          <TxLink
            hash="42a62bef19e89ed424a4d5721b4f6cef44cbd3d3a4b1f821da2ea9f1bb4328b7"
            label="Settlement"
          />
        </div>
      </section>
      <div className="sc-glass">
        <section className="sc-entry sc-report-grid">
          <div>
            <span className="sc-small">Recorded #13</span>
            <h3>A separate dispute</h3>
            <p>
              In a second test, a contract found a mismatch at layer 29. See how the buyer recovered
              the full 2 XLM deposit.
            </p>
            <button className="sc-button" onClick={() => nav.go("record")}>
              <span className="sc-desktop-only">View dispute receipt</span>
              <span className="sc-phone-only">View the 2 XLM refund</span>{" "}
              <Icon name="send" size={16} />
            </button>
          </div>
          <LayerTrace layer={29} />
        </section>
      </div>
      <More title="Model registry and test conditions">
        <dl>
          <Fact label="Model slot">3</Fact>
          <Fact label="Dispute test #13 · synchronous vouchers">29.49 tokens/s</Fact>
          <Fact label="Weights">48 × 2,048 · 98,304 rows</Fact>
          <Fact label="Weight root">
            <code>{DEFAULT_DEEPSEEK_WEIGHTS_ROOT}</code>
          </Fact>
          <Fact label="INT8 and GPU cosine similarity">0.99973</Fact>
        </dl>
        <TxLink
          hash="ac54e4e919ac58c24648cd4cb94bccc777fb0f332750094a1969796d9c78a0b7"
          label="Model registration"
        />
      </More>
    </>
  );
}

function Audit() {
  return (
    <div className="sc-findings">
      <section>
        <Finding title="Every channel call fits in 3.2% of the CPU limit">
          Stellar allows 100 million CPU instructions in one transaction, so disputes and payments
          both fit with room to spare.
        </Finding>
        <dl className="sc-bars">
          <div>
            <dt>The heaviest channel call</dt>
            <dd>3.2%</dd>
            <Bar value={3.2} of={100} tone="mint" />
          </div>
          <div>
            <dt>Checking one disputed row</dt>
            <dd>37.5%</dd>
            <Bar value={37.46} of={100} />
          </div>
        </dl>
        <p className="sc-caption">
          The disputed row was measured with an earlier model, DeepSeek-R1 32B. It used 37.46
          million instructions and 1.93 MiB of memory.
        </p>
        <Table
          stack
          columns={[{ label: "Call" }, { label: "What it does" }, { label: "CPU", num: true }]}
          rows={MPP_CHANNEL_ENTRYPOINTS.map((ep) => {
            const [title, detail] = CALLS[ep.method] ?? [ep.method, ep.role];
            return { key: ep.method, cells: [title, detail, ep.cpuNote] };
          })}
        />
        <More>
          <p>
            Seven Soroban entrypoints. Vouchers use off-chain Ed25519 signatures with no per-token
            gas. The DeepSeek-R1 32B trace (slot 2) covered 64 layers of 5,120 rows.
          </p>
          <Table
            stack
            columns={[{ label: "Method" }, { label: "Role" }, { label: "Usage", num: true }]}
            rows={MPP_CHANNEL_ENTRYPOINTS.map((ep) => ({
              key: ep.method,
              cells: [<code>{ep.method}</code>, ep.role, ep.gasPerToken],
            }))}
          />
          <div className="sc-row">
            {[
              ["Channel", DEFAULT_MPP_CHANNEL_ID],
              ["Dispute judge", DEFAULT_OPML_JUDGE_ID],
            ].map(([label, id]) => (
              <a
                key={label}
                href={stellarLabContractUrl(id)}
                target="_blank"
                rel="noreferrer"
                className="sc-link"
              >
                {label} <Icon name="launch" size={14} />
              </a>
            ))}
          </div>
        </More>
      </section>
      <section>
        <Finding title="None of the five contracts uses floating-point numbers">
          Floating-point results can differ between machines, so Stellar bans them. Whole numbers
          give every machine the same answer.
        </Finding>
        <Table
          stack
          columns={[
            { label: "Contract" },
            { label: "Size", num: true },
            { label: "Functions", num: true },
            { label: "Instructions", num: true },
            { label: "Float types / ops", num: true },
          ]}
          rows={WASM_BINARY_AUDIT.map((b) => {
            const [file, note] = b.name.replace(")", "").split(" (");
            return {
              key: b.name,
              cells: [
                <>
                  <code>{file}</code>
                  <span className="sc-caption">{note}</span>
                </>,
                `${b.sizeKiB.toFixed(1)} of ${b.limitKiB} KiB`,
                b.functions,
                b.wasmOps.toLocaleString(),
                `${b.floatTypes} / ${b.floatOpcodes}`,
              ],
            };
          })}
        />
      </section>
    </div>
  );
}

const sentence = (label: string) => label[0] + label.slice(1).toLowerCase();

function Historical() {
  const heaviest = Math.max(...WASM_CPU_METER_DATA.map((r) => r.baselineCpuM));
  const largest = Math.max(...ABLATION_DATA.map((r) => r.cartridgeKiB));
  return (
    <div className="sc-findings">
      <section>
        <Finding title="A small model caught 99.75% of phishing messages">
          BitGuard (slot 01) sorts payment memos into safe, spam and phishing. This is an earlier
          experiment, tested on 1,200 memos it had not seen before.
        </Finding>
        <Table
          columns={[
            { label: "Actual" },
            { label: "Safe", num: true },
            { label: "Spam", num: true },
            { label: "Phishing", num: true },
            { label: "Recall", num: true },
          ]}
          rows={CONFUSION_MATRIX.map((r, row) => ({
            key: r.actual,
            cells: [
              sentence(r.actual),
              ...[r.predSafe, r.predSpam, r.predPhishing].map((n, i) =>
                i === row ? <strong>{n}</strong> : n,
              ),
              `${r.recall.toFixed(2)}%`,
            ],
          }))}
        />
        <p className="sc-caption">
          Each row is what the memos really were. Each column is what the model called them.
        </p>
      </section>
      <section>
        <Finding title="The most accurate version also fits in one ledger entry">
          BitNet stores its weights as very small whole numbers. It scored 95.92% at 57.1 KiB. The
          full-size version scored 95.75% at 525 KiB.
        </Finding>
        <Table
          stack
          columns={[
            { label: "Version" },
            { label: "Size", num: true },
            { label: "One entry" },
            { label: "Runs on Stellar" },
            { label: "Accuracy", num: true },
          ]}
          rows={ABLATION_DATA.map((r) => ({
            key: r.id,
            cells: [
              <>
                {r.name}
                <span className="sc-caption">{r.arch}</span>
              </>,
              <>
                {r.cartridgeKiB} KiB
                <Bar
                  value={r.cartridgeKiB}
                  of={largest}
                  tone={r.highlight ? "mint" : undefined}
                />
              </>,
              r.fitsOneEntry ? "Yes" : "No",
              r.sorobanValid ? "Yes" : "No, floats banned",
              `${r.testAcc.toFixed(2)}%`,
            ],
          }))}
        />
      </section>
      <section>
        <Finding title="Tuning brought every input size under the CPU limit">
          Before, only the shortest input fit in one transaction. The tuned contract used
          4.11 to 4.56 times less CPU.
        </Finding>
        <dl className="sc-bars">
          {WASM_CPU_METER_DATA.map((r) => (
            <div key={r.tokens}>
              <dt>{r.label}</dt>
              <dd>
                {r.baselineCpuM}M to <strong>{r.optimizedCpuM}M</strong>
              </dd>
              <Bar value={r.baselineCpuM} of={heaviest} limit={100} />
              <Bar value={r.optimizedCpuM} of={heaviest} limit={100} tone="mint" />
            </div>
          ))}
        </dl>
        <p className="sc-caption">
          CPU instructions before and after. The line marks the 100 million limit.
        </p>
        <More>
          <Table
            columns={[
              { label: "Input" },
              { label: "Of the limit", num: true },
              { label: "Speedup", num: true },
            ]}
            rows={WASM_CPU_METER_DATA.map((r) => ({
              key: r.tokens,
              cells: [r.label, `${r.pctOfCap}%`, `${r.speedup}×`],
            }))}
          />
        </More>
      </section>
      <section>
        <Finding title="Seven runs are on Stellar Testnet for anyone to check">
          Each one is a real transaction where a contract ran a small model by itself.
        </Finding>
        <ul className="sc-runs">
          {VERIFIED_TESTNET_PROOFS.map((p) => (
            <li key={p.txHash}>
              <div>
                <strong>{p.label}</strong>
                <p>{p.memo}</p>
              </div>
              <div>
                <strong>{p.result}</strong>
                <TxLink hash={p.txHash} label="Transaction" />
              </div>
            </li>
          ))}
        </ul>
        <More>
          <Table
            stack
            columns={[
              { label: "Run" },
              { label: "Raw output" },
              { label: "Fee in stroops", num: true },
            ]}
            rows={VERIFIED_TESTNET_PROOFS.map((p) => ({
              key: p.txHash,
              cells: [p.label, p.logits, p.feeStroops],
            }))}
          />
        </More>
      </section>
    </div>
  );
}

export function BenchmarksView({ nav }: { nav: Navigation }) {
  const [section, setSection] = useState("Streaming");
  return (
    <main className="sc-page sc-reports">
      <div className="sc-split sc-crumbs">
        <button className="sc-text-action" onClick={() => nav.go("stream")}>
          <Icon name="send" className="sc-back" size={16} />
          Chat
        </button>
        <span>Stellar Testnet</span>
      </div>
      <h1>Benchmarks</h1>
      <div className="sc-tabs" role="group" aria-label="Benchmark categories">
        {["Streaming", "Contracts", "Historical"].map((label) => (
          <button key={label} aria-pressed={section === label} onClick={() => setSection(label)}>
            {label}
          </button>
        ))}
      </div>
      {section === "Streaming" ? (
        <Streaming nav={nav} />
      ) : section === "Contracts" ? (
        <Audit />
      ) : (
        <Historical />
      )}
    </main>
  );
}
