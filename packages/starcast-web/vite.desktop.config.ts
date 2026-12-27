/** Builds the page of the desktop app. The website is built by `vite.config.ts` and shares nothing with this but code. */

import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { type Plugin, defineConfig } from "vite";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * What the app has of its own. The hooks ask one module for all services: here the keys are in the
 * keychain, and there are no Points and no free relay. And formulas come without styles and fonts.
 */
const OWN: Record<string, string> = {
  [at("src/hooks/services.ts")]: at("src/desktop/services.ts"),
  [at("src/components/MathExpr.tsx")]: at("src/desktop/MathExpr.tsx"),
};

function desktopModules(): Plugin {
  return {
    name: "starcast-desktop-modules",
    enforce: "pre",
    async resolveId(source, importer) {
      if (!/\/(?:services|MathExpr)\.js$/.test(source) || !importer) return null;
      const found = await this.resolve(source, importer, { skipSelf: true });
      return (found && OWN[found.id]) ?? null;
    },
  };
}

/** The app opens `index.html`, a name that the website's page has in this folder. */
function asIndex(): Plugin {
  return {
    name: "starcast-desktop-index",
    enforce: "post",
    generateBundle(_options, bundle) {
      const page = bundle["desktop.html"];
      if (!page) throw new Error("There is no desktop.html to rename");
      page.fileName = "index.html";
    },
  };
}

export default defineConfig({
  root: at("."),
  publicDir: false,
  plugins: [desktopModules(), react({ babel: { babelrc: false, configFile: false, browserslistConfigFile: false } }), asIndex()],
  // Freighter is a browser extension, and there are none in an app.
  resolve: { alias: { "@stellar/freighter-api": at("src/desktop/no_freighter.ts") } },
  build: {
    target: "es2022",
    outDir: at("../starcast-desktop/page"),
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 1200,
    rollupOptions: { input: at("desktop.html") },
  },
});
