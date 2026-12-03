import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The API server; end-to-end tests point it at their own (e2e/global-setup.ts).
const server = process.env.TRAMA_API ?? "http://localhost:4000";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": server,
      "/ws": { target: server, ws: true },
    },
  },
  test: {
    environment: "jsdom",
  },
});
