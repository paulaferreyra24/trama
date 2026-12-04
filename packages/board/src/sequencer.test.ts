import { describe, expect, it } from "vitest";
import { LIMITS } from "./limits.ts";
import type { Operation } from "./operations.ts";
import { emptyBoard } from "./model.ts";
import {
  type Sequencer,
  type Submission,
  absorb,
  catchUp,
  createSequencer,
  restoreSequencer,
  submit,
} from "./sequencer.ts";
import { ANA, BRUNO, create } from "./testing/fixtures.ts";

function sent(clientSeq: number, op: Operation, clientId = "tab-a", base = 0): Submission {
  return { clientId, clientSeq, base, op };
}

/** Submits in order as Ana and returns the final state. */
function run(sequencer: Sequencer, ...submissions: Submission[]): Sequencer {
  return submissions.reduce(
    (s, submission) => submit(s, submission, ANA, 5_000).sequencer,
    sequencer,
  );
}

const fresh = (): Sequencer => createSequencer({ retain: 100 });

describe("submit", () => {
  it("gives accepted operations the next sequence number, with author and time from the server", () => {
    const { sequencer, outcome } = submit(fresh(), sent(1, create("n1")), BRUNO, 7_000);

    expect(outcome).toEqual({
      kind: "applied",
      entry: {
        seq: 1,
        clientId: "tab-a",
        clientSeq: 1,
        base: 0,
        change: { op: create("n1"), by: BRUNO, at: 7_000 },
      },
    });
    expect(sequencer.seq).toBe(1);
    expect(sequencer.board.notes.get("n1")?.author).toEqual(BRUNO);
  });

  it("orders operations from different clients by arrival", () => {
    const s = run(fresh(), sent(1, create("n1"), "tab-a"), sent(1, create("n2"), "tab-b"));

    expect(s.log.map((entry) => [entry.seq, entry.clientId])).toEqual([
      [1, "tab-a"],
      [2, "tab-b"],
    ]);
  });

  it("answers a resent operation with its original outcome and changes nothing (ADR-0004)", () => {
    const s = run(fresh(), sent(1, create("n1")));

    const again = submit(s, sent(1, create("n1")), ANA, 9_000);

    expect(again.outcome).toEqual({ kind: "duplicate", clientSeq: 1, rejected: null });
    expect(again.sequencer).toBe(s);
  });

  it("remembers why an operation was refused and repeats it when it is resent", () => {
    const refused = submit(fresh(), sent(1, { type: "note.delete", id: "nope" }), ANA, 1);
    expect(refused.outcome).toEqual({ kind: "rejected", clientSeq: 1, code: "note-gone" });

    const again = submit(refused.sequencer, sent(1, create("nope")), ANA, 2);
    expect(again.outcome).toEqual({ kind: "duplicate", clientSeq: 1, rejected: "note-gone" });
  });

  it("moves past a refused operation, so the next one is accepted", () => {
    const s = run(fresh(), sent(1, { type: "note.delete", id: "nope" }), sent(2, create("n1")));

    expect(s.seq).toBe(1);
    expect(s.board.notes.has("n1")).toBe(true);
  });

  it("ignores an operation that arrives before the one it follows", () => {
    const early = submit(fresh(), sent(2, { type: "note.move", id: "n1", x: 5, y: 5 }), ANA, 1);
    expect(early.outcome).toEqual({ kind: "out-of-order", clientSeq: 2 });
    expect(early.sequencer.seq).toBe(0);

    const s = run(
      early.sequencer,
      sent(1, create("n1")),
      sent(2, { type: "note.move", id: "n1", x: 5, y: 5 }),
    );
    expect(s.board.notes.get("n1")).toMatchObject({ x: 5, y: 5 });
  });

  it.each([0, -1, 1.5, Number.NaN])("ignores the client sequence number %d", (clientSeq) => {
    const { sequencer, outcome } = submit(fresh(), sent(clientSeq, create("n1")), ANA, 1);
    expect(outcome.kind).toBe("out-of-order");
    expect(sequencer.seq).toBe(0);
  });

  it("forgets refusals older than the longest queue a client can have", () => {
    let s = run(fresh(), sent(1, { type: "note.delete", id: "nope" }));
    for (let i = 2; i <= LIMITS.pendingChanges + 1; i++) {
      s = run(s, sent(i, create(`n${i}`)));
    }

    expect(submit(s, sent(1, create("x")), ANA, 1).outcome).toEqual({
      kind: "duplicate",
      clientSeq: 1,
      rejected: null,
    });
  });

  it("keeps the base a client reports, but never beyond what has been sequenced", () => {
    const s = run(fresh(), sent(1, create("n1")));

    const honest = submit(s, sent(2, create("n2"), "tab-a", 1), ANA, 1).outcome;
    const tooHigh = submit(s, sent(2, create("n2"), "tab-a", 99), ANA, 1).outcome;

    expect(honest.kind === "applied" && honest.entry.base).toBe(1);
    expect(tooHigh.kind === "applied" && tooHigh.entry.base).toBe(1);
  });
});

describe("catchUp", () => {
  const s = run(
    createSequencer({ retain: 3 }),
    ...["n1", "n2", "n3", "n4", "n5"].map((id, i) => sent(i + 1, create(id))),
  );

  it("keeps only the most recent operations", () => {
    expect(s.log.map((entry) => entry.seq)).toEqual([3, 4, 5]);
  });

  it("sends what came after a recent sequence number", () => {
    const result = catchUp(s, 3);
    expect(result.kind === "entries" && result.entries.map((entry) => entry.seq)).toEqual([4, 5]);
  });

  it("sends nothing to a client that is up to date", () => {
    expect(catchUp(s, 5)).toEqual({ kind: "entries", entries: [] });
  });

  it.each([1, 0, -1, 6, 1.5])("sends a snapshot when it cannot continue from %d", (since) => {
    expect(catchUp(s, since)).toEqual({ kind: "snapshot", board: s.board, seq: 5 });
  });
});

describe("restoreSequencer", () => {
  const live = run(
    createSequencer({ retain: 3 }),
    ...["n1", "n2", "n3", "n4", "n5"].map((id, i) => sent(i + 1, create(id))),
    sent(6, { type: "note.delete", id: "nope" }),
  );

  it("continues exactly where the stored state left off", () => {
    const stored = { board: live.board, boardSeq: 5, entries: live.log, retain: 3 };
    const restored = restoreSequencer({ ...stored, clients: live.clients });

    expect(restored).toEqual(live);
    expect(submit(restored, sent(6, create("x")), ANA, 1).outcome).toEqual({
      kind: "duplicate",
      clientSeq: 6,
      rejected: "note-gone",
    });
  });

  it("replays the operations that came after the stored board", () => {
    const early = run(createSequencer({ retain: 3 }), sent(1, create("n1")), sent(2, create("n2")));
    const restored = restoreSequencer({
      board: early.board,
      boardSeq: 2,
      entries: live.log,
      retain: 3,
      clients: live.clients,
    });

    expect(restored.board).toEqual(live.board);
    expect(restored.seq).toBe(5);
  });

  it("refuses a log with a hole in it", () => {
    const holed = [live.log[0], live.log[2]].filter((entry) => entry !== undefined);
    expect(() =>
      restoreSequencer({
        board: emptyBoard(),
        boardSeq: 2,
        entries: holed,
        retain: 3,
        clients: new Map(),
      }),
    ).toThrow("jumps from 3 to 5");
  });
});

describe("absorb (ADR-0010)", () => {
  // Two instances start from the same board; one of them takes operations from two clients.
  const shared = run(fresh(), sent(1, create("n1")));
  const elsewhere = run(
    shared,
    sent(2, create("n2")),
    sent(3, { type: "note.delete", id: "nope" }),
    sent(1, create("n3"), "tab-b"),
  );

  it("ends where the instance that stored the operations is", () => {
    const here = absorb(shared, elsewhere.log, new Map(elsewhere.clients));

    expect(here).toEqual(elsewhere);
  });

  it("recognises a resend of an operation stored elsewhere", () => {
    const here = absorb(shared, elsewhere.log);

    expect(submit(here, sent(1, create("n3"), "tab-b"), BRUNO, 1).outcome).toEqual({
      kind: "duplicate",
      clientSeq: 1,
      rejected: null,
    });
  });

  it("skips what it already has and refuses a gap", () => {
    expect(absorb(elsewhere, elsewhere.log)).toBe(elsewhere);
    // The refused delete stored no operation, so the log is n1, n2, n3.
    const third = elsewhere.log.filter((entry) => entry.seq === 3);
    expect(() => absorb(shared, third)).toThrow("cannot absorb 3 after 1");
  });
});
