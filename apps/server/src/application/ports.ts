import type { Board, ClientId, ClientRecord, RejectionCode, Sequenced } from "@trama/board";
import type { ErrorCode, ServerFrame } from "@trama/protocol";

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
  setLocked(id: string, locked: boolean): Promise<void>;
  /** Deletes the board and, with it, its whole log. */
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

export interface OperationLog {
  load(boardId: string, retain: number): Promise<StoredRoom>;
  write(boardId: string, outcome: Outcome): Promise<void>;
}

/** One connection, as the application sees it. */
export interface Peer {
  send(frame: ServerFrame): void;
  /** Sends the error and closes the connection. */
  close(code: ErrorCode): void;
}
