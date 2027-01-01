import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Tauri expects a fixed dev port and serves the built `dist/` folder in release builds.
export default defineConfig({
  plugins: [tailwindcss(), react()],
  resolve: {
    alias: {
      "@pitchfork/core": new URL("./src/lib/core.ts", import.meta.url).pathname,
    },
  },
  clearScreen: false,
  base: "./",
  server: { port: 1420, strictPort: true },
  preview: { port: 4173, strictPort: false },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: {
    target: "safari16",
    sourcemap: false,
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/@tiptap") || id.includes("node_modules/prosemirror")) {
            return "tiptap";
          }
          if (id.includes("node_modules/mermaid") || id.includes("node_modules/cytoscape")) {
            return "mermaid";
          }
          if (id.includes("node_modules/highlight.js")) {
            return "hljs";
          }
          if (id.includes("node_modules/astronomy-engine")) {
            return "astronomy";
          }
        },
      },
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    css: { include: [/\?raw$/] },
  },
});
