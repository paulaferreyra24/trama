import { LIMITS, type NoteColor, isNoteColor } from "./limits.ts";
import { type Author, type Board, type Note, type NoteId, compareIds } from "./model.ts";
import { normalizeNoteText } from "./text.ts";

/**
 * A change someone wants to make, stated as intent (ADR-0002). Ids are chosen by whoever
 * creates the operation, so a note can be created while offline.
 */
export type Operation =
  | {
      readonly type: "note.create";
      readonly id: NoteId;
      readonly x: number;
      readonly y: number;
      readonly text: string;
      readonly color: NoteColor;
    }
  | { readonly type: "note.move"; readonly id: NoteId; readonly x: number; readonly y: number }
  | { readonly type: "note.edit"; readonly id: NoteId; readonly text: string }
  | { readonly type: "note.recolor"; readonly id: NoteId; readonly color: NoteColor }
  | { readonly type: "note.delete"; readonly id: NoteId }
  /** Brings a deleted note back as it was when deleted (US-09 AC3). */
  | { readonly type: "note.restore"; readonly id: NoteId }
  | { readonly type: "vote.add"; readonly id: NoteId }
  | { readonly type: "vote.remove"; readonly id: NoteId };

export type OperationType = Operation["type"];

/** An operation together with who made it and when; `apply` needs nothing else (R5). */
export interface Change {
  readonly op: Operation;
  readonly by: Author;
  readonly at: number;
}

export const REJECTION_CODES = [
  "invalid-id",
  "invalid-position",
  "invalid-text",
  "invalid-color",
  "note-exists",
  "note-gone",
  "board-full",
  /** Never returned by `check`: the board was locked by its facilitator (US-11). */
  "locked",
  /** Never returned by `check`: the server's answer to a change sent through a view link. */
  "read-only",
] as const;

export type RejectionCode = (typeof REJECTION_CODES)[number];

const NOTE_ID = /^[A-Za-z0-9_-]{1,64}$/u;

function isPosition(x: number, y: number): boolean {
  return (
    Number.isSafeInteger(x) &&
    Number.isSafeInteger(y) &&
    x >= 0 &&
    y >= 0 &&
    x <= LIMITS.canvas.width &&
    y <= LIMITS.canvas.height
  );
}

function isNoteText(text: string): boolean {
  return normalizeNoteText(text) === text;
}

/**
 * Why a change cannot be made to this board, or null if it can. The server refuses what
 * this refuses; a client uses it to warn before sending.
 *
 * A vote that is already there, or one that is not, is not a refusal: adding or removing it
 * again changes nothing, which is what makes a resent vote harmless (US-08 AC3).
 */
export function check(board: Board, change: Change): RejectionCode | null {
  const { op } = change;
  if (!NOTE_ID.test(op.id)) {
    return "invalid-id";
  }
  switch (op.type) {
    case "note.create":
      if (!isPosition(op.x, op.y)) {
        return "invalid-position";
      }
      if (!isNoteText(op.text)) {
        return "invalid-text";
      }
      if (!isNoteColor(op.color)) {
        return "invalid-color";
      }
      if (board.notes.has(op.id) || board.deleted.has(op.id)) {
        return "note-exists";
      }
      return board.notes.size >= LIMITS.notesPerBoard ? "board-full" : null;
    case "note.move":
      if (!isPosition(op.x, op.y)) {
        return "invalid-position";
      }
      break;
    case "note.edit":
      if (!isNoteText(op.text)) {
        return "invalid-text";
      }
      break;
    case "note.recolor":
      if (!isNoteColor(op.color)) {
        return "invalid-color";
      }
      break;
    case "note.restore":
      if (board.notes.has(op.id)) {
        return "note-exists";
      }
      if (!board.deleted.has(op.id)) {
        return "note-gone";
      }
      return board.notes.size >= LIMITS.notesPerBoard ? "board-full" : null;
    case "note.delete":
    case "vote.add":
    case "vote.remove":
      break;
  }
  return board.notes.has(op.id) ? null : "note-gone";
}

function withNote(board: Board, note: Note): Board {
  return { notes: new Map(board.notes).set(note.id, note), deleted: board.deleted };
}

function update(board: Board, id: NoteId, change: (note: Note) => Note): Board {
  const note = board.notes.get(id);
  if (note === undefined) {
    return board;
  }
  const changed = change(note);
  return changed === note ? board : withNote(board, changed);
}

function addVote(votes: readonly string[], voter: string): readonly string[] {
  return [...votes, voter].sort(compareIds);
}

/**
 * The board after a change. Deterministic and total: a change that `check` refuses —
 * typically one that was valid when made but arrived after the note was deleted — leaves
 * the board as it was. Every replica applying the same changes in the same order ends with
 * the same board (US-05).
 */
export function apply(board: Board, change: Change): Board {
  if (check(board, change) !== null) {
    return board;
  }
  const { op, by, at } = change;
  switch (op.type) {
    case "note.create":
      return withNote(board, {
        id: op.id,
        x: op.x,
        y: op.y,
        text: op.text,
        color: op.color,
        author: by,
        createdAt: at,
        lastEdit: null,
        votes: [],
      });
    case "note.move":
      return update(board, op.id, (note) =>
        note.x === op.x && note.y === op.y ? note : { ...note, x: op.x, y: op.y },
      );
    case "note.edit":
      return update(board, op.id, (note) =>
        note.text === op.text ? note : { ...note, text: op.text, lastEdit: { by, at } },
      );
    case "note.recolor":
      return update(board, op.id, (note) =>
        note.color === op.color ? note : { ...note, color: op.color },
      );
    case "note.delete": {
      const note = board.notes.get(op.id);
      if (note === undefined) {
        return board;
      }
      const notes = new Map(board.notes);
      notes.delete(op.id);
      return { notes, deleted: new Map(board.deleted).set(op.id, note) };
    }
    case "note.restore": {
      const note = board.deleted.get(op.id);
      if (note === undefined) {
        return board;
      }
      const deleted = new Map(board.deleted);
      deleted.delete(op.id);
      return { notes: new Map(board.notes).set(op.id, note), deleted };
    }
    case "vote.add":
      return update(board, op.id, (note) =>
        note.votes.includes(by.id) ? note : { ...note, votes: addVote(note.votes, by.id) },
      );
    case "vote.remove":
      return update(board, op.id, (note) =>
        note.votes.includes(by.id)
          ? { ...note, votes: note.votes.filter((voter) => voter !== by.id) }
          : note,
      );
  }
}
