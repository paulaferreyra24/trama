// In-memory fakes of the ports, for use-case tests (CLAUDE.md §4).
import {
  type Board,
  type ClientId,
  type ClientRecord,
  type RejectionCode,
  type Sequenced,
  emptyBoard,
} from "@trama/board";
import type { ErrorCode, ServerFrame } from "@trama/protocol";
import type {
  Boards,
  Clock,
  Creations,
  OperationLog,
  Outcome,
  Peer,
  Secrets,
  StoredBoard,
  StoredRoom,
} from "../ports.ts";

export class FixedClock implements Clock {
  time = 1_800_000_000_000;

  now(): number {
    return this.time;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Predictable "random" values; a hash is visibly not the secret it came from. */
export class FakeSecrets implements Secrets {
  #next = 0;

  random(bytes: number): string {
    this.#next++;
    return `r${String(this.#next)}x${String(bytes)}`;
  }

  hash(secret: string): Uint8Array {
    return encoder.encode(`hash(${secret})`);
  }

  matches(secret: string, hash: Uint8Array): boolean {
    return decoder.decode(hash) === `hash(${secret})`;
  }
}

export class MemoryBoards implements Boards {
  readonly stored = new Map<string, StoredBoard>();

  create(board: StoredBoard): Promise<void> {
    this.stored.set(board.id, board);
    return Promise.resolve();
  }

  find(id: string): Promise<StoredBoard | null> {
    return Promise.resolve(this.stored.get(id) ?? null);
  }

  setLocked(id: string, locked: boolean): Promise<void> {
    const board = this.stored.get(id);
    if (board !== undefined) {
      this.stored.set(id, { ...board, locked });
    }
    return Promise.resolve();
  }

  delete(id: string): Promise<void> {
    this.stored.delete(id);
    return Promise.resolve();
  }
}

export class MemoryCreations implements Creations {
  readonly records: { address: string; at: number }[] = [];

  tryRecord(address: Uint8Array, at: number, since: number, limit: number): Promise<boolean> {
    const key = decoder.decode(address);
    const recent = this.records.filter((r) => r.address === key && r.at > since).length;
    if (recent >= limit) {
      return Promise.resolve(false);
    }
    this.records.push({ address: key, at });
    return Promise.resolve(true);
  }
}

/** Stores outcomes like the PostgreSQL log does, and can be told to fail. */
export class MemoryLog implements OperationLog {
  readonly entries: Sequenced[] = [];
  readonly snapshots: { seq: number; board: Board }[] = [];
  readonly clients = new Map<ClientId, { last: number; rejected: Map<number, RejectionCode> }>();
  loads = 0;
  failWrites = false;

  load(_boardId: string, retain: number): Promise<StoredRoom> {
    this.loads++;
    const latest = this.snapshots.at(-1);
    const boardSeq = latest?.seq ?? 0;
    const from = Math.min(boardSeq, this.entries.length - retain);
    const clients = new Map<ClientId, ClientRecord>(
      [...this.clients].map(([id, record]) => [
        id,
        { last: record.last, rejected: new Map(record.rejected) },
      ]),
    );
    return Promise.resolve({
      board: latest?.board ?? emptyBoard(),
      boardSeq,
      entries: this.entries.filter((entry) => entry.seq > from),
      clients,
    });
  }

  write(_boardId: string, outcome: Outcome): Promise<void> {
    if (this.failWrites) {
      return Promise.reject(new Error("database is down"));
    }
    if (outcome.kind === "applied") {
      this.entries.push(outcome.entry);
      this.#advance(outcome.entry.clientId, outcome.entry.clientSeq);
      if (outcome.snapshot !== null) {
        this.snapshots.push({ seq: outcome.entry.seq, board: outcome.snapshot });
      }
    } else {
      this.#advance(outcome.clientId, outcome.clientSeq).rejected.set(
        outcome.clientSeq,
        outcome.code,
      );
    }
    return Promise.resolve();
  }

  #advance(
    clientId: ClientId,
    clientSeq: number,
  ): { last: number; rejected: Map<number, RejectionCode> } {
    const record = this.clients.get(clientId) ?? { last: 0, rejected: new Map() };
    record.last = clientSeq;
    this.clients.set(clientId, record);
    return record;
  }
}

/** A connection that records what the server sent it. */
export class RecordingPeer implements Peer {
  readonly frames: ServerFrame[] = [];
  closedWith: ErrorCode | null = null;

  send(frame: ServerFrame): void {
    if (this.closedWith === null) {
      this.frames.push(frame);
    }
  }

  close(code: ErrorCode): void {
    this.closedWith ??= code;
  }

  last(): ServerFrame | undefined {
    return this.frames.at(-1);
  }

  of<T extends ServerFrame["type"]>(type: T): Extract<ServerFrame, { type: T }>[] {
    return this.frames.filter(
      (frame): frame is Extract<ServerFrame, { type: T }> => frame.type === type,
    );
  }
}
