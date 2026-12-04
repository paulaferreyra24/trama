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
  Announcement,
  Boards,
  Bus,
  Clock,
  Creations,
  Missed,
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

/**
 * Announcements delivered to every listener a moment later, like NOTIFY after a commit
 * (ADR-0010). Two `Rooms` on one bus behave like two instances on one database.
 */
export class MemoryBus implements Bus {
  readonly sent: Announcement[] = [];
  readonly #listeners: ((announcement: Announcement) => void)[] = [];

  listen(listener: (announcement: Announcement) => void): void {
    this.#listeners.push(listener);
  }

  publish(announcement: Announcement): void {
    this.sent.push(announcement);
    for (const listener of this.#listeners) {
      setTimeout(() => {
        listener(announcement);
      }, 0);
    }
  }
}

export class MemoryBoards implements Boards {
  readonly stored = new Map<string, StoredBoard>();
  readonly #bus: Bus | null;

  constructor(bus: Bus | null = null) {
    this.#bus = bus;
  }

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
      this.#bus?.publish({ type: "locked", board: id, locked });
    }
    return Promise.resolve();
  }

  delete(id: string): Promise<void> {
    if (this.stored.delete(id)) {
      this.#bus?.publish({ type: "deleted", board: id });
    }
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

/**
 * Stores one board's outcomes like the PostgreSQL log does, and can be told to fail. With
 * `boards` it knows whether the board is locked or gone; with `bus` it announces what it
 * stores. JavaScript runs `decide` without interruption, which is the board's write lock.
 */
export class MemoryLog implements OperationLog {
  readonly entries: Sequenced[] = [];
  readonly snapshots: { seq: number; board: Board }[] = [];
  readonly clients = new Map<ClientId, { last: number; rejected: Map<number, RejectionCode> }>();
  loads = 0;
  failWrites = false;
  readonly #boards: Boards | null;
  readonly #bus: Bus | null;

  constructor(options: { boards?: Boards; bus?: Bus } = {}) {
    this.#boards = options.boards ?? null;
    this.#bus = options.bus ?? null;
  }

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

  since(_boardId: string, seq: number): Promise<readonly Sequenced[]> {
    return Promise.resolve(this.entries.filter((entry) => entry.seq > seq));
  }

  async write(
    boardId: string,
    after: { seq: number; clientId: ClientId },
    decide: (missed: Missed) => Outcome | null,
  ): Promise<boolean> {
    if (this.failWrites) {
      throw new Error("database is down");
    }
    const board = this.#boards === null ? { locked: false } : await this.#boards.find(boardId);
    if (board === null) {
      return false;
    }
    const record = this.clients.get(after.clientId);
    const outcome = decide({
      entries: this.entries.filter((entry) => entry.seq > after.seq),
      client:
        record === undefined ? null : { last: record.last, rejected: new Map(record.rejected) },
      locked: board.locked,
    });
    if (outcome !== null) {
      this.#store(outcome);
      if (outcome.kind === "applied") {
        this.#bus?.publish({ type: "applied", board: boardId, seq: outcome.entry.seq });
      }
    }
    return true;
  }

  #store(outcome: Outcome): void {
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
