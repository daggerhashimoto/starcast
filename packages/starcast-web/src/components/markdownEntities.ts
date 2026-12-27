import { characterEntities } from "character-entities";

// Vite 6 selects decode-named-character-reference's browser export even in a worker.
// It creates one <i> at module initialization to look up "&name;". Use the same table
// as its worker export for that lookup. No DOM or HTML parser is involved.
const lookup = {
  createElement() {
    return {
      textContent: "",
      set innerHTML(reference: string) {
        const name = reference.slice(1, -1);
        this.textContent = Object.hasOwn(characterEntities, name) ? characterEntities[name]! : reference;
      },
    };
  },
};

if (typeof document === "undefined") {
  Object.defineProperty(globalThis, "document", { configurable: true, value: lookup });
}

export function finishEntitySetup() {
  if (Object.is(globalThis.document, lookup)) Reflect.deleteProperty(globalThis, "document");
}
