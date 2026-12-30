/** Disposable Stellar Testnet XDR. No client, RPC URL, broadcast or external key input. */
import { generateKeyPairSync } from "node:crypto";
import { createRequire } from "node:module";
import { CAPABILITY, checkTime, digest, identity, requireThat, verifyOrder } from "./terms.mjs";

const require = createRequire(new URL("../../cli/package.json", import.meta.url));
const { Account, Asset, BASE_FEE, Keypair, Networks, Operation, StrKey, Transaction, TransactionBuilder, Memo } =
  require("@stellar/stellar-sdk");
const usdc = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const address = id => StrKey.encodeEd25519PublicKey(Buffer.from(id, "base64url"));
const hash = tx => Buffer.from(tx.hash()).toString("hex");
const networkPassphrase = Networks.TESTNET;
requireThat(CAPABILITY.passphrase === networkPassphrase && usdc.contractId(networkPassphrase) === CAPABILITY.asset,
  "Wrong Testnet USDC asset or network");

// All three identities exist for this rehearsal only. The buyer's disposable
// Ed25519 identity approves the order and signs the distinct payment envelope.
export function testnetFixture() {
  const buyerKey = generateKeyPairSync("ed25519").privateKey;
  const sellerKey = generateKeyPairSync("ed25519").privateKey;
  const buyer = Keypair.fromRawEd25519Seed(Buffer.from(buyerKey.export({ format: "jwk" }).d, "base64url"));
  const clearing = Keypair.random();
  const binding = Object.freeze({
    scheme: "offline-stellar-payment/1", buyer: identity(buyerKey), seller: identity(sellerKey), clearing: clearing.publicKey(),
  });
  requireThat(buyer.publicKey() === address(binding.buyer), "Wrong buyer account");

  function build(db, order, at, sequence, charged, prior) {
    const ledger = db.prepare("SELECT instance FROM identity").get().instance;
    const q = verifyOrder(order, binding.seller, ledger);
    const hold = Number(order.authorization.fields.hold_stroops);
    const opening = charged === null;
    requireThat(q.buyer === binding.buyer && Number.isSafeInteger(sequence) && sequence > 0 &&
      Number.isSafeInteger(at) && at >= q.issued_at && (opening || charged === 0 || charged === Number(q.fixed_stroops)),
    "Testnet payment terms mismatch");
    if (opening) checkTime(q, at);
    const kind = opening ? "hold" : "final";
    const memo = digest([binding, ledger, q.job_id, digest(order.quote), digest(order), kind, prior]);
    const source = opening ? buyer : clearing;
    const builder = new TransactionBuilder(new Account(source.publicKey(), String(sequence - 1)), {
      networkPassphrase, fee: BASE_FEE, timebounds: { minTime: at, maxTime: opening ? q.expires_at - 1 : at + 59 },
    }).addMemo(Memo.hash(Buffer.from(memo, "hex")));
    // A simulated hold is one payment to a trusted fixture account. The final
    // envelope pays the fixed charge and returns all remaining units in one transaction.
    const legs = opening ? [[clearing.publicKey(), hold]] :
      [[address(q.seller), charged], [buyer.publicKey(), hold - charged]];
    for (const [destination, value] of legs) {
      if (value) builder.addOperation(Operation.payment({ destination, asset: usdc, amount: "0." + String(value).padStart(7, "0") }));
    }
    return { kind, source, tx: builder.build() };
  }

  function initialize(db) {
    db.exec(`CREATE TABLE stellar_envelopes (
      job_id TEXT NOT NULL REFERENCES payments(job_id), kind TEXT NOT NULL CHECK(kind IN ('hold','final')),
      created_at INTEGER NOT NULL, sequence INTEGER NOT NULL CHECK(sequence > 0), tx_hash TEXT NOT NULL UNIQUE,
      envelope TEXT NOT NULL, PRIMARY KEY(job_id, kind), UNIQUE(kind, sequence)
    ) STRICT`);
  }

  // Runs inside the transfer's SQLite transaction. One sequence per source
  // account, starting from zero in this synthetic ledger only.
  function record(db, order, at, charged = null, prior = "") {
    const kind = charged === null ? "hold" : "final";
    const { next } = db.prepare("SELECT coalesce(max(sequence), 0) + 1 AS next FROM stellar_envelopes WHERE kind = ?").get(kind);
    const { tx, source } = build(db, order, at, next, charged, prior);
    tx.sign(source);
    db.prepare("INSERT INTO stellar_envelopes VALUES (?, ?, ?, ?, ?, ?)")
      .run(order.quote.fields.job_id, kind, at, next, hash(tx), tx.toXDR());
  }

  function verify(db, order, payment) {
    const q = order.quote.fields;
    const hold = Number(order.authorization.fields.hold_stroops);
    const { charged, returned } = payment;
    const rows = db.prepare("SELECT * FROM stellar_envelopes WHERE job_id = ? ORDER BY rowid").all(q.job_id);
    requireThat(payment.buyer === q.buyer && payment.held === hold &&
      (charged === null ? returned === null && rows.length === 1 : returned === hold - charged && rows.length === 2),
    "Missing or inconsistent Testnet transfer evidence");
    const totals = new Map(db.prepare("SELECT kind, stroops FROM transfers WHERE job_id = ?").all(q.job_id)
      .map(row => [row.kind, row.stroops]));
    for (const [kind, amount] of [["hold", hold], ["settle", charged], ["refund", returned]]) {
      requireThat((totals.get(kind) ?? 0) === (amount ?? 0), "Testnet transfer amount mismatch");
    }
    for (const [index, row] of rows.entries()) {
      const { kind, source, tx } = build(db, order, row.created_at, row.sequence, index ? charged : null,
        index ? rows[0].tx_hash : "");
      const decoded = TransactionBuilder.fromXDR(row.envelope, networkPassphrase);
      const [sig] = decoded.signatures;
      // Match the complete transaction body, including memo, bounds, fee, asset,
      // source sequence and every operation, then check the network-bound signature.
      requireThat(row.kind === kind && row.created_at >= rows[0].created_at && decoded instanceof Transaction &&
        hash(decoded) === row.tx_hash && row.tx_hash === hash(tx) && decoded.toXDR() === row.envelope &&
        decoded.signatures.length === 1 && Buffer.from(source.signatureHint()).equals(sig.hint.value) &&
        source.verify(decoded.hash(), sig.signature.value), "Invalid Testnet envelope or signature");
    }
    return { scheme: binding.scheme, asset: CAPABILITY.asset, order_hash: digest(order),
      hold_hash: rows[0].tx_hash, final_hash: rows[1]?.tx_hash ?? null };
  }

  return { sellerKey, buyerKey, testnet: Object.freeze({ binding, initialize, record, verify }) };
}
