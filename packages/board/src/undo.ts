import type { NoteColor } from "./limits.ts";
import type { Author, Board, NoteId, ParticipantId } from "./model.ts";
import type { Operation } from "./operations.ts";

/**
 * What a note must look like for a step to still be "mine" to revert (US-09 AC2). Undo and
 * redo are new operations sent like any other (ADR-0008); a guard keeps them from
 * overwriting what someone else did since.
 */
export type Guard =
  | { readonly kind: "position"; readonly id: NoteId; readonly x: number; readonly y: number }
  | { readonly kind: "text"; readonly id: NoteId; readonly text: string }
  | { readonly kind: "color"; readonly id: NoteId; readonly color: NoteColor }
  | { readonly kind: "present"; readonly id: NoteId }
  | { readonly kind: "deleted"; readonly id: NoteId }
  | { readonly kind: "vote"; readonly id: NoteId; readonly voted: boolean };

/** One undoable change: how to revert it and how to make it again, each with its guard. */
export interface Step {
  readonly undo: Operation;
  /** Holds right after the change was made; undo is skipped if it no longer does. */
  readonly after: Guard;
  readonly redo: Operation;
  /** Holds right after the undo; redo is skipped if it no longer does. */
  readonly before: Guard;
}

/**
 * The step for an operation I am about to make on `board` (what I see now), or null if the
 * operation would change nothing worth undoing.
 */
export function stepFor(board: Board, op: Operation, me: ParticipantId): Step | null {
  const id = op.id;
  const note = board.notes.get(id);
  switch (op.type) {
    case "note.create":
      return board.notes.has(id) || board.deleted.has(id)
        ? null
        : {
            undo: { type: "note.delete", id },
            after: { kind: "present", id },
            redo: { type: "note.restore", id },
            before: { kind: "deleted", id },
          };
    case "note.restore":
      return board.deleted.has(id)
        ? {
            undo: { type: "note.delete", id },
            after: { kind: "present", id },
            redo: op,
            before: { kind: "deleted", id },
          }
        : null;
    case "note.delete":
      return note === undefined
        ? null
        : {
            undo: { type: "note.restore", id },
            after: { kind: "deleted", id },
            redo: op,
            before: { kind: "present", id },
          };
    case "note.move":
      return note === undefined || (note.x === op.x && note.y === op.y)
        ? null
        : {
            undo: { type: "note.move", id, x: note.x, y: note.y },
            after: { kind: "position", id, x: op.x, y: op.y },
            redo: op,
            before: { kind: "position", id, x: note.x, y: note.y },
          };
    case "note.edit":
      return note === undefined || note.text === op.text
        ? null
        : {
            undo: { type: "note.edit", id, text: note.text },
            after: { kind: "text", id, text: op.text },
            redo: op,
            before: { kind: "text", id, text: note.text },
          };
    case "note.recolor":
      return note === undefined || note.color === op.color
        ? null
        : {
            undo: { type: "note.recolor", id, color: note.color },
            after: { kind: "color", id, color: op.color },
            redo: op,
            before: { kind: "color", id, color: note.color },
          };
    case "vote.add":
    case "vote.remove": {
      const adding = op.type === "vote.add";
      return note === undefined || note.votes.includes(me) === adding
        ? null
        : {
            undo: { type: adding ? "vote.remove" : "vote.add", id },
            after: { kind: "vote", id, voted: adding },
            redo: op,
            before: { kind: "vote", id, voted: !adding },
          };
    }
  }
}

/**
 * Folds a later change into the step of an earlier one, so a whole drag undoes in one go:
 * the undo still goes back to where it started, the redo to where it ended.
 */
export function mergeSteps(first: Step, later: Step): Step {
  return { undo: first.undo, after: later.after, redo: later.redo, before: first.before };
}

/** Why a guarded step cannot be taken. */
export type Blocked =
  | { readonly reason: "gone" }
  | { readonly reason: "back" }
  | { readonly reason: "changed"; readonly by: Author | null };

/** Null if the board still looks the way `guard` expects; otherwise why not. */
export function blocked(board: Board, guard: Guard, me: ParticipantId): Blocked | null {
  const note = board.notes.get(guard.id);
  switch (guard.kind) {
    case "deleted":
      return board.deleted.has(guard.id)
        ? null
        : note === undefined
          ? { reason: "gone" }
          : { reason: "back" };
    case "present":
      // A note I created or brought back is still mine to remove unless someone rewrote it.
      if (note === undefined) {
        return { reason: "gone" };
      }
      return note.lastEdit !== null && note.lastEdit.by.id !== me
        ? { reason: "changed", by: note.lastEdit.by }
        : null;
    case "position":
      return note === undefined
        ? { reason: "gone" }
        : note.x === guard.x && note.y === guard.y
          ? null
          : { reason: "changed", by: null };
    case "text":
      return note === undefined
        ? { reason: "gone" }
        : note.text === guard.text
          ? null
          : { reason: "changed", by: note.lastEdit?.by ?? null };
    case "color":
      return note === undefined
        ? { reason: "gone" }
        : note.color === guard.color
          ? null
          : { reason: "changed", by: null };
    case "vote":
      return note === undefined
        ? { reason: "gone" }
        : note.votes.includes(me) === guard.voted
          ? null
          : { reason: "changed", by: null };
  }
}
