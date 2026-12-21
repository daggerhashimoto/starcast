import { useState } from "react";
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
  truncateId,
} from "../config/contracts";
import { Fact, TxLink } from "./Controls";
import { Icon } from "./Icon";
import type { Navigation } from "./chat/navigation";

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
          Qwen3 30B-A3B on an NVIDIA L4 streamed 53 tokens in 0.77 seconds. The buyer signed six
          vouchers.
        </p>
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
        <img alt="" src="/starcast/optic.png" />
      </section>
      <div className="sc-report-grid">
        <section>
          <h3>
            <Icon name="channel" />
            Payment breakdown
          </h3>
          <dl>
            <Fact label="Deposit">2.0000 USDC</Fact>
            <Fact label="53 tokens at 0.0001 USDC">0.0053 USDC</Fact>
            <Fact label="Returned">
              <span className="sc-success">1.9947 USDC</span>
            </Fact>
            <Fact label="Closing fee">9,333 stroops</Fact>
          </dl>
        </section>
        <section>
          <h3>
            <Icon name="dispute" /> A separate dispute{" "}
            <span className="sc-stamp">Recorded #13</span>
          </h3>
          <p>
            In a second test, a contract found a mismatch at layer 29. See how the buyer recovered
            the full 2 USDC deposit.
          </p>
          <button className="sc-button" onClick={() => nav.go("record")}>
            <span className="sc-desktop-only">View dispute receipt</span>
            <span className="sc-phone-only">View the 2 USDC refund</span>{" "}
            <Icon name="send" size={16} />
          </button>
        </section>
      </div>
      <details className="sc-disclosure">
        <summary>
          Model registry and test conditions
          <Icon name="down" />
        </summary>
        <dl>
          <Fact label="Model slot">3</Fact>
          <Fact label="Dispute test #13 · synchronous vouchers">29.49 tokens/s</Fact>
          <Fact label="Weights">48 × 2,048 · 98,304 rows</Fact>
          <Fact label="Weight root">{DEFAULT_DEEPSEEK_WEIGHTS_ROOT}</Fact>
          <Fact label="INT8 and GPU cosine similarity">0.99973</Fact>
        </dl>
        <TxLink
          hash="ac54e4e919ac58c24648cd4cb94bccc777fb0f332750094a1969796d9c78a0b7"
          label="Model registration"
        />
      </details>
    </>
  );
}

function Audit() {
  return (
    <div className="sc-report-tables">
      <section>
        <h2>Payment channel</h2>
        <p>
          Seven Soroban entrypoints. Vouchers use off-chain Ed25519 signatures with no per-token
          gas.
        </p>
        <div className="sc-row">
          <a
            href={stellarLabContractUrl(DEFAULT_MPP_CHANNEL_ID)}
            target="_blank"
            rel="noreferrer"
            className="sc-link"
          >
            Channel <Icon name="launch" size={14} />
          </a>
          <a
            href={stellarLabContractUrl(DEFAULT_OPML_JUDGE_ID)}
            target="_blank"
            rel="noreferrer"
            className="sc-link"
          >
            OpML judge <Icon name="launch" size={14} />
          </a>
        </div>
        <div className="sc-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Method</th>
                <th>What it does</th>
                <th>CPU</th>
                <th>Usage</th>
              </tr>
            </thead>
            <tbody>
              {MPP_CHANNEL_ENTRYPOINTS.map((ep) => (
                <tr key={ep.method}>
                  <th>{ep.method}</th>
                  <td>{ep.role}</td>
                  <td>{ep.cpuNote}</td>
                  <td>{ep.gasPerToken}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section>
        <h2>WebAssembly audit</h2>
        <p>All five measured binaries have zero floating-point types and instructions.</p>
        <div className="sc-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Binary</th>
                <th>KiB</th>
                <th>Functions</th>
                <th>Instructions</th>
                <th>Float types / ops</th>
              </tr>
            </thead>
            <tbody>
              {WASM_BINARY_AUDIT.map((b) => (
                <tr key={b.name}>
                  <th>{b.name.split(" (")[0]}</th>
                  <td>
                    {b.sizeKiB.toFixed(1)} / {b.limitKiB}
                  </td>
                  <td>{b.functions}</td>
                  <td>{b.wasmOps.toLocaleString()}</td>
                  <td>
                    {b.floatTypes} / {b.floatOpcodes}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section>
        <h2>Earlier model · Slot 2</h2>
        <p>
          The DeepSeek-R1 32B trace covered 64 layers of 5,120 rows. The single-row proof used 36.94
          million CPU instructions, 36.9% of the 100 million limit, and 1.86 MiB of memory.
        </p>
      </section>
    </div>
  );
}

function Historical() {
  return (
    <div className="sc-report-tables">
      <section>
        <h2>BitGuard · Slot 01</h2>
        <p>Held-out confusion matrix across 1,200 predictions.</p>
        <div className="sc-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Actual</th>
                <th>Safe</th>
                <th>Spam</th>
                <th>Phishing</th>
                <th>Recall</th>
              </tr>
            </thead>
            <tbody>
              {CONFUSION_MATRIX.map((r) => (
                <tr key={r.actual}>
                  <th>{r.actual}</th>
                  <td>{r.predSafe}</td>
                  <td>{r.predSpam}</td>
                  <td>{r.predPhishing}</td>
                  <td>{r.recall.toFixed(2)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section>
        <h2>Precision and storage</h2>
        <div className="sc-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th>Architecture</th>
                <th>Cartridge</th>
                <th>One entry</th>
                <th>Soroban</th>
                <th>Accuracy</th>
              </tr>
            </thead>
            <tbody>
              {ABLATION_DATA.map((r) => (
                <tr key={r.id}>
                  <th>{r.name}</th>
                  <td>{r.arch}</td>
                  <td>{r.cartridgeKiB} KiB</td>
                  <td>{r.fitsOneEntry ? "Yes" : "No"}</td>
                  <td>{r.sorobanValid ? "Valid" : "Floats banned"}</td>
                  <td>{r.testAcc.toFixed(2)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section>
        <h2>WASM CPU usage</h2>
        <div className="sc-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Tokens</th>
                <th>Baseline</th>
                <th>Optimized</th>
                <th>CPU cap</th>
                <th>Speedup</th>
              </tr>
            </thead>
            <tbody>
              {WASM_CPU_METER_DATA.map((r) => (
                <tr key={r.tokens}>
                  <th>{r.label}</th>
                  <td>{r.baselineCpuM}M</td>
                  <td>{r.optimizedCpuM}M</td>
                  <td>{r.pctOfCap}%</td>
                  <td>{r.speedup}×</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section>
        <h2>Historical Testnet proofs</h2>
        <div className="sc-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Proof</th>
                <th>Input</th>
                <th>Result</th>
                <th>Stroops</th>
                <th>Transaction</th>
              </tr>
            </thead>
            <tbody>
              {VERIFIED_TESTNET_PROOFS.map((p) => (
                <tr key={p.txHash}>
                  <th>{p.label}</th>
                  <td>{p.memo}</td>
                  <td>
                    {p.result} · {p.logits}
                  </td>
                  <td>{p.feeStroops}</td>
                  <td>
                    <TxLink hash={p.txHash} label={truncateId(p.txHash, 4, 4)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
