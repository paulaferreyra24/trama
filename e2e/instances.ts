// The server instances global-setup runs behind the balancer (ADR-0010), and a way for a
// test to crash one. Global setup starts a new one in its place, like a platform would.
import { readFile } from "node:fs/promises";

export const INSTANCE_PORTS = [4401, 4402] as const;

async function pidOn(port: number): Promise<number> {
  const state = process.env.TRAMA_E2E_INSTANCES;
  if (state === undefined) {
    throw new Error("global setup did not say where the instances are");
  }
  const pids = JSON.parse(await readFile(state, "utf8")) as Record<string, number>;
  const pid = pids[String(port)];
  if (pid === undefined) {
    throw new Error(`no instance on ${String(port)}`);
  }
  return pid;
}

async function healthy(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${String(port)}/api/health`)).ok;
  } catch {
    return false;
  }
}

/** Kills the instance on `port` with no warning, then waits until its replacement answers. */
export async function crash(port: number): Promise<void> {
  const pid = await pidOn(port);
  process.kill(pid, "SIGKILL");
  const deadline = Date.now() + 60_000;
  // The state file may be mid-write while the replacement starts; read it again then.
  const replaced = async (): Promise<boolean> => {
    try {
      return (await pidOn(port)) !== pid && (await healthy(port));
    } catch {
      return false;
    }
  };
  while (!(await replaced())) {
    if (Date.now() > deadline) {
      throw new Error(`no instance came back on ${String(port)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
