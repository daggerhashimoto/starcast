import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [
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
    rollupOptions: {
      output: {
        manualChunks: {
          "stellar-sdk": ["@stellar/stellar-sdk"],
          "react-vendor": ["react", "react-dom"],
        },
      },
    },
  },
});
