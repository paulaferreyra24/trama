// Starts what the browsers talk to: PostgreSQL in Docker, the server and the Vite dev server,
// each on ports of its own. Returns the teardown.
import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { API_PORT, WEB_PORT } from "./playwright.config.ts";

const ROOT = join(import.meta.dirname, "..");

async function until(url: string, what: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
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

export default async function globalSetup(): Promise<() => Promise<void>> {
  const database = await new PostgreSqlContainer("postgres:18-alpine").start();
  const api = `http://localhost:${String(API_PORT)}`;
  const server = start(["apps/server/src/main.ts"], {
    PORT: String(API_PORT),
    HOST: "127.0.0.1",
    // Behind Vite's proxy, as behind any reverse proxy; tests give each person an address.
    TRUST_PROXY: "true",
    DATABASE_URL: database.getConnectionUri(),
  });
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
  try {
    await until(`${api}/api/health`, "the server", server);
    await until(`http://localhost:${String(WEB_PORT)}/`, "the web app", web);
  } catch (error) {
    server.kill();
    web.kill();
    await database.stop();
    throw error;
  }
  return async () => {
    web.kill();
    server.kill();
    await database.stop();
  };
}
