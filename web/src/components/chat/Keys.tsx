const mac = /mac|iphone|ipad/i.test(navigator.platform);

/** A shortcut drawn as one key per cap. The caps are CSS text, so they never join a button's name. */
export function Keys({ letter, shift = false }: { letter: "K" | "O"; shift?: boolean }) {
  const keys = mac ? [shift && "⇧", "⌘", letter] : ["Ctrl", shift && "Shift", letter];
  return (
    <span className="sc-keys" aria-hidden="true">
      {keys.map((key) => key && <kbd key={key} data-key={key} />)}
    </span>
  );
}
