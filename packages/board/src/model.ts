import type { NoteColor } from "./limits.ts";

export type NoteId = string;
export type ParticipantId = string;

/** Who made a change, as they were called when they made it. */
export interface Author {
  readonly id: ParticipantId;
  readonly name: string;
}

export interface TextEdit {
  readonly by: Author;
  readonly at: number;
}

export interface Note {
  readonly id: NoteId;
  /** Top-left corner on the canvas, in whole pixels. */
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly color: NoteColor;
  readonly author: Author;
  readonly createdAt: number;
  /** The last change to the text, or null if it still has its original text. */
  readonly lastEdit: TextEdit | null;
  /** Participants who voted for the note, sorted and without repeats. */
  readonly votes: readonly ParticipantId[];
}

/**
 * The board as every replica holds it. Deleted notes are kept, as they were when deleted,
 * so that a late operation can never bring one back by accident, and an explicit restore
 * (undoing a deletion, US-09 AC3) brings it back whole.
 */
export interface Board {
  readonly notes: ReadonlyMap<NoteId, Note>;
  readonly deleted: ReadonlyMap<NoteId, Note>;
}

export function emptyBoard(): Board {
  return { notes: new Map(), deleted: new Map() };
}

/** Plain, canonical form of a board: same board, same JSON. */
export interface BoardSnapshot {
  readonly notes: readonly Note[];
  readonly deleted: readonly Note[];
}

/** Code-unit order: the same in every engine, unlike `localeCompare`. */
export function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function toSnapshot(board: Board): BoardSnapshot {
  return {
    notes: [...board.notes.values()].sort((a, b) => compareIds(a.id, b.id)),
    deleted: [...board.deleted.values()].sort((a, b) => compareIds(a.id, b.id)),
  };
}

export function fromSnapshot(snapshot: BoardSnapshot): Board {
  return {
    notes: new Map(snapshot.notes.map((note) => [note.id, note])),
    deleted: new Map(snapshot.deleted.map((note) => [note.id, note])),
  };
}
