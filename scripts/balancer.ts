// A small TCP load balancer for development and tests (ADR-0010): each new connection goes
// to the next instance that accepts it, so HTTP and WebSocket traffic spread over all of
// them and a stopped instance is skipped. Production uses the platform's load balancer.
//
//   node scripts/balancer.ts --port 4000 --to 4001,4002
import { type Server, type Socket, connect, createServer } from "node:net";
import { parseArgs } from "node:util";

export interface Backend {
  readonly host: string;
  readonly port: number;
}

/** Connects to the first backend from `start` on that accepts, or null if none does. */
async function reach(backends: readonly Backend[], start: number): Promise<Socket | null> {
  for (let i = 0; i < backends.length; i++) {
    const backend = backends[(start + i) % backends.length];
    if (backend === undefined) {
      continue;
    }
    const socket = await new Promise<Socket | null>((resolve) => {
      const attempt = connect(backend.port, backend.host);
      attempt.once("connect", () => {
        resolve(attempt);
      });
      attempt.once("error", () => {
        attempt.destroy();
        resolve(null);
      });
    });
    if (socket !== null) {
      return socket;
    }
  }
  return null;
}

export async function startBalancer(options: {
  readonly port: number;
  readonly host?: string;
  readonly backends: readonly Backend[];
}): Promise<Server> {
  let next = 0;
  const server = createServer({ pauseOnConnect: true }, (client) => {
    const start = next;
    next = (next + 1) % options.backends.length;
    // A client that fails, even before a backend answers, is dropped.
    client.on("error", () => {
      client.destroy();
    });
    void reach(options.backends, start).then((upstream) => {
      if (upstream === null || client.destroyed) {
        client.destroy();
        upstream?.destroy();
        return;
      }
      // A side that ends is ended on the other (`pipe` does that); a side that fails, like a
      // crashed instance, drops the other: a stopped instance is a dropped connection.
      upstream.on("error", () => {
        client.destroy();
      });
      client.on("error", () => {
        upstream.destroy();
      });
      upstream.on("close", () => {
        client.end();
      });
      client.on("close", () => {
        upstream.end();
      });
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host ?? "127.0.0.1", resolve);
  });
  return server;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: "4000" },
      host: { type: "string", default: "127.0.0.1" },
      to: { type: "string", default: "4001,4002" },
    },
  });
  const backends = values.to.split(",").map((port) => ({ host: "127.0.0.1", port: Number(port) }));
  await startBalancer({ port: Number(values.port), host: values.host, backends });
  console.log(
    `balancing ${values.host}:${values.port} over ${backends.map((b) => String(b.port)).join(", ")}`,
  );
}
