import { describe, expect, it } from "vitest";
import { LIMITS } from "./limits.ts";
import type { Author, Board } from "./model.ts";
import type { Operation } from "./operations.ts";
import {
  type Replica,
  type ReplicaEvent,
  type ServerMessage,
  act,
  createReplica,
  disconnect,
  join,
  receive,
  view,
} from "./replica.ts";
import { type Sequencer, type Submission, catchUp, createSequencer, submit } from "./sequencer.ts";
import { ANA, BRUNO, create } from "./testing/fixtures.ts";

/** A replica that has joined an empty board. */
function online(clientId: string, me: Author): Replica {
  return receive(join(createReplica(clientId, me)).replica, {
    type: "welcome",
    catchUp: { kind: "entries", entries: [] },
  }).replica;
}

/**
 * A server and the people on it, with messages delivered by hand so a test decides the
 * exact order things happen in.
 */
class Room {
  server: Sequencer;
  private readonly people = new Map<string, { author: Author; replica: Replica }>();

  constructor(retain = 100) {
    this.server = createSequencer({ retain });
  }

  enter(author: Author): this {
    this.people.set(author.id, { author, replica: online(`tab-${author.id}`, author) });
    return this;
  }

  replica(author: Author): Replica {
    const person = this.people.get(author.id);
    if (person === undefined) {
      throw new Error(`${author.name} is not in the room`);
    }
    return person.replica;
  }

  set(author: Author, replica: Replica): void {
    this.people.set(author.id, { author, replica });
  }

  /** The person makes a change; returns what their client sends. */
  make(author: Author, op: Operation): Submission {
    const result = act(this.replica(author), op, 1_000);
    if (result.send === null) {
      throw new Error(`nothing sent: ${String(result.rejected)}`);
    }
    this.set(author, result.replica);
    return result.send;
  }

  /** The server handles a submission; returns what it broadcasts or answers. */
  serve(submission: Submission, author: Author): ServerMessage {
    const { sequencer, outcome } = submit(this.server, submission, author, 2_000);
    this.server = sequencer;
    switch (outcome.kind) {
      case "applied":
        return { type: "applied", entry: outcome.entry };
      case "rejected":
        return { type: "rejected", clientSeq: outcome.clientSeq, code: outcome.code };
      case "duplicate":
      case "out-of-order":
        throw new Error(`unexpected ${outcome.kind}`);
    }
  }

  /** Delivers messages to one person; returns the events they produced. */
  deliver(author: Author, ...messages: ServerMessage[]): ReplicaEvent[] {
    const events: ReplicaEvent[] = [];
    for (const message of messages) {
      const result = receive(this.replica(author), message);
      this.set(author, result.replica);
      events.push(...result.events);
    }
    return events;
  }

  /** Delivers messages to everyone in the room. */
  broadcast(...messages: ServerMessage[]): void {
    for (const { author } of [...this.people.values()]) {
      this.deliver(author, ...messages);
    }
  }

  /** A change made, sent, sequenced and delivered to everyone before anything else happens. */
  settled(author: Author, op: Operation): void {
    this.broadcast(this.serve(this.make(author, op), author));
  }

  sees(author: Author): Board {
    return view(this.replica(author));
  }
}

describe("making changes", () => {
  it("shows my change at once and sends it when online (US-03 AC3)", () => {
    const { replica, send } = act(online("tab-a", ANA), create("n1"), 1_000);

    expect(view(replica).notes.has("n1")).toBe(true);
    expect(replica.confirmed.notes.has("n1")).toBe(false);
    expect(send).toEqual({ clientId: "tab-a", clientSeq: 1, base: 0, op: create("n1") });
  });

  it("keeps changes made offline and sends them all after joining (US-06 AC1)", () => {
    let replica = createReplica("tab-a", ANA);
    replica = act(replica, create("n1"), 1).replica;
    const offline = act(replica, { type: "note.move", id: "n1", x: 9, y: 9 }, 2);

    expect(offline.send).toBeNull();
    expect(view(offline.replica).notes.get("n1")).toMatchObject({ x: 9, y: 9 });

    const joined = receive(join(offline.replica).replica, {
      type: "welcome",
      catchUp: { kind: "entries", entries: [] },
    });
    expect(joined.send.map((submission) => submission.clientSeq)).toEqual([1, 2]);
  });

  it("refuses here what the board would refuse, without queueing it", () => {
    const result = act(online("tab-a", ANA), { type: "note.edit", id: "nope", text: "x" }, 1);

    expect(result.rejected).toBe("note-gone");
    expect(result.replica.pending).toHaveLength(0);
    expect(result.send).toBeNull();
  });

  it(`stops at ${LIMITS.pendingChanges} waiting changes (ADR-0004)`, () => {
    let replica = act(createReplica("tab-a", ANA), create("n1"), 0).replica;
    for (let i = 1; i < LIMITS.pendingChanges; i++) {
      replica = act(replica, { type: "note.move", id: "n1", x: i, y: i }, i).replica;
    }
    expect(replica.pending).toHaveLength(LIMITS.pendingChanges);
    expect(act(replica, create("one-more"), 1).rejected).toBe("too-many-pending");
  });
});

describe("rebasing on the server's order (ADR-0002)", () => {
  it("settles two simultaneous moves the same way for both people (US-05 AC1)", () => {
    const room = new Room().enter(ANA).enter(BRUNO);
    room.settled(ANA, create("n1"));

    const anaMove = room.make(ANA, { type: "note.move", id: "n1", x: 10, y: 10 });
    const brunoMove = room.make(BRUNO, { type: "note.move", id: "n1", x: 20, y: 20 });
    expect(room.sees(ANA).notes.get("n1")).toMatchObject({ x: 10 });
    expect(room.sees(BRUNO).notes.get("n1")).toMatchObject({ x: 20 });

    const first = room.serve(anaMove, ANA);
    const second = room.serve(brunoMove, BRUNO);
    room.broadcast(first);
    // Bruno still sees his own move on top while it waits.
    expect(room.sees(BRUNO).notes.get("n1")).toMatchObject({ x: 20 });
    room.broadcast(second);

    expect(room.sees(ANA)).toEqual(room.server.board);
    expect(room.sees(BRUNO)).toEqual(room.server.board);
    expect(room.server.board.notes.get("n1")).toMatchObject({ x: 20, y: 20 });
    expect(room.replica(ANA).pending).toHaveLength(0);
    expect(room.replica(BRUNO).pending).toHaveLength(0);
  });

  it("tells the person whose text was replaced without being seen (US-05 AC2)", () => {
    const room = new Room().enter(ANA).enter(BRUNO);
    room.settled(ANA, create("n1", { text: "draft" }));

    const anaEdit = room.make(ANA, { type: "note.edit", id: "n1", text: "Ana's idea" });
    const brunoEdit = room.make(BRUNO, { type: "note.edit", id: "n1", text: "Bruno's idea" });
    const anaApplied = room.serve(anaEdit, ANA);
    const brunoApplied = room.serve(brunoEdit, BRUNO);

    expect(room.deliver(ANA, anaApplied, brunoApplied)).toEqual([
      { type: "overwritten", noteId: "n1", by: BRUNO },
    ]);
    expect(room.deliver(BRUNO, anaApplied, brunoApplied)).toEqual([]);
    expect(room.sees(ANA).notes.get("n1")?.text).toBe("Bruno's idea");
  });

  it("does not call it overwritten when the other person had seen my text", () => {
    const room = new Room().enter(ANA).enter(BRUNO);
    room.settled(ANA, create("n1"));
    room.settled(ANA, { type: "note.edit", id: "n1", text: "first" });

    const later = room.serve(
      room.make(BRUNO, { type: "note.edit", id: "n1", text: "second" }),
      BRUNO,
    );

    expect(room.deliver(ANA, later)).toEqual([]);
  });

  it("drops my change to a note someone deleted, and says so", () => {
    const room = new Room().enter(ANA).enter(BRUNO);
    room.settled(ANA, create("n1"));

    const edit = room.make(ANA, { type: "note.edit", id: "n1", text: "too late" });
    room.settled(BRUNO, { type: "note.delete", id: "n1" });
    expect(room.sees(ANA).notes.has("n1")).toBe(false);

    const events = room.deliver(ANA, room.serve(edit, ANA));

    expect(events).toEqual([
      {
        type: "rejected",
        op: { type: "note.edit", id: "n1", text: "too late" },
        code: "note-gone",
      },
    ]);
    expect(room.replica(ANA).pending).toHaveLength(0);
    expect(room.sees(ANA)).toEqual(room.server.board);
  });
});

describe("reconnecting (US-06)", () => {
  it("settles my changes that are in the catch-up and resends only the rest", () => {
    const room = new Room().enter(ANA);
    const first = room.make(ANA, create("n1"));
    const second = room.make(ANA, create("n2"));
    // The first reached the server; then the connection dropped with both answers lost.
    room.serve(first, ANA);

    const { replica, since } = join(disconnect(room.replica(ANA)));
    const welcome = receive(replica, { type: "welcome", catchUp: catchUp(room.server, since) });

    expect(welcome.replica.pending.map((waiting) => waiting.clientSeq)).toEqual([2]);
    expect(welcome.send).toEqual([second]);
  });

  it("after a snapshot, resends everything and settles what the server acknowledges", () => {
    const room = new Room(1).enter(ANA);
    room.serve(room.make(ANA, create("n1")), ANA);
    room.serve(room.make(ANA, create("n2")), ANA);
    const { server } = room;

    const welcome = receive(join(disconnect(room.replica(ANA))).replica, {
      type: "welcome",
      catchUp: { kind: "snapshot", board: server.board, seq: server.seq },
    });
    expect(welcome.send.map((submission) => submission.clientSeq)).toEqual([1, 2]);

    const outcomes = welcome.send.map((submission) => submit(server, submission, ANA, 3).outcome);
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(["duplicate", "duplicate"]);

    const settled = receive(welcome.replica, { type: "ack", clientSeq: 2 }).replica;
    expect(settled.pending).toHaveLength(0);
    expect(view(settled)).toEqual(server.board);
  });

  it("ignores messages while offline", () => {
    const ana = disconnect(online("tab-a", ANA));
    expect(receive(ana, { type: "ack", clientSeq: 1 }).replica).toBe(ana);
  });

  it("reports a gap in the order instead of applying past it", () => {
    const room = new Room().enter(BRUNO);
    room.serve(room.make(BRUNO, create("n1")), BRUNO);
    const gapped = room.serve(room.make(BRUNO, create("n2")), BRUNO);

    const result = receive(online("tab-a", ANA), gapped);

    expect(result.events).toEqual([{ type: "out-of-sync" }]);
    expect(result.replica.seq).toBe(0);
  });
});
