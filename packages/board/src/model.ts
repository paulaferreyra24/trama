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
 * The board as every replica holds it. Deleted ids are kept so that a late operation can
 * never bring a deleted note back, whatever order things arrive in.
 */
export interface Board {
  readonly notes: ReadonlyMap<NoteId, Note>;
  readonly deleted: ReadonlySet<NoteId>;
}

export function emptyBoard(): Board {
  return { notes: new Map(), deleted: new Set() };
}

/** Plain, canonical form of a board: same board, same JSON. */
export interface BoardSnapshot {
  readonly notes: readonly Note[];
  readonly deleted: readonly NoteId[];
}

/** Code-unit order: the same in every engine, unlike `localeCompare`. */
export function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function toSnapshot(board: Board): BoardSnapshot {
  return {
    notes: [...board.notes.values()].sort((a, b) => compareIds(a.id, b.id)),
    deleted: [...board.deleted].sort(compareIds),
  };
}

export function fromSnapshot(snapshot: BoardSnapshot): Board {
  return {
    notes: new Map(snapshot.notes.map((note) => [note.id, note])),
    deleted: new Set(snapshot.deleted),
  };
}
