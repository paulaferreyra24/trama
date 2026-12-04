// Starts what the browsers talk to: PostgreSQL in Docker, two server instances behind the
// balancer (ADR-0010) and the Vite dev server, each on ports of its own. Returns the teardown.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { startBalancer } from "../scripts/balancer.ts";
import { INSTANCE_PORTS } from "./instances.ts";
import { API_PORT, WEB_PORT } from "./playwright.config.ts";

const ROOT = join(import.meta.dirname, "..");

async function until(url: string, what: string, child?: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child !== undefined && child.exitCode !== null) {
      throw new Error(`${what} exited with code ${String(child.exitCode)}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${what} did not start`);
}

function start(args: string[], env: Record<string, string>, cwd = ROOT): ChildProcess {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "ignore", "inherit"],
  });
  return child;
}

/**
 * Keeps one server instance running on `port`: when it dies, a new one starts, the way a
 * platform restarts a crashed instance. The current process ids go to `state` so tests can
 * crash one (`instances.ts`).
 */
function supervise(
  port: number,
  env: Record<string, string>,
  pids: Map<number, number>,
  state: string,
): () => void {
  let stopping = false;
  let child: ChildProcess;
  const run = (): void => {
    child = start(["apps/server/src/main.ts"], { ...env, PORT: String(port) });
    pids.set(port, child.pid ?? 0);
    void writeFile(state, JSON.stringify(Object.fromEntries(pids)));
    child.once("exit", () => {
      if (!stopping) {
        run();
      }
    });
  };
  run();
  return () => {
    stopping = true;
    child.kill();
  };
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const database = await new PostgreSqlContainer("postgres:18-alpine").start();
  const state = join(await mkdtemp(join(tmpdir(), "trama-e2e-")), "instances.json");
  process.env.TRAMA_E2E_INSTANCES = state;
  const pids = new Map<number, number>();
  const env = {
    HOST: "127.0.0.1",
    // Behind Vite's proxy, as behind any reverse proxy; tests give each person an address.
    TRUST_PROXY: "true",
    DATABASE_URL: database.getConnectionUri(),
  };
  // One at a time, so the first applies the migrations alone.
  const stops: (() => void)[] = [];
  for (const port of INSTANCE_PORTS) {
    stops.push(supervise(port, env, pids, state));
    await until(`http://127.0.0.1:${String(port)}/api/health`, `the server on ${String(port)}`);
  }
  const balancer = await startBalancer({
    port: API_PORT,
    backends: INSTANCE_PORTS.map((port) => ({ host: "127.0.0.1", port })),
  });
  const api = `http://localhost:${String(API_PORT)}`;
  const web = start(
    [
      join(ROOT, "node_modules", "vite", "bin", "vite.js"),
      "--port",
      String(WEB_PORT),
      "--strictPort",
    ],
    { TRAMA_API: api },
    join(ROOT, "apps", "web"),
  );
  let tearingDown = false;
  web.once("exit", (code, signal) => {
    if (!tearingDown) {
      console.error(`the web app stopped (code ${String(code)}, signal ${String(signal)})`);
    }
  });
  const teardown = async (): Promise<void> => {
    tearingDown = true;
    web.kill();
    balancer.close();
    for (const stop of stops) {
      stop();
    }
    await database.stop();
  };
  try {
    await until(`http://localhost:${String(WEB_PORT)}/`, "the web app", web);
  } catch (error) {
    await teardown();
    throw error;
  }
  return teardown;
}
