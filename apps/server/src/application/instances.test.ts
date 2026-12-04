import { type Author, LIMITS, type Operation } from "@trama/board";
import { beforeEach, describe, expect, it } from "vitest";
import { CreateBoard } from "./boards.ts";
import { REMOTE_PRESENCE_MS, type JoinRequest, Rooms } from "./rooms.ts";
import {
  FakeSecrets,
  FixedClock,
  MemoryBoards,
  MemoryBus,
  MemoryCreations,
  MemoryLog,
  RecordingPeer,
} from "./testing/fakes.ts";

// Two `Rooms` on one bus and one store behave like two instances on one database (ADR-0010).

const ANA: Author = { id: "p-ana", name: "Ana" };
const BRUNO: Author = { id: "p-bruno", name: "Bruno" };

const create = (id: string): Operation => ({
  type: "note.create",
  id,
  x: 10,
  y: 10,
  text: "",
  color: "yellow",
});

let clock: FixedClock;
let boards: MemoryBoards;
let a: Rooms;
let b: Rooms;
let board: { id: string; editSecret: string };

beforeEach(async () => {
  const bus = new MemoryBus();
  const secrets = new FakeSecrets();
  clock = new FixedClock();
  boards = new MemoryBoards(bus);
  const log = new MemoryLog({ boards, bus });
  a = new Rooms({ boards, log, secrets, clock, bus, instance: "a" });
  b = new Rooms({ boards, log, secrets, clock, bus, instance: "b" });
  bus.listen((announcement) => {
    a.hear(announcement);
  });
  bus.listen((announcement) => {
    b.hear(announcement);
  });
  const created = await new CreateBoard({
    boards,
    creations: new MemoryCreations(),
    secrets,
    clock,
  }).run({ title: "Retro", address: "a" });
  if (!created.ok) {
    throw new Error(created.reason);
  }
  board = created.board;
});

/** Lets every announcement in flight arrive and every room task it starts finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function seat(rooms: Rooms, participant: Author, overrides: Partial<JoinRequest> = {}) {
  const peer = new RecordingPeer();
  const result = await rooms.join(
    {
      board: board.id,
      secret: board.editSecret,
      participant,
      clientId: `tab-${participant.id}`,
      since: 0,
      ...overrides,
    },
    peer,
  );
  if (typeof result === "string") {
    throw new Error(result);
  }
  return { seat: result, peer };
}

const seqs = (peer: RecordingPeer): number[] => peer.of("applied").map((frame) => frame.entry.seq);

describe("changes across instances (US-12 AC1)", () => {
  it("reach people on the other instance, each once", async () => {
    const ana = await seat(a, ANA);
    const bruno = await seat(b, BRUNO);

    await a.submit(ana.seat, { clientSeq: 1, base: 0, op: create("n1") });
    await settle();

    expect(bruno.peer.of("applied").map((frame) => frame.entry.change.op)).toEqual([create("n1")]);
    expect(seqs(ana.peer)).toEqual([1]);
  });

  it("orders writes made at once on both instances, and everyone sees them in that order", async () => {
    const ana = await seat(a, ANA);
    const bruno = await seat(b, BRUNO);

    await Promise.all([
      a.submit(ana.seat, { clientSeq: 1, base: 0, op: create("n1") }),
      b.submit(bruno.seat, { clientSeq: 1, base: 0, op: create("n2") }),
    ]);
    await settle();

    expect(seqs(ana.peer)).toEqual([1, 2]);
    expect(seqs(bruno.peer)).toEqual([1, 2]);
    expect(ana.peer.of("applied")).toEqual(bruno.peer.of("applied"));
    expect(ana.peer.closedWith).toBeNull();
    expect(bruno.peer.closedWith).toBeNull();
  });

  it("catches a room up before deciding on it, even before the news arrives", async () => {
    const ana = await seat(a, ANA);
    const bruno = await seat(b, BRUNO);

    await a.submit(ana.seat, { clientSeq: 1, base: 0, op: create("n1") });
    // Instance b has not heard of n1 yet; Bruno edits the note he has not seen.
    await b.submit(bruno.seat, {
      clientSeq: 1,
      base: 0,
      op: { type: "note.edit", id: "n1", text: "hi" },
    });
    await settle();

    expect(seqs(bruno.peer)).toEqual([1, 2]);
    expect(bruno.peer.of("rejected")).toEqual([]);
    expect(seqs(ana.peer)).toEqual([1, 2]);
  });
});

describe("a stopped instance (US-12 AC2)", () => {
  it("loses and doubles nothing when its clients resend to the other one", async () => {
    const bruno = await seat(b, BRUNO);
    const ana = await seat(a, ANA);
    await a.submit(ana.seat, { clientSeq: 1, base: 0, op: create("n1") });
    await a.submit(ana.seat, { clientSeq: 2, base: 1, op: create("n2") });

    // Instance a stops before Ana saw her second change confirmed; she moves to b and resends.
    const moved = await seat(b, ANA, { since: 1 });
    await b.submit(moved.seat, { clientSeq: 2, base: 1, op: create("n2") });
    await b.submit(moved.seat, { clientSeq: 3, base: 2, op: create("n3") });
    await settle();

    expect(moved.peer.frames[0]).toMatchObject({
      type: "welcome",
      catchUp: { kind: "entries", entries: [{ seq: 2 }] },
    });
    expect(moved.peer.of("ack")).toEqual([{ type: "ack", clientSeq: 2 }]);
    expect(seqs(bruno.peer)).toEqual([1, 2, 3]);
  });
});

describe("presence across instances (US-12, ADR-0010)", () => {
  it("shows people on the other instance and forwards their changes", async () => {
    const ana = await seat(a, ANA);
    const bruno = await seat(b, BRUNO);
    await settle();

    expect(ana.peer.of("presence").map((frame) => frame.clientId)).toContain("tab-p-bruno");
    expect(bruno.peer.of("presence").map((frame) => frame.clientId)).toContain("tab-p-ana");

    b.presence(bruno.seat, { cursor: { x: 5, y: 6 }, editing: null });
    await settle();

    expect(ana.peer.of("presence").at(-1)).toMatchObject({
      clientId: "tab-p-bruno",
      cursor: { x: 5, y: 6 },
    });
  });

  it("tells the other instance when someone leaves", async () => {
    const ana = await seat(a, ANA);
    const bruno = await seat(b, BRUNO);
    await settle();

    await b.leave(bruno.seat);
    await settle();

    expect(ana.peer.of("left")).toEqual([{ type: "left", clientId: "tab-p-bruno" }]);
  });

  it("drops people whose instance stopped confirming them, and keeps those it confirms", async () => {
    const ana = await seat(a, ANA);
    await seat(b, BRUNO);
    await settle();

    clock.time += REMOTE_PRESENCE_MS - 1_000;
    b.heartbeat();
    await settle();
    clock.time += 2_000;
    a.heartbeat();
    expect(ana.peer.of("left")).toEqual([]);

    // Instance b stops: no more heartbeats, and no `left` either.
    clock.time += REMOTE_PRESENCE_MS;
    a.heartbeat();
    expect(ana.peer.of("left")).toEqual([{ type: "left", clientId: "tab-p-bruno" }]);
  });

  it("counts people on every instance towards the participant limit (US-02 AC4)", async () => {
    await seat(b, BRUNO);
    for (let i = 1; i < LIMITS.participantsPerBoard; i++) {
      await seat(a, { id: `p-${String(i)}`, name: `P${String(i)}` });
    }
    await settle();

    const late = await b.join(
      {
        board: board.id,
        secret: board.editSecret,
        participant: { id: "p-late", name: "Late" },
        clientId: "tab-late",
        since: 0,
      },
      new RecordingPeer(),
    );

    expect(late).toBe("room-full");
  });
});

describe("facilitation across instances (US-11, ADR-0010)", () => {
  it("locks the board for people on the other instance, even before the news arrives", async () => {
    await seat(a, ANA);
    const bruno = await seat(b, BRUNO);

    await a.lock(board.id, true);
    await b.submit(bruno.seat, { clientSeq: 1, base: 0, op: create("n1") });
    await settle();

    expect(bruno.peer.of("rejected")).toEqual([{ type: "rejected", clientSeq: 1, code: "locked" }]);
    expect(bruno.peer.of("locked")).toEqual([{ type: "locked", locked: true }]);
  });

  it("disconnects people on the other instance when the board is deleted", async () => {
    const ana = await seat(a, ANA);
    const bruno = await seat(b, BRUNO);

    await a.delete(board.id);
    await settle();

    expect(ana.peer.closedWith).toBe("deleted");
    expect(bruno.peer.closedWith).toBe("deleted");
    expect(b.live).toBe(0);
  });
});
