import { defineConfig } from "vitest/config";

// Integration tests: a real PostgreSQL per file through Testcontainers (needs Docker).
export default defineConfig({
  test: {
    include: ["apps/server/src/**/*.it.test.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
