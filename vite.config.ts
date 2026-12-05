import { defineConfig } from "vitest/config";

export default defineConfig({
  // Relative asset paths so the static build also works under a sub-path (GitHub Pages).
  base: "./",
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:8787",
    },
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1200,
    rolldownOptions: {
      output: {
        // Three.js changes far less often than the app: its own chunk stays cached across
        // deploys and downloads in parallel with the app code.
        advancedChunks: { groups: [{ name: "three", test: /node_modules[\\/]three/ }] },
      },
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
});
