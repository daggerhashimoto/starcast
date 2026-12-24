import { useEffect, useRef, type ReactNode } from "react";
import { Icon } from "../../components/Icon";

/** A page on top of the page. The browser keeps the focus inside, and Escape closes it. */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!dialog.current!.open) dialog.current!.showModal();
  }, []);
  const close = () => dialog.current!.close();
  return (
    <dialog
      ref={dialog}
      className="sw-sheet"
      aria-labelledby="sw-sheet-title"
      onClose={onClose}
      onClick={(event) => event.target === dialog.current && close()}
    >
      <div className="sw-sheet-inside">
        <header>
          <h2 id="sw-sheet-title">{title}</h2>
          <button className="sc-icon-button" aria-label="Close" onClick={close}>
            <Icon name="close" size={18} />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
