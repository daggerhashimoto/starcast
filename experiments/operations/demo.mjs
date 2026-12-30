/** Synthetic, disposable demonstration. Never connects to a service or accesses a wallet. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperationLab, initialize } from "./jobs.mjs";
import { CAPABILITY, authorize, identity, offer, ticket } from "./terms.mjs";
import { testnetFixture } from "./testnet.mjs";

const root = mkdtempSync(join(tmpdir(), "starcast-operation-"));
const dir = join(root, "demo");
const { sellerKey, buyerKey, testnet } = testnetFixture();
const buyer = identity(buyerKey), seller = identity(sellerKey);
const now = 1_800_000_000;
const document = { operation: CAPABILITY.operation, pages: ["Once upon a time.", "The end."] };
let lab;
try {
  const ledger = initialize(dir, { seller, buyer, testnet });
  const quote = offer({ ledger, sellerKey, buyer, document, now });
  const order = authorize({ ledger, buyerKey, seller, document, quote, now, cap: "2500", hold: "2000" });
  const read = ticket("status", order, buyerKey, now);
  lab = new OperationLab(dir, { seller, testnet, now: () => now, fault: point => {
    if (point === "settled") throw new Error("Lost payment confirmation");
  } });
  const { job_id } = lab.submit(order, document);
  lab.dispatch(job_id, document);
  try { lab.complete(job_id); }
  catch (error) { if (error.message !== "Lost payment confirmation") throw error; }
  const uncertain = lab.status(read);
  lab.close();
  lab = undefined;
  lab = new OperationLab(dir, { seller, testnet, now: () => now });
  lab.recover();
  lab.submit(order, document);
  const final = lab.status(read);
  console.log(JSON.stringify({
    simulation: true, network_configuration: CAPABILITY.network, broadcast: false, unit: CAPABILITY.unit,
    after_lost_response: { phase: uncertain.phase, confirmed_payment: uncertain.payment },
    after_recovery_and_replay: { phase: final.phase, payment: final.payment, result: final.result.statistics },
    transfers: lab.audit().transfers.map(({ kind, stroops }) => ({ kind, stroops })),
    provider_executions: lab.audit().provider_jobs,
  }, null, 2));
} finally {
  lab?.close();
  rmSync(root, { recursive: true, force: true });
}
