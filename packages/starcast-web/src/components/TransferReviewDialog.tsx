import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { formatStroops } from "../lib/amounts.js";
import { transferPrompt } from "../lib/transfers.js";
import "../styles/transfer-review.css";

/** Shown only if a public recovery hash could not be saved before a transfer. */
export function TransferReviewDialog() {
  const { review } = useSyncExternalStore(transferPrompt.subscribe, transferPrompt.getSnapshot);
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog || !review) return;
    dialog.showModal();
    return () => dialog.close();
  }, [review]);
  if (!review) return null;
  const action = review.transfer.move === "deposit" ? "Deposit" : "Withdraw";
  return (
    <dialog className="transfer-review" ref={ref} aria-labelledby="transfer-title" aria-describedby="transfer-note"
      onKeyDown={e => e.stopPropagation()}
      onCancel={e => { e.preventDefault(); transferPrompt.answer(review, false); }}>
      <h2 id="transfer-title">{action} {formatStroops(review.amount)} Testnet USDC?</h2>
      <p id="transfer-note">This device couldn’t save a reminder. Copy the transaction ID before you leave or reload.
        If you don’t see a confirmation, check the ID before trying again.</p>
      <dl>
        <dt>Wallet</dt><dd>{review.buyer}</dd>
        <dt>Transaction ID</dt><dd>{review.transfer.hash}</dd>
      </dl>
      <div>
        <button type="button" className="btn" onClick={() => transferPrompt.answer(review, false)}>Cancel</button>
        <button type="button" className="btn primary" onClick={() => transferPrompt.answer(review, true)}>{action} without saving</button>
      </div>
    </dialog>
  );
}
