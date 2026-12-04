import { describe, expect, it } from "vitest";
import { toSnapshot } from "./model.ts";
import { type Operation, apply } from "./operations.ts";
import { ANA, BRUNO, boardWith, by, create } from "./testing/fixtures.ts";
import { blocked, mergeSteps, stepFor } from "./undo.ts";

const start = boardWith(
  by(ANA, create("n1", { x: 10, y: 10, text: "Mine", color: "yellow" })),
  by(BRUNO, { type: "vote.add", id: "n1" }),
);

/** Makes `op` as Ana, then undoes it, then redoes it; returns the three boards. */
function roundTrip(op: Operation) {
  const step = stepFor(start, op, ANA.id);
  if (step === null) {
    throw new Error("expected a step");
  }
  const made = apply(start, by(ANA, op));
  expect(blocked(made, step.after, ANA.id)).toBeNull();
  const undone = apply(made, by(ANA, step.undo));
  expect(blocked(undone, step.before, ANA.id)).toBeNull();
  const redone = apply(undone, by(ANA, step.redo));
  return { made, undone, redone };
}

describe("stepFor", () => {
  it.each<Operation>([
    { type: "note.move", id: "n1", x: 300, y: 400 },
    { type: "note.recolor", id: "n1", color: "pink" },
    { type: "vote.add", id: "n1" },
  ])("reverts and remakes $type", (op) => {
    const { made, undone, redone } = roundTrip(op);

    expect(toSnapshot(undone)).toEqual(toSnapshot(start));
    expect(toSnapshot(redone)).toEqual(toSnapshot(made));
  });

  it("reverts a text edit to the earlier text", () => {
    const { undone, redone } = roundTrip({ type: "note.edit", id: "n1", text: "Changed" });

    expect(undone.notes.get("n1")?.text).toBe("Mine");
    expect(redone.notes.get("n1")?.text).toBe("Changed");
  });

  it("brings a deleted note back with its text, color and votes (US-09 AC3)", () => {
    const { made, undone, redone } = roundTrip({ type: "note.delete", id: "n1" });

    expect(made.notes.has("n1")).toBe(false);
    expect(undone.notes.get("n1")).toEqual(start.notes.get("n1"));
    expect(redone.notes.has("n1")).toBe(false);
  });

  it("undoes a new note by deleting it, and redoes it by restoring it", () => {
    const op = create("n2", { text: "New" });
    const step = stepFor(start, op, ANA.id);

    expect(step?.undo).toEqual({ type: "note.delete", id: "n2" });
    expect(step?.redo).toEqual({ type: "note.restore", id: "n2" });
  });

  it("has nothing to undo for a change that changes nothing", () => {
    expect(stepFor(start, { type: "note.move", id: "n1", x: 10, y: 10 }, ANA.id)).toBeNull();
    expect(stepFor(start, { type: "note.edit", id: "missing", text: "x" }, ANA.id)).toBeNull();
    expect(stepFor(start, { type: "vote.remove", id: "n1" }, ANA.id)).toBeNull();
  });
});

describe("blocked", () => {
  it("refuses to undo a move someone else moved again (US-09 AC2)", () => {
    const op: Operation = { type: "note.move", id: "n1", x: 300, y: 300 };
    const step = stepFor(start, op, ANA.id);
    const board = apply(
      apply(start, by(ANA, op)),
      by(BRUNO, { type: "note.move", id: "n1", x: 5, y: 5 }),
    );

    expect(step && blocked(board, step.after, ANA.id)).toEqual({ reason: "changed", by: null });
  });

  it("names who rewrote the text", () => {
    const op: Operation = { type: "note.edit", id: "n1", text: "Ana's" };
    const step = stepFor(start, op, ANA.id);
    const board = apply(
      apply(start, by(ANA, op)),
      by(BRUNO, { type: "note.edit", id: "n1", text: "Bruno's" }),
    );

    expect(step && blocked(board, step.after, ANA.id)).toEqual({ reason: "changed", by: BRUNO });
  });

  it("does not delete a note I created once someone else rewrote it", () => {
    const op = create("n2");
    const step = stepFor(start, op, ANA.id);
    const board = apply(
      apply(start, by(ANA, op)),
      by(BRUNO, { type: "note.edit", id: "n2", text: "Bruno wrote this" }),
    );

    expect(step && blocked(board, step.after, ANA.id)).toEqual({ reason: "changed", by: BRUNO });
  });

  it("says when the note is gone, or was brought back by someone else", () => {
    const move: Operation = { type: "note.move", id: "n1", x: 1, y: 1 };
    const moveStep = stepFor(start, move, ANA.id);
    const deleted = apply(
      apply(start, by(ANA, move)),
      by(BRUNO, { type: "note.delete", id: "n1" }),
    );
    expect(moveStep && blocked(deleted, moveStep.after, ANA.id)).toEqual({ reason: "gone" });

    const del: Operation = { type: "note.delete", id: "n1" };
    const delStep = stepFor(start, del, ANA.id);
    const back = apply(apply(start, by(ANA, del)), by(BRUNO, { type: "note.restore", id: "n1" }));
    expect(delStep && blocked(back, delStep.after, ANA.id)).toEqual({ reason: "back" });
  });
});

describe("mergeSteps", () => {
  it("undoes a whole drag back to where it started", () => {
    const first = stepFor(start, { type: "note.move", id: "n1", x: 20, y: 20 }, ANA.id);
    const moved = apply(start, by(ANA, { type: "note.move", id: "n1", x: 20, y: 20 }));
    const later = stepFor(moved, { type: "note.move", id: "n1", x: 90, y: 90 }, ANA.id);
    if (first === null || later === null) {
      throw new Error("expected steps");
    }

    const drag = mergeSteps(first, later);

    expect(drag.undo).toEqual({ type: "note.move", id: "n1", x: 10, y: 10 });
    expect(drag.redo).toEqual({ type: "note.move", id: "n1", x: 90, y: 90 });
    expect(drag.after).toEqual({ kind: "position", id: "n1", x: 90, y: 90 });
  });
});
