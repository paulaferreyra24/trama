import type { Board, ClientId, ClientRecord, RejectionCode, Sequenced } from "@trama/board";
import type { ErrorCode, Presence, ServerFrame } from "@trama/protocol";

/** Epoch milliseconds. The only way the server learns the time (R5 extends to use cases). */
export interface Clock {
  now(): number;
}

/** Random ids and secrets, and hashes of secrets (ADR-0003). */
export interface Secrets {
  /** `bytes` random bytes from a cryptographic source, as base64url. */
  random(bytes: number): string;
  hash(secret: string): Uint8Array;
  /** Constant-time comparison of a secret with a stored hash. */
  matches(secret: string, hash: Uint8Array): boolean;
}

export interface StoredBoard {
  readonly id: string;
  readonly title: string;
  readonly editHash: Uint8Array;
  readonly viewHash: Uint8Array;
  readonly facilitatorHash: Uint8Array;
  readonly createdAt: number;
  /** Locked by the facilitator: every change is refused (ADR-0009). */
  readonly locked: boolean;
}

export interface Boards {
  create(board: StoredBoard): Promise<void>;
  find(id: string): Promise<StoredBoard | null>;
  /** Ordered with the board's writes, and announced as `locked` (ADR-0009, ADR-0010). */
  setLocked(id: string, locked: boolean): Promise<void>;
  /** Deletes the board and, with it, its whole log; announced as `deleted`. */
  delete(id: string): Promise<void>;
}

export interface Creations {
  /**
   * Records a board creation for `address` unless it already has `limit` creations after
   * `since`. Atomic: concurrent calls cannot both squeeze under the limit.
   */
  tryRecord(address: Uint8Array, at: number, since: number, limit: number): Promise<boolean>;
}

/** A board as stored: the latest snapshot, the operations after it, and every client's record. */
export interface StoredRoom {
  readonly board: Board;
  readonly boardSeq: number;
  /** Ordered by `seq`; includes at least the last `retain` operations. */
  readonly entries: readonly Sequenced[];
  readonly clients: ReadonlyMap<ClientId, ClientRecord>;
}

/** One outcome, written atomically before anyone is told about it (ADR-0005). */
export type Outcome =
  | {
      readonly kind: "applied";
      readonly entry: Sequenced;
      /** The board after this operation, when it is time to store a snapshot. */
      readonly snapshot: Board | null;
    }
  | {
      readonly kind: "rejected";
      readonly clientId: ClientId;
      readonly clientSeq: number;
      readonly code: RejectionCode;
    };

/** What other instances stored since a room last looked (ADR-0010). */
export interface Missed {
  /** Operations after the room's position, in order. */
  readonly entries: readonly Sequenced[];
  /** The stored record of the client whose operation is being decided; null if it has none. */
  readonly client: ClientRecord | null;
  readonly locked: boolean;
}

export interface OperationLog {
  load(boardId: string, retain: number): Promise<StoredRoom>;
  /** Operations stored after `seq`, in order. */
  since(boardId: string, seq: number): Promise<readonly Sequenced[]>;
  /**
   * One transaction under the board's write lock: reads what was stored after `after.seq`
   * and `after.clientId`'s record, lets `decide` choose an outcome on that up-to-date
   * board, stores it and announces an applied one as `applied`. Returns false, deciding
   * nothing, if the board no longer exists.
   */
  write(
    boardId: string,
    after: { readonly seq: number; readonly clientId: ClientId },
    decide: (missed: Missed) => Outcome | null,
  ): Promise<boolean>;
}

/**
 * What instances tell each other (ADR-0010). Stored changes are announced by the adapters
 * that store them; the rest by the rooms. `resync` is local: the channel was down for a while.
 */
export type Announcement =
  | { readonly type: "applied"; readonly board: string; readonly seq: number }
  | { readonly type: "locked"; readonly board: string; readonly locked: boolean }
  | { readonly type: "deleted"; readonly board: string }
  | {
      readonly type: "presence";
      readonly board: string;
      readonly from: string;
      readonly presence: Presence;
    }
  | {
      readonly type: "left";
      readonly board: string;
      readonly from: string;
      readonly clientId: ClientId;
    }
  /** Some of the people an instance holds on a board, sent every few seconds. */
  | {
      readonly type: "people";
      readonly board: string;
      readonly from: string;
      readonly people: readonly Presence[];
    }
  /** An instance just loaded a board and asks the others who is on it. */
  | { readonly type: "hello"; readonly board: string; readonly from: string }
  | { readonly type: "resync" };

export interface Bus {
  /** Fire and forget: presence is worthless a moment later, so a lost one is not retried. */
  publish(announcement: Announcement): void;
}

/** One connection, as the application sees it. */
export interface Peer {
  send(frame: ServerFrame): void;
  /** Sends the error and closes the connection. */
  close(code: ErrorCode): void;
}
