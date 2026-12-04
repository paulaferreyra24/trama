import { type Author, LIMITS, type Operation, type Sequenced } from "@trama/board";
import { beforeEach, describe, expect, it } from "vitest";
import { CreateBoard } from "./boards.ts";
import { type JoinRequest, Rooms, SNAPSHOT_EVERY, type Seat } from "./rooms.ts";
import {
  FakeSecrets,
  FixedClock,
  MemoryBoards,
  MemoryCreations,
  MemoryLog,
  RecordingPeer,
} from "./testing/fakes.ts";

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

let boards: MemoryBoards;
let secrets: FakeSecrets;
let clock: FixedClock;
let log: MemoryLog;
let rooms: Rooms;
let board: { id: string; editSecret: string; viewSecret: string };

beforeEach(async () => {
  boards = new MemoryBoards();
  secrets = new FakeSecrets();
  clock = new FixedClock();
  log = new MemoryLog();
  rooms = new Rooms({ boards, log, secrets, clock });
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

function request(participant: Author, overrides: Partial<JoinRequest> = {}): JoinRequest {
  return {
    board: board.id,
    secret: board.editSecret,
    participant,
    clientId: `tab-${participant.id}`,
    since: 0,
    ...overrides,
  };
}

async function seat(participant: Author, overrides: Partial<JoinRequest> = {}) {
  const peer = new RecordingPeer();
  const result = await rooms.join(request(participant, overrides), peer);
  if (typeof result === "string") {
    throw new Error(result);
  }
  return { seat: result, peer };
}

describe("joining (US-02)", () => {
  it("welcomes with the role, the title and the board so far", async () => {
    const { peer } = await seat(ANA);

    expect(peer.frames).toEqual([
      {
        type: "welcome",
        role: "edit",
        title: "Retro",
        locked: false,
        people: [],
        catchUp: { kind: "entries", entries: [] },
      },
    ]);
  });

  it("answers a wrong secret exactly like a missing board (US-01 AC3)", async () => {
    const peer = new RecordingPeer();

    expect(await rooms.join(request(ANA, { secret: "guess" }), peer)).toBe("not-found");
    expect(await rooms.join(request(ANA, { board: "nope" }), peer)).toBe("not-found");
    expect(peer.frames).toEqual([]);
    expect(rooms.live).toBe(0);
  });

  it("refuses a name it cannot show and tidies one it can", async () => {
    const peer = new RecordingPeer();
    expect(await rooms.join(request({ id: "p1", name: "   " }), peer)).toBe("invalid-name");

    const { seat: joined } = await seat({ id: "p2", name: "  Ana   Gómez " });
    expect(joined.author.name).toBe("Ana Gómez");
  });

  it(`lets ${LIMITS.participantsPerBoard} people in, and the same person in a second tab (US-02 AC4)`, async () => {
    for (let i = 0; i < LIMITS.participantsPerBoard; i++) {
      await seat({ id: `p${String(i)}`, name: `P${String(i)}` });
    }

    expect(await rooms.join(request({ id: "late", name: "Late" }), new RecordingPeer())).toBe(
      "room-full",
    );
    const secondTab = await seat({ id: "p0", name: "P0" }, { clientId: "other-tab" });
    expect(secondTab.peer.of("welcome")).toHaveLength(1);
  });

  it("loads a board once, however many people join at the same moment", async () => {
    await Promise.all([seat(ANA), seat(BRUNO), seat({ id: "p3", name: "Carla" })]);

    expect(log.loads).toBe(1);
    expect(rooms.live).toBe(1);
  });
});

describe("changes", () => {
  it("are stored, then sent to everyone, with author and time from the server", async () => {
    const ana = await seat(ANA);
    const bruno = await seat(BRUNO);
    clock.time = 42_000;

    await rooms.submit(ana.seat, { clientSeq: 1, base: 0, op: create("n1") });

    const expected: Sequenced = {
      seq: 1,
      clientId: "tab-p-ana",
      clientSeq: 1,
      base: 0,
      change: { op: create("n1"), by: ANA, at: 42_000 },
    };
    expect(log.entries).toEqual([expected]);
    expect(ana.peer.last()).toEqual({ type: "applied", entry: expected });
    expect(bruno.peer.last()).toEqual({ type: "applied", entry: expected });
  });

  it("refuses changes through a view link and stores nothing (US-02 AC3)", async () => {
    const viewer = await seat(ANA, { secret: board.viewSecret });
    const editor = await seat(BRUNO);

    expect(viewer.peer.of("welcome")[0]?.role).toBe("view");
    await rooms.submit(viewer.seat, { clientSeq: 1, base: 0, op: create("n1") });

    expect(viewer.peer.last()).toEqual({ type: "rejected", clientSeq: 1, code: "read-only" });
    expect(editor.peer.of("applied")).toHaveLength(0);
    expect(log.entries).toHaveLength(0);
  });

  it("stores a refusal and repeats it when the operation is resent", async () => {
    const ana = await seat(ANA);
    const gone: Operation = { type: "note.delete", id: "nope" };

    await rooms.submit(ana.seat, { clientSeq: 1, base: 0, op: gone });
    await rooms.submit(ana.seat, { clientSeq: 1, base: 0, op: gone });

    expect(ana.peer.of("rejected")).toEqual([
      { type: "rejected", clientSeq: 1, code: "note-gone" },
      { type: "rejected", clientSeq: 1, code: "note-gone" },
    ]);
    expect(log.clients.get("tab-p-ana")?.rejected.get(1)).toBe("note-gone");
  });

  it("acknowledges a resent operation without applying it again (US-06 AC2)", async () => {
    const ana = await seat(ANA);

    await rooms.submit(ana.seat, { clientSeq: 1, base: 0, op: create("n1") });
    await rooms.submit(ana.seat, { clientSeq: 1, base: 0, op: create("n1") });

    expect(ana.peer.last()).toEqual({ type: "ack", clientSeq: 1 });
    expect(log.entries).toHaveLength(1);
  });

  it(`stores a snapshot every ${String(SNAPSHOT_EVERY)} operations`, async () => {
    const ana = await seat(ANA);
    for (let i = 1; i <= SNAPSHOT_EVERY * 2; i++) {
      await rooms.submit(ana.seat, { clientSeq: i, base: 0, op: create(`n${String(i)}`) });
    }

    expect(log.snapshots.map((snapshot) => snapshot.seq)).toEqual([
      SNAPSHOT_EVERY,
      SNAPSHOT_EVERY * 2,
    ]);
    expect(log.snapshots[0]?.board.notes.size).toBe(SNAPSHOT_EVERY);
  });

  it("tells nobody about a change it could not store, and starts over (ADR-0005)", async () => {
    const ana = await seat(ANA);
    const bruno = await seat(BRUNO);
    log.failWrites = true;

    await expect(
      rooms.submit(ana.seat, { clientSeq: 1, base: 0, op: create("n1") }),
    ).rejects.toThrow("database is down");

    expect(ana.peer.of("applied")).toHaveLength(0);
    expect(bruno.peer.of("applied")).toHaveLength(0);
    expect(ana.peer.closedWith).toBe("unavailable");
    expect(bruno.peer.closedWith).toBe("unavailable");
    expect(rooms.live).toBe(0);

    log.failWrites = false;
    const again = await seat(ANA);
    await rooms.submit(again.seat, { clientSeq: 1, base: 0, op: create("n1") });
    expect(again.peer.last()).toMatchObject({ type: "applied", entry: { seq: 1 } });
    expect(log.loads).toBe(2);
  });
});

describe("presence (US-07)", () => {
  it("lists who is already here and tells them about the newcomer", async () => {
    const ana = await seat(ANA);
    rooms.presence(ana.seat, { cursor: { x: 5, y: 6 }, editing: null });
    const bruno = await seat(BRUNO);

    expect(bruno.peer.of("welcome")[0]?.people).toEqual([
      { clientId: "tab-p-ana", person: ANA, cursor: { x: 5, y: 6 }, editing: null },
    ]);
    expect(ana.peer.of("presence")).toEqual([
      { type: "presence", clientId: "tab-p-bruno", person: BRUNO, cursor: null, editing: null },
    ]);
  });

  it("forwards changes to everyone else, and not a keepalive that repeats the last one", async () => {
    const ana = await seat(ANA);
    const bruno = await seat(BRUNO);

    rooms.presence(ana.seat, { cursor: null, editing: null });
    rooms.presence(ana.seat, { cursor: { x: 1, y: 2 }, editing: "n1" });
    rooms.presence(ana.seat, { cursor: { x: 1, y: 2 }, editing: "n1" });

    expect(bruno.peer.of("presence")).toEqual([
      {
        type: "presence",
        clientId: "tab-p-ana",
        person: ANA,
        cursor: { x: 1, y: 2 },
        editing: "n1",
      },
    ]);
    expect(ana.peer.of("presence").map((p) => p.clientId)).toEqual(["tab-p-bruno"]);
  });

  it("never shows a view link typing, nor a cursor off the surface", async () => {
    const ana = await seat(ANA);
    const viewer = await seat(BRUNO, { secret: board.viewSecret });

    rooms.presence(viewer.seat, { cursor: { x: LIMITS.canvas.width + 1, y: 0 }, editing: "n1" });
    rooms.presence(viewer.seat, { cursor: { x: 3, y: 4 }, editing: "n1" });

    // Joining, then the cursor; the first message changed nothing anyone could see.
    expect(ana.peer.of("presence").map(({ cursor, editing }) => ({ cursor, editing }))).toEqual([
      { cursor: null, editing: null },
      { cursor: { x: 3, y: 4 }, editing: null },
    ]);
  });

  it("says who left, unless the same tab is still connected", async () => {
    const ana = await seat(ANA);
    const bruno = await seat(BRUNO);
    const reconnected = await seat(BRUNO);

    await rooms.leave(bruno.seat);
    expect(ana.peer.of("left")).toEqual([]);
    await rooms.leave(reconnected.seat);
    expect(ana.peer.of("left")).toEqual([{ type: "left", clientId: "tab-p-bruno" }]);
  });

  it("lists a tab once while its old connection is still open", async () => {
    await seat(BRUNO);
    await seat(BRUNO);
    const ana = await seat(ANA);

    expect(ana.peer.of("welcome")[0]?.people.map((p) => p.clientId)).toEqual(["tab-p-bruno"]);
  });
});

describe("locking (US-11 AC1, ADR-0009)", () => {
  it("refuses what comes after the lock, records it, and tells everyone at once", async () => {
    const ana = await seat(ANA);
    const bruno = await seat(BRUNO);
    await rooms.submit(ana.seat, { clientSeq: 1, base: 0, op: create("n1") });

    await rooms.lock(board.id, "Retro", true);
    await rooms.submit(ana.seat, { clientSeq: 2, base: 1, op: create("n2") });

    expect(ana.peer.of("locked")).toEqual([{ type: "locked", locked: true }]);
    expect(bruno.peer.of("locked")).toEqual([{ type: "locked", locked: true }]);
    expect(ana.peer.last()).toEqual({ type: "rejected", clientSeq: 2, code: "locked" });
    expect(log.clients.get("tab-p-ana")?.rejected.get(2)).toBe("locked");
    expect((await boards.find(board.id))?.locked).toBe(true);

    // Unlocked, the next number follows on (ADR-0004).
    await rooms.lock(board.id, "Retro", false);
    await rooms.submit(ana.seat, { clientSeq: 3, base: 1, op: create("n3") });
    expect(ana.peer.last()).toMatchObject({ type: "applied", entry: { seq: 2, clientSeq: 3 } });
  });

  it("keeps the lock when nobody is on the board, and welcomes with it", async () => {
    await rooms.lock(board.id, "Retro", true);
    expect(rooms.live).toBe(0);

    const { peer } = await seat(ANA);

    expect(peer.of("welcome")[0]?.locked).toBe(true);
  });

  it("orders a lock with a join at the same moment", async () => {
    const peer = new RecordingPeer();

    await Promise.all([rooms.lock(board.id, "Retro", true), rooms.join(request(ANA), peer)]);

    const told = peer.of("locked").at(-1)?.locked ?? peer.of("welcome")[0]?.locked;
    expect(told).toBe(true);
  });
});

describe("deleting (US-11 AC2, ADR-0009)", () => {
  it("disconnects everyone with deleted, and the board is gone", async () => {
    const ana = await seat(ANA);
    const bruno = await seat(BRUNO);

    await rooms.delete(board.id, "Retro");

    expect(ana.peer.closedWith).toBe("deleted");
    expect(bruno.peer.closedWith).toBe("deleted");
    expect(rooms.live).toBe(0);
    expect(await rooms.join(request(ANA), new RecordingPeer())).toBe("not-found");
  });

  it("does not let a join racing the delete onto the board", async () => {
    const peer = new RecordingPeer();

    const [joined] = await Promise.all([
      rooms.join(request(ANA), peer),
      rooms.delete(board.id, "Retro"),
    ]);

    expect(joined === "not-found" || peer.closedWith === "deleted").toBe(true);
    expect(rooms.live).toBe(0);
  });
});

describe("leaving and coming back (US-06 AC3)", () => {
  it("unloads the board when the last person leaves", async () => {
    const ana = await seat(ANA);
    const bruno = await seat(BRUNO);

    await rooms.leave(ana.seat);
    expect(rooms.live).toBe(1);
    await rooms.leave(bruno.seat);
    expect(rooms.live).toBe(0);
  });

  it("sends nothing more to a seat that left", async () => {
    const ana = await seat(ANA);
    const bruno = await seat(BRUNO);
    await rooms.leave(bruno.seat);

    await rooms.submit(ana.seat, { clientSeq: 1, base: 0, op: create("n1") });
    await rooms.submit(bruno.seat, { clientSeq: 1, base: 0, op: create("n2") });

    expect(bruno.peer.of("applied")).toHaveLength(0);
    expect(log.entries).toHaveLength(1);
  });

  it("catches up from the stored log after the board was unloaded", async () => {
    let ana: { seat: Seat; peer: RecordingPeer } = await seat(ANA);
    for (let i = 1; i <= 3; i++) {
      await rooms.submit(ana.seat, { clientSeq: i, base: 0, op: create(`n${String(i)}`) });
    }
    await rooms.leave(ana.seat);

    ana = await seat(ANA, { since: 1 });

    const welcome = ana.peer.of("welcome")[0];
    expect(
      welcome?.catchUp.kind === "entries" && welcome.catchUp.entries.map((e) => e.seq),
    ).toEqual([2, 3]);
    await rooms.submit(ana.seat, { clientSeq: 3, base: 0, op: create("n3") });
    expect(ana.peer.last()).toEqual({ type: "ack", clientSeq: 3 });
  });
});
