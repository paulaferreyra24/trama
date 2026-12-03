import { type ClientFrame, type ServerFrame, decodeServerFrame } from "@trama/protocol";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CreateBoard, OpenBoard } from "../application/boards.ts";
import { Rooms } from "../application/rooms.ts";
import {
  FakeSecrets,
  FixedClock,
  MemoryBoards,
  MemoryCreations,
  MemoryLog,
} from "../application/testing/fakes.ts";
import { buildApp } from "./app.ts";
import { RATE, TokenBucket, closeCodeOf } from "./socket.ts";

/** The socket `injectWS` hands out. */
type TestSocket = Awaited<ReturnType<FastifyInstance["injectWS"]>>;

interface Created {
  id: string;
  title: string;
  editSecret: string;
  viewSecret: string;
}

/** A test client that keeps every frame and the close code. */
class Client {
  readonly frames: ServerFrame[] = [];
  closeCode: number | null = null;
  readonly #socket: TestSocket;
  readonly #closed: Promise<void>;
  #waiters: (() => void)[] = [];
  #read = 0;

  constructor(socket: TestSocket) {
    this.#socket = socket;
    socket.on("message", (data: Buffer) => {
      const frame = decodeServerFrame(data.toString("utf8"));
      if (frame === null) {
        throw new Error(`not a server frame: ${data.toString("utf8")}`);
      }
      this.frames.push(frame);
      this.#wake();
    });
    this.#closed = new Promise((resolve) => {
      socket.on("close", (code) => {
        this.closeCode = code;
        this.#wake();
        resolve();
      });
    });
  }

  send(frame: ClientFrame | string): void {
    this.#socket.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  /** The next frame not yet read, waiting for it if needed; undefined once closed. */
  async frame(): Promise<ServerFrame | undefined> {
    while (this.frames.length <= this.#read && this.closeCode === null) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
    return this.frames[this.#read++];
  }

  closed(): Promise<void> {
    return this.#closed;
  }

  end(): void {
    this.#socket.terminate();
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) {
      wake();
    }
  }
}

describe("app", () => {
  let app: FastifyInstance;
  let log: MemoryLog;
  const clients: Client[] = [];

  beforeEach(() => {
    const boards = new MemoryBoards();
    const secrets = new FakeSecrets();
    const clock = new FixedClock();
    log = new MemoryLog();
    app = buildApp({
      logger: false,
      deps: {
        createBoard: new CreateBoard({ boards, creations: new MemoryCreations(), secrets, clock }),
        openBoard: new OpenBoard({ boards, secrets }),
        rooms: new Rooms({ boards, log, secrets, clock }),
        clock,
      },
    });
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.end();
    }
    await app.close();
  });

  async function create(title = "Retro"): Promise<Created> {
    const response = await app.inject({ method: "POST", url: "/api/boards", body: { title } });
    expect(response.statusCode).toBe(201);
    return response.json<Created>();
  }

  async function connect(): Promise<Client> {
    await app.ready();
    const client = new Client(await app.injectWS("/ws"));
    clients.push(client);
    return client;
  }

  function join(board: string, secret: string, who = "ana", since = 0): ClientFrame {
    return {
      type: "join",
      board,
      secret,
      participant: { id: who, name: who },
      clientId: `${who}-tab`,
      since,
    };
  }

  const create1: ClientFrame = {
    type: "op",
    clientSeq: 1,
    base: 0,
    op: { type: "note.create", id: "n1", x: 10, y: 10, text: "hi", color: "yellow" },
  };

  it("answers the health check", async () => {
    const response = await app.inject({ method: "GET", url: "/api/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
  });

  it("answers 404 for an unknown route", async () => {
    const response = await app.inject({ method: "GET", url: "/api/nothing" });

    expect(response.statusCode).toBe(404);
  });

  describe("POST /api/boards", () => {
    it("creates a board and returns its links once", async () => {
      const board = await create("  Sprint 12 retro ");

      expect(board.title).toBe("Sprint 12 retro");
      expect(Object.keys(board).sort()).toEqual([
        "editSecret",
        "facilitatorKey",
        "id",
        "title",
        "viewSecret",
      ]);
    });

    it("refuses a missing or empty title", async () => {
      for (const body of [{}, { title: 3 }, { title: "   " }]) {
        const response = await app.inject({ method: "POST", url: "/api/boards", body });

        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid-title" });
      }
    });

    it("refuses the eleventh board in an hour from one address (US-01 AC4)", async () => {
      for (let i = 0; i < 10; i++) {
        await create();
      }
      const response = await app.inject({
        method: "POST",
        url: "/api/boards",
        body: { title: "x" },
      });

      expect(response.statusCode).toBe(429);
      expect(response.json()).toEqual({ error: "too-many" });
    });
  });

  describe("POST /api/boards/:id/open", () => {
    it("tells which role a secret gives", async () => {
      const board = await create();

      const edit = await app.inject({
        method: "POST",
        url: `/api/boards/${board.id}/open`,
        body: { secret: board.editSecret },
      });
      const view = await app.inject({
        method: "POST",
        url: `/api/boards/${board.id}/open`,
        body: { secret: board.viewSecret },
      });

      expect(edit.json()).toEqual({ title: "Retro", role: "edit" });
      expect(view.json()).toEqual({ title: "Retro", role: "view" });
    });

    it("answers a wrong secret exactly like a missing board (US-01 AC3)", async () => {
      const board = await create();

      const wrong = await app.inject({
        method: "POST",
        url: `/api/boards/${board.id}/open`,
        body: { secret: "guess" },
      });
      const missing = await app.inject({
        method: "POST",
        url: "/api/boards/nope/open",
        body: { secret: board.editSecret },
      });

      expect(wrong.statusCode).toBe(404);
      expect(missing.statusCode).toBe(404);
      expect(wrong.body).toBe(missing.body);
    });
  });

  describe("GET /ws", () => {
    it("welcomes a client and broadcasts its operation to everyone on the board", async () => {
      const board = await create();
      const ana = await connect();
      const ben = await connect();
      ana.send(join(board.id, board.editSecret, "ana"));
      ben.send(join(board.id, board.viewSecret, "ben"));

      expect(await ana.frame()).toMatchObject({ type: "welcome", role: "edit", title: "Retro" });
      expect(await ben.frame()).toMatchObject({ type: "welcome", role: "view" });

      ana.send(create1);

      expect(await ana.frame()).toMatchObject({ type: "applied", entry: { seq: 1, clientSeq: 1 } });
      expect(await ben.frame()).toMatchObject({
        type: "applied",
        entry: { seq: 1, clientId: "ana-tab" },
      });
      expect(log.entries).toHaveLength(1);
    });

    it("refuses operations from a view link", async () => {
      const board = await create();
      const ben = await connect();
      ben.send(join(board.id, board.viewSecret, "ben"));
      await ben.frame();

      ben.send(create1);

      expect(await ben.frame()).toEqual({ type: "rejected", clientSeq: 1, code: "read-only" });
      expect(log.entries).toHaveLength(0);
    });

    it("answers a resent operation with an ack and does not apply it twice", async () => {
      const board = await create();
      const ana = await connect();
      ana.send(join(board.id, board.editSecret));
      await ana.frame();
      ana.send(create1);
      await ana.frame();

      ana.send(create1);

      expect(await ana.frame()).toEqual({ type: "ack", clientSeq: 1 });
      expect(log.entries).toHaveLength(1);
    });

    it("closes with not-found for a wrong secret", async () => {
      const board = await create();
      const eve = await connect();

      eve.send(join(board.id, "guess", "eve"));
      await eve.closed();

      expect(eve.frames).toEqual([{ type: "error", code: "not-found" }]);
      expect(eve.closeCode).toBe(closeCodeOf("not-found"));
    });

    it("closes on a frame that is not part of the protocol", async () => {
      const client = await connect();

      client.send("{not json");
      await client.closed();

      expect(client.frames).toEqual([{ type: "error", code: "invalid-message" }]);
    });

    it("closes on an operation before joining, and on a second join", async () => {
      const board = await create();
      const early = await connect();
      early.send(create1);
      await early.closed();

      const twice = await connect();
      twice.send(join(board.id, board.editSecret));
      twice.send(join(board.id, board.editSecret));
      await twice.closed();

      expect(early.frames).toEqual([{ type: "error", code: "not-joined" }]);
      expect(twice.frames.map((frame) => frame.type)).toEqual(["welcome", "error"]);
      expect(twice.frames[1]).toEqual({ type: "error", code: "already-joined" });
    });

    it("closes everyone with unavailable when an outcome cannot be stored (ADR-0005)", async () => {
      const board = await create();
      const ana = await connect();
      const ben = await connect();
      ana.send(join(board.id, board.editSecret, "ana"));
      ben.send(join(board.id, board.editSecret, "ben"));
      await ana.frame();
      await ben.frame();
      log.failWrites = true;

      ana.send(create1);
      await Promise.all([ana.closed(), ben.closed()]);

      expect(ana.frames.at(-1)).toEqual({ type: "error", code: "unavailable" });
      expect(ben.frames.at(-1)).toEqual({ type: "error", code: "unavailable" });
      expect(ben.closeCode).toBe(closeCodeOf("unavailable"));
    });

    it("catches a reconnecting client up from what it already has", async () => {
      const board = await create();
      const ana = await connect();
      ana.send(join(board.id, board.editSecret));
      await ana.frame();
      ana.send(create1);
      await ana.frame();
      ana.end();

      const again = await connect();
      again.send(join(board.id, board.editSecret, "ana", 1));

      expect(await again.frame()).toMatchObject({
        type: "welcome",
        catchUp: { kind: "entries", entries: [] },
      });
    });
  });
});

describe("TokenBucket", () => {
  it("allows a burst, then the steady rate", () => {
    const bucket = new TokenBucket(RATE.perSecond, RATE.burst, 0);
    let taken = 0;
    while (bucket.take(0)) {
      taken++;
    }

    expect(taken).toBe(RATE.burst);
    expect(bucket.take(1000 / RATE.perSecond)).toBe(true);
    expect(bucket.take(1000 / RATE.perSecond)).toBe(false);
  });

  it("does not grow past the burst while idle", () => {
    const bucket = new TokenBucket(RATE.perSecond, RATE.burst, 0);
    let taken = 0;
    while (bucket.take(3_600_000)) {
      taken++;
    }

    expect(taken).toBe(RATE.burst);
  });
});
