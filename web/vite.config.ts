import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

function starcastCspPlugin(): Plugin {
  let isBuild = false;
  return {
    name: "starcast-csp",
    configResolved(config) {
      isBuild = config.command === "build";
    },
    transformIndexHtml(html) {
      // Production enforces strict `script-src 'self'` (polyfills are externalized in /starcast/polyfills.js).
      // Vite dev server injects an inline React Refresh preamble, so `'unsafe-inline'` is allowed only during serve.
      const scriptSrc = isBuild ? "'self'" : "'self' 'unsafe-inline'";
      const csp = [
        "default-src 'self'",
        `script-src ${scriptSrc}`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join("; ");
      return html.replace(
        "<meta charset=\"UTF-8\" />",
        `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />`,
      );
    },
  };
}

export default defineConfig({
  plugins: [
    starcastCspPlugin(),
    react({
      babel: {
        babelrc: false,
        configFile: false,
        browserslistConfigFile: false,
      },
    }),
    tailwindcss(),
  ],
  define: {
    global: "globalThis",
  },
  optimizeDeps: {
    include: ["@stellar/stellar-sdk", "@stellar/freighter-api"],
  },
  build: {
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    // Keep fonts and worker scripts as separate `'self'` files so strict CSP
    // (`font-src 'self'`, `script-src 'self'`) never blocks inlined `data:` URIs.
    assetsInlineLimit(filePath) {
      if (/\.(?:woff2?|ttf|otf|mjs)$/i.test(filePath)) return false;
      return undefined;
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (
            id.includes("node_modules/react/") ||
            id.includes("node_modules/react-dom/") ||
            id.includes("node_modules/scheduler/")
          ) {
            return "react-vendor";
          }
        },
      },
    },
  },
});
