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
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
});
