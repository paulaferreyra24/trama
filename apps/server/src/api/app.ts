import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import type { CreateBoard, OpenBoard } from "../application/boards.ts";
import type { CreateDemoBoard } from "../application/demo.ts";
import type { Facilitate } from "../application/facilitate.ts";
import type { Clock } from "../application/ports.ts";
import type { Rooms } from "../application/rooms.ts";
import { MAX_FRAME_BYTES, serveConnection } from "./socket.ts";

export interface AppDeps {
  readonly createBoard: CreateBoard;
  readonly createDemoBoard: CreateDemoBoard;
  readonly openBoard: OpenBoard;
  readonly facilitate: Facilitate;
  readonly rooms: Rooms;
  readonly clock: Clock;
}

export interface AppOptions {
  readonly logger: boolean;
  /** Behind a reverse proxy, the client address comes from X-Forwarded-For. */
  readonly trustProxy?: boolean;
  /** How long a connection may stay silent; tests shorten it (ADR-0007). */
  readonly silenceMs?: number;
  readonly deps: AppDeps;
}

/** A field of a JSON body, whatever it holds. */
function valueOf(body: unknown, name: string): unknown {
  return typeof body === "object" && body !== null
    ? (body as Record<string, unknown>)[name]
    : undefined;
}

/** A string field of a JSON body, or null. */
function field(body: unknown, name: string): string | null {
  const value = valueOf(body, name);
  return typeof value === "string" ? value : null;
}

/** Composition root for HTTP and the WebSocket protocol. */
export function buildApp(options: AppOptions): FastifyInstance {
  const { deps } = options;
  const app = Fastify({
    logger: options.logger,
    trustProxy: options.trustProxy ?? false,
    bodyLimit: 16 * 1024,
  });

  app.get("/api/health", () => ({ status: "ok" }));

  // US-01: create a board. The secrets are shown once; only their hashes are stored.
  app.post("/api/boards", async (request, reply) => {
    const title = field(request.body, "title");
    if (title === null) {
      return reply.code(400).send({ error: "invalid-title" });
    }
    const result = await deps.createBoard.run({ title, address: request.ip });
    if (!result.ok) {
      return reply.code(result.reason === "too-many" ? 429 : 400).send({ error: result.reason });
    }
    return reply.code(201).send(result.board);
  });

  // US-13: a board with a sample retro on it, under the same hourly limit as any board.
  app.post("/api/boards/demo", async (request, reply) => {
    const result = await deps.createDemoBoard.run({ address: request.ip });
    if (!result.ok) {
      return reply.code(429).send({ error: result.reason });
    }
    return reply.code(201).send(result.board);
  });

  // What a link opens. A missing board and a wrong secret look the same (US-01 AC3).
  app.post<{ Params: { id: string } }>("/api/boards/:id/open", async (request, reply) => {
    const secret = field(request.body, "secret");
    const opened = secret === null ? null : await deps.openBoard.run(request.params.id, secret);
    if (opened === null) {
      return reply.code(404).send({ error: "not-found" });
    }
    return opened;
  });

  // US-11: the facilitator key travels in the body, never the URL. A wrong key gets the
  // same 404 as a missing board (ADR-0009).
  app.post<{ Params: { id: string } }>("/api/boards/:id/lock", async (request, reply) => {
    const key = field(request.body, "key");
    const locked = valueOf(request.body, "locked");
    if (typeof locked !== "boolean") {
      return reply.code(400).send({ error: "invalid-request" });
    }
    if (key === null || !(await deps.facilitate.lock(request.params.id, key, locked))) {
      return reply.code(404).send({ error: "not-found" });
    }
    return { locked };
  });

  app.post<{ Params: { id: string } }>("/api/boards/:id/delete", async (request, reply) => {
    const key = field(request.body, "key");
    if (key === null || !(await deps.facilitate.delete(request.params.id, key))) {
      return reply.code(404).send({ error: "not-found" });
    }
    return reply.code(204).send();
  });

  void app.register(websocket, { options: { maxPayload: MAX_FRAME_BYTES } });
  void app.register((scoped, _options, done) => {
    scoped.get("/ws", { websocket: true }, (socket) => {
      serveConnection(socket, {
        rooms: deps.rooms,
        clock: deps.clock,
        log: scoped.log,
        ...(options.silenceMs === undefined ? {} : { silenceMs: options.silenceMs }),
      });
    });
    done();
  });

  return app;
}
