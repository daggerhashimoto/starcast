/** Updates from GitHub releases. Lane F. */

import { notAvailable } from "../shared/errors.js";
import type { ModuleContext, UpdatesModule } from "../shared/modules.js";

/** `quit` settles everything and closes the app, which then calls `installNow`. */
export function createUpdates(_context: ModuleContext, _quit: () => void): UpdatesModule {
  return {
    handlers: {
      "updates.state": async () => ({ status: "unsupported" }),
      "updates.check": async () => ({ status: "unsupported" }),
      "updates.install": async () => notAvailable("Updating"),
    },
    installNow: () => {},
  };
}
