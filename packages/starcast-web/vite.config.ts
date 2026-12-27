import { cpSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { type Plugin, defineConfig } from "vite";

const LOCAL = "http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*";

/**
 * The policy in `index.html` is the one that ships. The dev server puts a script of its own into the
 * page and talks to it over a socket, and sellers may run on this computer, so only `serve` loosens it.
 */
function devContentSecurityPolicy(): Plugin {
  return {
    name: "starcast-dev-csp",
    apply: (_config, { command, isPreview }) => command === "serve" && !isPreview,
    transformIndexHtml(html) {
      const loosened = html
        .replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")
        .replace("connect-src 'self'", `connect-src 'self' ${LOCAL}`);
      if (loosened === html) throw new Error("index.html has no Content-Security-Policy to loosen");
      return loosened;
    },
  };
}

/**
 * The character maps that PDF.js needs for many Chinese, Japanese and Korean PDFs. It asks for each by its
 * name, so they cannot have a hash in it. `lib/pdfExtract.ts` knows the address.
 */
function pdfCharacterMaps(): Plugin {
  const from = fileURLToPath(new URL("node_modules/pdfjs-dist/cmaps", import.meta.url));
  const maps = readdirSync(from).filter((name) => name.endsWith(".bcmap"));
  if (maps.length === 0) throw new Error("pdfjs-dist has no character maps");
  return {
    name: "starcast-pdf-character-maps",
    configureServer({ middlewares }) {
      middlewares.use("/pdfjs/cmaps/", (request, response) => {
        const name = maps.find((map) => request.url?.split("?")[0] === `/${map}`);
        response.statusCode = name ? 200 : 404;
        response.setHeader("Content-Type", "application/octet-stream");
        response.end(name && readFileSync(join(from, name)));
      });
    },
    // Copied and not emitted, which would list all of them after each build. Their license has to go along.
    writeBundle({ dir }) {
      const isWanted = (path: string) => path === from || maps.includes(basename(path)) || basename(path) === "LICENSE";
      cpSync(from, join(dir!, "pdfjs/cmaps"), { recursive: true, filter: isWanted });
    },
  };
}

export default defineConfig({
  plugins: [
    devContentSecurityPolicy(),
    // Without these it looks for Babel settings in every folder above.
    react({ babel: { babelrc: false, configFile: false, browserslistConfigFile: false } }),
    tailwindcss(),
    pdfCharacterMaps(),
  ],
  optimizeDeps: { include: ["@stellar/stellar-sdk", "@stellar/freighter-api"] },
  build: {
    target: "es2022",
    // The policy has no `data:` for fonts, and KaTeX has one that is small enough to end up in the CSS.
    assetsInlineLimit: (file) => (/\.(?:woff2?|ttf)$/.test(file) ? false : undefined),
    // The Stellar SDK is this large, and is loaded only once a wallet is used.
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks: (id) => (/node_modules\/(react|react-dom|scheduler)\//.test(id) ? "react" : undefined),
      },
    },
  },
});
