// Shared test data. Not exported from the package.
import type { NoteColor } from "../limits.ts";
import { type Author, type Board, emptyBoard } from "../model.ts";
import { type Change, type Operation, apply } from "../operations.ts";

export const ANA: Author = { id: "p-ana", name: "Ana" };
export const BRUNO: Author = { id: "p-bruno", name: "Bruno" };
export const CARLA: Author = { id: "p-carla", name: "Carla" };

export function create(
  id: string,
  fields: { x?: number; y?: number; text?: string; color?: NoteColor } = {},
): Operation {
  return {
    type: "note.create",
    id,
    x: fields.x ?? 100,
    y: fields.y ?? 100,
    text: fields.text ?? "",
    color: fields.color ?? "yellow",
  };
}

export function by(author: Author, op: Operation, at = 1_000): Change {
  return { op, by: author, at };
}

/** A board built by applying the changes in order. */
export function boardWith(...changes: Change[]): Board {
  return changes.reduce(apply, emptyBoard());
}
