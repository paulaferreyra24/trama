import { type Operation, toSnapshot } from "@trama/board";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardSession, FIRST_BACKOFF_MS, MAX_BACKOFF_MS, STALL_MS } from "./session.ts";
import { FakeServer } from "./testing/fake-server.ts";

const create = (id: string, text = ""): Operation => ({
  type: "note.create",
  id,
  x: 100,
  y: 100,
  text,
  color: "yellow",
});

describe("BoardSession", () => {
  let server: FakeServer;
  const sessions: BoardSession[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    server = new FakeServer();
  });

  afterEach(() => {
    for (const session of sessions.splice(0)) {
      session.stop();
    }
    vi.useRealTimers();
  });

  /** A session that has joined; jitter is fixed so delays are predictable. */
  function open(name = "ana"): BoardSession {
    const session = new BoardSession({
      board: "b1",
      secret: "s",
      me: { id: name, name },
      clientId: `${name}-tab`,
      connect: server.connect,
      random: () => 1,
    });
    sessions.push(session);
    session.start();
    server.last.open();
    server.process();
    return session;
  }

  /** Lets the reconnect timer fire and the new connection join. */
  function reconnect(after = FIRST_BACKOFF_MS): void {
    vi.advanceTimersByTime(after);
    server.last.open();
    server.process();
  }

  it("joins and shows the board with its title and role", () => {
    server.title = "Sprint 12";
    const session = open();

    expect(session.state).toMatchObject({ status: "online", title: "Sprint 12", role: "edit" });
  });

  it("shows my change at once, and everyone has it once the server confirms", () => {
    const ana = open("ana");
    const ben = open("ben");

    ana.do(create("n1", "hello"));

    expect(ana.state.board.notes.get("n1")?.text).toBe("hello");
    expect(ana.state.pending).toBe(1);
    expect(ben.state.board.notes.has("n1")).toBe(false);

    server.process();

    expect(ana.state.pending).toBe(0);
    expect(toSnapshot(ben.state.board)).toEqual(toSnapshot(ana.state.board));
  });

  it("tells subscribers about every new state", () => {
    const session = open();
    const seen: number[] = [];
    const unsubscribe = session.subscribe(() => seen.push(session.getState().pending));

    session.do(create("n1"));
    server.process();
    unsubscribe();
    session.do(create("n2"));

    expect(seen).toEqual([1, 0]);
  });

  it("keeps changes made offline and sends each exactly once on reconnect (US-06)", () => {
    const ana = open("ana");
    const ben = open("ben");
    server.connections[0]?.cut();

    expect(ana.state.status).toBe("offline");
    ana.do(create("n1"));
    ana.do({ type: "note.edit", id: "n1", text: "written offline" });
    expect(ana.state.pending).toBe(2);

    reconnect();

    expect(ana.state).toMatchObject({ status: "online", pending: 0 });
    expect(server.state.seq).toBe(2);
    expect(ben.state.board.notes.get("n1")?.text).toBe("written offline");
  });

  it("does not apply twice a change whose answer was lost (US-06 AC2)", () => {
    const ana = open("ana");
    server.answer = false;
    ana.do(create("n1"));
    server.process();
    server.answer = true;
    server.last.cut();

    reconnect();

    expect(server.state.seq).toBe(1);
    expect(ana.state.pending).toBe(0);
    expect(ana.state.board.notes.size).toBe(1);
  });

  it("catches up on what it missed while away (US-06 AC3)", () => {
    const ana = open("ana");
    const ben = open("ben");
    server.connections[0]?.cut();
    ben.do(create("n1"));
    ben.do(create("n2"));
    server.process();

    reconnect();

    expect([...ana.state.board.notes.keys()]).toEqual(["n1", "n2"]);
  });

  it("treats a connection that leaves changes unanswered as dead", () => {
    const ana = open();
    server.answer = false;
    ana.do(create("n1"));
    server.process();
    server.answer = true;

    vi.advanceTimersByTime(STALL_MS - 1);
    expect(ana.state.status).toBe("online");
    vi.advanceTimersByTime(1);
    expect(ana.state.status).toBe("offline");

    reconnect();
    expect(ana.state).toMatchObject({ status: "online", pending: 0 });
  });

  it("waits longer after each failed attempt, up to a limit", () => {
    const ana = open();
    const before = server.connections.length;
    server.last.cut();

    const delays = [];
    for (let attempt = 0; attempt < 7; attempt++) {
      const connections = server.connections.length;
      let waited = 0;
      while (server.connections.length === connections) {
        vi.advanceTimersByTime(100);
        waited += 100;
      }
      delays.push(waited);
      server.last.cut();
    }

    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, MAX_BACKOFF_MS, MAX_BACKOFF_MS]);
    expect(server.connections.length).toBe(before + 7);
    expect(ana.state.status).toBe("offline");
  });

  it("stops for good when the board is not found", () => {
    server.refuse = "not-found";
    const ana = open();

    expect(ana.state).toMatchObject({ status: "failed", error: "not-found" });
    vi.advanceTimersByTime(60_000);
    expect(server.connections).toHaveLength(1);
  });

  it("reconnects after a retryable error", () => {
    const ana = open();
    server.last.fail("unavailable");

    expect(ana.state.status).toBe("offline");
    reconnect();
    expect(ana.state.status).toBe("online");
  });

  it("refuses changes on a view link without sending them", () => {
    server.role = "view";
    const ben = open("ben");

    expect(ben.do(create("n1"))).toBe("read-only");
    expect(ben.state.pending).toBe(0);
  });

  it("refuses at once what the board rules refuse", () => {
    const ana = open();

    expect(ana.do({ type: "note.edit", id: "missing", text: "x" })).toBe("note-gone");
    expect(ana.state.pending).toBe(0);
  });

  it("tells me when my text was replaced by someone who had not seen it (US-05 AC2)", () => {
    const ana = open("ana");
    const ben = open("ben");
    ana.do(create("n1"));
    server.process();

    ana.do({ type: "note.edit", id: "n1", text: "from ana" });
    ben.do({ type: "note.edit", id: "n1", text: "from ben" });
    server.process();

    expect(ana.state.board.notes.get("n1")?.text).toBe("from ben");
    expect(ana.state.overwritten.get("n1")).toEqual({ id: "ben", name: "ben" });
    expect(ana.state.notices).toMatchObject([{ type: "overwritten", noteId: "n1" }]);

    ana.acknowledge("n1");
    const notice = ana.state.notices[0];
    if (notice !== undefined) {
      ana.dismiss(notice.id);
    }
    expect(ana.state.overwritten.size).toBe(0);
    expect(ana.state.notices).toEqual([]);
  });

  it("drops a change to a note deleted meanwhile without telling anyone (US-04 AC3)", () => {
    const ana = open("ana");
    const ben = open("ben");
    ana.do(create("n1"));
    server.process();

    ana.do({ type: "note.delete", id: "n1" });
    ben.do({ type: "note.move", id: "n1", x: 5, y: 5 });
    server.process();

    expect(ben.state.notices).toEqual([]);
    expect(ben.state.board.notes.has("n1")).toBe(false);
  });

  it("shows other refusals as notices", () => {
    const ana = open("ana");
    const ben = open("ben");
    ana.do(create("n1"));
    ben.do(create("n1"));
    server.process();

    expect(ben.state.notices).toMatchObject([{ type: "rejected", code: "note-exists" }]);
  });

  it("does not reconnect once stopped", () => {
    const ana = open();
    ana.stop();
    server.last.cut();

    vi.advanceTimersByTime(60_000);

    expect(server.connections).toHaveLength(1);
  });
});
