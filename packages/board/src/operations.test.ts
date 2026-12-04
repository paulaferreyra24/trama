import { describe, expect, it } from "vitest";
import { LIMITS } from "./limits.ts";
import { toSnapshot } from "./model.ts";
import { type Operation, apply, check } from "./operations.ts";
import { ANA, BRUNO, boardWith, by, create } from "./testing/fixtures.ts";

describe("note.create", () => {
  it("adds a note with its author, time, no votes and its original text", () => {
    const board = boardWith(
      by(ANA, create("n1", { x: 40, y: 60, text: "Ship it", color: "pink" })),
    );

    expect(board.notes.get("n1")).toEqual({
      id: "n1",
      x: 40,
      y: 60,
      text: "Ship it",
      color: "pink",
      author: ANA,
      createdAt: 1_000,
      lastEdit: null,
      votes: [],
    });
  });

  it.each([
    ["", "invalid-id"],
    ["has space", "invalid-id"],
    ["x".repeat(65), "invalid-id"],
  ])("refuses the id %j", (id, code) => {
    expect(check(boardWith(), by(ANA, create(id)))).toBe(code);
  });

  it.each([
    [-1, 0],
    [0, -1],
    [LIMITS.canvas.width + 1, 0],
    [0, LIMITS.canvas.height + 1],
    [1.5, 0],
    [Number.NaN, 0],
    [Number.POSITIVE_INFINITY, 0],
  ])("refuses the position (%d, %d)", (x, y) => {
    expect(check(boardWith(), by(ANA, create("n1", { x, y })))).toBe("invalid-position");
  });

  it("accepts the corners of the canvas", () => {
    const corner = create("n1", { x: LIMITS.canvas.width, y: LIMITS.canvas.height });
    expect(check(boardWith(), by(ANA, create("n0", { x: 0, y: 0 })))).toBeNull();
    expect(check(boardWith(), by(ANA, corner))).toBeNull();
  });

  it.each([
    ["  padded  ", "untrimmed"],
    ["x".repeat(LIMITS.noteTextLength.max + 1), "too long"],
    ["bell\u0007", "a control character"],
    ["line\r\nbreak", "a Windows line break"],
  ])("refuses text %j (%s)", (text) => {
    expect(check(boardWith(), by(ANA, create("n1", { text })))).toBe("invalid-text");
  });

  it("accepts 500 characters, line breaks and tabs", () => {
    const text = "a\tb\nc".padEnd(LIMITS.noteTextLength.max, "x");
    expect(check(boardWith(), by(ANA, create("n1", { text })))).toBeNull();
  });

  it("refuses a color outside the palette", () => {
    const op = { ...create("n1"), color: "red" } as unknown as Operation;
    expect(check(boardWith(), by(ANA, op))).toBe("invalid-color");
  });

  it("refuses an id that exists or existed, so a deleted note never comes back", () => {
    const board = boardWith(by(ANA, create("n1")), by(ANA, create("n2")));
    const deleted = apply(board, by(ANA, { type: "note.delete", id: "n2" }));

    expect(check(deleted, by(BRUNO, create("n1")))).toBe("note-exists");
    expect(check(deleted, by(BRUNO, create("n2")))).toBe("note-exists");
    expect(apply(deleted, by(BRUNO, create("n2")))).toBe(deleted);
  });

  it(`holds ${LIMITS.notesPerBoard} notes and refuses one more (US-03 AC4)`, () => {
    const full = boardWith(
      ...Array.from({ length: LIMITS.notesPerBoard }, (_, i) => by(ANA, create(`n${i}`))),
    );

    expect(full.notes.size).toBe(LIMITS.notesPerBoard);
    expect(check(full, by(ANA, create("one-more")))).toBe("board-full");
    expect(apply(full, by(ANA, create("one-more")))).toBe(full);
  });
});

describe("changes to a note", () => {
  const start = boardWith(by(ANA, create("n1", { text: "Idea" })));

  it("moves it", () => {
    const board = apply(start, by(BRUNO, { type: "note.move", id: "n1", x: 500, y: 300 }));
    expect(board.notes.get("n1")).toMatchObject({ x: 500, y: 300 });
  });

  it("edits the text and records who replaced it (US-05 AC2)", () => {
    const board = apply(start, by(BRUNO, { type: "note.edit", id: "n1", text: "Better" }, 2_000));
    expect(board.notes.get("n1")).toMatchObject({
      text: "Better",
      lastEdit: { by: BRUNO, at: 2_000 },
    });
  });

  it("leaves the board as it was when nothing changes", () => {
    expect(apply(start, by(BRUNO, { type: "note.edit", id: "n1", text: "Idea" }))).toBe(start);
    expect(apply(start, by(BRUNO, { type: "note.move", id: "n1", x: 100, y: 100 }))).toBe(start);
    expect(apply(start, by(BRUNO, { type: "note.recolor", id: "n1", color: "yellow" }))).toBe(
      start,
    );
  });

  it("recolors it", () => {
    const board = apply(start, by(BRUNO, { type: "note.recolor", id: "n1", color: "green" }));
    expect(board.notes.get("n1")?.color).toBe("green");
  });

  it("validates the new values", () => {
    expect(check(start, by(ANA, { type: "note.move", id: "n1", x: -5, y: 0 }))).toBe(
      "invalid-position",
    );
    expect(check(start, by(ANA, { type: "note.edit", id: "n1", text: " x" }))).toBe("invalid-text");
  });

  it("never changes the board it was given", () => {
    const before = JSON.stringify(toSnapshot(start));
    apply(start, by(BRUNO, { type: "note.move", id: "n1", x: 1, y: 2 }));
    apply(start, by(BRUNO, { type: "note.delete", id: "n1" }));
    apply(start, by(BRUNO, { type: "vote.add", id: "n1" }));
    expect(JSON.stringify(toSnapshot(start))).toBe(before);
  });
});

describe("note.delete", () => {
  const start = boardWith(by(ANA, create("n1")), by(ANA, { type: "note.delete", id: "n1" }));

  it("removes the note for good", () => {
    expect(start.notes.has("n1")).toBe(false);
    expect(start.deleted.has("n1")).toBe(true);
  });

  it.each<Operation>([
    { type: "note.move", id: "n1", x: 1, y: 1 },
    { type: "note.edit", id: "n1", text: "late" },
    { type: "note.recolor", id: "n1", color: "blue" },
    { type: "note.delete", id: "n1" },
    { type: "vote.add", id: "n1" },
    { type: "vote.remove", id: "n1" },
  ])("drops a late $type quietly (US-04 AC3)", (op) => {
    expect(check(start, by(BRUNO, op))).toBe("note-gone");
    expect(apply(start, by(BRUNO, op))).toBe(start);
  });

  it("calls a note that never existed gone too", () => {
    expect(check(boardWith(), by(ANA, { type: "note.move", id: "nope", x: 1, y: 1 }))).toBe(
      "note-gone",
    );
  });
});

describe("votes", () => {
  const start = boardWith(by(ANA, create("n1")));

  it("counts one vote per person, however many times it arrives (US-08 AC3)", () => {
    const board = [ANA, BRUNO, ANA, BRUNO, ANA].reduce(
      (b, voter) => apply(b, by(voter, { type: "vote.add", id: "n1" })),
      start,
    );
    expect(board.notes.get("n1")?.votes).toEqual(["p-ana", "p-bruno"]);
  });

  it("keeps voters sorted, whatever the order they voted in", () => {
    const one = boardWith(
      by(ANA, create("n1")),
      by(BRUNO, { type: "vote.add", id: "n1" }),
      by(ANA, { type: "vote.add", id: "n1" }),
    );
    const other = boardWith(
      by(ANA, create("n1")),
      by(ANA, { type: "vote.add", id: "n1" }),
      by(BRUNO, { type: "vote.add", id: "n1" }),
    );
    expect(toSnapshot(one)).toEqual(toSnapshot(other));
  });

  it("takes back only my own vote, and taking it back twice is harmless", () => {
    const voted = boardWith(
      by(ANA, create("n1")),
      by(ANA, { type: "vote.add", id: "n1" }),
      by(BRUNO, { type: "vote.add", id: "n1" }),
    );
    const removed = apply(voted, by(ANA, { type: "vote.remove", id: "n1" }));

    expect(removed.notes.get("n1")?.votes).toEqual(["p-bruno"]);
    expect(apply(removed, by(ANA, { type: "vote.remove", id: "n1" }))).toBe(removed);
  });
});

describe("note.restore", () => {
  const withVotes = boardWith(
    by(ANA, create("n1", { text: "Keep me", color: "green" })),
    by(BRUNO, { type: "vote.add", id: "n1" }),
    by(BRUNO, { type: "note.edit", id: "n1", text: "Kept" }),
  );
  const deleted = apply(withVotes, by(ANA, { type: "note.delete", id: "n1" }));

  it("brings a deleted note back exactly as it was, votes included (US-09 AC3)", () => {
    const restored = apply(deleted, by(BRUNO, { type: "note.restore", id: "n1" }));

    expect(restored.notes.get("n1")).toEqual(withVotes.notes.get("n1"));
    expect(restored.deleted.has("n1")).toBe(false);
    expect(toSnapshot(restored)).toEqual(toSnapshot(withVotes));
  });

  it("refuses a note that is not deleted, or never existed", () => {
    expect(check(withVotes, by(ANA, { type: "note.restore", id: "n1" }))).toBe("note-exists");
    expect(check(deleted, by(ANA, { type: "note.restore", id: "nope" }))).toBe("note-gone");
  });

  it("refuses to bring a note back onto a full board", () => {
    let full = deleted;
    for (let i = 0; i < LIMITS.notesPerBoard; i++) {
      full = apply(full, by(ANA, create(`f${String(i)}`)));
    }

    expect(check(full, by(ANA, { type: "note.restore", id: "n1" }))).toBe("board-full");
  });

  it("can be deleted and restored again, and a late edit still cannot revive it", () => {
    const again = apply(
      apply(deleted, by(ANA, { type: "note.restore", id: "n1" })),
      by(ANA, { type: "note.delete", id: "n1" }),
    );

    expect(apply(again, by(BRUNO, { type: "note.edit", id: "n1", text: "late" }))).toBe(again);
    expect(again.deleted.get("n1")?.text).toBe("Kept");
  });
});
