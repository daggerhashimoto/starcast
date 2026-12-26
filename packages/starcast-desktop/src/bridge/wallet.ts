/** The wallet: makes keys, and signs what `CONTRACT.md` allows. Lane B. */

import { notAvailable } from "../shared/errors.js";
import type { ModuleContext, ServicesModule, WalletModule } from "../shared/modules.js";

/** The proxy can hold the buyer's key, so removing a key means asking the services first. */
export function createWallet({ keys }: ModuleContext, _services: Pick<ServicesModule, "uses">): WalletModule {
  return {
    handlers: {
      "wallet.state": async () => ({ status: "none", canStore: await keys.canStore() }),
      "wallet.create": async () => notAvailable("The wallet"),
      "wallet.import": async () => notAvailable("The wallet"),
      "wallet.export": async () => notAvailable("The wallet"),
      "wallet.remove": async () => notAvailable("The wallet"),
      "wallet.signTransaction": async () => notAvailable("The wallet"),
      "wallet.signMessage": async () => notAvailable("The wallet"),
    },
  };
}
