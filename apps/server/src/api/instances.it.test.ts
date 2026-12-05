/**
 * Two server instances on one PostgreSQL, the way US-12 runs them: any board on any
 * instance, kept in step through the database (ADR-0010).
 */
import { type Operation, restoreSequencer, toSnapshot, view } from "@trama/board";
import type { ClientFrame } from "@trama/protocol";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CreateBoard, OpenBoard } from "../application/boards.ts";
import { CreateDemoBoard } from "../application/demo.ts";
import { Facilitate } from "../application/facilitate.ts";
import { HEARTBEAT_MS, RETAIN, Rooms } from "../application/rooms.ts";
import { PostgresBus } from "../infrastructure/bus.ts";
import { type Pool, createPool } from "../infrastructure/database.ts";
import {
  PostgresBoards,
  PostgresCreations,
  PostgresOperationLog,
} from "../infrastructure/postgres.ts";
import { NodeSecrets, SystemClock } from "../infrastructure/system.ts";
import { type TestDatabase, startDatabase } from "../infrastructure/testing/database.ts";
import { buildApp } from "./app.ts";
import { type Created, Person, Socket, until } from "./testing/clients.ts";

type Board = Created & { readonly facilitatorKey: string };

/** One server process: its own pool, bus, rooms and port, like `main.ts` builds it. */
interface Instance {
  readonly name: string;
  readonly http: string;
  readonly ws: string;
  readonly warnings: string[];
  stop(): Promise<void>;
}

async function startInstance(db: TestDatabase, name: string): Promise<Instance> {
  const pool: Pool = createPool(db.url);
  const warnings: string[] = [];
  const bus = new PostgresBus(pool, db.url, {
    warn: (_details, message) => {
      warnings.push(message);
    },
  });
  const boards = new PostgresBoards(pool);
  const secrets = new NodeSecrets();
  const clock = new SystemClock();
  const log = new PostgresOperationLog(pool);
  const rooms = new Rooms({
    boards,
    log,
    secrets,
    clock,
    bus,
    instance: name,
  });
  const createBoard = new CreateBoard({
    boards,
    creations: new PostgresCreations(pool),
    secrets,
    clock,
  });
  const app: FastifyInstance = buildApp({
    logger: false,
    deps: {
      createBoard,
      createDemoBoard: new CreateDemoBoard({ create: createBoard, log, clock }),
      openBoard: new OpenBoard({ boards, secrets }),
      facilitate: new Facilitate({ boards, secrets, rooms }),
      rooms,
      clock,
    },
  });
  await bus.listen((announcement) => {
    rooms.hear(announcement);
  });
  const heartbeat = setInterval(() => {
    rooms.heartbeat();
  }, HEARTBEAT_MS);
  const http = await app.listen({ port: 0, host: "127.0.0.1" });
  let stopped = false;
  return {
    name,
    http,
    ws: `${http.replace(/^http/u, "ws")}/ws`,
    warnings,
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      clearInterval(heartbeat);
      await app.close();
      await bus.close();
      await pool.end();
    },
  };
}

const note = (id: string): Operation => ({
  type: "note.create",
  id,
  x: 100,
  y: 100,
  text: id,
  color: "blue",
});

function joinFrame(board: Created, who: string, since = 0): ClientFrame {
  return {
    type: "join",
    board: board.id,
    secret: board.editSecret,
    participant: { id: who, name: who },
    clientId: `${who}-tab`,
    since,
  };
}

const post = (url: string, body: unknown): Promise<Response> =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("two instances on one database (US-12)", () => {
  let db: TestDatabase;
  let a: Instance;
  let b: Instance;
  const sockets: Socket[] = [];

  async function connect(instance: Instance): Promise<Socket> {
    const socket = await new Socket(instance.ws).open();
    sockets.push(socket);
    return socket;
  }

  async function createBoard(on: Instance): Promise<Board> {
    const response = await post(`${on.http}/api/boards`, { title: "Retro" });
    expect(response.status).toBe(201);
    return (await response.json()) as Board;
  }

  beforeAll(async () => {
    db = await startDatabase();
    a = await startInstance(db, "a");
    b = await startInstance(db, "b");
  });

  afterEach(() => {
    for (const socket of sockets.splice(0)) {
      socket.close();
    }
  });

  afterAll(async () => {
    await a.stop();
    await b.stop();
    await db.stop();
  });

  it("shows a change made on one instance to people on the other within half a second (AC1)", async () => {
    const board = await createBoard(a);
    const ana = await connect(a);
    const ben = await connect(b);
    ana.send(joinFrame(board, "ana"));
    ben.send(joinFrame(board, "ben"));
    await ana.frame();
    await ben.frame();

    const delays: number[] = [];
    for (let i = 1; i <= 20; i++) {
      const [writer, reader] = i % 2 === 1 ? [ana, ben] : [ben, ana];
      const sent = performance.now();
      writer.send({
        type: "op",
        clientSeq: Math.ceil(i / 2),
        base: i - 1,
        op: note(`n${String(i)}`),
      });
      expect(await reader.frame()).toMatchObject({ type: "applied", entry: { seq: i } });
      delays.push(performance.now() - sent);
      expect(await writer.frame()).toMatchObject({ type: "applied", entry: { seq: i } });
    }

    expect(Math.max(...delays)).toBeLessThan(500);
    expect([...a.warnings, ...b.warnings]).toEqual([]);
  });

  it("shows who is on the other instance, where they point, and when they leave", async () => {
    const board = await createBoard(a);
    const ana = await connect(a);
    ana.send(joinFrame(board, "ana"));
    await ana.frame();
    const ben = await connect(b);
    ben.send(joinFrame(board, "ben"));
    await ben.frame();

    expect(await ana.presenceFrame()).toMatchObject({ type: "presence", clientId: "ben-tab" });
    // Instance b asks who is there when it loads the board; a answers.
    expect(await ben.presenceFrame()).toMatchObject({ type: "presence", clientId: "ana-tab" });

    ana.send({ type: "presence", cursor: { x: 10, y: 20 }, editing: null });
    expect(await ben.presenceFrame()).toMatchObject({
      clientId: "ana-tab",
      cursor: { x: 10, y: 20 },
    });

    ben.close();
    expect(await ana.presenceFrame()).toEqual({ type: "left", clientId: "ben-tab" });
  });

  it("locks and deletes a board for people on every instance (US-11)", async () => {
    const board = await createBoard(a);
    const ana = await connect(a);
    const ben = await connect(b);
    ana.send(joinFrame(board, "ana"));
    ben.send(joinFrame(board, "ben"));
    await ana.frame();
    await ben.frame();

    const locked = await post(`${a.http}/api/boards/${board.id}/lock`, {
      key: board.facilitatorKey,
      locked: true,
    });
    expect(locked.status).toBe(200);
    expect(await ben.frame()).toEqual({ type: "locked", locked: true });
    ben.send({ type: "op", clientSeq: 1, base: 0, op: note("late") });
    expect(await ben.frame()).toEqual({ type: "rejected", clientSeq: 1, code: "locked" });

    const deleted = await post(`${b.http}/api/boards/${board.id}/delete`, {
      key: board.facilitatorKey,
    });
    expect(deleted.status).toBe(204);
    expect(await ana.frame()).toMatchObject({ type: "locked", locked: true });
    expect(await ana.frame()).toEqual({ type: "error", code: "deleted" });
    expect(await ben.frame()).toEqual({ type: "error", code: "deleted" });
  });

  it("loses and doubles nothing when an instance stops and its people move (AC2)", async () => {
    const board = await createBoard(a);
    const people = [
      new Person(a.ws, board, "ana"),
      new Person(b.ws, board, "ben"),
      new Person(a.ws, board, "cy"),
    ];
    for (const person of people) {
      person.connect();
    }
    await until(() => people.every((person) => person.replica.phase === "online"), "joins");

    // A small seeded generator, so a failure can be replayed.
    let seed = 4242;
    const random = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };

    for (let round = 0; round < 40; round++) {
      for (const person of people) {
        const notes = [...view(person.replica).notes.keys()];
        const target = notes[random(Math.max(notes.length, 1))];
        const roll = random(10);
        if (target === undefined || roll < 3) {
          person.do(note(`${person.replica.me.name}-${String(round)}`));
        } else if (roll < 7) {
          person.do({ type: "note.move", id: target, x: random(1000), y: random(1000) });
        } else if (roll < 9) {
          person.do({ type: "note.edit", id: target, text: `round ${String(round)}` });
        } else {
          person.do({ type: "note.recolor", id: target, color: round % 2 ? "pink" : "green" });
        }
      }
      if (round === 15) {
        // Instance a stops mid-stream; its people reconnect through the balancer to b.
        await a.stop();
        for (const person of people) {
          if (person.url === a.ws) {
            person.drop();
            person.url = b.ws;
            person.connect();
          }
        }
      }
      if (round === 25) {
        // A fresh instance comes up, and Ben's connection lands there.
        a = await startInstance(db, "a2");
        people[1]?.drop();
        if (people[1] !== undefined) {
          people[1].url = a.ws;
        }
        people[1]?.connect();
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }

    await until(() => people.every((person) => person.settled()), "everyone to settle");
    const stored = restoreSequencer({
      ...(await new PostgresOperationLog(db.pool).load(board.id, RETAIN)),
      retain: RETAIN,
    });
    for (const person of people) {
      expect(person.errors).toEqual([]);
      expect(person.replica.seq).toBe(stored.seq);
      expect(toSnapshot(view(person.replica))).toEqual(toSnapshot(stored.board));
    }
    expect(stored.seq).toBe(3 * 40);
    for (const person of people) {
      person.close();
    }
  });
});
