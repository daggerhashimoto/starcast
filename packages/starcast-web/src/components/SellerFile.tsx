import { useEffect, useRef, useState } from "react";
import { readLocalFile } from "./sellerDraft.js";
import { Icon } from "./StarcastIcon.js";

/** A local read. No fetch, form submission or browser persistence. */
export function SellerFile({ label, hint, begin, load }: {
  label: string; hint: string; begin: () => void; load: (value: unknown) => void;
}) {
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  useEffect(() => () => { revision.current++; }, []);
  return (
    <div className="sell-import">
      <label className="btn compact" aria-busy={busy}>
        <Icon name={busy ? "loading" : "attach"} size={15} className={busy ? "spin" : ""} />
        {busy ? "Reading…" : label}
        <input type="file" accept=".json,application/json" aria-label={label} onChange={async (event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!file) return;
          const current = ++revision.current;
          begin();
          setFailed(false);
          setBusy(true);
          try {
            const data = await readLocalFile(file);
            if (current === revision.current) load(data);
          } catch {
            if (current === revision.current) setFailed(true);
          } finally {
            if (current === revision.current) setBusy(false);
          }
        }} />
      </label>
      <span className={failed ? "warning" : ""} role="status">{failed
        ? "Choose the matching Testnet JSON file, up to 4 MiB. Keep private settings and keys on your node." : busy ? "Reading on this device…" : hint}</span>
    </div>
  );
}
