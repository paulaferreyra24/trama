// Two server instances behind the balancer on :4000, where the web app's dev server already
// sends its API calls (ADR-0010). Each instance restarts when its code changes.
//
//   npm run dev:two
import { spawn } from "node:child_process";
import { join } from "node:path";
import { startBalancer } from "./balancer.ts";

const PORTS = [4001, 4002];
const server = join(import.meta.dirname, "..", "apps", "server");

const children = PORTS.map((port) =>
  spawn(process.execPath, ["--watch", "src/main.ts"], {
    cwd: server,
    env: { ...process.env, PORT: String(port), TRUST_PROXY: "true" },
    stdio: "inherit",
  }),
);
await startBalancer({ port: 4000, backends: PORTS.map((port) => ({ host: "127.0.0.1", port })) });
console.log(`balancer on :4000 over instances on ${PORTS.map(String).join(" and ")}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    for (const child of children) {
      child.kill();
    }
    process.exit(0);
  });
}
