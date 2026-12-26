/** Secrets in the system's keychain. Lane A: until this is written, no wallet can be made. */

import { notAvailable } from "../shared/errors.js";
import type { KeyVault } from "../shared/modules.js";

export function createKeyVault(_dataDir: string): KeyVault {
  return {
    canStore: async () => false,
    read: async () => null,
    write: async () => notAvailable("Storing a key"),
    delete: async () => {},
  };
}
