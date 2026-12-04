import {
  type Author,
  type CatchUp,
  type ClientId,
  NOTE_COLORS,
  type NoteId,
  type Operation,
  REJECTION_CODES,
  type RejectionCode,
  type Sequenced,
  fromSnapshot,
  toSnapshot,
} from "@trama/board";
import { z } from "zod";

/** What a link lets its holder do (ADR-0003). */
export type Role = "edit" | "view";

/** Problems that end a connection. The client shows them; some are worth retrying. */
export const ERROR_CODES = [
  /** Not JSON, or not a message this protocol knows. */
  "invalid-message",
  /** An operation before joining, or a second join on the same connection. */
  "not-joined",
  "already-joined",
  /** No such board, or the wrong secret — the same answer on purpose (US-01 AC3). */
  "not-found",
  "invalid-name",
  /** Too many people on the board (US-02 AC4). */
  "room-full",
  /** More operations per second than a person can make. */
  "too-fast",
  /** The server could not store a change; reconnect and resend (ADR-0005). */
  "unavailable",
  /** The facilitator deleted the board (US-11 AC2). */
  "deleted",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** Errors after which reconnecting can help. */
export const RETRYABLE: ReadonlySet<ErrorCode> = new Set(["unavailable", "too-fast"]);

/** A point on the board's surface, in the same pixels as note positions. */
export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Where one connection is pointing and which note it is typing in (ADR-0007). */
export interface Presence {
  readonly clientId: ClientId;
  readonly person: Author;
  readonly cursor: Point | null;
  readonly editing: NoteId | null;
}

export type ClientFrame =
  | {
      readonly type: "join";
      readonly board: string;
      readonly secret: string;
      readonly participant: Author;
      readonly clientId: ClientId;
      /** The last sequence number this client confirmed; 0 for a fresh one. */
      readonly since: number;
    }
  | {
      readonly type: "op";
      readonly clientSeq: number;
      readonly base: number;
      readonly op: Operation;
    }
  | {
      readonly type: "presence";
      readonly cursor: Point | null;
      readonly editing: NoteId | null;
    };

export type ServerFrame =
  | {
      readonly type: "welcome";
      readonly role: Role;
      readonly title: string;
      readonly locked: boolean;
      /** Everyone else on the board right now. */
      readonly people: readonly Presence[];
      readonly catchUp: CatchUp;
    }
  | { readonly type: "applied"; readonly entry: Sequenced }
  | { readonly type: "ack"; readonly clientSeq: number }
  | { readonly type: "rejected"; readonly clientSeq: number; readonly code: RejectionCode }
  | { readonly type: "error"; readonly code: ErrorCode }
  | ({ readonly type: "presence" } & Presence)
  | { readonly type: "left"; readonly clientId: ClientId }
  | { readonly type: "locked"; readonly locked: boolean };

// ---- Schemas. They bound sizes and shapes; the board's own rules (`check`) decide the rest.

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const count = z.int().min(0);
const position = z.int();
const text = z.string().max(2_000);
const name = z.string().max(200);
const time = z.int();
const color = z.enum(NOTE_COLORS);

const operation = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("note.create"),
    id,
    x: position,
    y: position,
    text,
    color,
  }),
  z.object({ type: z.literal("note.move"), id, x: position, y: position }),
  z.object({ type: z.literal("note.edit"), id, text }),
  z.object({ type: z.literal("note.recolor"), id, color }),
  z.object({ type: z.literal("note.delete"), id }),
  z.object({ type: z.literal("note.restore"), id }),
  z.object({ type: z.literal("vote.add"), id }),
  z.object({ type: z.literal("vote.remove"), id }),
]);

const author = z.object({ id, name });

const entry = z.object({
  seq: count,
  clientId: id,
  clientSeq: count,
  base: count,
  change: z.object({ op: operation, by: author, at: time }),
});

const note = z.object({
  id,
  x: position,
  y: position,
  text,
  color,
  author,
  createdAt: time,
  lastEdit: z.object({ by: author, at: time }).nullable(),
  votes: z.array(id),
});

const point = z.object({ x: position, y: position });

const presence = {
  clientId: id,
  person: author,
  cursor: point.nullable(),
  editing: id.nullable(),
};

const snapshot = z.object({ notes: z.array(note), deleted: z.array(note) });

const clientFrame = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("join"),
    board: id,
    secret: z.string().max(200),
    participant: author,
    clientId: id,
    since: count,
  }),
  z.object({ type: z.literal("op"), clientSeq: count, base: count, op: operation }),
  z.object({ type: z.literal("presence"), cursor: point.nullable(), editing: id.nullable() }),
]);

const serverFrame = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("welcome"),
    role: z.enum(["edit", "view"]),
    title: name,
    locked: z.boolean(),
    people: z.array(z.object(presence)),
    catchUp: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("entries"), entries: z.array(entry) }),
      z.object({ kind: z.literal("snapshot"), board: snapshot, seq: count }),
    ]),
  }),
  z.object({ type: z.literal("applied"), entry }),
  z.object({ type: z.literal("ack"), clientSeq: count }),
  z.object({ type: z.literal("rejected"), clientSeq: count, code: z.enum(REJECTION_CODES) }),
  z.object({ type: z.literal("error"), code: z.enum(ERROR_CODES) }),
  z.object({ type: z.literal("presence"), ...presence }),
  z.object({ type: z.literal("left"), clientId: id }),
  z.object({ type: z.literal("locked"), locked: z.boolean() }),
]);

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** A message from a client, or null if it is not one. Never throws. */
export function decodeClientFrame(raw: string): ClientFrame | null {
  const result = clientFrame.safeParse(parse(raw));
  return result.success ? result.data : null;
}

/** A message from the server, or null if it is not one. Never throws. */
export function decodeServerFrame(raw: string): ServerFrame | null {
  const result = serverFrame.safeParse(parse(raw));
  if (!result.success) {
    return null;
  }
  const frame = result.data;
  if (frame.type === "welcome") {
    const catchUp: CatchUp =
      frame.catchUp.kind === "snapshot"
        ? { kind: "snapshot", board: fromSnapshot(frame.catchUp.board), seq: frame.catchUp.seq }
        : frame.catchUp;
    return { ...frame, catchUp };
  }
  return frame;
}

export function encodeClientFrame(frame: ClientFrame): string {
  return JSON.stringify(frame);
}

export function encodeServerFrame(frame: ServerFrame): string {
  if (frame.type === "welcome" && frame.catchUp.kind === "snapshot") {
    const board = toSnapshot(frame.catchUp.board);
    return JSON.stringify({ ...frame, catchUp: { ...frame.catchUp, board } });
  }
  return JSON.stringify(frame);
}
