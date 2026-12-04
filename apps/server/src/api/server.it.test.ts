/**
 * The whole server — Fastify, the rooms and PostgreSQL — over real sockets, driven by the same
 * client code the web app will use (`packages/board` replicas).
 */
import {
  type Operation,
  type Replica,
  act,
  createReplica,
  disconnect,
  join,
  receive,
  restoreSequencer,
  toSnapshot,
  view,
} from "@trama/board";
import {
  type ClientFrame,
  type ServerFrame,
  decodeServerFrame,
  encodeClientFrame,
} from "@trama/protocol";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CreateBoard, OpenBoard } from "../application/boards.ts";
import { Facilitate } from "../application/facilitate.ts";
import { RETAIN, Rooms } from "../application/rooms.ts";
import {
  PostgresBoards,
  PostgresCreations,
  PostgresOperationLog,
} from "../infrastructure/postgres.ts";
import { NodeSecrets, SystemClock } from "../infrastructure/system.ts";
import { type TestDatabase, startDatabase } from "../infrastructure/testing/database.ts";
import { buildApp } from "./app.ts";

interface Created {
  id: string;
  editSecret: string;
  viewSecret: string;
}

/** Resolves when `ready()` holds, checking every few milliseconds. */
async function until(ready: () => boolean, what: string, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!ready()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type PresenceFrame = Extract<ServerFrame, { type: "presence" | "left" }>;

/** A raw protocol client on a real WebSocket. Presence is read apart from everything else. */
class Socket {
  readonly frames: ServerFrame[] = [];
  readonly presence: PresenceFrame[] = [];
  closeCode: number | null = null;
  readonly #socket: WebSocket;
  #read = 0;
  #readPresence = 0;

  constructor(url: string) {
    this.#socket = new WebSocket(url);
    this.#socket.addEventListener("message", (event) => {
      const frame = decodeServerFrame(String(event.data));
      if (frame === null) {
        return;
      }
      if (frame.type === "presence" || frame.type === "left") {
        this.presence.push(frame);
      } else {
        this.frames.push(frame);
      }
    });
    this.#socket.addEventListener("close", (event) => {
      this.closeCode = event.code;
    });
  }

  async open(): Promise<this> {
    await until(() => this.#socket.readyState === WebSocket.OPEN, "the socket to open");
    return this;
  }

  send(frame: ClientFrame): void {
    this.#socket.send(encodeClientFrame(frame));
  }

  async frame(): Promise<ServerFrame | undefined> {
    await until(() => this.frames.length > this.#read || this.closeCode !== null, "a frame");
    return this.frames[this.#read++];
  }

  async presenceFrame(timeout?: number): Promise<PresenceFrame | undefined> {
    await until(() => this.presence.length > this.#readPresence, "a presence frame", timeout);
    return this.presence[this.#readPresence++];
  }

  close(): void {
    this.#socket.close();
  }
}

/** One person in a browser tab: a replica of the board, kept in step over a socket. */
class Person {
  replica: Replica;
  readonly #url: string;
  readonly #board: Created;
  #socket: WebSocket | null = null;
  #keepalive: ReturnType<typeof setInterval> | null = null;
  errors: string[] = [];

  constructor(url: string, board: Created, name: string) {
    this.#url = url;
    this.#board = board;
    this.replica = createReplica(`${name}-tab`, { id: name, name });
  }

  connect(): void {
    const joined = join(this.replica);
    this.replica = joined.replica;
    const socket = new WebSocket(this.#url);
    this.#socket = socket;
    socket.addEventListener("open", () => {
      socket.send(
        encodeClientFrame({
          type: "join",
          board: this.#board.id,
          secret: this.#board.editSecret,
          participant: this.replica.me,
          clientId: this.replica.clientId,
          since: joined.since,
        }),
      );
      // A silent connection is closed after a few seconds (ADR-0007).
      this.#keepalive = setInterval(() => {
        socket.send(encodeClientFrame({ type: "presence", cursor: null, editing: null }));
      }, 1_500);
    });
    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket) {
        return;
      }
      const frame = decodeServerFrame(String(event.data));
      if (frame === null || frame.type === "error") {
        this.errors.push(frame === null ? "undecodable" : frame.code);
        return;
      }
      if (frame.type === "presence" || frame.type === "left" || frame.type === "locked") {
        return;
      }
      const result = receive(this.replica, frame);
      this.replica = result.replica;
      for (const submission of result.send) {
        this.#send(submission);
      }
    });
  }

  /** The connection drops: whatever was in flight is lost. */
  drop(): void {
    this.#stopKeepalive();
    this.#socket?.close();
    this.#socket = null;
    this.replica = disconnect(this.replica);
  }

  do(op: Operation): void {
    const result = act(this.replica, op, Date.now());
    this.replica = result.replica;
    if (result.send !== null) {
      this.#send(result.send);
    }
  }

  settled(): boolean {
    return this.replica.phase === "online" && this.replica.pending.length === 0;
  }

  close(): void {
    this.#stopKeepalive();
    this.#socket?.close();
  }

  #stopKeepalive(): void {
    if (this.#keepalive !== null) {
      clearInterval(this.#keepalive);
      this.#keepalive = null;
    }
  }

  #send(submission: { clientSeq: number; base: number; op: Operation }): void {
    this.#socket?.send(
      encodeClientFrame({
        type: "op",
        clientSeq: submission.clientSeq,
        base: submission.base,
        op: submission.op,
      }),
    );
  }
}

describe("server over a real network", () => {
  let db: TestDatabase;
  let app: FastifyInstance;
  let base: string;

  async function start(): Promise<void> {
    const boards = new PostgresBoards(db.pool);
    const secrets = new NodeSecrets();
    const clock = new SystemClock();
    const rooms = new Rooms({ boards, log: new PostgresOperationLog(db.pool), secrets, clock });
    app = buildApp({
      logger: false,
      deps: {
        createBoard: new CreateBoard({
          boards,
          creations: new PostgresCreations(db.pool),
          secrets,
          clock,
        }),
        openBoard: new OpenBoard({ boards, secrets }),
        facilitate: new Facilitate({ boards, secrets, rooms }),
        rooms,
        clock,
      },
    });
    base = await app.listen({ port: 0, host: "127.0.0.1" });
  }

  const ws = (): string => `${base.replace(/^http/u, "ws")}/ws`;

  async function createBoard(title = "Retro"): Promise<Created> {
    const response = await fetch(`${base}/api/boards`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    expect(response.status).toBe(201);
    return (await response.json()) as Created;
  }

  function joinFrame(board: Created, secret: string, who: string, since = 0): ClientFrame {
    return {
      type: "join",
      board: board.id,
      secret,
      participant: { id: who, name: who },
      clientId: `${who}-tab`,
      since,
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

  beforeAll(async () => {
    db = await startDatabase();
    await start();
  });

  afterAll(async () => {
    await app.close();
    await db.stop();
  });

  it("creates a board, opens its links, and shares changes between people", async () => {
    const board = await createBoard();
    const opened = await fetch(`${base}/api/boards/${board.id}/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: board.viewSecret }),
    });
    expect(await opened.json()).toEqual({ title: "Retro", role: "view" });

    const ana = await new Socket(ws()).open();
    const ben = await new Socket(ws()).open();
    ana.send(joinFrame(board, board.editSecret, "ana"));
    ben.send(joinFrame(board, board.viewSecret, "ben"));
    expect(await ana.frame()).toMatchObject({ type: "welcome", role: "edit" });
    expect(await ben.frame()).toMatchObject({ type: "welcome", role: "view" });

    ana.send({ type: "op", clientSeq: 1, base: 0, op: note("a") });
    ben.send({ type: "op", clientSeq: 1, base: 0, op: note("b") });

    expect(await ana.frame()).toMatchObject({ type: "applied", entry: { seq: 1 } });
    expect(await ben.frame()).toMatchObject({ type: "applied", entry: { seq: 1 } });
    expect(await ben.frame()).toEqual({ type: "rejected", clientSeq: 1, code: "read-only" });
    ana.close();
    ben.close();
  });

  it("answers a wrong secret like a missing board, and closes the socket", async () => {
    const board = await createBoard();
    const eve = await new Socket(ws()).open();

    eve.send(joinFrame(board, board.editSecret.slice(1), "eve"));

    expect(await eve.frame()).toEqual({ type: "error", code: "not-found" });
    await until(() => eve.closeCode !== null, "the close");
    expect(eve.closeCode).toBe(4003);
  });

  it("keeps every board across a restart", async () => {
    const board = await createBoard();
    const ana = await new Socket(ws()).open();
    ana.send(joinFrame(board, board.editSecret, "ana"));
    await ana.frame();
    for (const [i, id] of ["a", "b", "c"].entries()) {
      ana.send({ type: "op", clientSeq: i + 1, base: i, op: note(id) });
      await ana.frame();
    }

    await app.close();
    await start();

    const back = await new Socket(ws()).open();
    back.send(joinFrame(board, board.editSecret, "ana", 3));
    const fresh = await new Socket(ws()).open();
    fresh.send(joinFrame(board, board.editSecret, "ben"));
    expect(await back.frame()).toMatchObject({
      type: "welcome",
      catchUp: { kind: "entries", entries: [] },
    });
    const welcome = await fresh.frame();
    expect(
      welcome?.type === "welcome" && welcome.catchUp.kind === "entries"
        ? welcome.catchUp.entries.map((entry) => entry.seq)
        : null,
    ).toEqual([1, 2, 3]);

    // A resend from before the restart is recognised, not applied again.
    back.send({ type: "op", clientSeq: 3, base: 2, op: note("c") });
    expect(await back.frame()).toEqual({ type: "ack", clientSeq: 3 });
    back.close();
    fresh.close();
  });

  it("shows who is here and where they point, and drops the silent within 5 s (US-07)", async () => {
    const board = await createBoard();
    const ana = await new Socket(ws()).open();
    ana.send(joinFrame(board, board.editSecret, "ana"));
    await ana.frame();
    const ben = await new Socket(ws()).open();
    ben.send(joinFrame(board, board.viewSecret, "ben"));

    expect(await ben.frame()).toMatchObject({
      type: "welcome",
      people: [{ clientId: "ana-tab", person: { id: "ana", name: "ana" }, cursor: null }],
    });
    expect(await ana.presenceFrame()).toEqual({
      type: "presence",
      clientId: "ben-tab",
      person: { id: "ben", name: "ben" },
      cursor: null,
      editing: null,
    });

    // A view link may point, but never type (ADR-0007).
    ben.send({ type: "presence", cursor: { x: 10, y: 20 }, editing: "n1" });
    expect(await ana.presenceFrame()).toMatchObject({ cursor: { x: 10, y: 20 }, editing: null });
    // A cursor off the surface is no cursor.
    ana.send({ type: "presence", cursor: { x: 9_000, y: 5 }, editing: "n1" });
    expect(await ben.presenceFrame()).toMatchObject({ cursor: null, editing: "n1" });

    // Ben's Wi-Fi dies: no close frame, just silence. Ana keeps talking.
    const silentFrom = Date.now();
    const keepalive = setInterval(() => {
      ana.send({ type: "presence", cursor: null, editing: "n1" });
    }, 1_000);
    try {
      expect(await ana.presenceFrame(8_000)).toEqual({ type: "left", clientId: "ben-tab" });
    } finally {
      clearInterval(keepalive);
    }
    expect(Date.now() - silentFrom).toBeLessThan(5_000);
    expect(ana.closeCode).toBeNull();
    ana.close();
  });

  it("brings everyone to the same board while connections drop (US-06)", async () => {
    const board = await createBoard();
    const people = ["ana", "ben", "cy"].map((name) => new Person(ws(), board, name));
    for (const person of people) {
      person.connect();
    }
    await until(() => people.every((person) => person.replica.phase === "online"), "joins");

    // A small seeded generator, so a failure can be replayed.
    let seed = 12345;
    const random = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };

    for (let round = 0; round < 40; round++) {
      for (const [index, person] of people.entries()) {
        const notes = [...view(person.replica).notes.keys()];
        const target = notes[random(Math.max(notes.length, 1))];
        const roll = random(10);
        if (target === undefined || roll < 3) {
          person.do(note(`${person.replica.me.name}-${String(round)}`));
        } else if (roll < 6) {
          person.do({ type: "note.move", id: target, x: random(1000), y: random(1000) });
        } else if (roll < 8) {
          person.do({
            type: "note.edit",
            id: target,
            text: `${String(round)} by ${String(index)}`,
          });
        } else if (roll < 9) {
          person.do({ type: "vote.add", id: target });
        } else {
          person.do({ type: "note.delete", id: target });
        }
      }
      if (round === 10 || round === 25) {
        people[1]?.drop();
      }
      if (round === 15 || round === 30) {
        people[1]?.connect();
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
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
    expect(stored.seq).toBeGreaterThan(60);
    for (const person of people) {
      person.close();
    }
  });
});
