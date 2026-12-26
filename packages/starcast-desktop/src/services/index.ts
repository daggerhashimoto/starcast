/** Runs the proxy and the seller node, each in a process of its own. Lane D. */

import type { ProxySettings } from "../shared/contract.js";
import { notAvailable } from "../shared/errors.js";
import type { ModuleContext, ServicesModule } from "../shared/modules.js";

/** The CLI's defaults, but with a token, and a reserve that leaves most of a small deposit to the chat. */
export const DEFAULT_PROXY_SETTINGS: ProxySettings = {
  port: 8377,
  mode: "balanced",
  requireE2ee: true,
  defaultModel: null,
  maxPriceInputUsd: null,
  maxPriceOutputUsd: null,
  secrets: "mask",
  reserveStroops: "500000",
  maxReserveStroops: "50000000",
  requireToken: true,
  startWithApp: false,
};

export function createServices(_context: ModuleContext): ServicesModule {
  return {
    handlers: {
      "proxy.state": async () => ({ status: "stopped", error: null }),
      "proxy.settings": async () => DEFAULT_PROXY_SETTINGS,
      "proxy.configure": async () => notAvailable("The proxy"),
      "proxy.start": async () => notAvailable("The proxy"),
      "proxy.stop": async () => ({ status: "stopped", error: null }),
      "proxy.settle": async () => notAvailable("The proxy"),
      "seller.state": async () => ({ status: "unconfigured" }),
      "seller.detect": async () => notAvailable("Looking for model servers"),
      "seller.settings": async () => null,
      "seller.configure": async () => notAvailable("The seller node"),
      "seller.start": async () => notAvailable("The seller node"),
      "seller.stop": async () => ({ status: "unconfigured" }),
    },
    uses: () => false,
    startWithApp: async () => {},
    stopAll: async () => {},
  };
}
