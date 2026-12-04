import { defineConfig, devices } from "@playwright/test";

/** Where global-setup serves the web app; its own ports, so a running dev setup is untouched. */
export const WEB_PORT = 5174;
/** The balancer in front of the server instances (`instances.ts`). */
export const API_PORT = 4400;

export default defineConfig({
  testDir: ".",
  globalSetup: "./global-setup.ts",
  // One set of servers and one database for the run; each test makes its own boards.
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: `http://localhost:${String(WEB_PORT)}`,
    trace: "retain-on-failure",
  },
});
